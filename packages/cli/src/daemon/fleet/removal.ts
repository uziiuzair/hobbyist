// Taking a node out of the fleet, on the authority
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F6 "Leaving
// and removing", and F3 "When a voter leaves or is removed").
//
//   removeNode      `hobby fleet remove <node>`, for a node that is gone or
//                   must be cut off, in F6's order: off the mesh first
//                   (Headscale), then out of raft (`member remove`), then its
//                   etcd user deleted and a fleet document without it, with
//                   its certificates revoked, then its peer certificate on
//                   the revocation list, then the voters brought back to an
//                   odd count.
//   leaveMember     what a node's `hobby fleet leave` asks (leave.ts), on
//                   the authority's fleet listener: a replacement promoted
//                   first if one qualifies, then the same middle steps, then
//                   the answer, and only then the node off the mesh, so the
//                   answer reaches it.
//   finishRemovals  whatever an earlier run left unfinished, by the minute
//                   sweep (listener.ts) and a moment after a leave is
//                   answered.
//   forgetProjects  `hobby fleet forget-projects <node>`: the records and
//                   names a removed node left, deleted once the operator has
//                   seen them.
//
// Every step looks before it acts, so each can run again: a node already
// off the mesh is not deleted twice, a member already out of etcd is not
// removed again, a document that no longer lists the node is not signed
// again. What a removal needs to know about a node that the document no
// longer says (its mesh address, its Headscale node, its certificates) is
// kept in fleet/authority/removals.json from before the first step.
//
// `hobby fleet recover` (F7) is not built. A removal that finds no majority
// stops after the mesh step and says so.

import { isDeepStrictEqual } from 'node:util'
import { HobbyError, type Paths } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import type { RouteResult } from '../route-table.js'
import { updateFleetDocument, withAuthorityIndex } from './authority.js'
import { isJsonObject, readFleetJson, readPeerRevocationList, revokePeerSerials, writeFileAtomic } from './ca-store.js'
import { parseCertificate } from './ca.js'
import { certificateFingerprint, type FleetDocument, type FleetMember, type VerifiedFleetDocument } from './document.js'
import { fleetLayout, peerUrl } from './etcd-config.js'
import { INDEX_PREFIX, type IndexAdmin, type IndexEntry, type IndexMember } from './index-client.js'
import { readInvites, retireInvite } from './invites.js'
import { leaveMeshDue, readRemovals, saveRecord, type RemovalKind, type RemovalRecord, type RemovalStep } from './removal-records.js'
import {
  addVoters,
  authorityOf,
  callNode,
  candidates,
  currentDocument,
  isVoter,
  memberFor,
  prepareAuthority,
  pushDocument,
  readVoterState,
  reason,
  resumeChange,
  retryMembership,
  rolloutPeerCrl,
  rootIndex,
  saveVoterState,
  takeOut,
  withVoterLock,
  type Authority,
  type VoterState,
} from './voters.js'

export { REMOVAL_STEPS, leaveMeshDue, readRemovals, type RemovalKind, type RemovalRecord, type RemovalStep } from './removal-records.js'

const ORDER: Record<RemovalKind, readonly RemovalStep[]> = {
  remove: ['mesh', 'member', 'index', 'document', 'crl', 'rebalance'],
  leave: ['replacement', 'member', 'index', 'document', 'crl', 'rebalance', 'mesh'],
}

export interface RemovalResult {
  node: { id: string; label: string }
  kind: RemovalKind
  // True when an earlier run had finished it already and nothing was done.
  already: boolean
  finished: boolean
  done: RemovalStep[]
  wasVoter: boolean
  // A non-voter promoted to keep the count.
  replacedBy: string | null
  // A data voter that stopped voting so the count stays odd.
  alsoDemoted: string[]
  voters: string[]
  // Its projects left in the index, `ownerGone` until forgotten.
  ownerGone: string[]
  notes: string[]
}

const NODES = `${INDEX_PREFIX}nodes/`
const NAMES = `${INDEX_PREFIX}names/`

// What the index holds for one node: every key under its prefix, and every
// name that points at it.
export interface NodeKeys {
  records: IndexEntry[]
  names: IndexEntry[]
  live: IndexEntry | null
  // Everything else under the prefix.
  other: IndexEntry[]
}

function nameTargets(entry: IndexEntry, nodeId: string): boolean {
  try {
    const value = JSON.parse(entry.value) as { node?: unknown } | null
    return typeof value === 'object' && value !== null && value.node === nodeId
  } catch {
    return false
  }
}

export function keysOf(entries: readonly IndexEntry[], nodeId: string): NodeKeys {
  const prefix = `${NODES}${nodeId}/`
  const keys: NodeKeys = { records: [], names: [], live: null, other: [] }
  for (const entry of entries) {
    if (entry.key.startsWith(NAMES)) {
      if (nameTargets(entry, nodeId)) keys.names.push(entry)
    } else if (entry.key === `${prefix}live`) keys.live = entry
    else if (entry.key.startsWith(`${prefix}projects/`)) keys.records.push(entry)
    else if (entry.key.startsWith(prefix)) keys.other.push(entry)
  }
  return keys
}

function recordName(entry: IndexEntry): string | null {
  try {
    const value = JSON.parse(entry.value) as { name?: unknown } | null
    return typeof value === 'object' && value !== null && typeof value.name === 'string' ? value.name : null
  } catch {
    return null
  }
}

// etcd takes 128 operations in a transaction by default; half that leaves
// room for the comparisons.
const TXN_KEYS = 48

// Deletes `entries`, each only if it has not changed since it was read.
// Returns the keys that had.
export async function deleteEntries(admin: IndexAdmin, entries: readonly IndexEntry[]): Promise<string[]> {
  const changed: string[] = []
  for (let at = 0; at < entries.length; at += TXN_KEYS) {
    const batch = entries.slice(at, at + TXN_KEYS)
    const [first, ...rest] = batch.map((e) => ({ key: e.key, modRevision: e.modRevision }))
    if (first === undefined) continue
    const { applied } = await admin.transact({ when: [first, ...rest], remove: batch.map((e) => e.key) })
    if (!applied) changed.push(...batch.map((e) => e.key))
  }
  return changed
}

// Deletes everything `pick` chooses of a node's keys, reading again while
// any of it changes under the delete.
async function deleteNodeKeys(admin: IndexAdmin, nodeId: string, pick: (keys: NodeKeys) => IndexEntry[]): Promise<NodeKeys> {
  let first: NodeKeys | null = null
  for (let attempt = 0; attempt < 5; attempt++) {
    const keys = keysOf((await admin.readPrefix(INDEX_PREFIX)).entries, nodeId)
    first ??= keys
    const doomed = pick(keys)
    if (doomed.length === 0) return first
    await deleteEntries(admin, doomed)
  }
  throw new HobbyError('conflict', `the index entries of ${nodeId} kept changing`, 'run it again')
}

function authorityIndex<T>(a: Authority, use: (admin: IndexAdmin) => Promise<T>): Promise<T> {
  return withAuthorityIndex(a.system, a.paths, a.meshIp, 'node-client', use)
}

function majorityStop(record: RemovalRecord, why: string): HobbyError {
  const off = record.done.includes('mesh') ? `${record.label} is off the mesh, and ` : ''
  return new HobbyError(
    'runtime_unavailable',
    `${off}I could not take it out of etcd, because the voters that are left do not hold a majority: ${why}`,
    `nothing that writes the index can run until they do. If the missing voters are not coming back, the way on is \`hobby fleet recover\`, which starts a new cluster without them (F7, not built yet), and then \`hobby fleet remove ${record.label}\` again`
  )
}

// etcd's own refusal of a membership change for want of a quorum
// (`ErrNotEnoughStartedMembers`, `ErrUnhealthy`), tested on etcd's words
// alone, never on text that holds a node's label.
const ETCD_WANTS_QUORUM = /not enough started members|unhealthy cluster/i

// Why the member step could not read or change etcd's members, decided from
// who answers and not from the words of the failure (the F6 review, S9):
// every voting member but the node being removed is asked for its status by
// itself. "No majority", and with it `hobby fleet recover`, is said only
// when fewer than a majority answer with a leader, or etcd itself refused
// the change for want of a quorum. This authority's own etcd being down is
// said as that. Anything else (a leader that drops its own removal until
// the others elect one ends in a timeout) is passed on as it is, and the
// sweep tries again.
async function memberFailure(a: Authority, record: RemovalRecord, document: FleetDocument, members: readonly IndexMember[] | null, raw: string, err: unknown): Promise<unknown> {
  const labelAt = (ip: string): string => document.members.find((m) => m.meshAddress === ip)?.label ?? ip
  const ips =
    members !== null
      ? members.filter((m) => !m.isLearner).map((m) => /^https:\/\/\[?([^\]]+?)\]?:\d+$/.exec(m.peerUrls[0] ?? '')?.[1] ?? '')
      : document.members.filter(isVoter).map((m) => m.meshAddress)
  const silent: string[] = []
  let own: string | null = null
  let answered = 0
  for (const ip of ips) {
    // Cut off already, by this removal's first step.
    if (ip === record.meshAddress && record.done.includes('mesh')) continue
    try {
      const status = await rootIndex(a, (admin) => admin.status(), ip)
      if (status.leader === '' || status.leader === '0') throw new Error('it has no leader')
      answered++
    } catch (why) {
      if (ip === a.meshIp) own = reason(why)
      else silent.push(`${labelAt(ip)} did not (${reason(why)})`)
    }
  }
  if (own !== null) {
    return new HobbyError(
      'runtime_unavailable',
      `${record.done.includes('mesh') ? `${record.label} is off the mesh, and ` : ''}I could not take it out of etcd, because this authority's own etcd does not answer: ${own}`,
      `nothing in the index was changed. \`journalctl -u hobby-etcd\` on this box says why it is down. Once it is up, run \`hobby fleet remove ${record.label}\` again, or leave it to the next minute's sweep`
    )
  }
  if (answered < Math.floor(ips.length / 2) + 1) {
    return majorityStop(record, `${answered} of the ${ips.length} voters ${answered === 1 ? 'answers' : 'answer'}${silent.length > 0 ? `: ${silent.join(', ')}` : ''}`)
  }
  if (ETCD_WANTS_QUORUM.test(raw)) return majorityStop(record, `etcd refused the change: ${raw}`)
  return err
}

// The expiry of a revoked client certificate, which the document keeps the
// fingerprint until. From the certificate the invite kept, or, for one the
// authority holds no copy of, the longest a leaf certificate lasts.
function expiryOf(paths: Paths, nodeId: string, fingerprint: string, now: Date): string {
  const pem = readInvites(paths).find((i) => i.claim?.nodeId === nodeId)?.claim?.certificates?.client
  try {
    if (pem !== undefined && certificateFingerprint(pem) === fingerprint) return parseCertificate(pem).notAfter.toISOString()
  } catch {
    // Fall through to the longest it could be.
  }
  return new Date(now.getTime() + 366 * 24 * 60 * 60 * 1000).toISOString()
}

interface Run {
  a: Authority
  record: RemovalRecord
  notes: string[]
  // The document after the document step, to push.
  document: VerifiedFleetDocument | null
}

const STEPS: Record<RemovalStep, (run: Run) => Promise<void>> = {
  // Off the mesh. For a `remove` this is first, because a compromised voter
  // that leads etcd could otherwise drop its own removal and keep
  // heartbeating: off the mesh it cannot, and the others elect a leader.
  async mesh({ a, record, notes }) {
    const nodes = await a.system.headscale.listNodes()
    record.headscaleNodes ??= nodes.filter((n) => n.ipAddresses.includes(record.meshAddress)).map((n) => n.id)
    saveRecord(a.paths, record)
    const document = (await currentDocument(a)).document
    // Headscale may give the address to the next box that joins. Never a
    // member's node: only the ones that were this node's when it began.
    const other = document.members.find((m) => m.meshAddress === record.meshAddress && m.id !== record.id)
    for (const node of nodes) {
      if (!record.headscaleNodes.includes(node.id) || !node.ipAddresses.includes(record.meshAddress)) continue
      if (other !== undefined) {
        notes.push(`Headscale's node ${node.id} at ${record.meshAddress} is ${other.label}'s now, so I left it`)
        continue
      }
      await a.system.headscale.deleteNode(node.id)
    }
  },

  // A planned change (F3): three voters become four, then three again.
  async replacement({ a, record, notes }) {
    const state = readVoterState(a.paths)
    const document = (await currentDocument(a)).document
    if (!document.members.some((m) => m.id === record.id && m.role === 'voter')) return
    const { ready } = await candidates(a, state, document)
    const replacement = ready[0]
    if (replacement === undefined) return
    try {
      await addVoters(a, state, [replacement])
      record.replacedBy = replacement.id
    } catch (err) {
      notes.push(`${replacement.label} was not promoted in its place: ${reason(err)}`)
    }
  },

  // Out of raft. Revoking its peer certificate alone would not do it (F3
  // "Who can vote"). With no one to take its place and an even count left,
  // the second voter goes out of etcd in the same breath (F3: "for as long
  // as one more `member remove` takes"), as `demoteVoter` does, and not
  // after the index, document and peer list steps: stopped at any of those,
  // the fleet would sit at two voters, where either box going down stops
  // every write.
  async member({ a, record, notes }) {
    const state = readVoterState(a.paths)
    // A promotion it was part of is not finished with it in it.
    if (state.change?.nodes.includes(record.id) === true) {
      state.change.nodes = state.change.nodes.filter((id) => id !== record.id)
      if (state.change.nodes.length === 0) delete state.change
    }
    state.held = state.held.filter((id) => id !== record.id)
    saveVoterState(a.paths, state)
    const document = (await currentDocument(a)).document
    let members: IndexMember[]
    try {
      members = await rootIndex(a, (admin) => admin.memberList())
    } catch (err) {
      const unread = new HobbyError('runtime_unavailable', `I could not read etcd's member list: ${reason(err)}`, '`journalctl -u hobby-etcd` on the voters says why. Nothing in the index was changed, and the next minute\'s sweep tries again')
      throw await memberFailure(a, record, document, null, reason(err), unread)
    }
    // etcd knows a member by its address, and Headscale may have handed the
    // address on since this removal began, days ago if it stopped for want
    // of a majority. A member another node of the document holds now is
    // not this one's, as in the mesh step.
    const holder = document.members.find((m) => m.meshAddress === record.meshAddress && m.id !== record.id)
    if (holder !== undefined) notes.push(`the etcd member at ${record.meshAddress} is ${holder.label}'s now, so I left it`)
    const member = holder === undefined ? memberFor(members, record.meshAddress) : undefined
    // What etcd and the document say now, not what the document said when
    // the removal began: a promotion finished since made it a voter.
    if ((member !== undefined && !member.isLearner) || document.members.some((m) => m.id === record.id && m.role === 'voter')) record.wasVoter = true
    // Decided before the first `member remove`, so nothing but that call
    // stands between the two.
    const extra = await secondVoterOut(a, record, state, document, members, member)
    const out = async (label: string, id: string): Promise<void> => {
      // etcd's own words, before `retryMembership` puts the label in front.
      let raw = ''
      try {
        await retryMembership(a.system, `removing ${label}`, () =>
          rootIndex(a, (admin) => admin.removeMember(id)).catch((err: unknown) => {
            raw = reason(err)
            throw err
          })
        )
      } catch (err) {
        throw await memberFailure(a, record, document, members, raw, err)
      }
    }
    if (member !== undefined) await out(record.label, member.id)
    const second = extra === null ? undefined : memberFor(members, extra.meshAddress)
    if (extra !== null && second !== undefined) await out(extra.label, second.id)
    if (record.kind === 'leave' && member !== undefined) {
      // Its etcd has been told it is out and stops by itself; this saves it
      // being restarted until the node's own last step. Best effort.
      const node: FleetMember = { id: record.id, label: record.label, meshAddress: record.meshAddress, role: 'voter', certFingerprints: record.fingerprints, joinedAt: record.startedAt }
      await callNode(a, node, '/v1/fleet/voter/stop').catch((err: unknown) => notes.push(`${record.label}'s etcd was not stopped by me: ${reason(err)}`))
    }
    if (extra !== null) {
      // The rest of its demotion: its etcd stopped and wiped, its peer
      // certificate revoked, the document. The list is not sent to the node
      // being removed, which the document still names as a voter.
      notes.push(...(await takeOut(a, readVoterState(a.paths), [extra], `keeping an odd number of voters after ${record.label}`, [record.id])).slice(1))
      notes.push(`${extra.label} stopped voting too, so the fleet keeps an odd number of voters`)
    }
  },

  // Its etcd user, then what it left in the index. The user first, so
  // nothing can write as it while the rest is looked at.
  async index({ a, record }) {
    // Its invite first: the join route is open, and a resumed claim would
    // make the user again and list the node again (invites.ts claimJoin).
    await retireInvite(a.paths, record.id)
    await rootIndex(a, (admin) => admin.removeNodeUser(record.id))
    await authorityIndex(a, async (admin) => {
      if (record.kind === 'leave') {
        // The node deleted its prefix itself (leave.ts). Whatever a create
        // in flight put back goes too: it asked to leave.
        await deleteNodeKeys(admin, record.id, (keys) => [...keys.records, ...keys.names, ...keys.other, ...(keys.live === null ? [] : [keys.live])])
        record.leftProjects = false
      } else {
        const left = await deleteNodeKeys(admin, record.id, (keys) => (keys.live === null ? [] : [keys.live]))
        record.leftProjects = left.records.length > 0 || left.names.length > 0 || left.other.length > 0
      }
    })
  },

  // A document without it. From here no fleet listener accepts it.
  async document(run) {
    const { a, record } = run
    const now = new Date()
    run.document = await updateFleetDocument(a.system, a.paths, a.meshIp, a.fleetId, (draft) => {
      let changed = false
      const member = draft.members.find((m) => m.id === record.id)
      if (member !== undefined) {
        draft.members = draft.members.filter((m) => m.id !== record.id)
        changed = true
      }
      for (const fingerprint of new Set([...record.fingerprints, ...(member?.certFingerprints ?? [])])) {
        if (draft.revoked.some((r) => r.fingerprint === fingerprint)) continue
        draft.revoked.push({ fingerprint, notAfter: expiryOf(a.paths, record.id, fingerprint, now) })
        changed = true
      }
      // Short, as F1 "Revocation and renewal" asks: an expired certificate
      // is refused by the handshake already.
      const live = draft.revoked.filter((r) => !(Date.parse(r.notAfter) < now.getTime()))
      if (live.length !== draft.revoked.length) {
        draft.revoked = live
        changed = true
      }
      // Its assertion key stops being trusted in the same step.
      if (draft.identity !== null && draft.identity.node === record.id) {
        draft.identity = null
        changed = true
      }
      if (record.leftProjects === true && !draft.removed.some((r) => r.id === record.id)) {
        draft.removed.push({ id: record.id, label: record.label, removedAt: now.toISOString() })
        changed = true
      }
      return changed
    })
    record.outAt ??= now.toISOString()
  },

  // So its peer certificate cannot join raft again (F3).
  async crl({ a, record, notes }) {
    const state = readVoterState(a.paths)
    const serials = (state.issued[record.id] ?? []).map((i) => i.serial)
    state.crlBehind = state.crlBehind.filter((id) => id !== record.id)
    if (serials.length === 0) {
      saveVoterState(a.paths, state)
      return
    }
    const listed = new Set(readPeerRevocationList(a.paths).entries.map((e) => e.serialNumber))
    if (!serials.every((s) => listed.has(s))) await revokePeerSerials(a.paths, serials)
    const document = (await currentDocument(a)).document
    const rollout = await rolloutPeerCrl(a, state, document.members.filter(isVoter))
    notes.push(...rollout.skipped.map((s) => `the revocation list waits for ${s}`))
    delete state.issued[record.id]
    saveVoterState(a.paths, state)
  },

  // Back to an odd count (F3), for whatever the member step left even: a
  // qualifying non-voter is promoted, else one more data voter stops
  // voting, 2 to 1 and 4 to 3. The document's count is the whole test:
  // whether the node was a voter when the removal began says nothing about
  // a promotion that finished since.
  async rebalance({ a, record, notes }) {
    const state = readVoterState(a.paths)
    const document = (await currentDocument(a)).document
    const voters = document.members.filter(isVoter)
    if (voters.length % 2 === 1) return
    const { ready } = await candidates(a, state, document)
    const replacement = ready[0]
    if (replacement !== undefined) {
      try {
        await addVoters(a, state, [replacement])
        record.replacedBy = replacement.id
        return
      } catch (err) {
        notes.push(`${replacement.label} was not promoted: ${reason(err)}`)
      }
    }
    const extra = [...((await currentDocument(a)).document.members.filter(isVoter))].reverse().find((v) => v.role === 'voter')
    if (extra === undefined) return
    notes.push(...(await takeOut(a, readVoterState(a.paths), [extra], `keeping an odd number of voters after ${record.label}`)).slice(1))
    if (record.alsoDemoted?.includes(extra.id) !== true) record.alsoDemoted = [...(record.alsoDemoted ?? []), extra.id]
    notes.push(`${extra.label} stopped voting too, so the fleet keeps an odd number of voters`)
  },
}

// Which data voter must stop voting with the node being taken out, or null:
// when taking it out leaves an even number of voting members and no
// non-voter can be promoted in its place. Kept in the record before either
// member is removed, so a run stopped between the two takes the same one.
async function secondVoterOut(a: Authority, record: RemovalRecord, state: VoterState, document: FleetDocument, members: readonly IndexMember[], own: IndexMember | undefined): Promise<FleetMember | null> {
  const others = document.members.filter((m) => m.id !== record.id)
  const before = record.alsoDemoted?.[0]
  if (before !== undefined) return others.find((m) => m.id === before) ?? null
  // It is out of etcd already, or never voted: the count is as it was.
  if (own === undefined || own.isLearner) return null
  const voting = members.filter((m) => !m.isLearner && m.id !== own.id)
  if (voting.length < 2 || voting.length % 2 === 1) return null
  // Asked of the fleet as it will be: the node going is no voter a
  // candidate needs a path to.
  const { ready } = await candidates(a, state, { ...document, members: others })
  if (ready.length > 0) return null
  const extra = [...others].reverse().find((m) => m.role !== 'authority' && voting.some((v) => v.peerUrls.includes(peerUrl(m.meshAddress))))
  if (extra === undefined) return null
  record.alsoDemoted = [extra.id]
  saveRecord(a.paths, record)
  return extra
}

// Runs every step of `record` not yet done, in its kind's order, stopping
// before `until` when given. Each finished step is kept as it goes.
async function runSteps(a: Authority, record: RemovalRecord, notes: string[], until?: RemovalStep): Promise<VerifiedFleetDocument | null> {
  const run: Run = { a, record, notes, document: null }
  delete record.waiting
  for (const step of ORDER[record.kind]) {
    if (step === until) break
    if (record.done.includes(step)) continue
    try {
      await STEPS[step](run)
    } catch (err) {
      record.waiting = `${step}: ${reason(err)}`
      saveRecord(a.paths, record)
      // A document already written is not kept from the nodes by a later
      // step failing.
      if (run.document !== null) await pushDocument(a, run.document).catch(() => [])
      throw err
    }
    record.done = [...record.done, step]
    saveRecord(a.paths, record)
  }
  if (until === undefined) {
    record.finishedAt = new Date().toISOString()
    saveRecord(a.paths, record)
  }
  // Every node that is left hears of it now; one that is down reads the
  // document from the index later.
  if (run.document !== null) await pushDocument(a, run.document)
  return run.document
}

async function resultOf(a: Authority, record: RemovalRecord, notes: string[], already = false): Promise<RemovalResult> {
  const document = (await currentDocument(a)).document
  let ownerGone: string[] = []
  if (document.removed.some((r) => r.id === record.id)) {
    try {
      ownerGone = (await authorityIndex(a, async (admin) => keysOf((await admin.readPrefix(INDEX_PREFIX)).entries, record.id))).records.flatMap((r) => recordName(r) ?? []).sort()
    } catch {
      // The index is out of reach: the list is in `hobby fleet status` later.
    }
  }
  return {
    node: { id: record.id, label: record.label },
    kind: record.kind,
    already,
    finished: record.finishedAt !== undefined,
    done: record.done,
    wasVoter: record.wasVoter,
    replacedBy: record.replacedBy ?? null,
    alsoDemoted: record.alsoDemoted ?? [],
    voters: document.members.filter(isVoter).map((m) => m.id),
    ownerGone,
    notes,
  }
}

function newRecord(member: FleetMember, kind: RemovalKind, dropIdentity: boolean): RemovalRecord {
  return {
    id: member.id,
    label: member.label,
    meshAddress: member.meshAddress,
    kind,
    wasVoter: member.role === 'voter',
    fingerprints: [...member.certFingerprints],
    headscaleNodes: null,
    dropIdentity,
    startedAt: new Date().toISOString(),
    done: [],
  }
}

const matches = (ref: string) => (x: { id: string; label: string }): boolean => x.id === ref || x.label === ref

// `hobby fleet remove <node>`, by label or id.
export async function removeNode(ctx: DaemonContext, ref: string): Promise<RemovalResult> {
  return withVoterLock(async () => {
    const a = authorityOf(ctx)
    const document = (await currentDocument(a)).document
    const member = document.members.find(matches(ref))
    if (member?.role === 'authority') {
      throw new HobbyError('conflict', 'the authority is not removed from its own fleet', 'a fleet is ended by every data node leaving and the authority box being switched off')
    }
    const removals = readRemovals(a.paths)
    let record = [...removals].reverse().find((r) => r.finishedAt === undefined && (member !== undefined ? r.id === member.id : matches(ref)(r)))
    if (record === undefined) {
      if (member === undefined) {
        const before = [...removals].reverse().find(matches(ref))
        if (before !== undefined) return resultOf(a, before, [`${before.label} was removed already, at ${before.finishedAt ?? ''}`], true)
        throw new HobbyError('not_found', `no member of the fleet is called ${ref}`, '`hobby fleet status` lists them')
      }
      record = newRecord(member, 'remove', false)
    } else if (record.kind === 'leave') {
      // A leave that never finished, and the operator now wants it gone:
      // the mesh first after all.
      record.kind = 'remove'
    }
    saveRecord(a.paths, record)
    const notes: string[] = []
    // The mesh step first, before anything that needs etcd to answer.
    if (!record.done.includes('mesh')) {
      try {
        await STEPS.mesh({ a, record, notes, document: null })
      } catch (err) {
        record.waiting = `mesh: ${reason(err)}`
        saveRecord(a.paths, record)
        throw err
      }
      record.done = [...record.done, 'mesh']
      saveRecord(a.paths, record)
    }
    await settleVoterChange(ctx, a, notes)
    await runSteps(a, record, notes)
    return resultOf(a, record, notes)
  })
}

// A promotion an earlier pass left half done is finished or undone before
// the member list is changed again. A failure here does not stop a removal:
// the node being removed may be the reason it cannot finish.
async function settleVoterChange(ctx: DaemonContext, a: Authority, notes: string[]): Promise<void> {
  try {
    await prepareAuthority(ctx)
    const resumed = await resumeChange(a, readVoterState(a.paths))
    if (resumed !== null) notes.push(resumed)
  } catch (err) {
    notes.push(`an earlier voter change is still unfinished: ${reason(err)}`)
  }
}

export interface LeaveAnswer {
  left: true
  node: string
  // The fleet document without the node, for it to keep as proof.
  document: string
  replacedBy: string | null
  alsoDemoted: string[]
  notes: string[]
}

// The member a leave is taken from, or why not: said the same to the
// request itself and to the question asked before it (leaveCheck).
function mayLeave(document: FleetDocument, nodeId: string, dropIdentity: boolean): FleetMember {
  const member = document.members.find((m) => m.id === nodeId)
  if (member === undefined || member.role === 'authority') throw new HobbyError('conflict', `${nodeId} is not a data node of this fleet`)
  if (document.identity !== null && document.identity.node === nodeId && !dropIdentity) {
    throw new HobbyError(
      'conflict',
      `${member.label} is the fleet's identity node: every person's sign-in is checked by it`,
      'run `hobby fleet leave --drop-identity` to leave anyway, which ends sign-in for the fleet until another box with an Organization joins'
    )
  }
  return member
}

// `POST /v1/fleet/leave/check`: whether `POST /v1/fleet/leave` from this
// node would be taken, by the authority's own document, changing nothing.
// A node asks before it releases its names (leave.ts), which it cannot
// take back if the authority then refuses.
export async function leaveCheck(ctx: DaemonContext, nodeId: string, body: unknown): Promise<RouteResult> {
  const dropIdentity = typeof body === 'object' && body !== null && (body as { dropIdentity?: unknown }).dropIdentity === true
  const a = authorityOf(ctx)
  mayLeave((await currentDocument(a)).document, nodeId, dropIdentity)
  return { status: 200, body: { ok: true, node: nodeId } }
}

let afterLeave: ((ctx: DaemonContext) => void) | null = null

// How the mesh step of a leave is started once its answer is on its way.
// A test replaces it to run the step when it chooses.
export function setAfterLeave(hook: ((ctx: DaemonContext) => void) | null): void {
  afterLeave = hook
}

// Once the grace after the answer is over (leaveMeshDue). The minute sweep
// is behind this, for a daemon that stopped in between.
function scheduleFinish(ctx: DaemonContext, a: Authority): void {
  if (afterLeave !== null) return afterLeave(ctx)
  const timer = setTimeout(() => {
    void finishRemovals(ctx).catch((err: unknown) => console.error(`fleet: finishing a leave failed, and the next sweep tries again: ${reason(err)}`))
  }, a.system.timing.leaveGraceMs + Math.max(a.system.timing.pollMs, 250))
  timer.unref()
}

// `POST /v1/fleet/leave` on the authority's fleet listener, from the node
// that is leaving, by its client certificate.
//
// Once the document step has taken the node out, the answer is always that
// it is out, with the document as proof: a later step that fails (the peer
// list, the voters) is the sweep's to finish and is said in a note, and a
// request that got past the certificate check before the document changed
// (it queued on the voter lock behind the first) is answered the same
// again. Telling a node whose certificate is revoked that it is "still a
// member" would leave it nothing to do but `--force`.
export async function leaveMember(ctx: DaemonContext, nodeId: string, body: unknown): Promise<RouteResult> {
  const dropIdentity = typeof body === 'object' && body !== null && (body as { dropIdentity?: unknown }).dropIdentity === true
  return withVoterLock(async () => {
    const a = authorityOf(ctx)
    const answer = async (record: RemovalRecord, notes: string[]): Promise<RouteResult> => {
      if (record.kind === 'leave' && record.finishedAt === undefined) {
        // From here the node is sent its answer, and its Headscale node is
        // left alone for the grace after it.
        record.answeredAt = new Date().toISOString()
        saveRecord(a.paths, record)
        scheduleFinish(ctx, a)
      }
      const out: LeaveAnswer = { left: true, node: nodeId, document: (await currentDocument(a)).jwt, replacedBy: record.replacedBy ?? null, alsoDemoted: record.alsoDemoted ?? [], notes }
      return { status: 200, body: out }
    }
    const document = (await currentDocument(a)).document
    const member = document.members.find((m) => m.id === nodeId)
    if (member === undefined) {
      const before = [...readRemovals(a.paths)].reverse().find((r) => r.id === nodeId && r.done.includes('document'))
      if (before !== undefined) return answer(before, ['the authority had taken this box out already'])
    }
    const leaving = mayLeave(document, nodeId, dropIdentity)
    let record = [...readRemovals(a.paths)].reverse().find((r) => r.finishedAt === undefined && r.id === nodeId)
    if (record === undefined) {
      record = newRecord(leaving, 'leave', dropIdentity)
      // Which Headscale nodes are its own, asked now and not when the mesh
      // step runs a grace later: Headscale may hand the address to the next
      // box that joins in between, and that one is not this leave's to
      // delete (item 67 says "when the removal began"). Headscale not
      // answering does not stop a leave: the mesh step asks again.
      try {
        record.headscaleNodes = (await a.system.headscale.listNodes()).filter((n) => n.ipAddresses.includes(record?.meshAddress ?? '')).map((n) => n.id)
      } catch {
        record.headscaleNodes = null
      }
    }
    saveRecord(a.paths, record)
    const notes: string[] = []
    try {
      if (record.kind === 'leave') {
        await settleVoterChange(ctx, a, notes)
        await runSteps(a, record, notes, 'mesh')
      } else {
        // The operator began a `remove` of this node, and it is still here.
        await runSteps(a, record, notes)
      }
    } catch (err) {
      if (!record.done.includes('document')) throw err
      notes.push(`the authority has taken this box out and still has to finish: ${record.waiting ?? reason(err)}. It tries again every minute, and \`hobby fleet status\` on it says how far it is`)
    }
    return answer(record, notes)
  })
}

// Every removal an earlier run left unfinished, carried on from its next
// step. What each did, or why it is still waiting. A leave's Headscale step
// waits for its grace (leaveMeshDue): everything before it is done now, and
// nothing is said of the wait.
export async function finishRemovals(ctx: DaemonContext, now: Date = new Date()): Promise<string[]> {
  let a: Authority
  try {
    a = authorityOf(ctx)
  } catch {
    return []
  }
  if (readRemovals(a.paths).every((r) => r.finishedAt !== undefined)) return []
  return withVoterLock(async () => {
    const said: string[] = []
    for (const record of readRemovals(a.paths).filter((r) => r.finishedAt === undefined)) {
      const before = record.waiting
      const what = `${record.kind === 'leave' ? 'the leave of' : 'removing'} ${record.label}`
      try {
        await runSteps(a, record, [], leaveMeshDue(record, a.system.timing.leaveGraceMs, now) ? undefined : 'mesh')
        if (record.finishedAt !== undefined) said.push(`finished ${what}`)
      } catch (err) {
        // Said once, not every minute.
        if (record.waiting !== before) said.push(`${what} is not finished: ${reason(err)}`)
      }
    }
    return said
  })
}

// --- forgetting a removed node's projects -----------------------------------------

export interface ForgetPlan {
  node: { id: string; label: string }
  // Its project records, by name, and the names that point at it.
  projects: string[]
  names: string[]
  keys: number
  // The fleet document still lists it as removed, which forgetting ends
  // even when the index holds nothing of it any more.
  listed: boolean
}

export interface ForgetResult extends ForgetPlan {
  applied: boolean
}

const NODE_ID = /^node-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function forgettable(document: FleetDocument, ref: string): { id: string; label: string } {
  const member = document.members.find(matches(ref))
  if (member !== undefined) {
    throw new HobbyError(
      'conflict',
      `${member.label} is a member of the fleet, and its projects are its own to keep`,
      `\`hobby fleet remove ${member.label}\` takes it out first, if it is gone for good`
    )
  }
  const removed = document.removed.filter(matches(ref))
  if (removed.length > 1) throw new HobbyError('usage', `more than one removed node is called ${ref}`, `give its id: ${removed.map((r) => r.id).join(', ')}`)
  if (removed[0] !== undefined) return { id: removed[0].id, label: removed[0].label }
  // A prefix that is nobody's (a node removed with nothing listed, or keys
  // someone made up), by its id only.
  if (NODE_ID.test(ref)) return { id: ref, label: ref }
  throw new HobbyError('not_found', `no removed node of this fleet is called ${ref}`, '`hobby fleet status` lists the removed nodes whose projects are still in the index')
}

function planOf(node: { id: string; label: string }, keys: NodeKeys, listed: boolean): ForgetPlan {
  return {
    node,
    listed,
    projects: keys.records.flatMap((r) => recordName(r) ?? []).sort(),
    names: keys.names.map((n) => n.key.slice(NAMES.length)).sort(),
    keys: keys.records.length + keys.names.length + keys.other.length + (keys.live === null ? 0 : 1),
  }
}

// `hobby fleet forget-projects <node>`. Without `confirmed` it changes
// nothing and answers with what it would delete; with the plan the operator
// saw, it deletes that, only if the index still says the same.
export async function forgetProjects(ctx: DaemonContext, ref: string, confirmed?: unknown): Promise<ForgetResult> {
  return withVoterLock(async () => {
    const a = authorityOf(ctx)
    const held = (await currentDocument(a)).document
    const node = forgettable(held, ref)
    return authorityIndex(a, async (admin) => {
      const keys = keysOf((await admin.readPrefix(INDEX_PREFIX)).entries, node.id)
      const plan = planOf(node, keys, held.removed.some((r) => r.id === node.id))
      if (confirmed === undefined) return { ...plan, applied: false }
      const seen = confirmed as Partial<ForgetPlan> | null
      if (!isDeepStrictEqual({ projects: seen?.projects, names: seen?.names, keys: seen?.keys, id: seen?.node?.id }, { projects: plan.projects, names: plan.names, keys: plan.keys, id: plan.node.id })) {
        throw new HobbyError('conflict', 'the index changed since you looked, so I deleted nothing', 'run `hobby fleet forget-projects` again and read the new list')
      }
      await deleteNodeKeys(admin, node.id, (k) => [...k.records, ...k.names, ...k.other, ...(k.live === null ? [] : [k.live])])
      const document = await updateFleetDocument(a.system, a.paths, a.meshIp, a.fleetId, (draft) => {
        if (!draft.removed.some((r) => r.id === node.id)) return false
        draft.removed = draft.removed.filter((r) => r.id !== node.id)
        return true
      })
      await pushDocument(a, document)
      return { ...plan, applied: true }
    })
  })
}

// For `hobby fleet status` on the authority.
export function removalStatus(paths: Paths): Array<{ node: string; label: string; kind: RemovalKind; done: RemovalStep[]; waiting: string | null; startedAt: string }> {
  return readRemovals(paths)
    .filter((r) => r.finishedAt === undefined)
    .map((r) => ({ node: r.id, label: r.label, kind: r.kind, done: r.done, waiting: r.waiting ?? null, startedAt: r.startedAt }))
}
