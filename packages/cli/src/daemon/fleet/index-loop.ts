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
import { FLEET_PROTOCOL } from './document.js'
import type { IndexAdmin, IndexLease } from './index-client.js'
import { STAMP_MISMATCH, confirm, fleetSelf, indexConnection, readIndex, releaseRecord, reserve, withIndex, type FleetSelf } from './index-node.js'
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
      const self = await fleetSelf(ctx)
      if (self === null) return
      state.stamp = self.stamp
      if (self.stamp !== 'ok') {
        await dropLive()
        return
      }
      await keepLive(self)
      if (force || Date.now() - lastPass >= passMs) {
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
      if (self === null || stopped) return state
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
