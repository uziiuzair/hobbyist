// The part of the project index that runs on its own
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F4): this
// node's `live` key on its 15 s lease, and reconcile at start and every
// minute. Started by startDaemon beside the fleet listener, on the authority
// too, which has a `live` key and no projects to reconcile.
//
// Nothing here can stop a project from being served: every failure ends in
// `state().error`, which `hobby fleet status` shows, and the next pass tries
// again. A box in no fleet runs no timer until `hobby fleet join` or `init`
// calls refresh().

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HobbyError, createStopSignal, type Paths } from '@hobby.sh/core'
import { CLI_VERSION } from '../../version.js'
import type { DaemonContext } from '../context.js'
import { AUTHORITY_NODE_ID } from './ca.js'
import { writeFileAtomic } from './ca-store.js'
import { FLEET_DOCUMENT_KEY, FLEET_PROTOCOL, keepFleetDocument } from './document.js'
import type { IndexAdmin, IndexLease } from './index-client.js'
import { LEAVING_FLEET, REMOVED_FROM_FLEET, STAMP_MISMATCH, confirm, fleetSelf, indexConnection, nodeIndexConnection, readIndex, releaseRecord, reserve, voterIps, withIndex, type FleetSelf } from './index-node.js'
import { blocksOwnChanges, labelOf, liveKey, nameKey, nameValue, planReconcile, recordKey, type NameConflict } from './index-view.js'
import { adoptStamp, type StampState } from './join.js'
import { defaultFleetSystem } from './system.js'

export const LIVE_SECONDS = 15
const TICK_MS = 5_000
const PASS_MS = 60_000
const RECREATED_KEPT = 50

export interface RecreatedName {
  name: string
  at: string
}

export interface ReconcileResult {
  registered: string[]
  recreated: string[]
  removed: string[]
  // Records of this node with no project here that were left for the
  // operator to look at (the mass-removal guard).
  candidates: Array<{ projectId: string; name: string }>
  // This node's projects that changes wait on, and those with no name in the
  // fleet because another node has it.
  conflicts: NameConflict[]
  nameless: Array<{ name: string; node: string }>
}

// Recreated names survive a restart: a missing name is either an interrupted
// delete or another node deleting names, and the second should be seen.
function recreatedFile(paths: Paths): string {
  return join(paths.fleetDir, 'recreated-names.json')
}

export function readRecreated(paths: Paths): RecreatedName[] {
  const file = recreatedFile(paths)
  if (!existsSync(file)) return []
  // A log for people: one that cannot be read is started again.
  try {
    const kept = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return Array.isArray(kept) ? (kept as RecreatedName[]) : []
  } catch {
    return []
  }
}

let queue: Promise<unknown> = Promise.resolve()

// One pass at a time in this daemon: the minute's and `hobby fleet
// reconcile` would otherwise register the same project twice.
export function reconcileIndex(ctx: DaemonContext, opts: { apply?: boolean } = {}): Promise<ReconcileResult> {
  const next = queue.then(
    () => runReconcile(ctx, opts.apply === true),
    () => runReconcile(ctx, opts.apply === true)
  )
  queue = next.catch(() => {})
  return next
}

async function runReconcile(ctx: DaemonContext, apply: boolean): Promise<ReconcileResult> {
  const self = await fleetSelf(ctx)
  if (self === null) throw new HobbyError('conflict', 'this box is in no fleet, so there is no index to compare with')
  const result: ReconcileResult = { registered: [], recreated: [], removed: [], candidates: [], conflicts: [], nameless: [] }
  if (self.stamp !== 'ok') throw new HobbyError('conflict', `I will not write to the index: ${STAMP_MISMATCH}`)
  // F6: a box that is out, or on its way out, registers nothing again.
  if (self.removed) throw new HobbyError('conflict', `I will not write to the index: ${REMOVED_FROM_FLEET}`, '`hobby fleet leave --force` makes this a single box again')
  if (self.leaving) throw new HobbyError('conflict', `I will not write to the index: ${LEAVING_FLEET}`, 'run `hobby fleet leave` again to finish leaving')
  await withIndex(ctx, self, async (admin) => {
    // The index first and the store second: a project created in between is
    // then local with no record, never a record with no project.
    const reading = await readIndex(ctx, self, admin)
    if (self.nodeId === AUTHORITY_NODE_ID) return
    const plan = planReconcile(reading.view, self.nodeId, ctx.store.listProjects())
    result.nameless = plan.nameless.map((n) => ({ name: n.name, node: labelOf(reading.view, n.node) }))
    for (const project of plan.register) {
      try {
        const held = await reserve(admin, self, reading, project)
        if (await confirm(admin, self, project, held)) result.registered.push(project.name)
      } catch (err) {
        if (!(err instanceof HobbyError) || err.code !== 'name_taken') throw err
        // Another project has the name, or a create that was in flight at
        // the read above has registered this very one since.
        const fresh = await readIndex(ctx, self, admin)
        if (fresh.view.records.some((r) => r.node === self.nodeId && r.projectId === project.id)) continue
        const holder = fresh.view.names.get(project.name)?.target?.node ?? ''
        result.nameless.push({ name: project.name, node: labelOf(fresh.view, holder) })
      }
    }
    for (const record of plan.recreate) {
      const { applied } = await admin.transact({
        when: [
          { key: nameKey(record.name), absent: true },
          { key: recordKey(self.nodeId, record.projectId), modRevision: record.modRevision },
        ],
        put: [{ key: nameKey(record.name), value: nameValue(record.projectId, self.nodeId) }],
      })
      if (applied) result.recreated.push(record.name)
    }
    if (result.recreated.length > 0) {
      const at = new Date().toISOString()
      const all = [...readRecreated(ctx.paths), ...result.recreated.map((name) => ({ name, at }))].slice(-RECREATED_KEPT)
      writeFileAtomic(recreatedFile(ctx.paths), `${JSON.stringify(all, null, 2)}\n`, 0o600)
    }
    for (const record of plan.candidates) {
      // Asked again: the plan's list of local projects may be seconds old.
      if (ctx.store.getProject(record.projectId) !== null) continue
      if (plan.held && !apply) {
        result.candidates.push({ projectId: record.projectId, name: record.name })
        continue
      }
      await releaseRecord(admin, self, { id: record.projectId, name: record.name })
      result.removed.push(record.name)
    }
    const after = await readIndex(ctx, self, admin)
    for (const project of ctx.store.listProjects()) {
      const conflict = blocksOwnChanges(after.view, after.memory, self.nodeId, project)
      if (conflict !== null) result.conflicts.push(conflict)
    }
  })
  return result
}

// The fleet document, asked of each voter by itself, and the newest kept
// (F6, for the review's M7). One connection to every voter picks a member at
// random for each call, so a node whose document still lists a voter that
// has since been demoted or removed could be answered by that one box for
// as long as chance allowed, and what it serves is whatever that box likes:
// its etcd server certificate is still good, since no client of etcd reads
// a revocation list. Asked each on its own connection, any voter that is still one hands
// over the newer document, and this node stops dialling the other. A box
// that answers with an old document or none changes nothing: only a newer
// one signed by the fleet CA is kept.
export async function refreshDocumentFromVoters(ctx: DaemonContext, self: FleetSelf): Promise<number> {
  if (self.nodeId === AUTHORITY_NODE_ID) return 0
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  // Asked at the same time, each on its own connection, so five voters that
  // are slow or down hold a pass for one deadline and not five (the F6
  // review, M9).
  const answers = await Promise.all(
    voterIps(self.document).map(async (ip) => {
      const admin = system.openIndex(nodeIndexConnection(self.layout, self.fleetCa, [ip]))
      try {
        // A range read, which is what a node's etcd role allows.
        return (await admin.readPrefix(FLEET_DOCUMENT_KEY)).entries.find((e) => e.key === FLEET_DOCUMENT_KEY)?.value
      } catch {
        // That voter is down, or is no voter: the others are asked all the same.
        return undefined
      } finally {
        admin.close()
      }
    })
  )
  // Kept one after another: each is weighed against the newest held so far.
  let kept = 0
  for (const jwt of answers) {
    if (jwt === undefined) continue
    try {
      if ((await keepFleetDocument(self.layout.document, jwt, { fleetCa: self.fleetCa, fleetId: self.fleetId })).accepted) kept++
    } catch {
      // Not a document of this fleet's CA: as if that voter had not answered.
    }
  }
  return kept
}

export interface FleetIndexState {
  // Null in no fleet.
  stamp: StampState | null
  live: boolean
  lastPassAt: string | null
  // Why the last tick or pass failed, null when it did not.
  error: string | null
  last: ReconcileResult | null
}

export interface FleetIndexControl {
  // Starts the loop if this box is now in a fleet, and runs a pass. Never
  // throws.
  refresh(): Promise<FleetIndexState>
  state(): FleetIndexState
  // What a pass run by hand found, so the state does not wait a minute.
  passed(result: ReconcileResult): void
  close(): Promise<void>
}

interface Live {
  // The connection it was made with: new voters or a renewed certificate
  // make a new one.
  key: string
  admin: IndexAdmin
  lease: IndexLease
}

export interface FleetIndexOptions {
  tickMs?: number
  passMs?: number
  sleepFor?: (ms: number) => Promise<void>
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function defaultSleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.()
  })
}

export function startFleetIndex(ctx: DaemonContext, opts: FleetIndexOptions = {}): FleetIndexControl {
  const tickMs = opts.tickMs ?? TICK_MS
  const passMs = opts.passMs ?? PASS_MS
  const sleepFor = opts.sleepFor ?? defaultSleepFor
  const stopSignal = createStopSignal()
  const state: FleetIndexState = { stamp: null, live: false, lastPassAt: null, error: null, last: null }
  let live: Live | null = null
  let lastPass = -Infinity
  let running = false
  let stopped = false
  let current: Promise<void> | null = null

  const dropLive = async (): Promise<void> => {
    const old = live
    live = null
    state.live = false
    if (old === null) return
    // Ended rather than left to run out, so a clean stop shows at once, but
    // never waited on for long: the lease ends by itself.
    await Promise.race([old.lease.revoke().catch(() => old.lease.abandon()), defaultSleepFor(1000)])
    old.lease.abandon()
    old.admin.close()
  }

  const keepLive = async (self: FleetSelf): Promise<void> => {
    const conn = indexConnection(ctx, self)
    const key = JSON.stringify([conn.endpoints, conn.certPem])
    if (live !== null && live.key === key && !live.lease.lost()) return
    await dropLive()
    const admin = (ctx.fleetSystem ?? defaultFleetSystem()).openIndex(conn)
    let lease: IndexLease | null = null
    try {
      lease = await admin.grantLease(LIVE_SECONDS)
      await admin.putKey(liveKey(self.nodeId), JSON.stringify({ version: CLI_VERSION, protocols: [FLEET_PROTOCOL], meshAddress: self.meshIp }), lease)
    } catch (err) {
      lease?.abandon()
      admin.close()
      throw err
    }
    live = { key, admin, lease }
    state.live = true
  }

  const tick = async (force: boolean): Promise<void> => {
    try {
      let self = await fleetSelf(ctx)
      if (self === null) {
        // This box left its fleet (F6): nothing of it is kept.
        await dropLive()
        state.stamp = null
        state.last = null
        state.lastPassAt = null
        state.error = null
        return
      }
      state.stamp = self.stamp
      if (self.stamp !== 'ok') {
        await dropLive()
        return
      }
      // Out, or on the way out: no liveness key and no pass, and that is not
      // a failure of either.
      if (self.removed || self.leaving) {
        await dropLive()
        state.error = self.removed ? REMOVED_FROM_FLEET : LEAVING_FLEET
        return
      }
      const pass = force || Date.now() - lastPass >= passMs
      // Before the pass, so it dials the voters of the newest document.
      if (pass && (await refreshDocumentFromVoters(ctx, self)) > 0) {
        self = (await fleetSelf(ctx)) ?? self
        if (self.removed) {
          await dropLive()
          state.error = REMOVED_FROM_FLEET
          return
        }
      }
      await keepLive(self)
      if (pass) {
        lastPass = Date.now()
        state.last = await reconcileIndex(ctx)
        state.lastPassAt = new Date().toISOString()
      }
      state.error = null
    } catch (err) {
      state.live = live !== null && !live.lease.lost()
      state.error = reason(err)
    }
  }

  // Ticks never overlap: refresh waits for the one in flight, then runs.
  const runTick = async (force: boolean): Promise<void> => {
    while (current !== null) await current
    current = tick(force)
    await current
    current = null
  }

  const loop = async (): Promise<void> => {
    while (!stopped) {
      if (!(await stopSignal.wait(sleepFor(tickMs))) || stopped) break
      await runTick(false)
    }
  }

  return {
    async refresh() {
      const self = await fleetSelf(ctx).catch((err: unknown) => {
        state.error = reason(err)
        return null
      })
      if (stopped) return state
      if (self === null) {
        // Not in a fleet (any more): a running loop lets go of what it held.
        if (running) await runTick(true)
        return state
      }
      if (self.stamp === 'missing' && adoptStamp(ctx)) console.error('fleet: this node joined before nodes stamped their data folder, so I stamped it now')
      if (!running) {
        running = true
        void loop()
      }
      await runTick(true)
      return state
    },
    state: () => state,
    passed(result) {
      state.last = result
      state.lastPassAt = new Date().toISOString()
    },
    async close() {
      stopped = true
      stopSignal.stop()
      while (current !== null) await current
      await dropLive()
    },
  }
}
