// DaemonContext is the one piece of shared state every route handler,
// reconcile, and shutdown read and write. It is built once, outside this
// file (by whatever process starts the daemon), and threaded through
// createApp and startDaemon. It is also, structurally, a superset of
// @hobby.sh/pg's PgDeps: store, runtime, paths and config are the same four
// required fields, so a DaemonContext can be passed straight into
// createPostgres/startPostgres/stopPostgres/destroyPostgres without any
// adapting. The extra `activity` field they ignore is exactly what makes
// this a daemon context rather than just a PgDeps.
//
// Constructing an ActivityTracker is the daemon's job, not the proxy's: see
// packages/proxy/src/activity.ts's own file comment. Task 7 wires this same
// instance into ProxyDeps when it starts the wake-on-connect proxy; nothing
// here starts that proxy, see the task report for why that split is
// deliberate.

import type { Identity } from '@hobby.sh/identity'
import {
  createDockerRuntime,
  createKindRegistry,
  HobbyError,
  openStore,
  type ComputeRuntime,
  type ElevatedTreeOps,
  type ExecFn,
  type HobbyConfig,
  type KindRegistry,
  type Paths,
  type PostgresConfig,
  type PostgresResource,
  type Resource,
  type Store,
} from '@hobby.sh/core'
import { appKindHandler } from '@hobby.sh/app'
import { postgresKindHandler, type ExtensionOps, type ProbeOutcome } from '@hobby.sh/pg'
import { queueKindHandler } from '@hobby.sh/queue'
import { workerKindHandler } from '@hobby.sh/worker'
import {
  ActivityTracker,
  type HttpProxyDeps,
  type HttpTarget,
  type ProxyDeps,
  RefusalLimiter,
  refusalLogLine,
  type AccessRefusal,
} from '@hobby.sh/proxy'
import type { ProxyHealth } from './proxy-supervisor.js'
import { allowlistOf, resolveProxyTarget } from './proxy-resolve.js'
import { createTailnetDetector } from './tailnet.js'
import { formatRetryDelay, redactWakeError, wakeRetryDelayMs } from './wake-backoff.js'

// Every kind this daemon knows how to run. One list, built here, read by
// every dispatch site (routes, hibernator, reconcile, the wake path). Adding
// a kind is adding a line here plus its package; nothing else in the daemon
// learns a new name. That is what ADR 0007's "later kinds are registered by
// implementing an interface, and earlier phases do not change" buys.
export function createDefaultKindRegistry(): KindRegistry {
  return createKindRegistry([postgresKindHandler, appKindHandler, workerKindHandler, queueKindHandler])
}

export interface DaemonContext {
  store: Store
  runtime: ComputeRuntime
  paths: Paths
  config: HobbyConfig
  activity: ActivityTracker
  kinds: KindRegistry
  // Optional test seam, identical in shape and reasoning to
  // PgDeps.probeFactory (packages/pg/src/postgres.ts) and read by exactly
  // that code, since a DaemonContext structurally IS a PgDeps. Declaring it
  // here is what lets a daemon-level test (routes, hibernator, reconcile)
  // simulate a Postgres that genuinely answers, rather than having every
  // wake run out its readiness timeout against a fake runtime with nothing
  // listening. reconcile.ts reads the same field for its own readiness
  // probe. Production never sets it and gets pgProbe, a real connection.
  probeFactory?: (config: PostgresConfig) => () => Promise<ProbeOutcome>
  // The same kind of seam for PgDeps.isHostPortFree: a daemon-level test
  // whose stand-in Postgres already listens on the host port before the
  // fake container starts would otherwise read as "another process holds
  // the port" (issue #56). Production never sets it.
  isHostPortFree?: (port: number) => Promise<boolean>
  // Set by startDaemon once the queue endpoint is listening, so that creating
  // a project can bind that project's bridge gateway immediately rather than
  // leaving it until the next daemon restart. Optional because a test builds a
  // context with no endpoint at all, and because the CLI's own local commands
  // construct one to talk to the store without ever serving anything.
  //
  // The gap this closes is measured in
  // docs/queues/research/2026-08-22-the-producer-path-on-real-linux.md.
  onProjectNetworkCreated?: (gateway: string) => Promise<void>
  // Same polarity as probeFactory, inverted purpose: production sets it
  // (createDaemonContext wires the real `tailscale status --json` probe,
  // see tailnet.ts) and tests either leave it unset, getting a
  // deterministic null with no binary executed, or set a fake. Returns the
  // box's MagicDNS name when a tailnet is up, null otherwise.
  detectTailnet?: () => Promise<string | null>
  // Accounts, sessions and the org (ADR 0026), when this box has them.
  // Undefined on every box that never created an admin, which is every
  // install before Phase B and stays the default: such a box behaves exactly
  // as it always has. The daemon opens it at start when identity.db exists,
  // and on the box's first `hobby auth admin create`. Mutable because that
  // second moment is after the context was built.
  identity?: Identity
  // The clock the wake refusal reads (buildWake below): when a failed wake
  // happened, and whether its retry time has passed. A test seam of the same
  // kind as probeFactory, so the backoff schedule is tested by moving a
  // number instead of sleeping through 30 seconds, then a minute, then two.
  // Production leaves it unset and gets Date.now.
  //
  // Named wakeClock and not `now`, for the reason AppDeps.appProbeFactory
  // (packages/app/src/app.ts) gives for its own name: a DaemonContext is
  // passed structurally as every kind's deps, and AppDeps and WorkerDeps
  // already read a field called `now`, to name an image tag. A fake clock
  // set here for the refusal must not also rename every image a test builds.
  wakeClock?: () => number
  // PgDeps.extensions, the same structural pass-through as probeFactory:
  // read by createPostgres and by the extensions route (routes.ts), so a
  // test can play a Postgres that ships some extensions and not others.
  // Production leaves it unset and gets real CREATE EXTENSION.
  extensions?: ExtensionOps
  // How a copy or removal the daemon was refused (EACCES or EPERM) is
  // retried as root: tree-ops.ts. Production leaves it unset and gets
  // createContainerTreeOps (packages/core/src/docker.ts), a throwaway root
  // container; a test sets it to watch the fallback run without Docker.
  elevatedTreeOps?: (images: string[]) => ElevatedTreeOps
  // How `hobby import` runs its throwaway pg_dump/pg_restore container
  // (import.ts). Production leaves it unset and gets the real docker CLI
  // (core's defaultDockerExec); a test sets it to read the argv and the
  // service file on stdin, and to play the script's output.
  importExec?: ExecFn
  // WorkerDeps.holdResourceWakes, the same structural pass-through as
  // probeFactory: a redeploy of a running worker takes it for its swap
  // (swapWorker, packages/worker/src/worker.ts). createDaemonContext wires it
  // to holdResourceWakes below. A hand-built test context without it gets a
  // running worker redeployed in place, as before Phase A.
  holdResourceWakes?: (resourceId: string, what: string) => (failure?: string) => void
  // Set by startDaemon when the proxy runs as its own process: the
  // supervisor's view of it (proxy-supervisor.ts), which GET /v1/health and
  // GET /v1/preflight report. Unset with the proxy in-process.
  proxyHealth?: () => ProxyHealth
}

// A convenience factory for the real, production wiring: opens the real
// sqlite store at paths.statePath and talks to the real Docker daemon.
// Entirely optional. Tests build a DaemonContext by hand, from a fake
// runtime and an in-memory store, and never call this. Whatever eventually
// implements `hobby init` (not built in this task) is the intended caller.
export function createDaemonContext(opts: {
  paths: Paths
  config: HobbyConfig
  runtime?: ComputeRuntime
}): DaemonContext {
  const ctx: DaemonContext = {
    store: openStore(opts.paths.statePath),
    runtime: opts.runtime ?? createDockerRuntime(),
    paths: opts.paths,
    config: opts.config,
    activity: new ActivityTracker(),
    kinds: createDefaultKindRegistry(),
    detectTailnet: createTailnetDetector(),
  }
  ctx.holdResourceWakes = resourceWakeHoldFor(ctx)
  return ctx
}

// DaemonContext.holdResourceWakes for a given context: holdResourceWakes
// below, in the shape WorkerDeps.holdResourceWakes takes (one resource, one
// optional failure message). Exported so a daemon-level test can wire the
// same thing into a context it built by hand.
export function resourceWakeHoldFor(ctx: DaemonContext): NonNullable<DaemonContext['holdResourceWakes']> {
  return (resourceId, what) => {
    const release = holdResourceWakes(ctx, resourceId, what)
    return (failure) => release(failure === undefined ? undefined : new Map([[resourceId, failure]]))
  }
}

// The one real, idempotent wake function for a given DaemonContext:
// concurrent callers for the same resourceId all await the same in-flight
// startPostgres call, tracked in a Map private to this closure. The proxy
// itself deliberately does not de-duplicate concurrent wakes for the same
// resource (see packages/proxy/src/proxy.ts's own comment on
// ProxyDeps.wake); this is what turns ten simultaneous connections to one
// sleeping resource into exactly one startPostgres call, with every caller
// awaiting the same promise. The entry is removed in a `finally` on both
// success and failure, so one failed wake does not permanently poison the
// in-flight map for every connection after it.
//
// What does stop the next connection is the refusal map below. A wake
// through this function whose kind handler throws (a container that will not
// start, a readiness wait that timed out, a Postgres that refused its probe
// with a real error) records the resource id there with a retry time, and
// every automatic wake of that id before the retry time is refused before
// the kind handler is reached. Without it, a resource whose boot reliably
// fails got a fresh container start per incoming connection, forever: a
// monitoring check or an ORM pool retrying once a second turned one broken
// database into a crash loop driven by traffic (issue #10). The
// de-duplication above only bounds starts to one per *concurrent* burst;
// this bounds them across bursts, including for the implicit wakers with no
// front door (the alarm mirror, Studio's query route).
//
// The refusal ends by itself. After the Nth consecutive failure the retry
// time is the failure plus wakeRetryDelayMs(N) (packages/cli/src/daemon/wake-backoff.ts):
// 30 seconds, doubling to a 15 minute cap. Once it passes, the next
// automatic wake is let through to the kind handler, exactly once: every
// caller arriving while that attempt runs joins it through inFlightWakes
// above, so a crowd of clients that were all waiting for the retry time
// costs one start, not one each. A failure there moves the retry time out
// again, one step further along the schedule; a success deletes the entry,
// so the next failure, whenever it comes, starts again at 30 seconds. The
// first cut of issue #10 refused until someone ran `hobby wake`, and that
// was the wrong default for the failures a small box actually has: a disk
// briefly full, Docker restarting, a slow first boot after a host reboot.
// Each of those clears on its own, and each left a database refused for as
// long as it took a human to notice, with nothing but error text in some
// application's log to notice it by. The bound issue #10 needed is still
// here, it is just a rate now rather than a stop: a resource that never
// boots costs a few starts in its first quarter of an hour and four an hour
// after that, however many clients keep connecting.
//
// Why a map of failed wakes and not the store's `failed` state: `failed` is
// the label reconcile (packages/cli/src/daemon/reconcile.ts, correctedState)
// writes for a resource recorded running whose container is found stopped,
// which is every unclean host reboot, OOM kill or crash. Those databases are
// perfectly wakeable (Postgres runs crash recovery on start), and refusing on
// the label would leave every one of them down after a reboot until someone
// ran `hobby wake` by hand. A failed stop or a failed deploy writes `failed`
// too, and neither says anything about whether the next start would work.
// So `failed` keeps meaning what reconcile and the handlers say it means, and
// "refused" means something narrower: a wake failed recently, since this
// daemon started, and its retry time has not come yet.
//
// The map is in memory on purpose. A daemon restart empties it, which allows
// one fresh attempt per daemon lifetime on top of the schedule: still
// bounded, and what an operator expects after an upgrade. The explicit way
// to retry now is POST /v1/resources/:id/start (startResourceRoute in
// routes.ts, behind `hobby wake`, the MCP wake tool and Studio's start
// button), which calls clearWakeRefusal before invoking the kind handler
// directly, not this function, so it is never refused. What is refused, and
// until when, is readable through getWakeRefusal, which is how `hobby ls`
// and every other client of toWireResource (packages/cli/src/daemon/wire.ts)
// show it.
function buildWake(ctx: DaemonContext): (resourceId: string) => Promise<void> {
  const inFlightWakes = new Map<string, Promise<void>>()
  const refusals = wakeRefusals(ctx)
  const now = ctx.wakeClock ?? Date.now

  return function wake(resourceId: string): Promise<void> {
    const existing = inFlightWakes.get(resourceId)
    if (existing !== undefined) {
      return existing
    }

    const promise = (async (): Promise<void> => {
      let resource = ctx.store.getResource(resourceId)
      if (resource === null) {
        throw new HobbyError('resource_not_found', `no resource with id ${resourceId}`)
      }
      const refusal = refusals.get(resourceId)
      const checkedAt = now()
      if (refusal !== undefined && checkedAt < refusal.retryAt) {
        const project = ctx.store.getProject(resource.projectId)
        throw refusedWakeError(project === null ? resource.name : `${project.name}/${resource.name}`, refusal, checkedAt)
      }
      // A snapshot or an in-place restore holds this project asleep (see
      // holdProjectAsleep below). Waking a resource in the middle of one is
      // not a slow path, it is the failure ADR 0016 is built to prevent: a
      // clone of a PGDATA that a freshly started postgres is writing to, filed
      // as a good snapshot. Waiting rather than refusing keeps the wedge's
      // promise, a first query that is slow rather than one that errors, and
      // the snapshot's own resume has usually started the resource again by
      // the time the wait ends, which is why the row is read a second time.
      //
      // Since 2026-11-18 (Phase A3) the same fence covers every operation
      // that restarts an awake database on purpose: a settings change
      // (pg-settings.ts), and a branch or reset quiescing its source
      // (cloneSourceAtRest, branch.ts), as well as the snapshot, restore
      // and reset holds. A connection that arrives while the container is
      // being stopped, replaced and started again waits here instead of
      // being refused, and is served by the restarted container. The wait
      // is bounded by the caller's own budget (the proxy races this whole
      // function against wakeTimeoutMs). If the operation could not bring
      // this resource back, it says so when it releases the hold, and the
      // waiter gets that error at once rather than starting the container
      // a further time on its own (heldRestartFailed below).
      //
      // A redeploy of a running worker holds that one resource the same way
      // (holdResourceWakes below, taken by swapWorker in
      // packages/worker/src/worker.ts): its wakes wait while the old
      // container drains and the new one starts, and nothing else in the
      // project is held. Read after the project's hold, and read afresh,
      // since a swap can begin while a wake waits on a project hold.
      const projectId = resource.projectId
      for (const fenceOf of [() => wakeFence(ctx, projectId), () => resourceWakeFence(ctx, resourceId)]) {
        const hold = fenceOf()
        if (hold === undefined) {
          continue
        }
        await hold.fence
        resource = ctx.store.getResource(resourceId)
        if (resource === null) {
          throw new HobbyError('resource_not_found', `no resource with id ${resourceId}`)
        }
        if (resource.state === 'running') {
          // Running is as good as a successful wake for the refusal's
          // purposes: whatever failed before evidently no longer does.
          refusals.delete(resourceId)
          return
        }
        const failed = hold.failures.get(resourceId)
        if (failed !== undefined) {
          const project = ctx.store.getProject(resource.projectId)
          throw heldRestartFailed(project === null ? resource.name : `${project.name}/${resource.name}`, hold.what, failed)
        }
      }
      // An app or worker bound to a database is no use awake with the
      // database asleep under it, and nothing else would wake the database:
      // the app reaches it by container name, not through the proxy. Outside
      // the try below on purpose. A database that will not wake is the
      // database's failure, recorded against the database by the nested wake,
      // and charging it to the app as well would leave the app refused after
      // `hobby wake` has fixed the database.
      await wakeBoundDatabase(ctx, resource)
      // The resource's own hold, read a second time. Waking the database
      // above can take seconds, and the stop after a long sleep
      // (stopLongFrozen, hibernator.ts) may have taken the hold in that
      // time. Nothing is awaited between this check and the handler writing
      // `starting`, so from here either this wake goes first or that stop
      // does, never both at once on one container.
      const late = resourceWakeFence(ctx, resourceId)
      if (late !== undefined) {
        await late.fence
        resource = ctx.store.getResource(resourceId)
        if (resource === null) {
          throw new HobbyError('resource_not_found', `no resource with id ${resourceId}`)
        }
        if (resource.state === 'running') {
          refusals.delete(resourceId)
          return
        }
        const failed = late.failures.get(resourceId)
        if (failed !== undefined) {
          const project = ctx.store.getProject(resource.projectId)
          throw heldRestartFailed(project === null ? resource.name : `${project.name}/${resource.name}`, late.what, failed)
        }
      }
      // Dispatched by kind rather than calling startPostgres directly, which
      // is what makes this one wake path serve every kind: an app waking on
      // an HTTP request and a database waking on a connection are the same
      // call here, differing only in which handler answers it.
      //
      // One log line per wake and per failed wake (issue #73): before these,
      // the daemon's output said nothing between its listen line and its
      // exit, and "why did my database sleep, and did it wake?" had no
      // answer anyone could read.
      const label = `${ctx.store.getProject(resource.projectId)?.name ?? resource.projectId}/${resource.name}`
      const startedAt = Date.now()
      try {
        await ctx.kinds.get(resource.kind).start(ctx, resource)
        console.error(`wake: ${label} (${resource.kind}) woke in ${Date.now() - startedAt}ms`)
      } catch (err) {
        // Counted from the entry as it stands now, not the one read above:
        // an explicit start may have cleared it while this attempt ran, and
        // a failure after someone deliberately reset the count is the first
        // of a new run, not the next of the old one. The retry time is
        // measured from the failure, not from when the attempt began,
        // because a start that failed by timing out has already spent
        // wakeTimeoutMs, and measuring from its beginning would give it a
        // shorter rest than a start that failed at once.
        const failures = (refusals.get(resourceId)?.failures ?? 0) + 1
        const lastError = redactWakeError(err instanceof Error ? err.message : String(err))
        refusals.set(resourceId, {
          failures,
          retryAt: now() + wakeRetryDelayMs(failures),
          lastError,
        })
        console.error(
          `wake: ${label} (${resource.kind}) failed after ${Date.now() - startedAt}ms: ${lastError}; ` +
            `automatic wakes are refused for ${formatRetryDelay(wakeRetryDelayMs(failures))}`
        )
        throw err
      }
      refusals.delete(resourceId)
    })().finally(() => {
      inFlightWakes.delete(resourceId)
    })

    inFlightWakes.set(resourceId, promise)
    return promise
  }
}

// The postgres resource an app or worker reaches directly, or null. Both
// kinds hand their process the database's CONTAINER name on the project
// network (databaseUrlFor in packages/app/src/app.ts, hyperdriveUrl in
// packages/worker/src/worker.ts), deliberately bypassing the wake proxy, so
// the proxy can neither wake that database for them nor see their pool as
// activity. The daemon keeps the pair together instead, in two places that
// both read this: wakeBoundDatabase below, and the hibernator's
// hasAwakeDependent (packages/cli/src/daemon/hibernator.ts).
//
// A binding to an id that is gone or is not a postgres counts as no binding,
// the same reading resolveDatabaseUrl gives it when it decides whether the
// app gets a DATABASE_URL at all.
export function boundDatabase(ctx: DaemonContext, resource: Resource): PostgresResource | null {
  if (resource.kind !== 'app' && resource.kind !== 'worker') {
    return null
  }
  const id = resource.config.databaseResourceId
  if (id === null) {
    return null
  }
  const database = ctx.store.getResource(id)
  return database !== null && database.kind === 'postgres' ? database : null
}

// Wakes the database an app or worker is bound to, if it is not already
// running, through the one wake function: so a concurrent connection to the
// same database shares the start, a database that has been failing is
// refused on its own backoff schedule rather than started once per app wake,
// and a snapshot fence on the project is honoured. Called by buildWake above
// and by startResourceRoute (packages/cli/src/daemon/routes.ts), the two
// paths that start a resource on demand; a deploy starts its container
// through the kind's deploy function and does not come through here.
//
// A database already `running` is left alone rather than handed to the wake
// function, which would flip it through `starting` and re-probe it for
// nothing on every app wake.
//
// A failure is rethrown naming both resources, because the person reading it
// asked for the app and would otherwise be shown an error about a container
// they never mentioned. A HobbyError's message is kept whole, since the
// router would have sent it on the wire as it is anyway. Anything else goes
// through redactWakeError first, for the reason that function exists: a
// plain Error from the runtime would otherwise have been hidden as
// `internal` by the router, and wrapping it is what puts it on the wire.
export async function wakeBoundDatabase(ctx: DaemonContext, resource: Resource): Promise<void> {
  const database = boundDatabase(ctx, resource)
  if (database === null || database.state === 'running') {
    return
  }
  try {
    await getOrCreateWake(ctx)(database.id)
  } catch (err) {
    const project = ctx.store.getProject(resource.projectId)
    const prefix = project === null ? '' : `${project.name}/`
    const message =
      err instanceof HobbyError ? err.message : redactWakeError(err instanceof Error ? err.message : String(err))
    throw new HobbyError(
      err instanceof HobbyError ? err.code : 'wake_failed',
      `${prefix}${resource.name} was not started because its database ${prefix}${database.name} did not wake: ${message}`,
      err instanceof HobbyError ? err.hint : `\`hobby logs ${prefix}${database.name}\` shows what it printed`
    )
  }
}

// The refusal buildWake throws for a resource whose retry time has not come.
// The command is in the message and not only the hint because the HTTP
// router renders err.message alone (http.ts's resolveAndWake; errorMessage in
// packages/proxy/src/proxy.ts shows the hint too). The retry time is in the
// message for the same reason: whoever reads this in an application's log
// needs to know whether waiting is enough, and it is, if the cause was
// transient. Both the relative and the absolute time are given because a log
// line is often read long after it was written, when "another 4m 0s" alone
// no longer means anything.
function refusedWakeError(target: string, refusal: WakeRefusal, now: number): HobbyError {
  const times = refusal.failures === 1 ? 'failed' : `failed ${refusal.failures} times in a row`
  return new HobbyError(
    'wake_failed',
    `a wake of ${target} ${times}, so it is not woken automatically for another ${formatRetryDelay(refusal.retryAt - now)} (until ${new Date(refusal.retryAt).toISOString()}); fix the cause and wait, or run \`hobby wake ${target}\` to retry it now`,
    `the last start failed with: ${refusal.lastError}; \`hobby logs ${target}\` shows what it printed`
  )
}

// One entry per resource whose most recent wake through buildWake failed.
// failures counts consecutive failed wakes (a success deletes the entry, so
// the count restarts); retryAt is epoch milliseconds, the first moment an
// automatic wake is let through again; lastError is the failed start's own
// message, passed through redactWakeError (packages/cli/src/daemon/wake-backoff.ts)
// because it is repeated on the wire for as long as the entry lives.
export interface WakeRefusal {
  failures: number
  retryAt: number
  lastError: string
}

const refusalRegistry = new WeakMap<DaemonContext, Map<string, WakeRefusal>>()

// One map per DaemonContext (so per daemon lifetime, and per test). See
// buildWake's comment for why this, and not the store's `failed` state, is
// what refuses.
function wakeRefusals(ctx: DaemonContext): Map<string, WakeRefusal> {
  let map = refusalRegistry.get(ctx)
  if (map === undefined) {
    map = new Map()
    refusalRegistry.set(ctx, map)
  }
  return map
}

// Read by both front doors (ProxyDeps.isWakeRefused, HttpProxyDeps.isWakeRefused)
// so a refused client gets its answer with no wake call and no dial. False
// once the retry time has passed, even though the entry is still there: that
// is what lets the next connection through to make the one retry attempt,
// and buildWake applies the same comparison, against the same clock, when it
// is reached.
export function isWakeRefused(ctx: DaemonContext, resourceId: string): boolean {
  const refusal = wakeRefusals(ctx).get(resourceId)
  return refusal !== undefined && (ctx.wakeClock ?? Date.now)() < refusal.retryAt
}

// The entry itself, for display (toWireResource in packages/cli/src/daemon/wire.ts).
// Returned whether or not its retry time has passed: a resource that failed
// three times and is waiting for its next connection to be retried is worth
// showing, and a retryAt in the past is how a reader tells that apart from
// one that is still refusing. A copy, so a caller cannot edit the schedule.
export function getWakeRefusal(ctx: DaemonContext, resourceId: string): WakeRefusal | null {
  const refusal = wakeRefusals(ctx).get(resourceId)
  return refusal === undefined ? null : { ...refusal }
}

// The explicit clear: called by startResourceRoute before it starts the
// resource, which is what `hobby wake` means. Resets the count as well as
// the retry time, so a failure after it starts the schedule from 30 seconds.
export function clearWakeRefusal(ctx: DaemonContext, resourceId: string): void {
  wakeRefusals(ctx).delete(resourceId)
}

const wakeRegistry = new WeakMap<DaemonContext, (resourceId: string) => Promise<void>>()

// Per-context, keyed by project id: a hold on the project by a snapshot or
// restore, with a promise that settles when it is released. Same
// WeakMap-per-context shape as wakeRegistry above, for the same reason (one
// daemon, one map; every test's fresh ctx gets its own). A module value
// rather than a DaemonContext field so that the dozens of hand-built contexts
// across the test suites do not all have to learn about it.
//
// `blocksWake` is what separates the two kinds of hold. Both are the same
// mutual exclusion, and both live in this one map for exactly that reason:
// an online snapshot (holdProjectExclusive) and a quiescing snapshot or an
// in-place restore (holdProjectAsleep) of the same project must refuse each
// other, and two maps would be two locks that each think they are the only
// one. Only a hold that stopped something has anything to fence the wake
// path against.
//
// `what` names the operation for the two messages a hold can cause: the
// refusal of a second hold, and the error a fenced wake gets when the
// operation could not bring its resource back. `failures` is filled by the
// release function (see holdProject): resource id to the message of the
// start that failed, for each resource the operation stopped and could not
// start again.
interface ProjectHold {
  fence: Promise<void>
  blocksWake: boolean
  what: string
  failures: Map<string, string>
}

// What releases a hold. `failures`, when given, names the resources the
// operation stopped and could not start again, each with the message of
// its failed start: a wake waiting on the fence for one of those is
// answered with that message (buildWake) instead of making another start
// attempt of its own.
export type ReleaseHold = (failures?: ReadonlyMap<string, string>) => void

// The error a fenced wake gets for a resource the operation holding its
// project stopped and could not start again. Named for the operation, so a
// client that connected during `hobby pg config set` reads that its
// database did not come back from the settings change, not that some
// unexplained wake failed.
function heldRestartFailed(target: string, what: string, message: string): HobbyError {
  return new HobbyError(
    'wake_failed',
    `${target} was restarted by ${what}, and did not come back: ${message}`,
    `\`hobby logs ${target}\` shows what it printed; \`hobby wake ${target}\` tries again`
  )
}

const projectHolds = new WeakMap<DaemonContext, Map<string, ProjectHold>>()

// A second hold on the same project is refused outright rather than queued:
// two snapshots, or a snapshot and a restore, interleaving on one project
// means the first to finish resumes resources while the second is still
// copying them, and there is no ordering of the two that is safe. That holds
// for an online snapshot too, even though it resumes nothing: an in-place
// restore swapping the data directory out from under a pg_basebackup, or a
// quiesce stopping the database it is reading, would each fail it at best.
function holdProject(ctx: DaemonContext, projectId: string, projectName: string, blocksWake: boolean, what: string): ReleaseHold {
  let holds = projectHolds.get(ctx)
  if (holds === undefined) {
    holds = new Map()
    projectHolds.set(ctx, holds)
  }
  const existing = holds.get(projectId)
  if (existing !== undefined) {
    throw new HobbyError(
      'conflict',
      `${existing.what} of ${projectName} is already in progress`,
      'wait for it to finish, then try again'
    )
  }
  let release: () => void = () => {}
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  const hold: ProjectHold = { fence, blocksWake, what, failures: new Map() }
  holds.set(projectId, hold)
  const held = holds
  return (failures) => {
    // Recorded before the fence settles, so every waiter reads them.
    for (const [id, message] of failures ?? []) {
      hold.failures.set(id, message)
    }
    if (held.get(projectId) === hold) {
      held.delete(projectId)
    }
    release()
  }
}

// Holds every resource in a project asleep against the wake path until the
// returned release function is called. quiesce
// (packages/cli/src/daemon/snapshots.ts) stops what is running, but stopping
// is not enough on its own: the proxy wakes anything a client connects to,
// and an application's connection pool reconnects the instant quiesce drops
// its connections. The activity guard passes a pool that is connected and
// idle, so the most ordinary install there is (an app with a pool pointed at
// its database) would otherwise get its database woken back up in the middle
// of the clone that was meant to be of a stopped one.
//
// Refused while any other hold on the project exists (holdProject above).
//
// Covers getOrCreateWake (the Postgres proxy, the HTTP router and the query
// route all go through it) and startResourceRoute's explicit wake
// (packages/cli/src/daemon/routes.ts, through waitForProjectAwakeable
// below). It does not cover a queue's enqueue endpoint or delivery tick,
// which write messages.sqlite without waking anything; docs/backups/CLAUDE.md
// records that gap.
//
// `what` names the operation ("a settings change", "a branch"): it is what
// a second hold's refusal and a failed restart's error call it. The default
// is the wording every hold used before it was a parameter.
export function holdProjectAsleep(
  ctx: DaemonContext,
  projectId: string,
  projectName: string,
  what = 'a snapshot or restore'
): ReleaseHold {
  return holdProject(ctx, projectId, projectName, true, what)
}

// The same mutual exclusion as holdProjectAsleep, and nothing else: wakes
// pass straight through. Taken by an online snapshot (takeOnlineSnapshot,
// packages/cli/src/daemon/snapshots.ts), which stops nothing and copies a
// running database with pg_basebackup, so a wake arriving meanwhile is
// ordinary traffic rather than a hot copy in the making. Holding wakes there
// would turn "a snapshot with no pause" into a snapshot that pauses every
// sleeping resource in the project for the length of the copy.
export function holdProjectExclusive(
  ctx: DaemonContext,
  projectId: string,
  projectName: string,
  what = 'a snapshot or restore'
): ReleaseHold {
  return holdProject(ctx, projectId, projectName, false, what)
}

// What a wake of a resource in this project must wait for, if anything:
// only a hold that blocks wakes. The hold itself rather than only its
// fence, so the waiter can read the failures its release recorded.
function wakeFence(ctx: DaemonContext, projectId: string): ProjectHold | undefined {
  const hold = projectHolds.get(ctx)?.get(projectId)
  return hold?.blocksWake === true ? hold : undefined
}

// Whether any operation holds this project right now, of either kind. Read
// by the hibernator (tick in packages/cli/src/daemon/hibernator.ts), which
// leaves a held project's resources alone: a settings change or a quiesce
// is stopping and starting them on purpose, and an online snapshot is
// copying one that must stay up, and a sleep landing in the middle of any
// of those would race the operation's own stop or start.
export function isProjectHeld(ctx: DaemonContext, projectId: string): boolean {
  return projectHolds.get(ctx)?.has(projectId) === true
}

// For a caller that starts a resource without going through the wake
// function above (startResourceRoute): the same wait, and nothing else.
// Given a resource id, it also waits out that resource's own hold
// (holdResourceWakes), so `hobby wake` during a worker swap waits for the
// swap rather than starting a second container under the same name.
export async function waitForProjectAwakeable(ctx: DaemonContext, projectId: string, resourceId?: string): Promise<void> {
  const hold = wakeFence(ctx, projectId)
  if (hold !== undefined) {
    await hold.fence
  }
  if (resourceId !== undefined) {
    const own = resourceWakeFence(ctx, resourceId)
    if (own !== undefined) {
      await own.fence
    }
  }
}

// Per-context, keyed by resource id: the one-resource counterpart of
// projectHolds, taken by a redeploy of a running worker (swapWorker,
// packages/worker/src/worker.ts, through DaemonContext.holdResourceWakes).
// The same ProjectHold record and the same fence semantics in buildWake, so
// a waiter reads `running` and goes on, or reads the failure the release
// recorded and is told the worker did not come back. Narrower than a project
// hold on purpose: the worker's in-flight requests may need its database
// woken while it drains, and a project hold would make that wake wait on the
// very drain that is waiting for it.
const resourceHolds = new WeakMap<DaemonContext, Map<string, ProjectHold>>()

export function holdResourceWakes(ctx: DaemonContext, resourceId: string, what: string): ReleaseHold {
  let holds = resourceHolds.get(ctx)
  if (holds === undefined) {
    holds = new Map()
    resourceHolds.set(ctx, holds)
  }
  const existing = holds.get(resourceId)
  if (existing !== undefined) {
    throw new HobbyError('conflict', `${existing.what} of this resource is already in progress`, 'wait for it to finish, then try again')
  }
  let release: () => void = () => {}
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  const hold: ProjectHold = { fence, blocksWake: true, what, failures: new Map() }
  holds.set(resourceId, hold)
  const held = holds
  return (failures) => {
    for (const [id, message] of failures ?? []) {
      hold.failures.set(id, message)
    }
    if (held.get(resourceId) === hold) {
      held.delete(resourceId)
    }
    release()
  }
}

function resourceWakeFence(ctx: DaemonContext, resourceId: string): ProjectHold | undefined {
  return resourceHolds.get(ctx)?.get(resourceId)
}

// Whether a resource's own hold is taken right now. Read by the cron
// scheduler (tickCrons, packages/cli/src/daemon/crons.ts), which leaves a
// firing due during a worker swap for its next tick instead of counting it
// as missed.
export function isResourceWakeHeld(ctx: DaemonContext, resourceId: string): boolean {
  return resourceHolds.get(ctx)?.has(resourceId) === true
}

// Memoized per DaemonContext in a WeakMap, the same pattern
// studio/routes.ts uses for its own per-context session state: this is what
// lets createProxyDeps (below, the proxy's own caller) and
// packages/cli/src/daemon/routes.ts's queryRoute (POST
// /v1/resources/:id/query) share the exact same wake function, and the
// exact same in-flight map, whenever they are handed the same ctx, which in
// production they always are, one DaemonContext per running daemon. That is
// what makes the query route's wake genuinely "the same idempotent wake
// path the proxy uses" rather than a second, independent implementation of
// the same idea: a client connecting through the proxy and Studio calling
// the query route for the same sleeping resource at the same moment await
// the one real startPostgres call in flight, not two. A fresh ctx (every
// test's own buildContext()) gets its own independent function and map, so
// tests stay isolated from each other and from production.
export function getOrCreateWake(ctx: DaemonContext): (resourceId: string) => Promise<void> {
  let wake = wakeRegistry.get(ctx)
  if (wake === undefined) {
    wake = buildWake(ctx)
    wakeRegistry.set(ctx, wake)
  }
  return wake
}

// The real ProxyDeps the wake-on-connect proxy runs against, bound to this
// DaemonContext. Task 4 left this exact wiring as Task 7's to do (see
// task-4-report.md's "What Task 7 must wire"): resolve looks a project up
// by the routing key's project segment and returns its resource's running
// host, port and database; wake calls startPostgres, which already waits
// for real readiness before resolving, satisfying ProxyDeps.wake's
// contract that it must not resolve until Postgres is actually accepting
// connections.
// One limiter per daemon, shared by every proxy listener (one per bind
// address, server.ts's startProxyOn), so a scanner hitting the box on two
// addresses still gets one log line a minute, not one per listener.
const refusalLimiters = new WeakMap<DaemonContext, RefusalLimiter>()

// The daemon log line for an allowlist refusal, rate limited (access.ts in
// @hobby.sh/proxy). Exported for its test.
export function logAccessRefusal(ctx: DaemonContext, refusal: AccessRefusal, log: (line: string) => void = console.error): void {
  let limiter = refusalLimiters.get(ctx)
  if (limiter === undefined) {
    limiter = new RefusalLimiter()
    refusalLimiters.set(ctx, limiter)
  }
  const verdict = limiter.admit(refusal.address ?? '(unknown)')
  if (verdict.log) log(refusalLogLine(refusal, verdict.key, verdict.suppressed))
}

export function createProxyDeps(ctx: DaemonContext): ProxyDeps {
  return {
    resolve: async (projectName: string, databaseSegment: string | null = null) =>
      resolveProxyTarget(ctx.store, projectName, databaseSegment),
    wake: getOrCreateWake(ctx),
    isWakeRefused: (resourceId: string) => isWakeRefused(ctx, resourceId),
    // Read per connection, so `hobby allow` takes effect on the next
    // connection with no restart. A project that does not exist has no
    // allowlist, and resolve then answers "unknown database" as before.
    allowlist: (projectName: string) => allowlistOf(ctx.store, projectName),
    onAccessRefused: (refusal: AccessRefusal) => logAccessRefusal(ctx, refusal),
    activity: ctx.activity,
  }
}

// `<resource>.<project>.<domain>` split back into its two names.
//
// Exactly two labels ahead of the domain, never a wildcard match on the
// leftmost label alone: `a.b.c.blog.localhost` must not resolve to project
// `blog`, because accepting extra labels would let one deployed app be
// reached under names that look like other people's subdomains.
//
// Exported for its own tests: this is pure string handling with no store, no
// clock and no I/O, and it is the one place a hostname becomes a routing
// decision.
export function parseAppHostname(
  hostname: string,
  domain: string
): { project: string; resource: string } | null {
  const suffix = `.${domain.toLowerCase()}`
  const lower = hostname.toLowerCase()
  if (!lower.endsWith(suffix) || lower.length === suffix.length) {
    return null
  }
  const labels = lower.slice(0, -suffix.length).split('.')
  if (labels.length !== 2) {
    return null
  }
  const [resource, project] = labels
  if (resource === undefined || project === undefined || resource === '' || project === '') {
    return null
  }
  return { project, resource }
}

// The HTTP wake router's view of the world, bound to this DaemonContext.
// Mirrors createProxyDeps above: resolve reads the store, wake is the same
// memoized, de-duplicated wake the Postgres proxy and the query route
// already share, and activity is the same tracker hibernation reads. One
// wake path for every kind and every protocol is the point.
export function createHttpProxyDeps(ctx: DaemonContext): HttpProxyDeps {
  async function resolve(hostname: string): Promise<HttpTarget | null> {
    const parsed = parseAppHostname(hostname, ctx.config.domain)
    if (parsed === null) {
      return null
    }
    const project = ctx.store.getProjectByName(parsed.project)
    if (project === null) {
      return null
    }

    // Same refusal as the Postgres proxy's, for the same reason: a released
    // project's containers belong to the user's own compose stack now, and
    // waking one here would start a second copy of something already
    // running. Thrown rather than returned as null so the router can render
    // 503 with this reason rather than a bare 404, which would read as "you
    // never deployed this".
    if (project.releasedAt != null) {
      throw new HobbyError(
        'conflict',
        `project ${parsed.project} was released and is no longer managed by hobby`,
        `run \`hobby adopt ${parsed.project}\` to take it back`
      )
    }

    const resource = ctx.store.getResourceByName(project.id, parsed.resource)
    if (resource === null) {
      return null
    }
    // Only compute kinds serve HTTP. A postgres resource has a hostname
    // shaped like this one by accident of the naming scheme, and routing a
    // browser to port 5432 would hand it a Postgres wire protocol error.
    if (resource.kind !== 'app' && resource.kind !== 'worker') {
      return null
    }

    // Same shape as the released-project refusal just above: thrown, not
    // returned as null. Returning null renders 404 "nothing is deployed at
    // this hostname" (packages/proxy/src/http.ts:242), which is false here.
    // Something IS at this hostname: a row exists, it was created
    // deliberately (Task 4's createAppResource / createWorkerResource), and
    // it owns the name. Throwing renders 503 with this message
    // (packages/proxy/src/http.ts:246), and leaves allowHostname's catch
    // below free to still return true so a certificate can be issued before
    // any code ships.
    //
    // The whole sentence, command included, lives in the message argument
    // because resolveAndWake reads err.message alone
    // (packages/proxy/src/http.ts:174); hint is for API callers that read
    // HobbyError.toWire() (packages/core/src/errors.ts:59-66) rather than a
    // browser body. The command shape matches deployApp's identical usage
    // error (packages/app/src/app.ts:434-438) and deployWorker's
    // (packages/worker/src/worker.ts:545-549), so the proxy and the CLI
    // never disagree about how to fix this.
    if (resource.state === 'undeployed') {
      const command = `hobby deploy <path> --project ${project.name} --name ${resource.name}`
      throw new HobbyError(
        'conflict',
        `${hostname} has no code deployed yet, run \`${command}\` from the directory holding its code`,
        `run \`${command}\` from the directory holding its code`
      )
    }

    return {
      resourceId: resource.id,
      host: '127.0.0.1',
      port: resource.config.hostPort,
      state: resource.state,
    }
  }

  // Caddy's on-demand TLS gate. Deliberately the same lookup as resolve, so
  // there is exactly one definition of "a hostname this box serves", and
  // deliberately swallowing the released-project refusal: a released project
  // is a reason not to route a request, not a reason to refuse a
  // certificate for a name that genuinely belongs to this box.
  async function allowHostname(hostname: string): Promise<boolean> {
    try {
      return (await resolve(hostname)) !== null
    } catch {
      return true
    }
  }

  return {
    resolve,
    allowHostname,
    wake: getOrCreateWake(ctx),
    isWakeRefused: (resourceId: string) => isWakeRefused(ctx, resourceId),
    activity: ctx.activity,
  }
}
