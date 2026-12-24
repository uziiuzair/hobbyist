// The sleep half of the pair the proxy completes (see docs/hibernation/CLAUDE.md).
// shouldSleep is the pure policy: no timers, no I/O, no Postgres, no Docker,
// so the whole decision table is exhaustively testable without any of them.
// Everything impure, the interval, reading the proxy's ActivityTracker, the
// one pg_stat_activity guard, calling stopPostgres, lives in startHibernator,
// the only place in this file that touches real time or a real resource.

import { DEFAULT_FREEZE_STOP_AFTER_SECONDS, createStopSignal, guardFor, type ActivityGuardResult, type Resource, type ResourceState } from '@hobby.sh/core'
import { boundDatabase, holdResourceWakes, isProjectHeld, isResourceWakeHeld, type DaemonContext } from './context.js'

export interface ShouldSleepInput {
  state: ResourceState
  connections: number
  idleSeconds: number | null
  sleepAfterSeconds: number | null
  hasActiveQuery: boolean
}

// Pure: every value it needs is handed in, nothing here reaches for the
// clock, the store, Postgres or Docker. That is what makes the full truth
// table testable in a plain loop with no timer and no fake anything.
//
// True only when every one of these holds:
//   - sleepAfterSeconds is not null (a null threshold means pinned, checked
//     first since it is the cheapest possible rejection)
//   - state is exactly 'running' (never a resource mid-transition or broken)
//   - connections is exactly zero
//   - idleSeconds is known (not null) and at or above the threshold
//   - hasActiveQuery is false (the pg_stat_activity guard found nothing, and
//     was reachable enough to say so; see checkActiveQuery's ActivityGuardResult)
export function shouldSleep(input: ShouldSleepInput): boolean {
  if (input.sleepAfterSeconds === null) {
    return false
  }
  if (input.state !== 'running') {
    return false
  }
  if (input.connections !== 0) {
    return false
  }
  if (input.idleSeconds === null) {
    return false
  }
  if (input.idleSeconds < input.sleepAfterSeconds) {
    return false
  }
  if (input.hasActiveQuery) {
    return false
  }
  return true
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// Whether any app or worker bound to this database (boundDatabase,
// packages/cli/src/daemon/context.ts) is awake or on its way up. Such an app
// holds its connections to the database directly, by container name, so the
// proxy never counts them, and an idle pool reads as nothing at all to the
// pg_stat_activity guard, which counts only non-idle rows. Without this the
// database is stopped under a running app once sleepAfterSeconds passes, and
// the app's next query fails against a container that is gone, with nothing
// in its path that could wake it.
//
// `starting` counts as well as `running`: an app wake brings its database up
// first and only then starts the app, so an app in `starting` is one that has
// just been promised a database.
//
// A predicate rather than a handler hook, for the reason the queue exemption
// in tick() gives about when a seam is earned. This is not a kind opting out
// of hibernation: a postgres with no dependents sleeps exactly as it always
// did. It is one relationship between resources, read here, the one place
// that decides sleep. A linear scan of the store per candidate, which is
// cheap for a box that holds tens of resources and only runs for a database
// that already passed every other in-memory check.
export function hasAwakeDependent(ctx: DaemonContext, resource: Resource): boolean {
  if (resource.kind !== 'postgres') {
    return false
  }
  return ctx.store
    .listResources()
    .some(
      (other) =>
        (other.state === 'running' || other.state === 'starting') && boundDatabase(ctx, other)?.id === resource.id
    )
}

export interface StartHibernatorOptions {
  intervalMs: number
  // Injectable seams, same pattern as readiness.ts's waitReady: the tick
  // loop is testable against a fake clock and a fake sleep with zero real
  // time passing. Production callers omit both and get Date.now and a real
  // setTimeout.
  now?: () => number
  sleepFor?: (ms: number) => Promise<void>
  // Test seam for the one real Postgres touch this file makes. Defaults to
  // asking the resource's own kind handler for its pre-sleep guard (core's
  // guardFor), which for `postgres` is a real pg_stat_activity query and for
  // a kind that declares no guard is a plain 'idle'. Named checkActiveQuery
  // for continuity with the callers that already set it; it is no longer
  // Postgres-specific. Additive and optional, same reasoning as
  // PgDeps.probeFactory: production never sets this.
  checkActiveQuery?: (resource: Resource) => Promise<ActivityGuardResult>
}

function defaultSleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    // Never let this background loop's own wait be the reason the process
    // stays alive: the daemon's real shutdown path exits explicitly
    // (server.ts's signal handlers), and unref keeps a lingering default
    // timer from blocking a plain `close()` call (in tests, e.g.) that
    // never reaches that exit.
    timer.unref?.()
  })
}

// The second stage of sleep. A kind whose sleep is not a full stop (today
// only `app`, which sleeps frozen) declares deepSleep, and a resource of that
// kind that has been asleep for freezeStopAfterSeconds has it called, once.
// What that releases is the kind's business; for an app it is the frozen
// process and its open sockets, which is what lets the app's database sleep.
//
// `asleepSince` is this daemon's own memory of when it first saw each such
// resource asleep, and is the only clock here: the store records no time of
// sleep. So a daemon restart starts every frozen app's hour again. That errs
// toward staying frozen longer, never toward stopping early. An entry is
// `done` once deepSleep has been called, so each sleep costs one runtime
// round trip, not one per tick, and is dropped when the resource leaves
// `sleeping`.
//
// An entry belongs to one sleep, named by `wokenAt`: the resource's
// lastActiveAt, which every wake writes (startApp) and nothing writes while
// it is asleep. A tick runs every few seconds and an app can wake and sleep
// again between two of them, so "still sleeping" does not mean "the same
// sleep". Without this the finished entry of the earlier sleep was kept, and
// the app stayed frozen, with its database held awake under it, for good.
//
// The stop itself runs under the resource's own wake hold
// (holdResourceWakes, context.ts), the one a worker swap takes. A request
// that arrives while docker is stopping the container waits for the stop and
// then starts the app cold, where before it could thaw a container that was
// about to be killed and be recorded as a failed wake.
//
// Exported and handed its clock and its map so the whole thing is testable
// with no timer.
export interface AsleepEntry {
  since: number
  done: boolean
  wokenAt: number | null
}

export async function stopLongFrozen(
  ctx: DaemonContext,
  nowMs: number,
  asleepSince: Map<string, AsleepEntry>
): Promise<void> {
  const threshold =
    ctx.config.freezeStopAfterSeconds === undefined ? DEFAULT_FREEZE_STOP_AFTER_SECONDS : ctx.config.freezeStopAfterSeconds
  const seen = new Set<string>()
  for (const resource of ctx.store.listResources()) {
    if (resource.state !== 'sleeping') {
      continue
    }
    const handler = ctx.kinds.get(resource.kind)
    if (handler.deepSleep === undefined) {
      continue
    }
    seen.add(resource.id)
    const wokenAt = resource.lastActiveAt === null ? null : resource.lastActiveAt.getTime()
    let entry = asleepSince.get(resource.id)
    if (entry === undefined || entry.wokenAt !== wokenAt) {
      entry = { since: nowMs, done: false, wokenAt }
      asleepSince.set(resource.id, entry)
    }
    if (threshold === null || entry.done || nowMs - entry.since < threshold * 1000) {
      continue
    }
    // The same two reasons tick gives for leaving a resource alone: a
    // released project is not hobby's, and an operation holding the project
    // is stopping and starting these containers itself. Neither marks the
    // entry done, so the next tick tries again. The same goes for a resource
    // whose own wakes are held: a redeploy is replacing its container.
    const project = ctx.store.getProject(resource.projectId)
    if (project?.releasedAt != null || isProjectHeld(ctx, resource.projectId) || isResourceWakeHeld(ctx, resource.id)) {
      continue
    }
    entry.done = true
    const label = `${project?.name ?? resource.projectId}/${resource.name}`
    // Taken with nothing awaited since the check above, and before deepSleep
    // reads the state, so a wake either began first (deepSleep then finds the
    // resource no longer `sleeping` and does nothing) or waits here.
    const release = holdResourceWakes(ctx, resource.id, 'the stop after a long sleep')
    try {
      if (await handler.deepSleep(ctx, resource)) {
        console.error(
          `hibernator: ${label} (${resource.kind}) stopped after ${Math.floor((nowMs - entry.since) / 1000)}s frozen (threshold ${threshold}s); its next wake is a cold start`
        )
      }
    } catch (err) {
      // Not retried. It is still frozen and still wakes; a stop that fails
      // every ten seconds for a day is worse than one that failed once.
      console.error(`hibernator: failed to stop frozen ${label}: ${errorMessage(err)}`)
    } finally {
      release()
    }
  }
  for (const id of asleepSince.keys()) {
    if (!seen.has(id)) {
      asleepSince.delete(id)
    }
  }
}

// One pass over every resource this daemon knows about. Cheap, in-memory
// checks run first and short-circuit before the one expensive step (the
// pg_stat_activity round trip), which is the whole point of carrying the
// pin check and the connection/idle checks ahead of it rather than folding
// everything into shouldSleep's inputs unconditionally.
async function tick(
  ctx: DaemonContext,
  now: () => number,
  guard: (resource: Resource) => Promise<ActivityGuardResult>
): Promise<void> {
  for (const resource of ctx.store.listResources()) {
    // Never touch a resource mid-transition (creating/starting/stopping) or
    // broken (failed): both are worse to interfere with than to leave alone.
    if (resource.state !== 'running') {
      continue
    }

    // A queue holds no process, so it is `running` from creation and never
    // changes: it matches the check above on every single pass, forever.
    // This is not an optimisation, it is the difference between the
    // hibernator working and the hibernator calling stop on every queue on
    // the box, every pass, for as long as the daemon runs.
    //
    // Deliberately an explicit `kind` check here, while the structurally
    // identical exemption in reconcile.ts dispatches through
    // ResourceKindHandler.skipReconcile. The asymmetry is the point, and it
    // is not an oversight to tidy up: reconcile had TWO kinds needing an
    // exemption for TWO different reasons (an `undeployed` app or worker,
    // which is a fact about a state, and a queue, which is a fact about a
    // kind), and two reasons is the general case that earns a seam. The
    // hibernator has one kind and one reason, and a hook with a single
    // implementation is indirection charging rent. The moment a second kind
    // needs to opt out of hibernation is the moment to promote this to a
    // predicate on the handler.
    if (resource.kind === 'queue') {
      continue
    }

    const project = ctx.store.getProject(resource.projectId)

    // A released project is not hobby's to put to sleep. Its container is
    // stopped and its data directory belongs to the user's own compose stack
    // now; acting on it would mean stopping something hobby did not start.
    if (project?.releasedAt != null) {
      continue
    }

    // An operation holds the project (a settings change, a snapshot or
    // restore, a branch or reset quiescing it): it is stopping and starting
    // these resources on purpose, or copying one that must stay up, and a
    // sleep landing in the middle would race its own stop or start. The
    // operation's end leaves the resource running or asleep as it meant to,
    // and the next tick decides from there. Phase A3, 2026-11-18.
    if (isProjectHeld(ctx, resource.projectId)) {
      continue
    }

    const sleepAfterSeconds = project?.sleepAfterSeconds ?? null
    // Pinned. Checked first, before anything else, including the cheap
    // in-memory activity lookups below: there is nothing left to decide.
    if (sleepAfterSeconds === null) {
      continue
    }

    const connections = ctx.activity.count(resource.id)
    if (connections !== 0) {
      continue
    }

    const idleSeconds = ctx.activity.idleSeconds(resource.id, now())
    if (idleSeconds === null || idleSeconds < sleepAfterSeconds) {
      continue
    }

    if (hasAwakeDependent(ctx, resource)) {
      continue
    }

    // Every cheap check passed: this resource is a real sleep candidate.
    // Only now does the one pg_stat_activity round trip happen, exactly
    // once, immediately before a possible stop.
    let guardResult: ActivityGuardResult
    try {
      guardResult = await guard(resource)
    } catch (err) {
      // The guard call itself is documented to resolve 'unreachable' rather
      // than throw (see checkActiveQuery), but a custom test seam could
      // still throw; treat that identically to 'unreachable' rather than
      // letting one resource's guard failure abort the whole tick.
      console.error(`hibernator: activity guard failed for resource ${resource.id}: ${errorMessage(err)}`)
      guardResult = 'unreachable'
    }
    const hasActiveQuery = guardResult !== 'idle'

    const sleep = shouldSleep({
      state: resource.state,
      connections,
      idleSeconds,
      sleepAfterSeconds,
      hasActiveQuery,
    })
    if (!sleep) {
      continue
    }

    // The guard above is a real network round trip, capped at a couple of
    // seconds: a client can connect through the proxy at any point during
    // it. ActivityTracker.open() happens the instant the proxy splices the
    // connection, so `connections` and `idleSeconds` captured before the
    // guard are only advisory by the time it resolves, not current. The
    // guard result itself cannot catch this either: a freshly connected
    // client that has not yet issued a query reads as pg_stat_activity
    // state 'idle', indistinguishable from nobody being there. So the
    // live count and the resource's current state are re-read here,
    // immediately before the one irreversible step, and the sleep is
    // aborted if either has moved: a connection landed, or the resource
    // left `running` (a manual stop, a wake racing this same tick) while
    // the guard was in flight. The dependents are re-read for the same
    // reason: an app wake landing during the guard finds its database
    // running, skips waking it, and goes straight to starting the app, which
    // is only safe if this tick then leaves that database alone.
    const freshConnections = ctx.activity.count(resource.id)
    const freshResource = ctx.store.getResource(resource.id)
    if (
      freshConnections !== 0 ||
      freshResource === null ||
      freshResource.state !== 'running' ||
      isProjectHeld(ctx, freshResource.projectId) ||
      hasAwakeDependent(ctx, freshResource)
    ) {
      continue
    }

    // One line per sleep, naming the resource the way `hobby ls` does and
    // saying why (issue #73): the daemon used to sleep things in silence.
    const label = `${project?.name ?? resource.projectId}/${resource.name}`
    try {
      // Dispatched by kind. Before the registry, this named stopPostgres
      // directly, which meant hibernation could only ever sleep a database:
      // the wedge says everything sleeps, and this line is where that stops
      // being true if a kind is added without a handler.
      await ctx.kinds.get(freshResource.kind).stop(ctx, freshResource)
      console.error(`hibernator: ${label} (${resource.kind}) slept after ${idleSeconds}s idle (threshold ${sleepAfterSeconds}s)`)
    } catch (err) {
      console.error(`hibernator: failed to sleep ${label}: ${errorMessage(err)}`)
    }
  }
}

export function startHibernator(ctx: DaemonContext, opts: StartHibernatorOptions): { stop(): Promise<void> } {
  const now = opts.now ?? Date.now
  const sleepFor = opts.sleepFor ?? defaultSleepFor
  const guard =
    opts.checkActiveQuery ??
    ((resource: Resource): Promise<ActivityGuardResult> => guardFor(ctx.kinds, ctx, resource))

  const asleepSince = new Map<string, AsleepEntry>()

  let stopped = false
  // One promise per wait, not one .then() per wait on a promise that stays
  // pending for the life of the daemon. See core's stop-signal.ts.
  const stopSignal = createStopSignal()

  // Tracks whatever tick() call is currently in flight, if any, so stop()
  // (below) can await it rather than returning while a tick is still
  // mid-way through deciding to stop a resource. Set synchronously right
  // before the loop starts awaiting a tick and cleared synchronously right
  // after, so there is never a window where a tick is genuinely running but
  // this is null.
  let currentTick: Promise<void> | null = null

  // Races the interval wait against stop(): a stop() call must interrupt a
  // real, possibly long, wait immediately rather than waiting the current
  // interval out. Returns true if the interval elapsed normally, false if
  // stop() won the race.
  async function waitOrStop(ms: number): Promise<boolean> {
    return stopSignal.wait(sleepFor(ms))
  }

  const loop = (async (): Promise<void> => {
    while (!stopped) {
      const sleptFully = await waitOrStop(opts.intervalMs)
      if (!sleptFully || stopped) {
        break
      }
      // A whole-tick failure (a HobbyError('ambiguous_target') would never
      // originate here, but a bug elsewhere could) must not kill the loop:
      // the next interval should still get a chance to try again. Caught
      // inside the tracked promise itself, not in a try/catch around the
      // await below, so stop()'s await of currentTick also never rejects.
      currentTick = (async (): Promise<void> => {
        // First, and with its own catch: stopping what has been frozen too
        // long must not be skipped because a sleep decision threw, nor the
        // other way round.
        try {
          await stopLongFrozen(ctx, now(), asleepSince)
        } catch (err) {
          console.error(`hibernator: stopping long frozen resources failed: ${errorMessage(err)}`)
        }
        await tick(ctx, now, guard)
      })().catch((err: unknown) => {
        console.error(`hibernator: tick failed: ${errorMessage(err)}`)
      })
      await currentTick
      currentTick = null
    }
  })()

  // Safety net: everything inside the loop already catches its own errors,
  // so this only guards against something escaping that catch, which would
  // otherwise be an unhandled rejection rather than just a logged failure.
  loop.catch((err: unknown) => {
    console.error(`hibernator: loop exited unexpectedly: ${errorMessage(err)}`)
  })

  return {
    // Returns a promise so a caller (the daemon's shutdown sequence) can
    // await the currently in-flight tick, if any, draining before it
    // returns. Without this, a tick that already decided to sleep a
    // resource could run stopPostgres concurrently with the daemon's own
    // shutdown loop stopping that same resource. Idempotent: a second call
    // after the first has already resolved just returns an
    // already-resolved promise.
    stop(): Promise<void> {
      if (stopped) {
        return currentTick ?? Promise.resolve()
      }
      stopped = true
      stopSignal.stop()
      return currentTick ?? Promise.resolve()
    },
  }
}
