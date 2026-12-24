// What the index says, worked out from one read of it
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F4). Nothing
// here talks to etcd or the store: every rule about who owns a name, what
// reconcile would do and what a names repair would change is a function of
// one snapshot, so each is tested without either.
//
// Any data node can write any `names/` key, and a compromised voter can
// write anything (Security), so every value is parsed as untrusted text. A
// project record that does not parse is ignored, a name that does not parse
// is a conflict, and records of nodes that are not members in the fleet
// document are never read as anyone's claim. The one exception is F6's: a
// node the signed document lists as removed left its records and names
// behind on purpose, and they are read apart (`gone`), only ever to say
// `ownerGone` and never to own, win or block anything a member has. There
// too a name alone decides nothing: it is `ownerGone` only with the removed
// node's own ready record behind it, and that record holds the name with
// or without the name key.

import type { Project, RememberedOwner } from '@hobby.sh/core'
import type { FleetDocument, FleetMember, RemovedNode } from './document.js'
import { INDEX_PREFIX, type IndexEntry } from './index-client.js'

const NODES = `${INDEX_PREFIX}nodes/`
const NAMES = `${INDEX_PREFIX}names/`

export const nameKey = (name: string): string => `${NAMES}${name}`
export const recordKey = (node: string, projectId: string): string => `${NODES}${node}/projects/${projectId}`
export const liveKey = (node: string): string => `${NODES}${node}/live`

export type RecordState = 'creating' | 'ready'

export function nameValue(projectId: string, node: string): string {
  return JSON.stringify({ projectId, node })
}

export function recordValue(name: string, state: RecordState, createdAt: string): string {
  // `term` is ADR 0023's, for a project that moves. Projects do not move in
  // this design, so it is always 1.
  return JSON.stringify({ name, term: 1, state, createdAt })
}

export interface NameEntry {
  name: string
  // null when the value is not one this build understands.
  target: { projectId: string; node: string } | null
  modRevision: string
}

export interface ProjectRecord {
  node: string
  projectId: string
  name: string
  state: RecordState
  createRevision: bigint
  modRevision: string
}

export interface LiveNode {
  version: string
  protocols: number[]
  meshAddress: string
}

// The authority's signed answer to every ownership question at the moment of
// its last `hobby fleet names repair` (settlement.ts).
export interface Settlement {
  at: number
  // Which node owns each project, by project id.
  owners: Record<string, string>
  // `<node>/<projectId>` of every record that lost its name.
  passedOver: string[]
}

export interface IndexView {
  members: Map<string, FleetMember>
  // Nodes the document lists as removed with their projects still here (F6).
  removed: Map<string, RemovedNode>
  names: Map<string, NameEntry>
  // Members' records only.
  records: ProjectRecord[]
  // Removed nodes' records.
  gone: ProjectRecord[]
  live: Map<string, LiveNode>
  settlement: Settlement | null
}

function parseObject(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

// Any member writes these keys, and names and ids read from them reach a
// person's terminal (`hobby fleet status`, `hobby ls --fleet`, refusals). No
// project the daemon makes has a control character in its name or id, so
// text that has one is not read at all: an escape sequence in a key is
// never printed (the review of 2026-12-24, M9).
function printable(text: string): boolean {
  return !/[\u0000-\u001f\u007f-\u009f]/.test(text)
}

export function buildView(entries: readonly IndexEntry[], document: FleetDocument, settlement: Settlement | null): IndexView {
  const view: IndexView = {
    members: new Map(document.members.map((m) => [m.id, m])),
    removed: new Map(document.removed.map((r) => [r.id, r])),
    names: new Map(),
    records: [],
    gone: [],
    live: new Map(),
    settlement,
  }
  for (const entry of entries) {
    if (entry.key.startsWith(NAMES)) {
      const name = entry.key.slice(NAMES.length)
      if (!printable(name)) continue
      const value = parseObject(entry.value)
      const target =
        value !== null && typeof value['projectId'] === 'string' && typeof value['node'] === 'string' && printable(value['projectId']) && printable(value['node'])
          ? { projectId: value['projectId'], node: value['node'] }
          : null
      view.names.set(name, { name, target, modRevision: entry.modRevision })
      continue
    }
    if (!entry.key.startsWith(NODES)) continue
    const [node, kind, projectId, ...rest] = entry.key.slice(NODES.length).split('/')
    if (node === undefined || rest.length > 0) continue
    const left = view.removed.has(node)
    if (!view.members.has(node) && !left) continue
    const value = parseObject(entry.value)
    if (value === null) continue
    if (kind === 'live' && projectId === undefined) {
      // A removed node is not live, whatever its last lease still holds.
      if (left) continue
      const protocols = value['protocols']
      view.live.set(node, {
        version: typeof value['version'] === 'string' ? value['version'] : 'unknown',
        protocols: Array.isArray(protocols) ? protocols.filter((p): p is number => typeof p === 'number') : [],
        meshAddress: typeof value['meshAddress'] === 'string' ? value['meshAddress'] : '',
      })
    } else if (kind === 'projects' && projectId !== undefined && printable(projectId) && typeof value['name'] === 'string' && printable(value['name']) && (value['state'] === 'ready' || value['state'] === 'creating')) {
      ;(left ? view.gone : view.records).push({
        node,
        projectId,
        name: value['name'],
        state: value['state'],
        createRevision: BigInt(entry.createRevision),
        modRevision: entry.modRevision,
      })
    }
  }
  return view
}

// The removed node's ready record that holds `name`, if one does (F6). With
// `target`, only the record a name key points at.
export function goneRecord(view: IndexView, name: string, target?: { node: string; projectId: string }): ProjectRecord | undefined {
  return view.gone.find((r) => r.state === 'ready' && r.name === name && (target === undefined || (r.node === target.node && r.projectId === target.projectId)))
}

export function labelOf(view: IndexView, node: string): string {
  return view.members.get(node)?.label ?? view.removed.get(node)?.label ?? node
}

const passKey = (r: { node: string; projectId: string }): string => `${r.node}/${r.projectId}`

export function isPassedOver(view: IndexView, record: { node: string; projectId: string }): boolean {
  return view.settlement?.passedOver.includes(passKey(record)) ?? false
}

export type Memory = ReadonlyMap<string, RememberedOwner>

export function memoryOf(owners: readonly RememberedOwner[]): Memory {
  return new Map(owners.map((o) => [o.projectId, o]))
}

export type Ownership =
  | { kind: 'none' }
  | { kind: 'creating'; node: string; projectId: string }
  | { kind: 'owned'; node: string; projectId: string }
  // F6 `ownerGone`: the name is a removed node's, whose box has the data.
  | { kind: 'gone'; node: string; projectId: string }
  | { kind: 'conflict'; reason: string; nodes: string[] }

// F4 "Finding a project's owner". A name alone never decides: the owner is
// confirmed only when its own record agrees, nobody else claims the project
// or the name, and it is not a different node from the one remembered.
export function ownerOf(view: IndexView, name: string, memory: Memory): Ownership {
  const entry = view.names.get(name)
  const claims = view.records.filter((r) => r.state === 'ready' && r.name === name)
  const say = (nodes: readonly string[]): string => [...new Set(nodes)].map((n) => labelOf(view, n)).join(' and ')
  const conflict = (reason: string, nodes: readonly string[]): Ownership => ({ kind: 'conflict', reason, nodes: [...new Set(nodes)] })
  if (entry === undefined) {
    if (claims.length === 0) {
      // A removed node's record whose name key is missing is still its
      // project, on its disk. Nothing puts the key back: its node is gone.
      const left = goneRecord(view, name)
      return left === undefined ? { kind: 'none' } : { kind: 'gone', node: left.node, projectId: left.projectId }
    }
    const nodes = claims.map((r) => r.node)
    return conflict(`${say(nodes)} has the project, and its name is missing from the index`, nodes)
  }
  if (entry.target === null) return conflict('its name in the index cannot be read', claims.map((r) => r.node))
  const { node, projectId } = entry.target
  if (!view.members.has(node)) {
    if (view.removed.has(node)) {
      // A member that has the project too is a dispute, which a repair
      // gives to the member (planRepair). With none, the owner is gone, if
      // the removed node's own record says so. A name with no such record
      // behind it is one any member could have written (every node's etcd
      // role writes every name), and is a conflict that a repair clears.
      if (claims.length === 0) {
        if (goneRecord(view, name, entry.target) !== undefined) return { kind: 'gone', node, projectId }
        return conflict(`its name points at ${labelOf(view, node)}, which was removed from the fleet and left no record of it`, [])
      }
      return conflict(`its name points at ${labelOf(view, node)}, which was removed from the fleet, and ${say(claims.map((r) => r.node))} has the project`, claims.map((r) => r.node))
    }
    return conflict(`its name points at ${node}, which is not in the fleet`, claims.map((r) => r.node))
  }
  const record = view.records.find((r) => r.node === node && r.projectId === projectId)
  if (record === undefined) return conflict(`its name points at ${labelOf(view, node)}, which has no record of it`, [node, ...claims.map((r) => r.node)])
  if (record.name !== name) return conflict(`its name points at a project ${labelOf(view, node)} calls ${record.name}`, [node])
  const others = view.records.filter((r) => r !== record && !isPassedOver(view, r) && ((r.node !== node && r.projectId === projectId) || (r.state === 'ready' && r.name === name)))
  if (others.length > 0) return conflict(`${say([node, ...others.map((r) => r.node)])} ${others.some((r) => r.node !== node) ? 'both claim it' : 'claims it twice'}`, [node, ...others.map((r) => r.node)])
  if (record.state === 'creating') return { kind: 'creating', node, projectId }
  const before = memory.get(projectId)
  if (before !== undefined && before.nodeId !== node && view.members.has(before.nodeId) && !settles(view, projectId, node, before)) {
    return conflict(`the index says ${labelOf(view, node)}, and this box last confirmed it on ${labelOf(view, before.nodeId)}`, [before.nodeId, node])
  }
  return { kind: 'owned', node, projectId }
}

function settles(view: IndexView, projectId: string, node: string, before: RememberedOwner | undefined): boolean {
  return view.settlement !== null && view.settlement.owners[projectId] === node && view.settlement.at > (before?.settledAt ?? 0)
}

function allNames(view: IndexView): string[] {
  return [...new Set([...view.names.keys(), ...[...view.records, ...view.gone].filter((r) => r.state === 'ready').map((r) => r.name)])].sort()
}

// The rows of fleet_owners this view changes: every owner it confirms that
// is not remembered yet, or that a repair settled since.
export function newlyConfirmed(view: IndexView, memory: Memory): RememberedOwner[] {
  const out: RememberedOwner[] = []
  for (const name of allNames(view)) {
    const owner = ownerOf(view, name, memory)
    if (owner.kind !== 'owned') continue
    const before = memory.get(owner.projectId)
    const settledAt = settles(view, owner.projectId, owner.node, before) ? (view.settlement as Settlement).at : (before?.settledAt ?? 0)
    if (before === undefined || before.nodeId !== owner.node || before.settledAt !== settledAt) out.push({ projectId: owner.projectId, nodeId: owner.node, settledAt })
  }
  return out
}

export interface NameConflict {
  name: string
  reason: string
  nodes: string[]
}

export function conflictsIn(view: IndexView, memory: Memory): NameConflict[] {
  return allNames(view).flatMap((name) => {
    const owner = ownerOf(view, name, memory)
    return owner.kind === 'conflict' ? [{ name, reason: owner.reason, nodes: owner.nodes }] : []
  })
}

export interface FleetProject {
  id: string
  name: string
  node: string
}

export function ownedProjects(view: IndexView, memory: Memory): FleetProject[] {
  return allNames(view).flatMap((name) => {
    const owner = ownerOf(view, name, memory)
    return owner.kind === 'owned' ? [{ id: owner.projectId, name, node: owner.node }] : []
  })
}

// F6: the projects of removed nodes, which `hobby fleet status` and `hobby
// projects` mark `ownerGone`. Their records and names stay until `hobby
// fleet forget-projects`, because the data is on that box's disk.
export function goneProjects(view: IndexView, memory: Memory): FleetProject[] {
  return allNames(view).flatMap((name) => {
    const owner = ownerOf(view, name, memory)
    return owner.kind === 'gone' ? [{ id: owner.projectId, name, node: owner.node }] : []
  })
}

// Whether a change to one of this node's own projects waits for a repair.
// Only while its ready record is really disputed. A project that lost its
// name (passed over by a repair, or never registered because another node
// has the name) is nobody else's, so it can be changed and deleted: that is
// its way out. A missing name is reconcile's to put back, not a dispute,
// unless another node has a ready record for it too.
export function blocksOwnChanges(view: IndexView, memory: Memory, self: string, project: { id: string; name: string }): NameConflict | null {
  const record = view.records.find((r) => r.node === self && r.projectId === project.id && r.state === 'ready')
  if (record === undefined || isPassedOver(view, record)) return null
  const rival = view.records.some((r) => r !== record && r.state === 'ready' && r.name === project.name && !isPassedOver(view, r))
  if (!view.names.has(project.name) && !rival) return null
  const owner = ownerOf(view, project.name, memory)
  return owner.kind === 'conflict' ? { name: project.name, reason: owner.reason, nodes: owner.nodes } : null
}

export interface ReconcilePlan {
  // Local projects with no record.
  register: Project[]
  // Ready records whose name is missing.
  recreate: ProjectRecord[]
  // Ready records with no local project.
  candidates: ProjectRecord[]
  // True when the candidates are too many to remove unasked.
  held: boolean
  // Local projects whose name another node keeps after a repair.
  nameless: Array<{ name: string; node: string }>
}

// F4 "Reconcile", for one node.
export function planReconcile(view: IndexView, self: string, locals: readonly Project[]): ReconcilePlan {
  const own = view.records.filter((r) => r.node === self)
  const ready = own.filter((r) => r.state === 'ready')
  const localIds = new Set(locals.map((p) => p.id))
  const candidates = ready.filter((r) => !localIds.has(r.projectId))
  const recreate: ProjectRecord[] = []
  const nameless: ReconcilePlan['nameless'] = []
  for (const record of ready) {
    if (!localIds.has(record.projectId)) continue
    const entry = view.names.get(record.name)
    const rival = view.records.find((r) => r.state === 'ready' && r.name === record.name && r !== record && !isPassedOver(view, r))
    if (isPassedOver(view, record) && (rival !== undefined || (entry !== undefined && entry.target?.projectId !== record.projectId))) {
      nameless.push({ name: record.name, node: rival?.node ?? entry?.target?.node ?? '' })
    } else if (entry === undefined) {
      recreate.push(record)
    }
  }
  return {
    register: locals.filter((p) => !own.some((r) => r.projectId === p.id)),
    recreate,
    candidates,
    held: candidates.length > 1 && (locals.length === 0 || candidates.length * 2 > ready.length),
    nameless,
  }
}

export interface NameChange {
  name: string
  // The node and project the name points at now, null when it is missing or
  // cannot be read.
  from: { projectId: string; node: string } | null
  // Null removes the name: no member has a ready record for it.
  to: { projectId: string; node: string } | null
  // The name key's revision when this was planned, null when it was absent.
  modRevision: string | null
  // The winner is not where this authority last confirmed the project.
  lastSeenOn: string | null
}

export interface RepairPlan {
  changes: NameChange[]
  owners: Record<string, string>
  passedOver: string[]
}

// F4 "Repairing names": for each name, the ready record with the lowest etcd
// create revision wins. A record an earlier repair passed over does not come
// back to win while another node has a record for the name, and a project id
// held by two nodes is settled first, by the same rule.
export function planRepair(view: IndexView, memory: Memory): RepairPlan {
  const oldestFirst = (a: ProjectRecord, b: ProjectRecord): number =>
    Number(isPassedOver(view, a)) - Number(isPassedOver(view, b)) || (a.createRevision < b.createRevision ? -1 : a.createRevision > b.createRevision ? 1 : 0)
  const passedOver = new Set<string>()
  const byProject = new Map<string, ProjectRecord>()
  const ready = view.records.filter((r) => r.state === 'ready').sort(oldestFirst)
  for (const record of ready) {
    if (byProject.has(record.projectId)) passedOver.add(passKey(record))
    else byProject.set(record.projectId, record)
  }
  const winners = new Map<string, ProjectRecord>()
  for (const record of byProject.values()) {
    if (winners.has(record.name)) passedOver.add(passKey(record))
    else winners.set(record.name, record)
  }
  const changes: NameChange[] = []
  for (const name of [...new Set([...view.names.keys(), ...winners.keys()])].sort()) {
    const entry = view.names.get(name)
    const winner = winners.get(name)
    const from = entry?.target ?? null
    if (winner === undefined) {
      // A removed node's name stays while its record is behind it (F6):
      // only `hobby fleet forget-projects` frees it.
      if (from !== null && view.removed.has(from.node) && goneRecord(view, name, from) !== undefined) continue
      // A reservation in flight: its lease settles it.
      const reserved = from !== null && view.records.some((r) => r.state === 'creating' && r.node === from.node && r.projectId === from.projectId)
      if (!reserved) changes.push({ name, from, to: null, modRevision: entry?.modRevision ?? null, lastSeenOn: null })
      continue
    }
    const before = memory.get(winner.projectId)
    const lastSeenOn = before !== undefined && before.nodeId !== winner.node && view.members.has(before.nodeId) ? before.nodeId : null
    if (from === null || from.node !== winner.node || from.projectId !== winner.projectId) {
      changes.push({ name, from, to: { projectId: winner.projectId, node: winner.node }, modRevision: entry?.modRevision ?? null, lastSeenOn })
    }
  }
  return {
    changes,
    owners: Object.fromEntries([...winners.values()].map((r) => [r.projectId, r.node])),
    passedOver: [...passedOver].sort(),
  }
}
