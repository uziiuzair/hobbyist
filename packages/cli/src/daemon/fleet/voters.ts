// Voters beyond the authority, run by the authority
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F3). Every
// membership change is etcd's own API (index-client.ts: `member add
// --learner`, `member promote`, `member remove`); nothing here decides who
// leads or what is committed.
//
//   promoteVoters   a pass of "Voter count": non-voters that may vote (not
//                   joined with --no-vote, not held by `hobby fleet voters
//                   demote`) and have a direct path to every voter and to
//                   each other are promoted two at a time, 1 to 3 and 3 to
//                   5, by "Going from one voter to three": each node's daemon
//                   is asked for signing requests, its etcd server certificate
//                   (node id, mesh IP, `hobby-etcd`) and peer certificate
//                   (`hobby-voter`, mesh IP) are signed, it is added as a
//                   learner and started with the current member list, both
//                   are waited on until caught up, then promoted back to back
//                   (the two-voter window, timed and kept), and a fleet
//                   document lists both as voters.
//   demoteVoter     "When a voter leaves or is removed" and "Demoting a
//                   voter": a qualifying non-voter is promoted first if one
//                   exists, else one more data voter goes too, so the count
//                   stays odd; each outgoing voter is taken out by `member
//                   remove` first, its etcd stopped and wiped, its peer
//                   certificate revoked, and the document lists it as a
//                   non-voter.
//   rolloutPeerCrl  the peer revocation list, one voter at a time: sent,
//                   checked by a new TLS connection to that member's peer
//                   port with the authority's peer certificate (`GET
//                   /members`), put back and the rollout stopped if that
//                   fails. A voter that cannot be reached is skipped and sent
//                   the list again at the next pass.
//
// Every membership call is retried every second for up to a minute while
// etcd answers `unhealthy cluster` (or a learner is not in sync yet, or a
// leader is being elected). A change is recorded in fleet/authority/
// voters.json as it goes; a pass that finds one unfinished finishes the
// promotion if both nodes were promoted, promotes the second if only the
// first was, and otherwise takes the learners out again, as F3 "When the
// step fails" says.
//
// `hobby fleet leave` and `hobby fleet remove` (F6) are in removal.ts, which
// uses the pieces here for the voter half of each.
//
// Not built: the minute check of a voter's paths and swapping a voter that
// has been relayed for over 10 minutes (F3 "Voter count"), and recovery (F7).

import { readFileSync, existsSync } from 'node:fs'
import { HobbyError, type Paths } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import { DEFAULT_FLEET_PORT, certPaths, requireFinishedAuthority, updateFleetDocument, withAuthorityIndex } from './authority.js'
import { caFiles, isJsonObject, loadAuthorityCa, peerRevocationListPath, readFleetJson, revokePeerSerials, writeFileAtomic } from './ca-store.js'
import { AUTHORITY_NODE_ID, PEER_COMMON_NAME, certificateToPem, signRequest } from './ca.js'
import { readLocalFleetDocument, type FleetDocument, type FleetMember, type VerifiedFleetDocument } from './document.js'
import { authorityClusterToken, installPeerCrl, migrateAuthorityEtcd, restorePeerCrl } from './etcd-member.js'
import { ETCD_PEER_PORT, fleetLayout, isEtcdMemberName, peerUrl, type EtcdMember } from './etcd-config.js'
import type { FleetHttpResponse } from './fleet-client.js'
import type { IndexAdmin, IndexMember, IndexStatus } from './index-client.js'
import { readInvites } from './invites.js'
import { defaultFleetSystem, type FleetSystem } from './system.js'
import { meshPaths } from './voter-node.js'

export const MAX_VOTERS = 5
// etcd's own rule for a learner ready to promote: its match index at least
// 90% of the leader's committed index (`isLearnerReady` in etcd's server).
export const CATCH_UP_RATIO = 0.9

export interface VoterChange {
  kind: 'add'
  nodes: string[]
  // `learners`: adding and starting them; `promoting`: promotion begun.
  stage: 'learners' | 'promoting'
  startedAt: string
}

export interface VoterWindow {
  nodes: string[]
  // From the commit of the first promotion to the commit of the second.
  ms: number
  at: string
}

// fleet/authority/voters.json.
export interface VoterState {
  version: 1
  // Nodes `hobby fleet voters demote` took out, kept out until `allow`.
  held: string[]
  // The peer certificates signed for each node, so its demotion revokes them.
  issued: Record<string, Array<{ serial: string; notAfter: string }>>
  change?: VoterChange
  // Voters that missed the newest peer revocation list while down.
  crlBehind: string[]
  // The two-voter windows measured, newest last, at most 50.
  windows: VoterWindow[]
  // Why each non-voter stayed one at the last pass.
  lastPass?: { at: string; reasons: Record<string, string> }
}

export function readVoterState(paths: Paths): VoterState {
  const state = readFleetJson<VoterState>(fleetLayout(paths.fleetDir).voters, isJsonObject)
  if (state === null) return { version: 1, held: [], issued: {}, crlBehind: [], windows: [] }
  return { version: 1, held: state.held ?? [], issued: state.issued ?? {}, crlBehind: state.crlBehind ?? [], windows: state.windows ?? [], ...(state.change !== undefined ? { change: state.change } : {}), ...(state.lastPass !== undefined ? { lastPass: state.lastPass } : {}) }
}

export function saveVoterState(paths: Paths, state: VoterState): void {
  writeFileAtomic(fleetLayout(paths.fleetDir).voters, `${JSON.stringify(state, null, 2)}\n`, 0o600)
}

// One voter change at a time in this daemon (one per box, single-instance.ts).
let voterQueue: Promise<unknown> = Promise.resolve()
export function withVoterLock<T>(body: () => Promise<T>): Promise<T> {
  const next = voterQueue.then(body, body)
  voterQueue = next.catch(() => {})
  return next
}

export function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// What etcd says while a change is settling, and a learner still catching
// up: worth another try a second later (F0 local results, "Voter changes").
const RETRYABLE = /unhealthy cluster|in sync with leader|not ready|leader changed|no leader|timed out|deadline|UNAVAILABLE|connection|refused|reset|etcd refused a status/i

export async function retryMembership<T>(system: FleetSystem, what: string, call: () => Promise<T>): Promise<T> {
  const started = Date.now()
  for (;;) {
    try {
      return await call()
    } catch (err) {
      if (!RETRYABLE.test(reason(err)) || Date.now() - started >= system.timing.membershipRetryMs) {
        throw new HobbyError('runtime_unavailable', `${what} failed: ${reason(err)}`, 'journalctl -u hobby-etcd on the voters says why')
      }
    }
    await system.sleep(system.timing.pollMs)
  }
}

export interface Authority {
  ctx: DaemonContext
  paths: Paths
  system: FleetSystem
  meshIp: string
  fleetId: string
  name: string
  port: number
}

export function authorityOf(ctx: DaemonContext): Authority {
  const { record } = requireFinishedAuthority(ctx.paths)
  return {
    ctx,
    paths: ctx.paths,
    system: ctx.fleetSystem ?? defaultFleetSystem(),
    meshIp: record.meshIp,
    fleetId: record.fleetId,
    name: record.name,
    port: ctx.config.fleetPort ?? DEFAULT_FLEET_PORT,
  }
}

export async function currentDocument(a: Authority): Promise<VerifiedFleetDocument> {
  const doc = await readLocalFleetDocument(fleetLayout(a.paths.fleetDir).document, { fleetCa: readFileSync(caFiles(a.paths.fleetCaDir, 'fleet').certificate, 'utf8'), fleetId: a.fleetId })
  if (doc === null) throw new HobbyError('conflict', 'this authority holds no fleet document')
  return doc
}

export const isVoter = (m: FleetMember): boolean => m.role === 'authority' || m.role === 'voter'

function errorOf(response: FleetHttpResponse): string {
  const body = response.body as { error?: { message?: unknown } } | null
  return typeof body?.error?.message === 'string' ? body.error.message : `status ${response.status}`
}

// A call to a node's fleet listener with the authority's client certificate.
export async function callNode(a: Authority, member: FleetMember, path: string, body: unknown = {}, method: 'GET' | 'POST' = 'POST'): Promise<unknown> {
  const layout = fleetLayout(a.paths.fleetDir)
  const client = certPaths(layout, 'node-client')
  const response = await a.system.fleetHttp({
    host: member.meshAddress,
    port: a.port,
    method,
    path,
    caPem: readFileSync(caFiles(a.paths.fleetCaDir, 'fleet').certificate, 'utf8'),
    expect: member.id,
    client: { certPem: readFileSync(client.cert, 'utf8'), keyPem: readFileSync(client.key, 'utf8') },
    body,
    timeoutMs: 60_000,
  })
  if (response.status !== 200) throw new HobbyError('runtime_unavailable', `${member.label} (${member.id}) refused ${path}: ${errorOf(response)}`)
  return response.body
}

// Sends the current document to every member but the authority, so the
// voters it lists are the endpoints each node dials, and the authority's
// client certificate is the one each node's listener knows. Best effort: a
// node that is down reads the document from the index later (F4).
export async function pushDocument(a: Authority, document: VerifiedFleetDocument): Promise<string[]> {
  const missed: string[] = []
  for (const member of document.document.members) {
    if (member.id === AUTHORITY_NODE_ID) continue
    try {
      const response = await a.system.fleetHttp({
        host: member.meshAddress,
        port: a.port,
        method: 'POST',
        path: '/v1/fleet/document',
        caPem: readFileSync(caFiles(a.paths.fleetCaDir, 'fleet').certificate, 'utf8'),
        expect: member.id,
        body: { document: document.jwt },
        timeoutMs: 15_000,
      })
      if (response.status !== 200) missed.push(member.id)
    } catch {
      missed.push(member.id)
    }
  }
  return missed
}

// A new TLS connection to a member's peer port with the authority's own
// peer certificate, which makes etcd read its revocation list (F0 local
// results, "Reloading the list"). Throws when the member refuses it.
export async function probePeerPort(a: Authority, meshIp: string): Promise<void> {
  const peer = certPaths(fleetLayout(a.paths.fleetDir), 'etcd-peer')
  const response = await a.system.fleetHttp({
    host: meshIp,
    port: ETCD_PEER_PORT,
    method: 'GET',
    path: '/members',
    caPem: readFileSync(caFiles(a.paths.fleetCaDir, 'peer').certificate, 'utf8'),
    expect: PEER_COMMON_NAME,
    client: { certPem: readFileSync(peer.cert, 'utf8'), keyPem: readFileSync(peer.key, 'utf8') },
    timeoutMs: 10_000,
  })
  if (response.status !== 200) throw new HobbyError('runtime_unavailable', `the etcd peer port at ${meshIp} answered ${response.status}`)
}

// The list in the CA store, one voter at a time (F3 "Who can vote").
export async function rolloutPeerCrl(a: Authority, state: VoterState, voters: readonly FleetMember[]): Promise<{ installed: string[]; skipped: string[] }> {
  const layout = fleetLayout(a.paths.fleetDir)
  const der = new Uint8Array(readFileSync(peerRevocationListPath(a.paths.fleetCaDir)))
  const peerCaPem = readFileSync(caFiles(a.paths.fleetCaDir, 'peer').certificate, 'utf8')
  const installed: string[] = []
  const skipped: string[] = []
  for (const voter of voters) {
    if (voter.id === AUTHORITY_NODE_ID) {
      await installPeerCrl(layout, der, peerCaPem)
      try {
        await probePeerPort(a, voter.meshAddress)
      } catch (err) {
        restorePeerCrl(layout)
        throw new HobbyError('runtime_unavailable', `the authority's etcd refused its peers with the new revocation list, so I put the old one back and stopped: ${reason(err)}`)
      }
      installed.push(voter.id)
      continue
    }
    try {
      await callNode(a, voter, '/v1/fleet/voter/peer-crl', { crl: Buffer.from(der).toString('base64') })
    } catch (err) {
      // Down or unreachable: skipped, and sent again at the next pass.
      if (!state.crlBehind.includes(voter.id)) state.crlBehind.push(voter.id)
      skipped.push(`${voter.id}: ${reason(err)}`)
      continue
    }
    try {
      await probePeerPort(a, voter.meshAddress)
    } catch (err) {
      await callNode(a, voter, '/v1/fleet/voter/peer-crl/rollback').catch(() => {})
      throw new HobbyError('runtime_unavailable', `${voter.label}'s etcd refused its peers with the new revocation list, so I put its old one back and stopped the rollout: ${reason(err)}`)
    }
    state.crlBehind = state.crlBehind.filter((id) => id !== voter.id)
    installed.push(voter.id)
  }
  saveVoterState(a.paths, state)
  return { installed, skipped }
}

export function rootIndex<T>(a: Authority, use: (admin: IndexAdmin) => Promise<T>, only?: string): Promise<T> {
  return withAuthorityIndex(a.system, a.paths, a.meshIp, 'root', use, only)
}

export function memberFor(members: readonly IndexMember[], meshIp: string): IndexMember | undefined {
  return members.find((m) => m.peerUrls.includes(peerUrl(meshIp)))
}

// The member list as etcd's initial-cluster: each member's name, or for one
// that has not started yet, the node id the document gives its address.
function clusterFrom(members: readonly IndexMember[], document: FleetDocument): EtcdMember[] {
  return members.map((m) => {
    const url = m.peerUrls[0] ?? ''
    const ip = /^https:\/\/\[?([^\]]+?)\]?:\d+$/.exec(url)?.[1] ?? ''
    const named = document.members.find((d) => d.meshAddress === ip)
    // A name that cannot stand in the list (a voter names its own etcd) is
    // replaced the same way: etcd matches a joining member's list to the
    // cluster by peer URL, and reads a name only to find the member's own.
    return { name: m.name !== '' && isEtcdMemberName(m.name) ? m.name : (named?.id ?? (isEtcdMemberName(ip) ? ip : `member-${m.id}`)), meshIp: ip }
  })
}

// Which non-voters may be promoted now, and why each other one may not.
export async function candidates(a: Authority, state: VoterState, document: FleetDocument): Promise<{ ready: FleetMember[]; direct: Map<string, Set<string>>; reasons: Record<string, string> }> {
  const reasons: Record<string, string> = {}
  const noVote = new Set(readInvites(a.paths).filter((i) => i.noVote && i.claim !== undefined).map((i) => i.claim?.nodeId as string))
  const voters = document.members.filter(isVoter)
  const open: FleetMember[] = []
  for (const m of document.members.filter((x) => x.role === 'nonvoter')) {
    if (noVote.has(m.id)) reasons[m.id] = 'joined with --no-vote'
    else if (state.held.includes(m.id)) reasons[m.id] = 'held out of voting by `hobby fleet voters demote`; `hobby fleet voters allow` lets it vote again'
    else open.push(m)
  }
  // Each box's own view of its paths (F3 "Voter count").
  const direct = new Map<string, Set<string>>()
  const ask = [...voters, ...open]
  for (const box of ask) {
    const others = ask.filter((o) => o.id !== box.id).map((o) => o.meshAddress)
    try {
      const view =
        box.id === AUTHORITY_NODE_ID
          ? await meshPaths(a.system, others)
          : ((await callNode(a, box, '/v1/fleet/mesh/paths', { peers: others })) as { direct: string[] })
      direct.set(box.id, new Set(view.direct))
    } catch (err) {
      direct.set(box.id, new Set())
      if (open.includes(box)) reasons[box.id] = `its fleet listener did not answer: ${reason(err)}`
    }
  }
  const both = (x: FleetMember, y: FleetMember): boolean => (direct.get(x.id)?.has(y.meshAddress) ?? false) && (direct.get(y.id)?.has(x.meshAddress) ?? false)
  const ready: FleetMember[] = []
  for (const m of open) {
    if (reasons[m.id] !== undefined) continue
    const relayed = voters.filter((v) => !both(m, v))
    if (relayed.length > 0) reasons[m.id] = `no direct path to ${relayed.map((v) => v.label).join(', ')}`
    else ready.push(m)
  }
  return { ready, direct, reasons }
}

export interface VoterPassResult {
  promoted: string[]
  // The two-voter window of this pass, when it promoted two.
  windowMs: number | null
  voters: string[]
  reasons: Record<string, string>
  // A change an earlier pass left unfinished, and what this pass did with it.
  resumed: string | null
}

// Waits until every one of these learners has caught up. Learners do not
// vote, so nothing is at risk while this waits.
async function caughtUp(a: Authority, nodes: FleetMember[]): Promise<void> {
  const started = Date.now()
  for (;;) {
    const behind: string[] = []
    const leader: IndexStatus = await rootIndex(a, (admin) => admin.status())
    for (const node of nodes) {
      try {
        const own = await rootIndex(a, (admin) => admin.status(), node.meshAddress)
        if (own.raftAppliedIndex < Math.floor(leader.raftIndex * CATCH_UP_RATIO)) behind.push(`${node.label} at ${own.raftAppliedIndex} of ${leader.raftIndex}`)
      } catch (err) {
        behind.push(`${node.label}: ${reason(err)}`)
      }
    }
    if (behind.length === 0) return
    if (Date.now() - started >= a.system.timing.catchUpMs) throw new HobbyError('runtime_unavailable', `the learners did not catch up within ${a.system.timing.catchUpMs / 1000} seconds: ${behind.join('; ')}`)
    await a.system.sleep(a.system.timing.pollMs)
  }
}

// Adds `nodes` (one or two) as learners, waits until each has caught up,
// then promotes them back to back. Throws after taking them out again.
export async function addVoters(a: Authority, state: VoterState, nodes: FleetMember[]): Promise<number | null> {
  state.change = { kind: 'add', nodes: nodes.map((n) => n.id), stage: 'learners', startedAt: new Date().toISOString() }
  saveVoterState(a.paths, state)
  const fleetCa = await loadAuthorityCa(a.paths, 'fleet')
  const peerCa = await loadAuthorityCa(a.paths, 'peer')
  const peerCaPem = readFileSync(caFiles(a.paths.fleetCaDir, 'peer').certificate, 'utf8')
  const ids: string[] = []
  try {
    await pushDocument(a, await currentDocument(a))
    for (const node of nodes) {
      // Step 1: requests from the node, certificates the authority decides.
      const prepared = (await callNode(a, node, '/v1/fleet/voter/prepare')) as { requests?: { server?: unknown; peer?: unknown } }
      if (typeof prepared.requests?.server !== 'string' || typeof prepared.requests.peer !== 'string') throw new HobbyError('runtime_unavailable', `${node.label} sent no signing requests`)
      const server = await signRequest(fleetCa, prepared.requests.server, { profile: 'etcd-server', nodeId: node.id, meshIp: node.meshAddress })
      const peer = await signRequest(peerCa, prepared.requests.peer, { profile: 'etcd-peer', meshIp: node.meshAddress })
      state.issued[node.id] = [...(state.issued[node.id] ?? []), { serial: peer.serialNumber.toLowerCase(), notAfter: peer.notAfter.toISOString() }]
      saveVoterState(a.paths, state)
      // Step 2: a learner, started with the member list as it is now.
      const existing = memberFor(await rootIndex(a, (admin) => admin.memberList()), node.meshAddress)
      const id = existing?.id ?? (await retryMembership(a.system, `adding ${node.label} as a learner`, () => rootIndex(a, (admin) => admin.addLearner(peerUrl(node.meshAddress)))))
      ids.push(id)
      const members = await rootIndex(a, (admin) => admin.memberList())
      await callNode(a, node, '/v1/fleet/voter/start', {
        certificates: { server: certificateToPem(server), peer: certificateToPem(peer) },
        peerCa: peerCaPem,
        peerCrl: readFileSync(peerRevocationListPath(a.paths.fleetCaDir)).toString('base64'),
        cluster: clusterFrom(members, (await currentDocument(a)).document),
        clusterToken: authorityClusterToken(a.name),
      })
      // Step 4, before the next learner is added: a new member reads the
      // cluster's member list as its etcd starts, and exits with "member
      // count is unequal" if one was added since the list it was given.
      await caughtUp(a, nodes.slice(0, nodes.indexOf(node) + 1))
    }
  } catch (err) {
    await takeOut(a, state, nodes, `the promotion stopped before it began: ${reason(err)}`)
    throw err
  }
  // Step 5: back to back. With two, this is the two-voter window.
  state.change.stage = 'promoting'
  saveVoterState(a.paths, state)
  return promoteLearners(a, state, nodes)
}

async function promoteLearners(a: Authority, state: VoterState, nodes: FleetMember[]): Promise<number | null> {
  const committed: number[] = []
  for (const node of nodes) {
    try {
      const member = memberFor(await rootIndex(a, (admin) => admin.memberList()), node.meshAddress)
      if (member === undefined) throw new HobbyError('conflict', `${node.label} is not an etcd member`)
      if (member.isLearner) await retryMembership(a.system, `promoting ${node.label}`, () => rootIndex(a, (admin) => admin.promoteMember(member.id)))
      committed.push(Date.now())
    } catch (err) {
      // The later one's learner first, then the earlier one (F3 "When the
      // step fails"): back to the voters there were.
      await takeOut(a, state, [...nodes].reverse(), `promoting ${node.label} failed: ${reason(err)}`)
      throw err
    }
  }
  // Step 6: the document lists them as voters, and every node is told.
  const ids = nodes.map((n) => n.id)
  const document = await updateFleetDocument(a.system, a.paths, a.meshIp, a.fleetId, (draft) => {
    let changed = false
    for (const m of draft.members) {
      if (ids.includes(m.id) && m.role !== 'voter') {
        m.role = 'voter'
        changed = true
      }
    }
    return changed
  })
  delete state.change
  const windowMs = committed.length === 2 ? (committed[1] as number) - (committed[0] as number) : null
  if (windowMs !== null) state.windows = [...state.windows, { nodes: ids, ms: windowMs, at: new Date().toISOString() }].slice(-50)
  saveVoterState(a.paths, state)
  await pushDocument(a, document)
  return windowMs
}

// Takes `nodes` out of etcd and of voting: `member remove` first (F3 "Who
// can vote"), then each node's etcd stopped and wiped, then its peer
// certificates revoked and the list rolled out to the voters that remain,
// then the document lists it as a non-voter. `notSent` are voters the list
// is not rolled out to: a node on its way out of the fleet (removal.ts).
export async function takeOut(a: Authority, state: VoterState, nodes: FleetMember[], why: string, notSent: readonly string[] = []): Promise<string[]> {
  const notes: string[] = [why]
  for (const node of nodes) {
    try {
      const member = memberFor(await rootIndex(a, (admin) => admin.memberList()), node.meshAddress)
      if (member !== undefined) await retryMembership(a.system, `removing ${node.label}`, () => rootIndex(a, (admin) => admin.removeMember(member.id)))
    } catch (err) {
      notes.push(reason(err))
      // Without `member remove` nothing else may follow: the node is still
      // in raft. The change stays recorded for the next pass.
      saveVoterState(a.paths, state)
      throw new HobbyError('runtime_unavailable', `I could not take ${node.label} out of etcd: ${reason(err)}`, 'a voter that cannot be removed needs a majority; see hobby fleet status')
    }
    await callNode(a, node, '/v1/fleet/voter/stop').catch((err: unknown) => notes.push(`${node.label}'s etcd was not stopped: ${reason(err)}`))
  }
  const serials = nodes.flatMap((n) => (state.issued[n.id] ?? []).map((i) => i.serial))
  if (serials.length > 0) await revokePeerSerials(a.paths, serials)
  const ids = nodes.map((n) => n.id)
  const document = await updateFleetDocument(a.system, a.paths, a.meshIp, a.fleetId, (draft) => {
    let changed = false
    for (const m of draft.members) {
      if (ids.includes(m.id) && m.role === 'voter') {
        m.role = 'nonvoter'
        changed = true
      }
    }
    return changed
  })
  for (const id of ids) delete state.issued[id]
  delete state.change
  saveVoterState(a.paths, state)
  if (serials.length > 0) {
    const rollout = await rolloutPeerCrl(a, state, document.document.members.filter((m) => isVoter(m) && !notSent.includes(m.id)))
    notes.push(...rollout.skipped.map((s) => `the revocation list waits for ${s}`))
  }
  await pushDocument(a, document)
  return notes
}

// A change an earlier pass left: finished or undone (F3 "When the step
// fails").
export async function resumeChange(a: Authority, state: VoterState): Promise<string | null> {
  const change = state.change
  if (change === undefined) return null
  const document = (await currentDocument(a)).document
  const nodes = change.nodes.map((id) => document.members.find((m) => m.id === id)).filter((m): m is FleetMember => m !== undefined)
  if (change.stage === 'learners') {
    await takeOut(a, state, nodes, 'an earlier promotion stopped before it began')
    return `took ${nodes.map((n) => n.label).join(' and ')} out again: an earlier promotion stopped before it began`
  }
  await promoteLearners(a, state, nodes)
  return `finished promoting ${nodes.map((n) => n.label).join(' and ')}`
}

// The F3 checks every voter change makes first: a finished authority whose
// etcd reads etcd.env (so it applies the peer list) and whose server
// certificate carries `hobby-etcd`.
export async function prepareAuthority(ctx: DaemonContext): Promise<Authority> {
  const a = authorityOf(ctx)
  await migrateAuthorityEtcd(a.paths, a.system)
  return a
}

// A pass of "Voter count": promotes a pair if one qualifies.
export async function promoteVoters(ctx: DaemonContext): Promise<VoterPassResult> {
  return withVoterLock(async () => {
    const a = await prepareAuthority(ctx)
    const state = readVoterState(a.paths)
    const resumed = await resumeChange(a, state)
    if (state.crlBehind.length > 0) {
      const doc = (await currentDocument(a)).document
      await rolloutPeerCrl(a, state, doc.members.filter((m) => state.crlBehind.includes(m.id) && isVoter(m)))
    }
    const document = (await currentDocument(a)).document
    const voters = document.members.filter(isVoter)
    const result: VoterPassResult = { promoted: [], windowMs: null, voters: voters.map((v) => v.id), reasons: {}, resumed }
    const { ready, direct, reasons } = await candidates(a, state, document)
    result.reasons = reasons
    if (voters.length + 2 > MAX_VOTERS) {
      for (const m of ready) result.reasons[m.id] = `the fleet has ${voters.length} voters, the most it runs with`
    } else {
      let pair: [FleetMember, FleetMember] | null = null
      for (let i = 0; i < ready.length && pair === null; i++) {
        for (let j = i + 1; j < ready.length && pair === null; j++) {
          const x = ready[i] as FleetMember
          const y = ready[j] as FleetMember
          if ((direct.get(x.id)?.has(y.meshAddress) ?? false) && (direct.get(y.id)?.has(x.meshAddress) ?? false)) pair = [x, y]
        }
      }
      if (pair === null) {
        for (const m of ready) result.reasons[m.id] = ready.length === 1 ? 'waiting for a second node to promote with it, so the count stays odd' : 'no other qualifying node has a direct path to it'
      } else {
        result.windowMs = await addVoters(a, state, pair)
        result.promoted = pair.map((m) => m.id)
      }
    }
    const after = readVoterState(a.paths)
    after.lastPass = { at: new Date().toISOString(), reasons: result.reasons }
    saveVoterState(a.paths, after)
    result.voters = (await currentDocument(a)).document.members.filter(isVoter).map((v) => v.id)
    return result
  })
}

function findMember(document: FleetDocument, ref: string): FleetMember {
  const member = document.members.find((m) => m.id === ref || m.label === ref)
  if (member === undefined) throw new HobbyError('not_found', `no member of the fleet is called ${ref}`, '`hobby fleet status` lists them')
  return member
}

export interface DemoteResult {
  demoted: string[]
  // A non-voter promoted in its place, so the count stayed odd.
  replacedBy: string | null
  voters: string[]
  notes: string[]
}

// `hobby fleet voters demote <node>`: F3 "Demoting a voter". The node is
// held out of voting until `hobby fleet voters allow`.
export async function demoteVoter(ctx: DaemonContext, ref: string): Promise<DemoteResult> {
  return withVoterLock(async () => {
    const a = await prepareAuthority(ctx)
    const state = readVoterState(a.paths)
    await resumeChange(a, state)
    const document = (await currentDocument(a)).document
    const target = findMember(document, ref)
    if (target.role === 'authority') throw new HobbyError('conflict', 'the authority is always a voter', 'demote a data voter')
    if (!state.held.includes(target.id)) state.held.push(target.id)
    saveVoterState(a.paths, state)
    if (target.role !== 'voter') {
      return { demoted: [], replacedBy: null, voters: document.members.filter(isVoter).map((m) => m.id), notes: [`${target.label} is not a voter; it stays out of voting until \`hobby fleet voters allow ${target.label}\``] }
    }
    const voters = document.members.filter(isVoter)
    const notes: string[] = []
    let replacedBy: string | null = null
    const outgoing: FleetMember[] = [target]
    const { ready } = await candidates(a, state, document)
    const replacement = ready[0]
    if (replacement !== undefined) {
      // A planned change: three become four, then three again, with no
      // two-voter window.
      await addVoters(a, state, [replacement])
      replacedBy = replacement.id
    } else if (voters.length - 1 > 1 && (voters.length - 1) % 2 === 0) {
      // No one to take its place: one more data voter goes, to the next odd
      // count (3 to 1, 5 to 3).
      const extra = [...voters].reverse().find((v) => v.role === 'voter' && v.id !== target.id)
      if (extra !== undefined) {
        outgoing.push(extra)
        notes.push(`${extra.label} stopped voting too, so the fleet keeps an odd number of voters`)
      }
    }
    notes.push(...(await takeOut(a, state, outgoing, `demoting ${target.label}`)).slice(1))
    return { demoted: outgoing.map((m) => m.id), replacedBy, voters: (await currentDocument(a)).document.members.filter(isVoter).map((m) => m.id), notes }
  })
}

// `hobby fleet voters allow <node>`: the next pass may promote it again.
export async function allowVoter(ctx: DaemonContext, ref: string): Promise<{ node: string; held: string[] }> {
  return withVoterLock(async () => {
    const a = authorityOf(ctx)
    const target = findMember((await currentDocument(a)).document, ref)
    const state = readVoterState(a.paths)
    state.held = state.held.filter((id) => id !== target.id)
    saveVoterState(a.paths, state)
    return { node: target.id, held: state.held }
  })
}
