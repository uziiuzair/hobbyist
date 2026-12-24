// `hobby fleet join`, on a data node installed with `install.sh --fleet`
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F2
// "Joining"). Built, in order:
//
//   keys     a P-256 key each for the node's client and listener
//            certificates, written 0600 to fleet/certs/, and a PKCS#10
//            signing request for each (@peculiar/x509, ca.ts)
//   mesh     step 2: `tailscale up --login-server https://<host>
//            --hostname <label> --accept-dns=false --accept-routes=false
//            --auth-key=file:<a 0600 file>`, the key never an argument
//            (tailnet.ts runTailscaleUp), decided by BackendState Running
//            within 30 seconds, never by the exit code
//   claim    steps 3 to 6 from this side: the join endpoint on the
//            authority's fleet listener at the token's mesh IP, checked
//            before the secret is sent to chain to the token's fleet CA,
//            name that mesh IP and be `authority` (fleet-client.ts). The
//            answer's certificates must chain to the same CA, carry this
//            node's keys, the node id the authority gave and this box's
//            mesh IP; the fleet document must verify against the pinned CA
//            and list this node with that client certificate.
//   confirm  the end of step 7: `POST /v1/fleet/join/confirm` with the new
//            client certificate, so the authority marks the invite joined.
//
// Step 1's refusals run first: a box that is already in a fleet, is the
// authority, or whose tailscaled is logged in to another control server
// (unless --replace-tailnet, which logs it out). A box with an Organization
// is refused here too, before the invite is spent: it could only join as the
// identity node, with an assertion key, which is ADR 0026 Phase E and not
// built. The authority makes the same check (invites.ts).
//
// Every finished step is recorded in fleet/join.json (0600), with the token,
// and `hobby fleet join --resume` carries on from the first unfinished one.
// The token's secret stays there until the authority has the confirmation,
// since a resumed claim proves itself with it; then it is removed. A join
// the authority refuses is undone on this box: tailscaled is logged out and
// fleet/ removed, and the operator asks for a new invite, since the
// pre-auth key was spent at step 2.
//
// The rest of step 7 (F4) runs after the confirmation, because it is this
// node writing the index as itself: the fleet stamp goes into the store with
// the record of the join, then the node's index loop (index-loop.ts) starts
// its liveness key and registers its projects. A join whose projects could
// not be registered yet has still joined; the loop tries again every minute.
//
// Not built (each is its own phase): recording an identity node (step 8,
// needs ADR 0026 Phase E); renewing this node's certificates (F1
// "Renewal", POST /v1/fleet/certificates/renew); and this node's fleet
// listener beyond the routes F3 needs (F5). Voter promotion (step 9) is the
// authority's: its minute pass (voters.ts) promotes nodes that qualify.

import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join as joinPath } from 'node:path'
import { HobbyError, type Paths, type Store } from '@hobby.sh/core'
import { getOrg } from '@hobby.sh/identity'
import type { DaemonContext } from '../context.js'
import { certPaths, readAuthorityRecord } from './authority.js'
import { readFleetJson, writeFileAtomic } from './ca-store.js'
import { createSigningRequest, generateLeafKeys, parseCertificate, privateKeyToPem } from './ca.js'
import { certificateFingerprint, keepFleetDocument, readLocalFleetDocument } from './document.js'
import { fleetLayout, type FleetLayout } from './etcd-config.js'
import type { FleetHttpResponse } from './fleet-client.js'
import { readMeshIp, waitFor } from './init.js'
import { INVITE_REFUSED, labelProblem, type JoinAnswer } from './invites.js'
import { redactSecrets } from '../tailnet.js'
import { defaultFleetSystem, type FleetSystem } from './system.js'
import { decodeJoinToken, type JoinToken } from './token.js'

export const JOIN_STEPS = ['keys', 'mesh', 'claim', 'confirm'] as const
export type JoinStep = (typeof JOIN_STEPS)[number]

// fleet/join.json.
export interface JoinRecord {
  version: 1
  startedAt: string
  label: string
  done: JoinStep[]
  // Until the confirmation: a resumed claim needs the secret.
  token?: JoinToken
  // What is kept of the token after it is removed.
  fleet: { name: string; host: string; authorityMeshIp: string; authorityPort: number; caSha256: string }
  // Set just before `tailscale up`, so a run that stopped after it knows the
  // tailnet tailscaled is on is the fleet's own.
  meshJoining?: boolean
  meshIp?: string
  // tailscaled's node key once it was on the fleet's mesh: how a leave
  // tells the fleet's login from one the operator made since (leave.ts).
  meshNodeKey?: string
  // The signing requests made at the keys step, PEM.
  requests?: { client: string; listener: string }
  nodeId?: string
  fleetId?: string
  joinedAt?: string
  // When this node stamped its store (F4). A record without it is a join
  // made before the stamp existed.
  stampedAt?: string
}

export interface FleetJoinInput {
  // The token's text, read by the CLI from --token-file.
  token?: string
  label?: string
  resume?: boolean
  replaceTailnet?: boolean
}

export interface FleetJoinResult {
  fleet: { id: string; name: string; host: string }
  node: { id: string; label: string; meshIp: string }
  authority: { meshIp: string; listener: string }
  resumed: boolean
  fleetDocument: { epoch: number; members: Array<{ id: string; label: string; role: string }> }
  // The first pass over this box's projects (F4), null when no daemon loop
  // is there to run one. `error` is why it could not finish.
  index: { registered: string[]; nameless: Array<{ name: string; node: string }>; error: string | null } | null
  notBuilt: string[]
}

export const JOIN_NOT_BUILT: readonly string[] = [
  "renewing this node's certificates (F1, POST /v1/fleet/certificates/renew)",
  "this node's own fleet listener beyond what F3 asks of it (F5)",
]

// Null when this box never started a join. A file that is there and is not
// a join record is a FleetStateFault, never a crash (the review of
// 2026-12-24, S4).
export function readJoinRecord(layout: FleetLayout): JoinRecord | null {
  return readFleetJson<JoinRecord>(layout.join, (value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'it is not a join record'
    const record = value as Partial<JoinRecord>
    if (!Array.isArray(record.done) || !record.done.every((s) => typeof s === 'string')) return 'it has no list of finished steps'
    if (typeof record.label !== 'string' || typeof record.fleet !== 'object' || record.fleet === null) return 'it names no label or no fleet'
    return null
  })
}

function saveJoinRecord(layout: FleetLayout, record: JoinRecord): void {
  writeFileAtomic(layout.join, `${JSON.stringify(record, null, 2)}\n`, 0o600)
}

export function isJoined(record: JoinRecord | null): boolean {
  return record !== null && JOIN_STEPS.every((s) => record.done.includes(s))
}

// Whether this box is a data node of a fleet: its join finished. What
// `hobby create org` asks (identity Phase G, G4: an org never starts on a
// fleet node).
export function isFleetMember(paths: Paths): boolean {
  return isJoined(readJoinRecord(fleetLayout(paths.fleetDir)))
}

export type StampState = 'ok' | 'missing' | 'mismatch'

// The fleet stamp in the store against this node's configuration (F4 "The
// fleet stamp"). Anything but `ok` means the store may be another box's:
// the node keeps serving what it has and writes nothing to the index.
export function stampState(store: Store, record: JoinRecord): StampState {
  const stamp = store.getFleetStamp()
  if (stamp === null) return 'missing'
  return stamp.fleetId === record.fleetId && stamp.nodeId === record.nodeId ? 'ok' : 'mismatch'
}

// A node that joined before the stamp existed (F2, F3) has no stamp and no
// `stampedAt`. It is stamped once: such a node never wrote a project record,
// so there is nothing in the index a wrong data folder could remove. After
// that a missing stamp is a mismatch like any other. The stamp goes first,
// so stopping between the two writes only repeats this.
export function adoptStamp(ctx: DaemonContext): boolean {
  const layout = fleetLayout(ctx.paths.fleetDir)
  const record = readJoinRecord(layout)
  if (record === null || !isJoined(record) || record.stampedAt !== undefined || record.fleetId === undefined || record.nodeId === undefined) return false
  if (stampState(ctx.store, record) !== 'missing') return false
  ctx.store.setFleetStamp({ fleetId: record.fleetId, nodeId: record.nodeId })
  saveJoinRecord(layout, { ...record, stampedAt: new Date().toISOString() })
  return true
}

// This box's host name as a label, or null when it does not make one.
export function defaultLabel(name: string = hostname()): string | null {
  const label = name
    .split('.')[0]
    ?.toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
  if (label === undefined || labelProblem(label) !== null) return null
  return label
}

// tailscaled left holding a fleet's login it cannot give back. Seen with
// Tailscale 1.104.7 and Headscale 0.29.7 (scripts/fleet-f0/
// 95-leave-in-docker.sh): once Headscale has deleted a node, `tailscale
// logout` on it fails ("authkey already used", it tries to register first)
// and leaves tailscaled "Stopped" with the old login still selected, which
// reads here as a tailnet the operator may need. The box that could not log
// out writes down which node key that was, and a later join treats exactly
// that login as its own to replace. A tailscaled that has been logged in
// anywhere since has another node key, and is asked about as ever. The note
// is written only for a login shown to be the fleet's (tailnetLogin), read
// only while tailscaled is "Stopped", which is the state it was seen left
// in, and deleted once a join is on the mesh.
function stuckTailnetPath(paths: Paths): string {
  return joinPath(dirname(paths.fleetDir), 'fleet-tailnet-left.json')
}

// The join is on the fleet's mesh: the node key tailscaled holds now is the
// fleet's, and the note of an older login this box could not give back has
// done its one job.
async function onFleetMesh(system: FleetSystem, paths: Paths, record: JoinRecord): Promise<void> {
  try {
    const key = nodeKeyOf(await system.tailscale.status())
    if (key !== null) record.meshNodeKey = key
  } catch {
    // Without it a leave goes by the mesh address.
  }
  rmSync(stuckTailnetPath(paths), { force: true })
}

function nodeKeyOf(stdout: string): string | null {
  try {
    const key = (JSON.parse(stdout) as { Self?: { PublicKey?: unknown } }).Self?.PublicKey
    return typeof key === 'string' && key !== '' ? key : null
  } catch {
    return null
  }
}

// After a logout that failed, on a box leaving its fleet. Returns whether
// tailscaled is still holding the login.
export async function noteStuckTailnet(system: FleetSystem, paths: Paths): Promise<boolean> {
  try {
    const status = await system.tailscale.status()
    const state = backendState(status)
    const nodeKey = nodeKeyOf(status)
    if (state === null || state === 'NeedsLogin' || state === 'NoState' || nodeKey === null) return false
    writeFileAtomic(stuckTailnetPath(paths), `${JSON.stringify({ nodeKey, at: new Date().toISOString() })}\n`, 0o600)
    return true
  } catch {
    return false
  }
}

function isStuckTailnet(paths: Paths, status: string): boolean {
  try {
    const left = JSON.parse(readFileSync(stuckTailnetPath(paths), 'utf8')) as { nodeKey?: unknown }
    return typeof left.nodeKey === 'string' && left.nodeKey === nodeKeyOf(status) && backendState(status) === 'Stopped'
  } catch {
    return false
  }
}

function selfIps(stdout: string): string[] {
  try {
    const ips = (JSON.parse(stdout) as { Self?: { TailscaleIPs?: unknown } }).Self?.TailscaleIPs
    return Array.isArray(ips) ? ips.filter((ip): ip is string => typeof ip === 'string') : []
  } catch {
    return []
  }
}

// Whose login tailscaled holds, as far as this box can show: `fleet` when
// its node key is the one the join recorded or its address is the one the
// join was given, `none` when it is logged in nowhere, `other` for a login
// that cannot be shown to be the fleet's, and `unknown` when tailscaled
// does not answer. `hobby fleet leave` logs out of `fleet` only: a box cut
// off by `hobby fleet remove` may since have been logged in to the
// operator's own tailnet to reach it, and logging that out would cut them
// off, which is what F2 step 1 asks `--replace-tailnet` for.
export async function tailnetLogin(system: FleetSystem, join: JoinRecord | null): Promise<'fleet' | 'other' | 'none' | 'unknown'> {
  let status: string
  try {
    status = await system.tailscale.status()
  } catch {
    return 'unknown'
  }
  const state = backendState(status)
  if (state === null) return 'unknown'
  if (join !== null) {
    const key = nodeKeyOf(status)
    if (join.meshNodeKey !== undefined && key === join.meshNodeKey) return 'fleet'
    if (join.meshIp !== undefined && selfIps(status).includes(join.meshIp)) return 'fleet'
  }
  if (state === 'NeedsLogin' || state === 'NoState') return 'none'
  // A join that stopped between `tailscale up` and writing down what it
  // got: the login is the one it was making (step 1 reads it the same way).
  if (join !== null && join.meshJoining === true && !join.done.includes('mesh')) return 'fleet'
  return 'other'
}

function backendState(stdout: string): string | null {
  try {
    const state = (JSON.parse(stdout) as { BackendState?: unknown }).BackendState
    return typeof state === 'string' ? state : null
  } catch {
    return null
  }
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

let running = false

export async function joinFleet(ctx: DaemonContext, input: FleetJoinInput, now: Date = new Date()): Promise<FleetJoinResult> {
  if (running) throw new HobbyError('conflict', 'hobby fleet join is already running on this box', 'wait for it to finish')
  running = true
  try {
    return await runJoin(ctx, ctx.fleetSystem ?? defaultFleetSystem(), input, now)
  } finally {
    running = false
  }
}

async function runJoin(ctx: DaemonContext, system: FleetSystem, input: FleetJoinInput, now: Date): Promise<FleetJoinResult> {
  const paths = ctx.paths
  const layout = fleetLayout(paths.fleetDir)
  if (ctx.config.fleetRole === 'authority' || readAuthorityRecord(layout) !== null) {
    throw new HobbyError('conflict', "this box is a fleet's authority, and an authority joins no fleet", 'run `hobby fleet join` on a data node')
  }
  let record = readJoinRecord(layout)
  if (isJoined(record)) {
    const r = record as JoinRecord
    throw new HobbyError('conflict', `this box is already a member of the fleet ${r.fleet.name}, as ${r.label} (${r.nodeId ?? 'no id'})`, `its fleet state is in ${paths.fleetDir}`)
  }
  if (record !== null && input.resume !== true) {
    throw new HobbyError('conflict', `a join of the fleet ${record.fleet.name} is under way on this box`, 'run `hobby fleet join --resume` to carry on with it')
  }
  if (record === null && input.resume === true) {
    throw new HobbyError('usage', 'there is no join to carry on with on this box', 'run `hobby fleet join --token-file <file>`')
  }
  if (record === null && existsSync(paths.fleetDir)) {
    throw new HobbyError('conflict', 'this box is already part of a fleet', `its fleet state is in ${paths.fleetDir}`)
  }
  const resumed = record !== null

  let token: JoinToken
  if (record === null) {
    if (input.token === undefined) throw new HobbyError('usage', 'a join needs the token `hobby fleet invite` made', 'give it with --token-file <file>')
    token = decodeJoinToken(input.token)
  } else {
    if (record.token === undefined) throw new HobbyError('internal', 'join.json has no token before the join is confirmed')
    token = record.token
  }
  const label = record?.label ?? input.label ?? defaultLabel()
  if (label === null) {
    throw new HobbyError('usage', `this box's host name, ${hostname()}, does not make a label`, 'give one with --name <label>: lowercase letters, digits and hyphens')
  }
  const labelWrong = labelProblem(label)
  if (labelWrong !== null) throw new HobbyError('usage', labelWrong, 'give another with --name <label>')

  // What install.sh --fleet puts on a data node.
  const missing: string[] = []
  for (const service of ['tailscaled', 'etcd'] as const) {
    if (!(await system.services.installed(service))) missing.push(service)
  }
  if (missing.length > 0) {
    throw new HobbyError('usage', `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not installed on this box`, 'install the fleet half first: ./install.sh --fleet, as root')
  }
  if (ctx.identity !== undefined) {
    const org = await getOrg(ctx.identity)
    if (org !== null) {
      throw new HobbyError(
        'conflict',
        `this box has an Organization, ${org.name}, and a box with one joins a fleet only as its identity node, which needs ADR 0026 Phase E (not built yet)`,
        'join from a box without an Organization'
      )
    }
  }

  // Step 1: tailscaled must not be on another tailnet, since `tailscale up
  // --login-server` would move it off and could cut the operator's own
  // remote access. A run that stopped after `tailscale up` is on the fleet's.
  if (record === null || !record.done.includes('mesh')) {
    let ours = record?.meshJoining === true
    let state: string | null = null
    try {
      const status = await system.tailscale.status()
      state = backendState(status)
      // The login of a fleet this box left and could not log out of.
      if (isStuckTailnet(paths, status)) ours = true
    } catch {
      state = null
    }
    const loggedIn = state !== null && state !== 'NeedsLogin' && state !== 'NoState'
    if (loggedIn && !ours) {
      if (input.replaceTailnet !== true) {
        throw new HobbyError(
          'conflict',
          'tailscaled on this box is logged in to a tailnet, and joining the fleet would move it off it',
          'run `hobby fleet join` again with --replace-tailnet to log it out first, if nothing you need is reached that way'
        )
      }
      await system.tailscale.logout()
    }
  }

  if (record === null) {
    mkdirSync(paths.fleetDir, { recursive: true, mode: 0o700 })
    record = {
      version: 1,
      startedAt: now.toISOString(),
      label,
      done: [],
      token,
      fleet: { name: token.fleet, host: token.host, authorityMeshIp: token.meshIp, authorityPort: token.port, caSha256: token.caSha256 },
    }
    saveJoinRecord(layout, record)
  }
  const current: JoinRecord = record
  const isDone = (s: JoinStep): boolean => current.done.includes(s)
  const step = async (name: JoinStep, body: () => Promise<void>): Promise<void> => {
    if (isDone(name)) return
    try {
      await body()
    } catch (err) {
      if (err instanceof JoinRefused) throw err.error
      const carryOn = 'run `hobby fleet join --resume` to carry on from this step'
      // Whatever a step's failure says, the token's two secrets are never
      // in it.
      const said = redactSecrets(reason(err), [token.authKey, token.secret])
      if (err instanceof HobbyError) throw new HobbyError(err.code, `fleet join stopped at ${name}: ${said}`, err.hint === undefined ? carryOn : `${err.hint}, then ${carryOn}`)
      throw new HobbyError('internal', `fleet join stopped at ${name}: ${said}`, carryOn)
    }
    current.done = [...current.done, name]
    saveJoinRecord(layout, current)
  }

  await step('keys', async () => {
    const requests = { client: '', listener: '' }
    for (const which of ['node-client', 'listener'] as const) {
      const keys = await generateLeafKeys()
      writeFileAtomic(certPaths(layout, which).key, await privateKeyToPem(keys.privateKey), 0o600)
      // The subject is ignored by the authority (ca.ts signRequest).
      requests[which === 'node-client' ? 'client' : 'listener'] = await createSigningRequest(keys, `hobby-join-${which}`)
    }
    current.requests = requests
  })

  await step('mesh', async () => {
    const before = await readMeshIp(system)
    if (before !== null && current.meshJoining === true) {
      current.meshIp = before
      await onFleetMesh(system, paths, current)
      return
    }
    current.meshJoining = true
    saveJoinRecord(layout, current)
    await system.services.start('tailscaled')
    let upError: unknown = null
    try {
      await system.tailscale.up([
        '--login-server',
        `https://${token.host}`,
        '--hostname',
        current.label,
        '--accept-dns=false',
        '--accept-routes=false',
        '--timeout',
        '60s',
      ], token.authKey)
    } catch (err) {
      upError = err
    }
    const joined = await waitFor(system, system.timing.meshReadyMs, () => readMeshIp(system))
    if (joined.value === null) {
      throw new HobbyError(
        'runtime_unavailable',
        `this box did not come onto the fleet's mesh${upError === null ? '' : `: ${redactSecrets(reason(upError), [token.authKey, token.secret])}`}`,
        'tailscale status says why; a spent or expired invite needs a new one'
      )
    }
    current.meshIp = joined.value
    await onFleetMesh(system, paths, current)
  })
  const meshIp = current.meshIp
  if (meshIp === undefined) throw new HobbyError('internal', 'the mesh step is recorded as done with no mesh IP')
  // The pre-auth key did its one job at the mesh step, so it does not stay
  // in join.json for as long as an unfinished join does (the review of
  // 2026-12-24, M9). The secret does: a resumed claim proves itself with it.
  if (current.token !== undefined && current.token.authKey !== '') {
    current.token = { ...current.token, authKey: '' }
    saveJoinRecord(layout, current)
  }

  await step('claim', async () => {
    writeFileAtomic(layout.nodeFleetCa, token.caPem, 0o644)
    const requests = current.requests
    if (requests === undefined) throw new HobbyError('internal', 'the keys step is recorded as done with no signing requests')
    const response = await system.fleetHttp({
      host: token.meshIp,
      port: token.port,
      method: 'POST',
      path: '/v1/fleet/join',
      caPem: token.caPem,
      expect: 'authority',
      body: {
        secret: token.secret,
        label: current.label,
        requests,
        projects: ctx.store.listProjects().map((p) => p.name),
        org: null,
        assertionKey: null,
      },
    })
    // Only the authority's own, marked "this invite is refused" undoes the
    // join (the review of 2026-12-24, S8). Any other answer that is not a
    // 200, a 4xx included, says nothing about the invite: a request this
    // version got wrong, a listener that did not know the caller, an
    // authority with a damaged file. The state stays for `--resume`.
    if (isInviteRefusal(response)) {
      await undoRefusedJoin(system, paths)
      throw new JoinRefused(refusedError(response))
    }
    if (response.status >= 500) throw new HobbyError('runtime_unavailable', `the authority could not finish the join: ${errorMessage(response)}`)
    if (response.status !== 200) {
      throw new HobbyError(
        'runtime_unavailable',
        `the authority did not take the join (status ${response.status}): ${errorMessage(response)}`,
        'nothing on this box was undone. `hobby fleet status` on the authority says whether it is well'
      )
    }
    const answer = response.body as JoinAnswer
    await acceptAnswer(layout, token, current, meshIp, requests, answer)
    current.nodeId = answer.nodeId
    current.fleetId = answer.fleet.id
  })

  const nodeId = current.nodeId as string
  const fleetId = current.fleetId as string
  await step('confirm', async () => {
    const client = certPaths(layout, 'node-client')
    const response = await system.fleetHttp({
      host: token.meshIp,
      port: token.port,
      method: 'POST',
      path: '/v1/fleet/join/confirm',
      caPem: token.caPem,
      expect: 'authority',
      client: { certPem: readFileSync(client.cert, 'utf8'), keyPem: readFileSync(client.key, 'utf8') },
      body: {},
    })
    if (response.status !== 200) throw new HobbyError('runtime_unavailable', `the authority did not take the confirmation: ${errorMessage(response)}`)
  })

  // Joined: the secret and the pre-auth key are no use to anyone now.
  if (current.token !== undefined) {
    delete current.token
    ctx.store.setFleetStamp({ fleetId, nodeId })
    current.joinedAt = new Date().toISOString()
    current.stampedAt = current.joinedAt
    saveJoinRecord(layout, current)
  }
  const document = await readLocalFleetDocument(layout.document, { fleetCa: readFileSync(layout.nodeFleetCa, 'utf8'), fleetId })
  if (document === null) throw new HobbyError('internal', 'the claim step is recorded as done with no fleet document')
  // The node's own fleet listener, which the authority calls to make it a
  // voter (F3). Never throws: a failure is its state's reason.
  await ctx.fleetListener?.refresh()
  const index = await ctx.fleetIndex?.refresh()
  return {
    fleet: { id: fleetId, name: document.document.name, host: current.fleet.host },
    node: { id: nodeId, label: current.label, meshIp },
    authority: { meshIp: current.fleet.authorityMeshIp, listener: `https://${current.fleet.authorityMeshIp.includes(':') ? `[${current.fleet.authorityMeshIp}]` : current.fleet.authorityMeshIp}:${current.fleet.authorityPort}` },
    resumed,
    fleetDocument: { epoch: document.document.epoch, members: document.document.members.map((m) => ({ id: m.id, label: m.label, role: m.role })) },
    index: index === undefined ? null : { registered: index.last?.registered ?? [], nameless: index.last?.nameless ?? [], error: index.error },
    notBuilt: [...JOIN_NOT_BUILT],
  }
}

// A refusal from the authority, which ends the join rather than pausing it.
class JoinRefused extends Error {
  constructor(readonly error: HobbyError) {
    super(error.message)
  }
}

function errorMessage(response: FleetHttpResponse): string {
  const body = response.body as { error?: { message?: unknown } } | null
  return typeof body?.error?.message === 'string' ? body.error.message : `status ${response.status}`
}

// `error.refused: "invite"` on a 4xx, which invites.ts refusal() alone writes.
function isInviteRefusal(response: FleetHttpResponse): boolean {
  if (response.status < 400 || response.status >= 500) return false
  const body = response.body as { error?: { refused?: unknown } } | null
  return typeof body === 'object' && body !== null && typeof body.error === 'object' && body.error !== null && body.error.refused === INVITE_REFUSED
}

function refusedError(response: FleetHttpResponse): HobbyError {
  const body = response.body as { error?: { hint?: unknown } } | null
  const hint = typeof body?.error?.hint === 'string' ? body.error.hint : 'ask for a new invite'
  return new HobbyError(response.status === 403 ? 'forbidden' : 'conflict', `fleet join refused: ${errorMessage(response)}`, `${hint}. I logged tailscaled out and removed what the join had put on this box`)
}

// The authority refused: the mesh node is gone on its side, so go back to
// where the box was. Best effort: a failure here leaves nothing the next
// join minds, since fleet/ is removed last.
async function undoRefusedJoin(system: FleetSystem, paths: Paths): Promise<void> {
  try {
    await system.tailscale.logout()
  } catch {
    // Headscale deleted the node first, and tailscaled cannot log out of
    // what no longer knows it: the next join is told that login was ours.
    await noteStuckTailnet(system, paths)
  }
  rmSync(paths.fleetDir, { recursive: true, force: true })
}

function keySha256(publicKey: x509.PublicKey): string {
  return createHash('sha256').update(new Uint8Array(publicKey.rawData)).digest('hex')
}

// Everything the answer says, checked before any of it is kept.
async function acceptAnswer(
  layout: FleetLayout,
  token: JoinToken,
  record: JoinRecord,
  meshIp: string,
  requests: { client: string; listener: string },
  answer: JoinAnswer
): Promise<void> {
  const wrong = (message: string): never => {
    throw new HobbyError('conflict', `the authority's answer is not one this node can accept: ${message}`)
  }
  if (typeof answer !== 'object' || answer === null || typeof answer.nodeId !== 'string' || typeof answer.document !== 'string') wrong('it is malformed')
  if (!/^node-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(answer.nodeId)) wrong(`${answer.nodeId} is not a node id`)
  if (answer.meshIp !== meshIp) wrong(`it names ${answer.meshIp} as this box's mesh IP, and this box is ${meshIp}`)
  const ca = parseCertificate(token.caPem)
  const check = async (pem: unknown, request: string, which: string, ip: string | null): Promise<string> => {
    if (typeof pem !== 'string') wrong(`it has no ${which} certificate`)
    let certificate: x509.X509Certificate
    try {
      certificate = parseCertificate(pem as string)
    } catch {
      return wrong(`its ${which} certificate cannot be read`)
    }
    if (!(await certificate.verify({ publicKey: ca.publicKey }))) wrong(`its ${which} certificate is not signed by the fleet CA, or not in date`)
    if (certificate.subjectName.getField('CN')[0] !== answer.nodeId) wrong(`its ${which} certificate does not name ${answer.nodeId}`)
    if (keySha256(certificate.publicKey) !== keySha256(new x509.Pkcs10CertificateRequest(request).publicKey)) wrong(`its ${which} certificate is not for this node's key`)
    if (ip !== null) {
      const san = certificate.getExtension(x509.SubjectAlternativeNameExtension)
      if (san === null || !san.names.items.some((n) => n.type === 'ip' && n.value === ip)) wrong(`its ${which} certificate does not name ${ip}`)
    }
    return pem as string
  }
  const clientPem = await check(answer.certificates?.client, requests.client, 'client', null)
  const listenerPem = await check(answer.certificates?.listener, requests.listener, 'listener', meshIp)
  const fleetId = answer.fleet?.id
  if (typeof fleetId !== 'string' || fleetId === '') wrong('it names no fleet')
  const verdict = await keepFleetDocument(layout.document, answer.document, { fleetCa: token.caPem, fleetId })
  let document = verdict.accepted ? verdict.verified : null
  // A resumed claim gets the document it was given before, or a newer one.
  if (!verdict.accepted && verdict.reason === 'not-newer') document = await readLocalFleetDocument(layout.document, { fleetCa: token.caPem, fleetId })
  if (document === null) wrong(`its fleet document does not verify: ${verdict.accepted ? '' : verdict.message}`)
  const self = document?.document.members.find((m) => m.id === answer.nodeId)
  if (self === undefined || self.meshAddress !== meshIp || !self.certFingerprints.includes(certificateFingerprint(clientPem))) {
    wrong(`its fleet document does not list ${answer.nodeId} at ${meshIp} with this client certificate`)
  }
  writeFileAtomic(certPaths(layout, 'node-client').cert, clientPem, 0o644)
  writeFileAtomic(certPaths(layout, 'listener').cert, listenerPem, 0o644)
  if (record.label !== answer.label) record.label = answer.label
}
