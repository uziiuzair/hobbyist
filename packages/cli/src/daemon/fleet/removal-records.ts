// The record of each removal and leave, fleet/authority/removals.json
// (removal.ts runs them). Apart from removal.ts so that the mesh sweep
// (invites.ts), which removal.ts itself reads invites from, can ask whether
// a node on the mesh is one a leave still needs there.

import type { Paths } from '@hobby.sh/core'
import { isJsonObject, readFleetJson, writeFileAtomic } from './ca-store.js'
import { fleetLayout } from './etcd-config.js'

export type RemovalKind = 'leave' | 'remove'

// In the order `remove` takes them. A leave takes `replacement` first and
// `mesh` last.
export const REMOVAL_STEPS = ['mesh', 'replacement', 'member', 'index', 'document', 'crl', 'rebalance'] as const
export type RemovalStep = (typeof REMOVAL_STEPS)[number]

export interface RemovalRecord {
  id: string
  label: string
  meshAddress: string
  kind: RemovalKind
  wasVoter: boolean
  // Its client certificates' fingerprints, as the document listed them.
  fingerprints: string[]
  // Headscale's ids for the nodes at its address when the removal began.
  // Null until Headscale has been asked.
  headscaleNodes: string[] | null
  dropIdentity: boolean
  // Set at the index step of a `remove`: it left records or names behind,
  // so the document lists it as removed and its projects are `ownerGone`.
  leftProjects?: boolean
  replacedBy?: string
  alsoDemoted?: string[]
  startedAt: string
  done: RemovalStep[]
  finishedAt?: string
  // Why the last run stopped short.
  waiting?: string
  // A leave: when the document step took the node out, and when the node
  // was last sent the answer. Its Headscale node is left alone until a
  // while after the answer (leaveMeshDue).
  outAt?: string
  answeredAt?: string
}

interface RemovalFile {
  version: 1
  removals: RemovalRecord[]
}

const FINISHED_KEPT = 50

export function readRemovals(paths: Paths): RemovalRecord[] {
  const file = readFleetJson<RemovalFile>(fleetLayout(paths.fleetDir).removals, isJsonObject)
  return Array.isArray(file?.removals) ? file.removals : []
}

function saveRemovals(paths: Paths, removals: RemovalRecord[]): void {
  const open = removals.filter((r) => r.finishedAt === undefined)
  const finished = removals.filter((r) => r.finishedAt !== undefined).slice(-FINISHED_KEPT)
  const file: RemovalFile = { version: 1, removals: [...finished, ...open] }
  writeFileAtomic(fleetLayout(paths.fleetDir).removals, `${JSON.stringify(file, null, 2)}\n`, 0o600)
}

export function saveRecord(paths: Paths, record: RemovalRecord): void {
  const all = readRemovals(paths).filter((r) => !(r.id === record.id && r.startedAt === record.startedAt))
  saveRemovals(paths, [...all, record])
}

// How long a leave that was never answered keeps its node on the mesh: the
// node's own wait for the answer is five minutes, and its operator runs
// `hobby fleet leave` again after that.
export const LEAVE_UNANSWERED_MS = 15 * 60_000

// Whether a removal's Headscale step may run now. Always for a `remove`,
// where it is first. For a leave, only `graceMs` after the node was sent
// the answer: deleting it sooner cuts the connection the answer travels on
// and the node's own logout, and a minute sweep that queued behind the
// leave, or the mesh sweep, would otherwise do exactly that. A leave that
// was never answered is not kept on the mesh for ever.
export function leaveMeshDue(record: RemovalRecord, graceMs: number, now: Date = new Date()): boolean {
  if (record.kind !== 'leave') return true
  if (record.answeredAt !== undefined) return now.getTime() >= Date.parse(record.answeredAt) + graceMs
  return now.getTime() >= Date.parse(record.outAt ?? record.startedAt) + LEAVE_UNANSWERED_MS
}
