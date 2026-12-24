// This box's use of the project index
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F4): who this
// box is in the fleet, one checked read of the index, a project created
// under a reservation, one deleted with its name released, and the refusals
// a request about a project somewhere else gets.
//
// A box in no fleet leaves every function here at its first line, on one
// look for fleet/join.json, and never opens a connection.
//
// Only making, placing and deleting a project need the index (ADR 0024
// decision 10). Nothing on the path of a running project, its proxy, its
// wake or its sleep, comes through here.

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { HobbyError, type Project } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import { authorityIndexConnection, certPaths, isFinished, readAuthorityRecord } from './authority.js'
import { caFiles } from './ca-store.js'
import { AUTHORITY_NODE_ID, ETCD_SERVER_NAME } from './ca.js'
import { FLEET_DOCUMENT_KEY, keepFleetDocument, readLocalFleetDocument, type FleetDocument } from './document.js'
import { ETCD_CLIENT_PORT, fleetLayout, type FleetLayout } from './etcd-config.js'
import { INDEX_PREFIX, type IndexAdmin, type IndexConnection, type IndexLease } from './index-client.js'
import { blocksOwnChanges, buildView, conflictsIn, goneProjects, goneRecord, labelOf, memoryOf, nameKey, nameValue, newlyConfirmed, ownedProjects, ownerOf, recordKey, recordValue, type IndexView, type Memory } from './index-view.js'
import { isJoined, readJoinRecord, stampState, type StampState } from './join.js'
import { SETTLEMENT_KEY, verifySettlement } from './settlement.js'
import { defaultFleetSystem } from './system.js'

export const RESERVATION_SECONDS = 60

export interface FleetSelf {
  // `authority`, or this node's `node-<uuid>`.
  nodeId: string
  label: string
  meshIp: string
  fleetId: string
  fleetCa: string
  layout: FleetLayout
  document: FleetDocument
  // Always `ok` on the authority, which holds no projects and has no stamp.
  stamp: StampState
  // The newest document this box holds does not list it: it left, or `hobby
  // fleet remove` took it out (F6). It serves what it has and writes nothing.
  removed: boolean
  // `hobby fleet leave` is under way here (leave.ts): nothing is registered.
  leaving: boolean
}

// A data node's own connection to the given voters.
export function nodeIndexConnection(layout: FleetLayout, fleetCa: string, ips: readonly string[]): IndexConnection {
  const client = certPaths(layout, 'node-client')
  return {
    endpoints: ips.map((ip) => (ip.includes(':') ? `https://[${ip}]:${ETCD_CLIENT_PORT}` : `https://${ip}:${ETCD_CLIENT_PORT}`)),
    serverName: ETCD_SERVER_NAME,
    caPem: fleetCa,
    certPem: readFileSync(client.cert, 'utf8'),
    keyPem: readFileSync(client.key, 'utf8'),
  }
}

export function voterIps(document: FleetDocument): string[] {
  return document.members.filter((m) => m.role === 'authority' || m.role === 'voter').map((m) => m.meshAddress)
}

// Null on a box that is in no fleet, or whose init or join has not finished.
export async function fleetSelf(ctx: DaemonContext): Promise<FleetSelf | null> {
  const layout = fleetLayout(ctx.paths.fleetDir)
  const join = readJoinRecord(layout)
  if (isJoined(join) && join?.nodeId !== undefined && join.meshIp !== undefined && join.fleetId !== undefined) {
    const fleetCa = readFileSync(layout.nodeFleetCa, 'utf8')
    const held = await readLocalFleetDocument(layout.document, { fleetCa, fleetId: join.fleetId })
    if (held === null) throw new HobbyError('conflict', `this box is in a fleet and ${layout.document} is missing`)
    const nodeId = join.nodeId
    return {
      nodeId,
      label: join.label,
      meshIp: join.meshIp,
      fleetId: join.fleetId,
      fleetCa,
      layout,
      document: held.document,
      stamp: stampState(ctx.store, join),
      removed: !held.document.members.some((m) => m.id === nodeId),
      // One look for a file, as leave.ts isLeaving does.
      leaving: existsSync(layout.leave),
    }
  }
  const authority = readAuthorityRecord(layout)
  if (authority === null || !isFinished(authority) || authority.meshIp === undefined || authority.fleetId === undefined) return null
  const fleetCa = readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate, 'utf8')
  const held = await readLocalFleetDocument(layout.document, { fleetCa, fleetId: authority.fleetId })
  if (held === null) return null
  return { nodeId: AUTHORITY_NODE_ID, label: AUTHORITY_NODE_ID, meshIp: authority.meshIp, fleetId: authority.fleetId, fleetCa, layout, document: held.document, stamp: 'ok', removed: false, leaving: false }
}

export function indexConnection(ctx: DaemonContext, self: FleetSelf): IndexConnection {
  return self.nodeId === AUTHORITY_NODE_ID ? authorityIndexConnection(ctx.paths, self.meshIp, 'node-client') : nodeIndexConnection(self.layout, self.fleetCa, voterIps(self.document))
}

export async function withIndex<T>(ctx: DaemonContext, self: FleetSelf, use: (admin: IndexAdmin) => Promise<T>): Promise<T> {
  const admin = (ctx.fleetSystem ?? defaultFleetSystem()).openIndex(indexConnection(ctx, self))
  try {
    return await use(admin)
  } finally {
    admin.close()
  }
}

export interface IndexReading {
  view: IndexView
  memory: Memory
}

// One read of the whole index. It refuses another cluster's answer, keeps a
// newer fleet document if the index has one (which is how a node the
// authority could not reach catches up), and remembers every owner it
// confirms.
export async function readIndex(ctx: DaemonContext, self: FleetSelf, admin: IndexAdmin): Promise<IndexReading> {
  const range = await admin.readPrefix(INDEX_PREFIX)
  const value = (key: string): string | undefined => range.entries.find((e) => e.key === key)?.value
  const jwt = value(FLEET_DOCUMENT_KEY)
  if (jwt !== undefined) {
    const verdict = await keepFleetDocument(self.layout.document, jwt, { fleetCa: self.fleetCa, fleetId: self.fleetId })
    if (verdict.accepted) self.document = verdict.verified.document
  }
  if (range.clusterId !== self.document.etcdClusterId) {
    throw new HobbyError('conflict', `the etcd that answered is cluster ${range.clusterId}, and this fleet's index is cluster ${self.document.etcdClusterId}`)
  }
  const signed = value(SETTLEMENT_KEY)
  const view = buildView(range.entries, self.document, signed === undefined ? null : await verifySettlement(signed, self))
  // A store with the wrong stamp belongs to some other box, so it neither
  // lends its memory nor gains any.
  if (self.stamp !== 'ok') return { view, memory: new Map() }
  for (const owner of newlyConfirmed(view, memoryOf(ctx.store.listFleetOwners()))) ctx.store.rememberFleetOwner(owner)
  // F6: an owner that is no member any more decides nothing (ownerOf), so
  // its rows go, and the table holds members' only (the review of
  // 2026-12-24, M9).
  const owners = ctx.store.listFleetOwners()
  if (owners.some((o) => !view.members.has(o.nodeId))) {
    ctx.store.pruneFleetOwners([...view.members.keys()])
    return { view, memory: memoryOf(ctx.store.listFleetOwners()) }
  }
  return { view, memory: memoryOf(owners) }
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const STAMP_MISMATCH = "this box's data folder does not belong to the fleet node it is set up as"
export const REMOVED_FROM_FLEET = 'this box was removed from its fleet'
export const LEAVING_FLEET = 'this box is leaving its fleet'

// Who this box is, when it is a data node that may write the index. Null in
// no fleet.
async function writingSelf(ctx: DaemonContext, doing: string): Promise<FleetSelf | null> {
  const self = await fleetSelf(ctx)
  if (self === null || self.nodeId === AUTHORITY_NODE_ID) return null
  if (self.stamp !== 'ok') {
    throw new HobbyError('conflict', `I will not ${doing}: ${STAMP_MISMATCH}`, 'your projects here keep running. `hobby fleet status` says more')
  }
  if (self.removed) {
    throw new HobbyError('conflict', `I will not ${doing}: ${REMOVED_FROM_FLEET}`, 'your projects here keep running. `hobby fleet leave --force` makes this a single box again, and then this works')
  }
  if (self.leaving) {
    throw new HobbyError('conflict', `I will not ${doing}: ${LEAVING_FLEET}`, 'run `hobby fleet leave` again to finish leaving, and then this works')
  }
  return self
}

function unreachable(doing: string, err: unknown): HobbyError {
  return new HobbyError(
    'runtime_unavailable',
    `I will not ${doing} while the fleet's index is out of reach: ${reason(err)}`,
    'projects already here keep running. Try again once `hobby fleet status` can reach etcd'
  )
}

export interface Reservation {
  projectId: string
  lease: IndexLease
  modRevision: string
}

function heldBy(view: IndexView, self: FleetSelf, name: string): HobbyError {
  const target = view.names.get(name)?.target ?? null
  const member = view.records.find((r) => r.state === 'ready' && r.name === name)
  // A removed node's own record, which holds the name with or without the
  // name key (F6). Not while a member has the project too.
  const left = member === undefined && (target === null || view.removed.has(target.node)) ? goneRecord(view, name, target ?? undefined) : undefined
  if (left !== undefined) {
    return new HobbyError(
      'name_taken',
      `the name ${name} is still held for ${labelOf(view, left.node)}, which was removed from the fleet with the project on its disk`,
      `pick another name, or free its names with \`hobby fleet forget-projects ${labelOf(view, left.node)}\` on the authority`
    )
  }
  const node = target?.node ?? member?.node
  const where = node === undefined || !view.members.has(node) ? 'taken in this fleet' : node === self.nodeId ? 'taken on this node' : `taken: it is on ${labelOf(view, node)}`
  return new HobbyError('name_taken', `the name ${name} is already ${where}`, 'names are shared by the whole fleet, so pick another')
}

// Step 1 of the create flow: the name and this node's record, only if the
// name is free, on a lease that ends with this process.
export async function reserve(admin: IndexAdmin, self: FleetSelf, reading: IndexReading, project: { id: string; name: string; createdAt: Date }): Promise<Reservation> {
  // A ready record whose name key went missing still holds its name: its
  // node puts the key back within a minute. A removed node's does too
  // (F6), though nothing puts its key back: the project is on its disk.
  if (
    reading.view.names.has(project.name) ||
    reading.view.records.some((r) => r.state === 'ready' && r.name === project.name && r.projectId !== project.id) ||
    goneRecord(reading.view, project.name) !== undefined
  ) {
    throw heldBy(reading.view, self, project.name)
  }
  const lease = await admin.grantLease(RESERVATION_SECONDS)
  const name = nameKey(project.name)
  const record = recordKey(self.nodeId, project.id)
  try {
    const { applied, revision } = await admin.transact({
      when: [{ key: name, absent: true }],
      put: [
        { key: name, value: nameValue(project.id, self.nodeId), lease },
        { key: record, value: recordValue(project.name, 'creating', project.createdAt.toISOString()), lease },
      ],
    })
    if (applied) return { projectId: project.id, lease, modRevision: revision }
    // Someone was first, or this was a second try of a transaction whose
    // answer was lost.
    const now = (await admin.readPrefix(INDEX_PREFIX)).entries
    const mine = now.find((e) => e.key === record)
    const named = now.find((e) => e.key === name)
    if (mine !== undefined && named !== undefined && named.value === nameValue(project.id, self.nodeId) && named.modRevision === mine.modRevision && mine.leased) {
      return { projectId: project.id, lease, modRevision: mine.modRevision }
    }
    throw heldBy(buildView(now, self.document, null), self, project.name)
  } catch (err) {
    await lease.revoke().catch(() => lease.abandon())
    throw err
  }
}

// Step 3: both keys kept for good, only if neither changed since step 1.
// False when the name could not be kept.
export async function confirm(admin: IndexAdmin, self: FleetSelf, project: { name: string; createdAt: Date }, held: Reservation): Promise<boolean> {
  const name = nameKey(project.name)
  const record = recordKey(self.nodeId, held.projectId)
  const ready = recordValue(project.name, 'ready', project.createdAt.toISOString())
  let kept = false
  try {
    kept = (
      await admin.transact({
        when: [
          { key: record, modRevision: held.modRevision },
          { key: name, modRevision: held.modRevision },
        ],
        put: [
          { key: name, value: nameValue(held.projectId, self.nodeId) },
          { key: record, value: ready },
        ],
      })
    ).applied
  } catch {
    // Unknown: read below.
  }
  if (!kept) {
    try {
      const now = (await admin.readPrefix(INDEX_PREFIX)).entries
      const own = now.find((e) => e.key === record)
      // Kept when this node's record of this project is ready and off any
      // lease, and the name points at it. Not by comparing the whole value:
      // when the work outlived the reservation and reconcile registered the
      // project meanwhile, the record carries the row's creation time, not
      // the one this create began with, and it is the same project (the
      // review of 2026-12-24, M8).
      kept = own !== undefined && isReadyRecordOf(own.value, project.name) && !own.leased && now.some((e) => e.key === name && e.value === nameValue(held.projectId, self.nodeId) && !e.leased)
    } catch {
      // Not confirmed. If the transaction did land, reconcile finds a ready
      // record with no project and removes it.
    }
  }
  // The keys of a confirmed project are off the lease, so this frees them
  // only when the confirmation failed.
  await held.lease.revoke().catch(() => held.lease.abandon())
  return kept
}

function isReadyRecordOf(value: string, name: string): boolean {
  try {
    const record = JSON.parse(value) as { name?: unknown; state?: unknown } | null
    return typeof record === 'object' && record !== null && record.name === name && record.state === 'ready'
  } catch {
    return false
  }
}

export interface LocalCreate<T> {
  // Makes the project. `id` is the id it must have, or undefined in no fleet,
  // where the store makes one. Cleans up after itself when it throws.
  make(id: string | undefined): Promise<T>
  // Takes back what make made, because the name could not be kept.
  undo(made: T): Promise<void>
}

// Every path that makes a project goes through here: `hobby new`, a branch,
// a restore to a new name and an import into a new project.
export async function createInFleet<T>(ctx: DaemonContext, name: string, local: LocalCreate<T>): Promise<T> {
  const self = await writingSelf(ctx, `make ${name}`)
  // The store refuses a name this box already has, in its own words.
  if (self === null || ctx.store.getProjectByName(name) !== null) return local.make(undefined)
  return withIndex(ctx, self, async (admin) => {
    const project = { id: randomUUID() as string, name, createdAt: new Date() }
    let held: Reservation
    try {
      held = await reserve(admin, self, await readIndex(ctx, self, admin), project)
    } catch (err) {
      if (err instanceof HobbyError && err.code === 'runtime_unavailable') throw unreachable(`make ${name}`, err)
      throw err
    }
    let made: T
    try {
      made = await local.make(project.id)
    } catch (err) {
      await held.lease.revoke().catch(() => held.lease.abandon())
      throw err
    }
    if (await confirm(admin, self, project, held)) return made
    const lost = `I could not keep the name ${name} in the fleet's index, so I took ${name} back down`
    try {
      await local.undo(made)
    } catch (err) {
      throw new HobbyError('internal', `${lost}, and that did not finish cleanly: ${reason(err)}`, 'something of it may need removing by hand')
    }
    throw new HobbyError('runtime_unavailable', lost, 'this box lost touch with etcd while making it. Try again once `hobby fleet status` can reach etcd')
  })
}

export function conflictRefusal(name: string): HobbyError {
  return new HobbyError('conflict', `ownership of ${name} is in conflict, see "hobby fleet status"`)
}

// Before a delete: refused while the index cannot be read, while the stamp
// is wrong, and while the project's ownership is disputed.
export async function requireDeletable(ctx: DaemonContext, project: Project): Promise<void> {
  const self = await writingSelf(ctx, `delete ${project.name}`)
  if (self === null) return
  let reading: IndexReading
  try {
    reading = await withIndex(ctx, self, (admin) => readIndex(ctx, self, admin))
  } catch (err) {
    throw unreachable(`delete ${project.name}`, err)
  }
  if (blocksOwnChanges(reading.view, reading.memory, self.nodeId, project) !== null) throw conflictRefusal(project.name)
}

// Removes this node's record of a project, and its name only while the name
// is still this node's.
export async function releaseRecord(admin: IndexAdmin, self: FleetSelf, project: { id: string; name: string }): Promise<void> {
  const name = nameKey(project.name)
  const record = recordKey(self.nodeId, project.id)
  for (let attempt = 0; attempt < 5; attempt++) {
    const now = (await admin.readPrefix(INDEX_PREFIX)).entries
    const own = now.find((e) => e.key === record)
    const named = now.find((e) => e.key === name)
    const mine = named !== undefined && named.value === nameValue(project.id, self.nodeId)
    if (own === undefined && !mine) return
    const when = [
      own === undefined ? ({ key: record, absent: true } as const) : { key: record, modRevision: own.modRevision },
      ...(named === undefined ? [] : [{ key: name, modRevision: named.modRevision }]),
    ] as const
    const remove = [...(own === undefined ? [] : [record]), ...(mine ? [name] : [])]
    if ((await admin.transact({ when: [when[0], ...when.slice(1)], remove })).applied) return
  }
  throw new HobbyError('conflict', `the index entries of ${project.name} kept changing`)
}

// After a delete. The project is gone by now, so a failure is logged and
// left to reconcile, never thrown.
export async function releaseAfterDelete(ctx: DaemonContext, project: { id: string; name: string }): Promise<void> {
  try {
    const self = await fleetSelf(ctx)
    if (self === null || self.nodeId === AUTHORITY_NODE_ID || self.stamp !== 'ok' || self.removed) return
    await withIndex(ctx, self, (admin) => releaseRecord(admin, self, project))
  } catch (err) {
    console.error(`fleet: ${project.name} is deleted, and its name is not released yet (reconcile will): ${reason(err)}`)
  }
}

export function elsewhere(name: string, label: string): HobbyError {
  return new HobbyError('conflict', `${name} is on ${label}. Run this on ${label}, or sign in as a person to act on other nodes.`)
}

// What the box owner is told about a project this box does not have: where
// it is, or that its ownership is in conflict. Null when the fleet does not
// know it either.
export async function refusalElsewhere(ctx: DaemonContext, name: string): Promise<HobbyError | null> {
  const self = await fleetSelf(ctx)
  if (self === null) return null
  let reading: IndexReading
  try {
    reading = await withIndex(ctx, self, (admin) => readIndex(ctx, self, admin))
  } catch (err) {
    return new HobbyError('project_not_found', `no project named ${name} on this node`, `it may be on another node: I could not ask the fleet's index (${reason(err)})`)
  }
  const owner = ownerOf(reading.view, name, reading.memory)
  if (owner.kind === 'conflict') return conflictRefusal(name)
  if (owner.kind === 'owned' && owner.node !== self.nodeId) return elsewhere(name, labelOf(reading.view, owner.node))
  return null
}

// `hobby new <name> --on <node>`: this node, or a refusal.
export async function requirePlacementHere(ctx: DaemonContext, name: string, on: string): Promise<void> {
  const self = await fleetSelf(ctx)
  if (self === null) throw new HobbyError('usage', 'this box is in no fleet, so there is no other node to make it on', 'leave out --on')
  if (on === self.nodeId || on === self.label) return
  const member = self.document.members.find((m) => m.id === on || m.label === on)
  if (member === undefined) {
    throw new HobbyError('usage', `no node in this fleet is called ${on}`, `the nodes are ${self.document.members.map((m) => m.label).join(', ')}`)
  }
  throw elsewhere(name, member.label)
}

export interface FleetNode {
  id: string
  label: string
  address: string
}

export interface FleetListing {
  // The node that answered.
  node: FleetNode
  // Why the index could not be read, and then the lists are empty.
  error: string | null
  projects: Array<{ id: string; name: string; node: FleetNode & { live: boolean } }>
  conflicts: Array<{ name: string; reason: string }>
  // F6 `ownerGone`: projects of nodes that were removed. Their records and
  // names stay, because the data is on that box's disk, until `hobby fleet
  // forget-projects` on the authority.
  ownerGone: Array<{ id: string; name: string; node: { id: string; label: string } }>
}

// Every project in the fleet with its owner, from the index alone. Null in
// no fleet.
export async function listFleet(ctx: DaemonContext): Promise<FleetListing | null> {
  const self = await fleetSelf(ctx)
  if (self === null) return null
  try {
    const { view, memory } = await withIndex(ctx, self, (admin) => readIndex(ctx, self, admin))
    return listingOf(self, view, memory)
  } catch (err) {
    return { node: nodeOf(self), error: reason(err), projects: [], conflicts: [], ownerGone: [] }
  }
}

const nodeOf = (self: FleetSelf): FleetNode => ({ id: self.nodeId, label: self.label, address: self.meshIp })

// This box as a node, from its own files, or null in no fleet.
export async function thisNode(ctx: DaemonContext): Promise<FleetNode | null> {
  const self = await fleetSelf(ctx)
  return self === null ? null : nodeOf(self)
}

export function listingOf(self: FleetSelf, view: IndexView, memory: Memory): FleetListing {
  return {
    node: nodeOf(self),
    error: null,
    projects: ownedProjects(view, memory).map((p) => ({
      id: p.id,
      name: p.name,
      node: { id: p.node, label: labelOf(view, p.node), address: view.members.get(p.node)?.meshAddress ?? '', live: view.live.has(p.node) },
    })),
    conflicts: conflictsIn(view, memory).map((c) => ({ name: c.name, reason: c.reason })),
    ownerGone: goneProjects(view, memory).map((p) => ({ id: p.id, name: p.name, node: { id: p.node, label: labelOf(view, p.node) } })),
  }
}
