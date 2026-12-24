// `hobby fleet status` (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// Surface: `GET /v1/fleet`), as far as F3 gives it something to say: the
// members and their roles from the fleet document, etcd's own member list
// (voters and learners), each voter's health as this box sees it, why each
// non-voter is not a voter, the two-voter windows measured, and this box's
// certificates against the 60- and 14-day marks of F1 "Renewal".
//
// On the authority it reads etcd as root; on a data node as itself, through
// every voter the document lists, with the shared server name. F6 adds the
// projects of removed nodes (`ownerGone`), a removal the authority has not
// finished, a leave under way on this box, and "removed from fleet" on a
// box the fleet no longer knows.

import { existsSync, readFileSync } from 'node:fs'
import type { Paths } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import { authorityIndexConnection, certPaths, readAuthorityRecord, isFinished } from './authority.js'
import { FleetStateFault, caFiles, isJsonObject, readFleetJson, readPeerRevocationList } from './ca-store.js'
import { parseCertificate } from './ca.js'
import { readLocalFleetDocument, type FleetDocument } from './document.js'
import { fleetLayout } from './etcd-config.js'
import type { IndexConnection, IndexMember } from './index-client.js'
import { readRecreated, type RecreatedName } from './index-loop.js'
import { alarmText } from './index-space.js'
import { fleetSelf, listingOf, nodeIndexConnection, readIndex, voterIps, withIndex, type FleetListing } from './index-node.js'
import { planReconcile } from './index-view.js'
import { isJoined, readJoinRecord, stampState, type StampState } from './join.js'
import { readLeaveRecord, removedFromFleet } from './leave.js'
import { removalStatus } from './removal.js'
import { defaultFleetSystem, type FleetSystem } from './system.js'
import { readVoterState } from './voters.js'

const DAY_MS = 24 * 60 * 60 * 1000

export interface MemberStatus {
  id: string
  label: string
  meshAddress: string
  role: string
  // What etcd says the member is: a voter, a learner, or no member.
  etcd: 'voter' | 'learner' | 'none' | 'unknown'
  // A status request to its etcd, for a voter.
  health: { ok: boolean; ms: number; error: string | null } | null
  // Why a non-voter is not a voter, from the authority's last pass.
  why: string | null
  // Its `live` key is in the index. Null when the index could not be read.
  live: boolean | null
}

export interface CertificateStatus {
  file: string
  notAfter: string
  // `warning` from 60 days before expiry, `error` from 14 (F1 "Renewal").
  level: 'ok' | 'warning' | 'error'
}

// The project index as this box reads it now (F4).
export interface IndexStatusReport {
  // Why it could not be read, and then the lists that come from it are empty.
  error: string | null
  // `ok`, or this box's store is not the one that joined, and it writes
  // nothing to the index.
  stamp: StampState
  projects: FleetListing['projects']
  conflicts: FleetListing['conflicts']
  // Projects of removed nodes (F6): on that box's disk, in the index until
  // `hobby fleet forget-projects`.
  ownerGone: FleetListing['ownerGone']
  // Names this node put back because their key was missing.
  recreated: RecreatedName[]
  // This node's records with no project here. `held` means there are too many
  // to remove unasked, and `hobby fleet reconcile --apply` removes them.
  candidates: Array<{ projectId: string; name: string }>
  held: boolean
  // This node's projects whose name another node has.
  nameless: Array<{ name: string; node: string }>
  lastReconcileAt: string | null
  reconcileError: string | null
}

export interface FleetStatus {
  member: boolean
  role: 'authority' | 'voter' | 'nonvoter' | null
  fleet: { id: string; name: string; host: string } | null
  node: { id: string; label: string; meshIp: string } | null
  epoch: number | null
  members: MemberStatus[]
  // `alarms`: what etcd has raised, as `NOSPACE on <member>` (S7). While
  // NOSPACE is one, the index takes no writes; the authority clears it. Null
  // when this box could not ask.
  etcd: { reachable: boolean; error: string | null; clusterId: string | null; voters: number; learners: number; alarms: string[] | null }
  // The authority only.
  voters: {
    held: string[]
    change: string | null
    crlBehind: string[]
    windows: Array<{ nodes: string[]; ms: number; at: string }>
    peerRevocationList: { number: number; revoked: number }
  } | null
  certificates: CertificateStatus[]
  // Null on a box in no fleet.
  index: IndexStatusReport | null
  // F6. Why this box, set up as a member, is one no longer ("removed from
  // fleet"): it keeps serving its projects, and `hobby fleet leave --force`
  // makes it a single box again. Null on a member.
  removed: string | null
  // `hobby fleet leave` began on this box and has not finished.
  leaving: { since: string; done: string[] } | null
  // On the authority: leaves and removals not finished, and why each waits.
  removals: Array<{ node: string; label: string; kind: 'leave' | 'remove'; done: string[]; waiting: string | null; startedAt: string }>
  // A file of this box's fleet state that cannot be read (FleetStateFault):
  // the fleet part of the daemon is off, and nothing else above is known.
  // The box's own projects are not affected. Null otherwise.
  fault: string | null
}

// What is wrong with this box's fleet files, or null: fleet.json, join.json
// and document.json each read as its own reader reads it, short of checking
// the document's signature. Cheap enough for /v1/health, and nothing at all
// on a box with no fleet folder.
export function fleetFault(paths: Paths): string | null {
  if (!existsSync(paths.fleetDir)) return null
  const layout = fleetLayout(paths.fleetDir)
  try {
    readAuthorityRecord(layout)
    readJoinRecord(layout)
    readFleetJson(layout.document, (value) => (typeof value === 'object' && value !== null && typeof (value as { jwt?: unknown }).jwt === 'string' ? null : 'it holds no signed document'))
    // The authority's own two.
    readFleetJson(layout.invites, isJsonObject)
    readFleetJson(layout.voters, isJsonObject)
    return null
  } catch (err) {
    if (err instanceof FleetStateFault) return err.message
    return reason(err)
  }
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function certificatesOf(paths: Paths, files: readonly string[], now: Date): CertificateStatus[] {
  const layout = fleetLayout(paths.fleetDir)
  const out: CertificateStatus[] = []
  for (const file of files) {
    const path = certPaths(layout, file).cert
    if (!existsSync(path)) continue
    const notAfter = parseCertificate(readFileSync(path, 'utf8')).notAfter
    const left = notAfter.getTime() - now.getTime()
    out.push({ file, notAfter: notAfter.toISOString(), level: left <= 14 * DAY_MS ? 'error' : left <= 60 * DAY_MS ? 'warning' : 'ok' })
  }
  return out
}

async function health(system: FleetSystem, conn: IndexConnection): Promise<{ ok: boolean; ms: number; error: string | null }> {
  const started = Date.now()
  const admin = system.openIndex(conn)
  try {
    await admin.status()
    return { ok: true, ms: Date.now() - started, error: null }
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: reason(err) }
  } finally {
    admin.close()
  }
}

function membersFrom(document: FleetDocument, etcdMembers: IndexMember[] | null, why: Record<string, string>): MemberStatus[] {
  return document.members.map((m) => {
    const em = etcdMembers?.find((e) => e.peerUrls.some((u) => u.includes(m.meshAddress.includes(':') ? `[${m.meshAddress}]` : `${m.meshAddress}:`)))
    return {
      id: m.id,
      label: m.label,
      meshAddress: m.meshAddress,
      role: m.role,
      etcd: etcdMembers === null ? 'unknown' : em === undefined ? 'none' : em.isLearner ? 'learner' : 'voter',
      health: null,
      why: m.role === 'nonvoter' ? (why[m.id] ?? null) : null,
      live: null,
    }
  })
}

async function indexStatus(ctx: DaemonContext, stamp: StampState, members: MemberStatus[]): Promise<IndexStatusReport> {
  const loop = ctx.fleetIndex?.state()
  const report: IndexStatusReport = {
    error: null,
    stamp,
    projects: [],
    conflicts: [],
    ownerGone: [],
    recreated: readRecreated(ctx.paths),
    candidates: [],
    held: false,
    nameless: [],
    lastReconcileAt: loop?.lastPassAt ?? null,
    reconcileError: loop?.error ?? null,
  }
  try {
    const self = await fleetSelf(ctx)
    if (self === null) return report
    const { view, memory } = await withIndex(ctx, self, (admin) => readIndex(ctx, self, admin))
    for (const m of members) m.live = view.live.has(m.id)
    const { projects, conflicts, ownerGone } = listingOf(self, view, memory)
    const plan = planReconcile(view, self.nodeId, stamp === 'ok' ? ctx.store.listProjects() : [])
    return {
      ...report,
      projects,
      conflicts,
      ownerGone,
      ...(stamp === 'ok' ? { candidates: plan.candidates.map((c) => ({ projectId: c.projectId, name: c.name })), held: plan.held } : {}),
      nameless: loop?.last?.nameless ?? [],
    }
  } catch (err) {
    return { ...report, error: reason(err) }
  }
}

export async function fleetStatus(ctx: DaemonContext, now: Date = new Date()): Promise<FleetStatus> {
  try {
    return await readFleetStatus(ctx, now)
  } catch (err) {
    if (!(err instanceof FleetStateFault)) throw err
    return {
      member: false,
      role: null,
      fleet: null,
      node: null,
      epoch: null,
      members: [],
      etcd: { reachable: false, error: null, clusterId: null, voters: 0, learners: 0, alarms: null },
      voters: null,
      certificates: [],
      index: null,
      removed: null,
      leaving: null,
      removals: [],
      fault: err.message,
    }
  }
}

async function readFleetStatus(ctx: DaemonContext, now: Date): Promise<FleetStatus> {
  const paths = ctx.paths
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  const layout = fleetLayout(paths.fleetDir)
  const empty: FleetStatus = {
    member: false,
    role: null,
    fleet: null,
    node: null,
    epoch: null,
    members: [],
    etcd: { reachable: false, error: null, clusterId: null, voters: 0, learners: 0, alarms: null },
    voters: null,
    certificates: [],
    index: null,
    removed: null,
    leaving: null,
    removals: [],
    fault: null,
  }
  const authority = readAuthorityRecord(layout)
  if (authority !== null) {
    if (!isFinished(authority) || authority.meshIp === undefined || authority.fleetId === undefined) {
      return { ...empty, role: 'authority', fleet: { id: authority.fleetId ?? '', name: authority.name, host: authority.host } }
    }
    const meshIp = authority.meshIp
    const fleetCa = readFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, 'utf8')
    const doc = await readLocalFleetDocument(layout.document, { fleetCa, fleetId: authority.fleetId })
    const state = readVoterState(paths)
    let etcdMembers: IndexMember[] | null = null
    let error: string | null = null
    let clusterId: string | null = null
    let alarms: string[] | null = null
    const admin = system.openIndex(authorityIndexConnection(paths, meshIp, 'root'))
    try {
      etcdMembers = await admin.memberList()
      clusterId = (await admin.status()).clusterId
      const members = etcdMembers
      alarms = (await admin.alarms()).map((a) => alarmText(a, members))
    } catch (err) {
      error = reason(err)
    } finally {
      admin.close()
    }
    const members = doc === null ? [] : membersFrom(doc.document, etcdMembers, state.lastPass?.reasons ?? {})
    await Promise.all(
      members
        .filter((m) => m.etcd === 'voter' || m.etcd === 'learner' || m.role === 'voter' || m.role === 'authority')
        .map(async (m) => {
          m.health = await health(system, authorityIndexConnection(paths, meshIp, 'root', m.meshAddress))
        })
    )
    const list = readPeerRevocationList(paths)
    return {
      member: true,
      role: 'authority',
      fleet: { id: authority.fleetId, name: authority.name, host: authority.host },
      node: { id: 'authority', label: 'authority', meshIp },
      epoch: doc?.document.epoch ?? null,
      members,
      etcd: {
        reachable: etcdMembers !== null,
        error,
        clusterId,
        voters: etcdMembers?.filter((m) => !m.isLearner).length ?? 0,
        learners: etcdMembers?.filter((m) => m.isLearner).length ?? 0,
        alarms,
      },
      voters: {
        held: state.held,
        change: state.change === undefined ? null : `${state.change.stage}: ${state.change.nodes.join(', ')} since ${state.change.startedAt}`,
        crlBehind: state.crlBehind,
        windows: state.windows.slice(-10),
        peerRevocationList: { number: list.number, revoked: list.entries.length },
      },
      certificates: certificatesOf(paths, ['node-client', 'listener', 'etcd-server', 'etcd-peer', 'root'], now),
      index: await indexStatus(ctx, 'ok', members),
      removed: null,
      leaving: null,
      removals: removalStatus(paths),
      fault: null,
    }
  }

  const record = readJoinRecord(layout)
  if (!isJoined(record) || record?.nodeId === undefined || record.meshIp === undefined || record.fleetId === undefined) return empty
  const fleetCa = readFileSync(layout.nodeFleetCa, 'utf8')
  const doc = await readLocalFleetDocument(layout.document, { fleetCa, fleetId: record.fleetId })
  const conn = (ips: string[]): IndexConnection => nodeIndexConnection(layout, fleetCa, ips)
  const voters = doc === null ? [] : voterIps(doc.document)
  let etcdMembers: IndexMember[] | null = null
  let error: string | null = null
  let clusterId: string | null = null
  let alarms: string[] | null = null
  const self = doc?.document.members.find((m) => m.id === record.nodeId)
  const leave = readLeaveRecord(layout)
  // F6: out of the fleet, by the document or by the mesh. Nothing is
  // dialled then: the index and the listeners are closed to this box.
  const removed = doc === null ? null : await removedFromFleet(system, { removed: self === undefined })
  if (removed !== null) error = 'this box was removed from the fleet'
  if (voters.length > 0 && removed === null) {
    const admin = system.openIndex(conn(voters))
    try {
      etcdMembers = await admin.memberList()
      clusterId = (await admin.status()).clusterId
      const members = etcdMembers
      // A node's own user may not be let read them: then it cannot say.
      alarms = await admin.alarms().then(
        (found) => found.map((a) => alarmText(a, members)),
        () => null
      )
    } catch (err) {
      error = reason(err)
    } finally {
      admin.close()
    }
  }
  const members = doc === null ? [] : membersFrom(doc.document, etcdMembers, {})
  if (removed === null) {
    await Promise.all(
      members
        .filter((m) => m.role === 'voter' || m.role === 'authority')
        .map(async (m) => {
          m.health = await health(system, conn([m.meshAddress]))
        })
    )
  }
  const stamp = stampState(ctx.store, record)
  const offline: IndexStatusReport = { error: 'this box was removed from the fleet', stamp, projects: [], conflicts: [], ownerGone: [], recreated: readRecreated(paths), candidates: [], held: false, nameless: [], lastReconcileAt: ctx.fleetIndex?.state().lastPassAt ?? null, reconcileError: null }
  return {
    member: true,
    role: self?.role === 'voter' ? 'voter' : 'nonvoter',
    fleet: { id: record.fleetId, name: doc?.document.name ?? record.fleet.name, host: record.fleet.host },
    node: { id: record.nodeId, label: record.label, meshIp: record.meshIp },
    epoch: doc?.document.epoch ?? null,
    members,
    etcd: {
      reachable: etcdMembers !== null,
      error,
      clusterId,
      voters: etcdMembers?.filter((m) => !m.isLearner).length ?? 0,
      learners: etcdMembers?.filter((m) => m.isLearner).length ?? 0,
      alarms,
    },
    voters: null,
    certificates: certificatesOf(paths, ['node-client', 'listener', 'etcd-server', 'etcd-peer'], now),
    index: removed !== null ? offline : await indexStatus(ctx, stamp, members),
    removed,
    leaving: leave === null ? null : { since: leave.startedAt, done: leave.done },
    removals: [],
    fault: null,
  }
}
