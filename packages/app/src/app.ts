// The `app` resource kind: a container the user brought, given a hostname,
// slept when idle and woken by the first HTTP request.
//
// Stateless by ADR 0007. No volume is attached and none will be until Phase
// 3, so everything an app needs to survive a restart lives in a sibling
// postgres resource. That is not a limitation we are apologising for: it is
// what keeps volume lifecycle, backup and branching interactions out of the
// hardest phase.

import { setTimeout as delay } from 'node:timers/promises'
import {
  HobbyError,
  routingKeyFor,
  validateName,
  type ActivitySink,
  type AppConfig,
  type AppResource,
  type ComputeRuntime,
  type ContainerSpec,
  type HobbyConfig,
  type Paths,
  type PostgresResource,
  type Project,
  type Resource,
  type ResourceId,
  type Store,
  DEFAULT_SLEEP_MODE,
  allocateHostPort,
  pruneImageTags,
  removeImageTags,
} from '@hobby.sh/core'
import { buildAppImage, buildRepository, buildTag, type AppSource } from './build.js'
import { logTail, tcpProbe, waitListening, type WaitReadyResult } from './readiness.js'

export interface AppDeps {
  store: Store
  runtime: ComputeRuntime
  paths: Paths
  config: HobbyConfig
  activity?: ActivitySink
  // Test seam, same shape and reasoning as PgDeps.probeFactory: without it
  // every test against a fake runtime would wait out a real TCP timeout
  // against a port with nothing behind it.
  //
  // Named appProbeFactory, not probeFactory, and the collision is the reason.
  // One DaemonContext is passed structurally to every kind's functions (see
  // packages/cli/src/daemon/context.ts), so two kinds cannot both claim the
  // same field name for differently typed seams. Each kind namespaces its
  // own.
  appProbeFactory?: (config: AppConfig) => () => Promise<boolean>
  // Test seam for the clock that names an image tag. Production uses
  // Date.now; a test needs the tag to be predictable.
  now?: () => number
  // Test seam for the drain wait between moving the route to a new
  // container and stopping the old one (rollOver). Production waits for
  // real; a test records the call so it can assert the order of events
  // without spending the drain period. Namespaced for the same reason as
  // appProbeFactory.
  appDrainWait?: (ms: number) => Promise<void>
}

// Clear of the postgres range (15432 to 25432, see packages/pg) so a glance
// at `docker ps` or `lsof` tells you which kind of thing owns a port.
const PORT_RANGE_FROM = 25433
const PORT_RANGE_TO = 35432
// Exported for the one other place that allocates an app's port: a snapshot
// restored into a new project (rewriteConfig, packages/cli/src/daemon/snapshots.ts),
// which must land in the same range for the reason just above.
export const APP_PORT_RANGE = { from: PORT_RANGE_FROM, to: PORT_RANGE_TO } as const

// Shorter than the 30 seconds Postgres gets. A web process that has not bound
// its port in ten seconds is not slow, it is broken or listening on the wrong
// address, and the error message below is more useful than more waiting.
const STOP_TIMEOUT_SEC = 10

// How long a redeploy of a running app keeps the previous container up after
// the route has moved to the new one (rollOver). Requests the HTTP router
// already dialed to the old container's port finish on it; ten seconds covers
// an ordinary request with room, and `docker stop`'s own SIGTERM grace
// (STOP_TIMEOUT_SEC) follows it for a process that drains on SIGTERM.
// Overridden by HobbyConfig.deployDrainMs (HOBBY_DEPLOY_DRAIN_MS).
export const DEFAULT_DEPLOY_DRAIN_MS = 10_000

// The suffix that tells a rolling deploy's second container name from the
// first. An underscore because resource names cannot contain one
// (validateName: ^[a-z][a-z0-9-]{1,62}$), so `hobby-blog-web_b` can never be
// the plain container name of some other resource called `web-b`, which a
// hyphen would allow. Docker accepts it ([a-zA-Z0-9][a-zA-Z0-9_.-]+).
const ALTERNATE_SUFFIX = '_b'

// A running app's redeploy alternates between two container names, so the
// new one can exist beside the old one (rollOver). The name in use is the
// one recorded in config.containerName, which every other path (start, stop,
// logs, rm, env, reconcile, snapshots) already reads, so nothing derives it
// from the resource name and nothing needs renaming afterwards. Pure string
// work on the current name rather than on the project and resource names, so
// a container named by an older daemon or by a snapshot restore alternates
// the same way.
export function alternateContainerName(current: string): string {
  return current.endsWith(ALTERNATE_SUFFIX) ? current.slice(0, -ALTERNATE_SUFFIX.length) : `${current}${ALTERNATE_SUFFIX}`
}

function appHostname(project: string, resource: string, domain: string): string {
  return `${resource}.${project}.${domain}`.toLowerCase()
}

// The hostname a container uses to reach the host it runs on. Docker Desktop
// and OrbStack provide it and route it to the host's loopback; on Linux it
// exists only because containerSpec maps it with `--add-host ...:host-gateway`
// to the bridge gateway of the project's network, which is also where the
// daemon binds a proxy listener (server.ts). The worker kind's producer
// shim reaches the enqueue listener the same way, and the research behind
// both is docs/queues/research/2026-08-22-the-producer-path-on-real-linux.md.
export const HOST_FROM_CONTAINER = 'host.docker.internal'

// The connection string an app gets for its sibling database, aimed at the
// wake-on-connect PROXY, not at the database container (issue #53). The
// previous shape, `hobby-blog-primary:5432` on the project network, went
// straight to the container, so the app could neither wake its own
// database (its queries failed with ENOTFOUND while Postgres slept) nor
// keep it awake (the proxy is the activity sensor, and traffic that does
// not pass through it is never counted, so the database slept under an app
// that was querying it every eight seconds). Through the proxy, the app's
// connection is a connection like any other: it wakes the database, and
// its open pool keeps it awake for as long as the app is awake. The
// routing key is the same one `hobby connect` prints (core's
// routingKeyFor), so a second postgres in the project is reached too.
function databaseUrlFor(deps: AppDeps, project: Project, sibling: PostgresResource): string {
  const user = encodeURIComponent(sibling.config.superuser)
  const password = encodeURIComponent(sibling.config.password)
  return `postgres://${user}:${password}@${HOST_FROM_CONTAINER}:${deps.config.proxyPort}/${routingKeyFor(project.name, sibling.name)}`
}

function resolveDatabaseUrl(deps: AppDeps, databaseResourceId: ResourceId | null): string | null {
  if (databaseResourceId === null) {
    return null
  }
  const sibling = deps.store.getResource(databaseResourceId)
  if (sibling === null || sibling.kind !== 'postgres') {
    return null
  }
  const project = deps.store.getProject(sibling.projectId)
  if (project === null) {
    return null
  }
  return databaseUrlFor(deps, project, sibling)
}

// Built fresh on every start rather than stored, so a password rotation or a
// renamed database is picked up on the next wake instead of being frozen into
// a container's environment at create time. The container itself is recreated
// whenever this changes, see ensureContainer below.
function containerSpec(deps: AppDeps, config: AppConfig, network: string): ContainerSpec {
  if (config.image === null) {
    throw new HobbyError(
      'internal',
      `resource ${config.containerName} has no image, so there is nothing to start`,
      'this is a bug: a resource with no image should be in state undeployed and should never reach a start path'
    )
  }
  const databaseUrl = resolveDatabaseUrl(deps, config.databaseResourceId)
  return {
    name: config.containerName,
    image: config.image,
    env: {
      // The one thing we ask of the user's image, and the readiness failure
      // below says so in those words when it is not honoured.
      PORT: String(config.containerPort),
      ...config.env,
      // After config.env, not before: a bound database is the authoritative
      // DATABASE_URL, and an env file copied from a laptop that still says
      // localhost must not quietly point the app somewhere else.
      ...(databaseUrl === null ? {} : { DATABASE_URL: databaseUrl }),
    },
    ports: [{ host: config.hostPort, container: config.containerPort }],
    binds: [],
    network,
    // What makes DATABASE_URL's hostname resolve on Linux. See
    // HOST_FROM_CONTAINER; harmless on macOS, where docker already provides
    // the name and this restates the same address.
    extraHosts: databaseUrl === null ? [] : [{ name: HOST_FROM_CONTAINER, address: 'host-gateway' }],
  }
}

// The failure the user will actually hit, spelled out. A process that binds
// 127.0.0.1 inside its own container is unreachable from the host no matter
// how healthy it is, and "readiness timed out" sends people looking at the
// wrong thing for an hour.
function notListening(config: AppConfig, waitedMs: number): HobbyError {
  return new HobbyError(
    'wake_timeout',
    `${config.containerName} did not start listening on port ${config.containerPort} within ${waitedMs}ms`,
    'the process inside the container must listen on $PORT and on 0.0.0.0, not on 127.0.0.1: a loopback bind inside a container is unreachable from outside it. `hobby logs` shows what it printed.'
  )
}

// A container that exited before it ever listened (issue #55). Reported as
// wake_failed, not wake_timeout: the process said no, and the loopback hint
// above would send the user to the wrong place. The last lines it printed
// ride along in the hint, because `hobby logs` is exactly what they would
// run next.
async function exitedOnBoot(deps: AppDeps, config: AppConfig, result: WaitReadyResult): Promise<HobbyError> {
  const code = result.exited?.exitCode
  const tail = await logTail(deps.runtime.logs.bind(deps.runtime), config.containerName)
  return new HobbyError(
    'wake_failed',
    `${config.containerName} exited${code === null || code === undefined ? '' : ` with code ${code}`} after ${result.waitedMs}ms, before it started listening on port ${config.containerPort}`,
    tail.length === 0
      ? 'the process inside the container crashed on boot and printed nothing. `hobby logs` shows anything it prints on the next attempt.'
      : `the process inside the container crashed on boot. the last lines it printed:\n${tail}`
  )
}

// The one failure translation for every readiness wait in this file: exited
// first, since a crash is also "not ready", then the plain timeout.
async function notReady(deps: AppDeps, config: AppConfig, result: WaitReadyResult): Promise<HobbyError> {
  return result.exited !== undefined ? exitedOnBoot(deps, config, result) : notListening(config, result.waitedMs)
}

// ensureCreated is a no-op for a container that already exists, which is
// correct for postgres (its spec never changes) and wrong here: a redeploy
// changes the image, and binding a new sibling database changes DATABASE_URL.
// So the desired spec is compared against what was created and the container
// is replaced when they differ. Cheap, since it only happens on an actual
// change.
async function ensureContainer(deps: AppDeps, config: AppConfig, network: string): Promise<void> {
  const spec = containerSpec(deps, config, network)
  const status = await deps.runtime.inspect(config.containerName)
  if (status.exists) {
    // There is no `docker inspect` field that answers "was this created from
    // exactly this spec" without parsing the whole container definition, so
    // this compares against what the store says the image should be. A
    // deploy updates config.image and calls this, and the mismatch is what
    // triggers the replacement.
    return
  }
  await deps.runtime.ensureNetwork(network)
  await deps.runtime.ensureCreated(spec)
}

// Puts a serving container to rest: frozen by default, stopped when the box
// says so (HobbyConfig.sleepMode) or the runtime cannot freeze. Every path
// that leaves an app `sleeping` with a container that was just serving goes
// through here (a sleep, and the end of a create or an in-place deploy), so
// the first wake after a deploy is a thaw like every later one.
//
// Frozen, the process keeps its memory image, its open sockets and its
// clock, and the wake is `docker unpause` rather than a boot. Measured in
// docs/compute/research/2026-08-23-sleep-is-a-policy-not-a-runtime.md on a
// 1GB droplet: 1754ms against 3635ms for a cold start with a cold page
// cache, 2MB resident while asleep against 104MB awake.
//
// What a frozen container does not survive is the host or docker
// restarting. That needs no handling here: it comes back as an exited
// container, which startApp starts cold, exactly as before.
//
// A freeze that fails falls back to a stop rather than failing the sleep:
// asleep the slow way is still asleep, and the next wake handles either.
// The one reclaim image is hobby's own postgres image, which every box with
// a database has and which has a shell. Never the app's: the reclaim runs
// its image privileged with the host's cgroup tree mounted (reclaimFrozen,
// packages/core/src/docker.ts), and an app's image is somebody else's code
// that has only ever run unprivileged. A box with no database image keeps
// the frozen memory resident, which freeze reports and the line below logs.
async function restContainer(deps: AppDeps, config: AppConfig): Promise<void> {
  const mode = deps.config.sleepMode ?? DEFAULT_SLEEP_MODE
  if (mode === 'freeze' && deps.runtime.freeze !== undefined) {
    try {
      const result = await deps.runtime.freeze(config.containerName, {
        reclaimImages: [deps.config.image],
      })
      if (!result.reclaimed) {
        console.error(
          `app: ${config.containerName} is frozen, but its memory was not pushed out (${result.detail ?? 'no reason given'}); it stays resident until the kernel reclaims it`
        )
      }
      return
    } catch (err) {
      console.error(`app: could not freeze ${config.containerName}, stopping it instead: ${errorMessage(err)}`)
    }
  }
  await deps.runtime.stop(config.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
}

async function replaceContainer(deps: AppDeps, config: AppConfig, network: string): Promise<void> {
  await deps.runtime.stop(config.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
  await deps.runtime.remove(config.containerName)
  await deps.runtime.ensureNetwork(network)
  await deps.runtime.ensureCreated(containerSpec(deps, config, network))
}

export interface CreateAppOptions {
  project: Project
  name: string
  // Exactly one of these. Source means "build my Dockerfile"; image means
  // "run this one, I built it elsewhere".
  source: AppSource | null
  image: string | null
  containerPort: number
  env: Record<string, string>
  databaseResourceId: ResourceId | null
  // Handed the build output when a source was built. The return type is the
  // resource alone and every caller reads it as one, so the logs travel by
  // callback rather than widening it (issue #93: `hobby deploy --verbose`
  // prints them on a first deploy too).
  onBuildLogs?: (logs: string) => void
}

export async function createAppResource(deps: AppDeps, opts: CreateAppOptions): Promise<AppResource> {
  validateName(opts.name)
  // Three valid shapes now, not two. A record with neither a source nor an
  // image is the Fly and Cloudflare model: the row, its id and its hostname
  // exist first, and code arrives later through deploy. What is still
  // refused is BOTH, which remains genuinely ambiguous.
  if (opts.source !== null && opts.image !== null) {
    throw new HobbyError(
      'usage',
      'an app takes either a build source or a prebuilt image, not both',
      'pass a directory containing a Dockerfile, or an image reference, or neither to create the record and deploy into it later'
    )
  }

  const now = deps.now ?? Date.now
  const hostPort = await allocateHostPort(deps.store, PORT_RANGE_FROM, PORT_RANGE_TO)
  const containerName = `hobby-${opts.project.name}-${opts.name}`

  // A record with no code: allocate its identity, write the row, do nothing
  // else. No build, no container, no probe, nothing to roll back.
  //
  // This deliberately reverses the invariant this function used to state,
  // that a build happens before the row exists so a broken Dockerfile leaves
  // nothing behind. That was right when creating and deploying were one act.
  // Now that a name and a hostname are published before any build, a failed
  // build leaving the record behind is the desired outcome: the user retries
  // the deploy, they do not recreate the app. See the spec's "The invariant
  // this reverses".
  if (opts.source === null && opts.image === null) {
    const config: AppConfig = {
      image: null,
      containerName,
      hostPort,
      containerPort: opts.containerPort,
      hostname: appHostname(opts.project.name, opts.name, deps.config.domain),
      source: null,
      env: opts.env,
      databaseResourceId: opts.databaseResourceId,
    }
    const created = deps.store.createResource({
      projectId: opts.project.id,
      kind: 'app',
      name: opts.name,
      config,
    })
    // setResourceState only writes the store; `created` is the pre-state
    // snapshot createResource handed back (state 'creating'), so the
    // resource is re-read rather than spread, the same way the built path
    // below re-reads `final` instead of trusting its own in-memory copy.
    deps.store.setResourceState(created.id, 'undeployed')
    const undeployed = deps.store.getResource(created.id)
    if (undeployed === null || undeployed.kind !== 'app') {
      throw new HobbyError('internal', `app ${created.id} vanished immediately after creation`)
    }
    return undeployed
  }

  // The build happens BEFORE the resource row exists. A Dockerfile that does
  // not compile should leave nothing behind at all: no row to clean up, no
  // allocated name, nothing for the user to `hobby rm` before retrying.
  let image = opts.image
  if (opts.source !== null) {
    const built = await buildAppImage(deps.runtime, {
      source: opts.source,
      tag: buildTag(opts.project.name, opts.name, now()),
    })
    image = built.tag
    opts.onBuildLogs?.(built.logs)
  }
  // The xor check above guarantees one of opts.source/opts.image was set:
  // if source was given, the build above just set image; otherwise
  // opts.image was already required non-null. The compiler cannot see
  // across that branch, so this is a real check, not a formality.
  if (image === null) {
    throw new HobbyError(
      'internal',
      `app ${opts.name} has no image after resolving source and image options`,
      'this is a bug: createAppResource validates exactly one of source or image is provided, and should have produced one by this point'
    )
  }

  const config: AppConfig = {
    image,
    containerName,
    hostPort,
    containerPort: opts.containerPort,
    hostname: appHostname(opts.project.name, opts.name, deps.config.domain),
    source: opts.source,
    env: opts.env,
    databaseResourceId: opts.databaseResourceId,
  }

  const resource = deps.store.createResource({
    projectId: opts.project.id,
    kind: 'app',
    name: opts.name,
    config,
  })

  try {
    await ensureContainer(deps, config, opts.project.networkName)
    await deps.runtime.start(containerName)

    const probe = (deps.appProbeFactory ?? defaultProbeFactory(deps))(config)
    const result = await waitListening({
      probe,
      pollMs: deps.config.readinessPollMs,
      timeoutMs: deps.config.wakeTimeoutMs,
      status: () => deps.runtime.inspect(containerName),
    })
    if (!result.ready) {
      deps.store.setResourceState(resource.id, 'failed')
      throw await notReady(deps, config, result)
    }

    // Proven to serve, then put straight back to sleep. Sleeping is the
    // correct resting state for a system whose whole premise is sleep, and
    // proving it boots at create time is what turns "the deploy succeeded but
    // the site is down" into an error at the moment the user is watching.
    await restContainer(deps, config)
    deps.store.setResourceState(resource.id, 'sleeping')
  } catch (err) {
    if (!(err instanceof HobbyError && (err.code === 'wake_timeout' || err.code === 'wake_failed'))) {
      deps.store.setResourceState(resource.id, 'failed')
    }
    // The container was created and started inside this try, and nothing
    // else will ever stop it: a `failed` resource is outside the
    // hibernator's `running` gate, and the app is not serving anyway. A
    // wrongport app that ignored $PORT used to sit in `docker ps` for hours
    // after its first deploy failed (issue #80), the same leak deployApp's
    // wasUndeployed branch already closes for a first deploy into an
    // existing row. Best effort: the readiness error is the one to keep.
    await removeContainerQuietly(deps, containerName)
    throw err
  }

  const final = deps.store.getResource(resource.id)
  if (final === null || final.kind !== 'app') {
    throw new HobbyError('internal', `app ${resource.id} vanished immediately after creation`)
  }
  return final
}

async function removeContainerQuietly(deps: AppDeps, containerName: string): Promise<void> {
  try {
    await deps.runtime.stop(containerName, { timeoutSec: STOP_TIMEOUT_SEC })
    await deps.runtime.remove(containerName)
  } catch {
    // Deliberately swallowed: a failure to clean up must not mask the
    // deploy error the user actually needs to see.
  }
}

function defaultProbeFactory(_deps: AppDeps): (config: AppConfig) => () => Promise<boolean> {
  return (config: AppConfig) => tcpProbe({ host: '127.0.0.1', port: config.hostPort, timeoutMs: 500 })
}

// True when the container was frozen and is now thawed, so there is nothing
// to start. False when it was not frozen, or was and could not be thawed, in
// which case it has been stopped and the caller starts it cold.
async function thawIfFrozen(deps: AppDeps, config: AppConfig): Promise<boolean> {
  const status = await deps.runtime.inspect(config.containerName)
  if (status.paused !== true) {
    return false
  }
  try {
    if (deps.runtime.thaw === undefined) {
      throw new Error('this runtime cannot thaw a container')
    }
    await deps.runtime.thaw(config.containerName)
    return true
  } catch (err) {
    console.error(`app: could not thaw ${config.containerName}, starting it cold instead: ${errorMessage(err)}`)
    await deps.runtime.stop(config.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
    return false
  }
}

export async function startApp(deps: AppDeps, resource: AppResource): Promise<void> {
  const project = deps.store.getProject(resource.projectId)
  if (project === null) {
    throw new HobbyError('internal', `app ${resource.id} has no owning project`)
  }

  deps.store.setResourceState(resource.id, 'starting')
  try {
    // A frozen container is thawed, not started: docker refuses to start a
    // paused container, and a thaw is the whole point of having frozen it.
    // What the container is decides this, not the sleep mode: a box switched
    // from freeze to stop still has frozen containers to wake. A thaw that
    // fails ends the container and falls through to the cold start below,
    // which is the same wake a stopped app has always had.
    if (!(await thawIfFrozen(deps, resource.config))) {
      await ensureContainer(deps, resource.config, project.networkName)
      await deps.runtime.start(resource.config.containerName)
    }
  } catch (err) {
    deps.store.setResourceState(resource.id, 'failed')
    throw err
  }

  const probe = (deps.appProbeFactory ?? defaultProbeFactory(deps))(resource.config)
  const result = await waitListening({
    probe,
    pollMs: deps.config.readinessPollMs,
    timeoutMs: deps.config.wakeTimeoutMs,
    status: () => deps.runtime.inspect(resource.config.containerName),
  })
  if (!result.ready) {
    // Same as startPostgres's stopAfterFailedStart (#59): a container left
    // running after a failed start makes every later start a no-op that
    // times out again. Best effort, the readiness error is the one to keep.
    await deps.runtime.stop(resource.config.containerName, { timeoutSec: STOP_TIMEOUT_SEC }).catch(() => undefined)
    deps.store.setResourceState(resource.id, 'failed')
    throw await notReady(deps, resource.config, result)
  }

  deps.store.setResourceState(resource.id, 'running')
  deps.store.touchResource(resource.id, new Date())
  // The idle clock starts at the wake, not at the first request that follows
  // it, for the same reason it does for postgres: a resource woken by
  // anything other than traffic would otherwise have no clock and never sleep.
  deps.activity?.touch(resource.id)
}

export async function stopApp(deps: AppDeps, resource: AppResource): Promise<void> {
  deps.store.setResourceState(resource.id, 'stopping')
  try {
    await restContainer(deps, resource.config)
  } catch (err) {
    deps.store.setResourceState(resource.id, 'failed')
    throw err
  }
  deps.store.setResourceState(resource.id, 'sleeping')
  deps.activity?.reset(resource.id)
}

// The second stage of sleep: a frozen container is stopped for real. Frozen
// is the right rest for an app someone will come back to in minutes, and the
// wrong one for an app nobody has touched in an hour, for two reasons that
// both get worse the longer it lasts. Its sockets stay open, and a connection
// pool to its database is a connection the proxy counts, so the database
// never sleeps under it (tick, packages/cli/src/daemon/hibernator.ts). And on
// a box with no swap its memory was never pushed out at all.
//
// The same state moves stopApp makes. `stopping` alone does not keep a wake
// out, since a wake never reads it: the hibernator calls this under the
// resource's wake hold (stopLongFrozen, packages/cli/src/daemon/
// hibernator.ts), and that is what makes a request arriving mid-stop wait.
// Resolves true when it stopped a frozen container, false when there was
// nothing frozen to stop.
export async function deepSleepApp(deps: AppDeps, resource: AppResource): Promise<boolean> {
  const current = deps.store.getResource(resource.id)
  if (current === null || current.kind !== 'app' || current.state !== 'sleeping') {
    return false
  }
  deps.store.setResourceState(resource.id, 'stopping')
  try {
    const status = await deps.runtime.inspect(current.config.containerName)
    if (status.paused !== true) {
      deps.store.setResourceState(resource.id, 'sleeping')
      return false
    }
    await deps.runtime.stop(current.config.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
  } catch (err) {
    // Still frozen, as far as anyone knows, and a frozen app is asleep and
    // wakeable. Recording `failed` here would take a working app out of
    // service over a stop that only ever was housekeeping.
    deps.store.setResourceState(resource.id, 'sleeping')
    throw err
  }
  deps.store.setResourceState(resource.id, 'sleeping')
  return true
}

// Same shape as destroyPostgres: every step is attempted, real failures are
// collected rather than swallowed, and the row is deleted last regardless,
// because a `failed` row with nothing left to tear down would otherwise be
// permanently stuck.
export async function destroyApp(deps: AppDeps, resource: AppResource): Promise<void> {
  const failures: string[] = []

  try {
    await deps.runtime.stop(resource.config.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
  } catch (err) {
    failures.push(`stop container: ${errorMessage(err)}`)
  }

  try {
    await deps.runtime.remove(resource.config.containerName)
  } catch (err) {
    failures.push(`remove container: ${errorMessage(err)}`)
  }

  // The other of the two names a rolling deploy alternates between. Normally
  // absent; present only if the daemon died between starting a new container
  // and stopping the old one (rollOver), which leaves one that no config
  // names. Quiet, because absent is the normal answer.
  await removeContainerQuietly(deps, alternateContainerName(resource.config.containerName))

  // Only images WE built. A user-supplied image reference may be shared
  // with anything else on the box, including their own work outside hobby,
  // and deleting it would be reaching well outside what destroying one
  // resource means. A null image means an undeployed app never built one in
  // the first place, which is a normal thing to destroy, not a bug: there is
  // simply nothing to remove. Every tag under the app's repository goes,
  // not just the one the config names: each deploy built a new tag and
  // kept the previous for rollback, and `hobby rm` used to leave all but
  // the last behind (issue #84).
  const image = resource.config.image
  if (resource.config.source !== null && image !== null) {
    const project = deps.store.getProject(resource.projectId)
    const repository = project === null ? image.slice(0, image.lastIndexOf(':')) : buildRepository(project.name, resource.name)
    failures.push(...(await removeImageTags(deps.runtime, repository, image)))
  }

  deps.store.deleteResource(resource.id)
  deps.activity?.reset(resource.id)

  if (failures.length > 0) {
    throw new HobbyError(
      'internal',
      `app ${resource.id} is no longer managed, but ${failures.length} teardown step(s) failed: ${failures.join('; ')}`,
      'a container or image may still remain and may need manual cleanup'
    )
  }
}

export interface DeployAppResult {
  resource: AppResource
  image: string
  logs: string
}

// Rebuild and replace, then prove it serves before calling it deployed.
//
// The container is replaced rather than restarted because its image and its
// environment are both fixed at create time. The previous image is left on
// disk: it is the only one known to have served, and a deploy that builds
// cleanly and then fails to listen needs something to go back to.
//
// Two paths after the build. An app that is serving right now is redeployed
// with no gap (rollOver): new container beside the old, route moved once the
// new one answers, old one stopped after a drain, and it stays `running`. Any
// other app (asleep, failed, never deployed) is replaced in place and left
// asleep, as before, since there is nothing serving to keep up.
export async function deployApp(
  deps: AppDeps,
  resource: AppResource,
  opts: DeployAppOptions = {}
): Promise<DeployAppResult> {
  // One deploy per app at a time. Two overlapping rolling deploys would both
  // pick the same alternate name, and the second would remove the first's
  // new container as a leftover. The resource is re-read inside the lock, so
  // a deploy that waited sees the config the previous one committed (its new
  // container name and port), not the snapshot its caller read beforehand.
  return withDeployLock(resource.id, async () => {
    const fresh = deps.store.getResource(resource.id)
    return deployAppLocked(deps, fresh !== null && fresh.kind === 'app' ? fresh : resource, opts)
  })
}

const deployChains = new Map<ResourceId, Promise<void>>()

async function withDeployLock<T>(id: ResourceId, fn: () => Promise<T>): Promise<T> {
  const previous = deployChains.get(id) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = previous.then(() => mine)
  deployChains.set(id, chained)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (deployChains.get(id) === chained) {
      deployChains.delete(id)
    }
  }
}

export interface DeployAppOptions {
  source?: AppSource
  env?: Record<string, string>
  containerPort?: number
  databaseResourceId?: ResourceId | null
}

async function deployAppLocked(
  deps: AppDeps,
  resource: AppResource,
  // containerPort and databaseResourceId: given, they replace the app's
  // (issue #81: `hobby deploy --port` and `--database` on a redeploy used
  // to be silently dropped); absent, the app keeps what it had. The
  // container is replaced on every deploy anyway, so both take effect at
  // once, PORT and DATABASE_URL included (containerSpec).
  opts: DeployAppOptions
): Promise<DeployAppResult> {
  const project = deps.store.getProject(resource.projectId)
  if (project === null) {
    throw new HobbyError('internal', `app ${resource.id} has no owning project`)
  }
  const source = opts.source ?? resource.config.source
  if (source === null) {
    // Two different reasons land here now, and they read very differently.
    // A record-before-code app (Task 4: createAppResource with neither a
    // source nor an image) has no image either, so "was created from a
    // prebuilt image" would be false of it. Only an app that actually has an
    // image was created from one; an app with no image has simply never been
    // deployed, and the fix is a first deploy naming a directory, not "pass a
    // build context instead of an image reference."
    if (resource.config.image === null) {
      throw new HobbyError(
        'usage',
        `${resource.name} has never been deployed, so this deploy needs a directory to build from`,
        `run \`hobby deploy <path> --project ${project.name} --name ${resource.name}\` from the directory holding its Dockerfile`
      )
    }
    throw new HobbyError(
      'usage',
      `app ${resource.name} was created from a prebuilt image and has no source to rebuild`,
      'pass a build context, or update the image reference instead'
    )
  }

  // A first deploy that fails must not leave the resource looking broken,
  // because it is not: it is exactly as it was, a record with no code. Only
  // a resource that already HAD an image can meaningfully be `failed`.
  // Captured before anything below can throw, and used uniformly for every
  // failure in this function (a build failure, a container failure, a
  // readiness timeout): all three mean the same thing for rollback purposes.
  const wasUndeployed = resource.state === 'undeployed'
  // Whether anything the previous version was serving from has been changed
  // yet. False until the new config is committed below; a failure before
  // that (the build, most commonly) has touched nothing, and the resource is
  // exactly as it was.
  let replaced = false

  const now = deps.now ?? Date.now
  try {
    const built = await buildAppImage(deps.runtime, {
      source,
      tag: buildTag(project.name, resource.name, now()),
    })

    // A given env REPLACES the stored one rather than merging into it, so a
    // key deleted from the env file is gone from the container after the
    // deploy. Omitted, the app keeps exactly what it had.
    const config: AppConfig = {
      ...resource.config,
      image: built.tag,
      source,
      ...(opts.env === undefined ? {} : { env: opts.env }),
      ...(opts.containerPort === undefined ? {} : { containerPort: opts.containerPort }),
      ...(opts.databaseResourceId === undefined ? {} : { databaseResourceId: opts.databaseResourceId }),
    }
    // A running app is redeployed without a gap (rollOver): the new
    // container comes up beside the old one and the route moves only once it
    // answers. A sleeping app has nothing serving to keep up, so it takes the
    // path below, unchanged: replace in place, prove it serves, leave it
    // asleep for the next request to wake.
    if (await isServing(deps, resource)) {
      await rollOver(deps, resource, project.networkName, config)
      await pruneAfterDeploy(deps, project.name, resource.name, built.tag)
      const final = deps.store.getResource(resource.id)
      if (final === null || final.kind !== 'app') {
        throw new HobbyError('internal', `app ${resource.id} vanished during deploy`)
      }
      return { resource: final, image: built.tag, logs: built.logs }
    }

    replaced = true
    deps.store.updateResourceConfig(resource.id, config)

    deps.store.setResourceState(resource.id, 'starting')
    await replaceContainer(deps, config, project.networkName)
    await deps.runtime.start(config.containerName)

    const probe = (deps.appProbeFactory ?? defaultProbeFactory(deps))(config)
    const result = await waitListening({
      probe,
      pollMs: deps.config.readinessPollMs,
      timeoutMs: deps.config.wakeTimeoutMs,
      status: () => deps.runtime.inspect(config.containerName),
    })
    if (!result.ready) {
      throw await notReady(deps, config, result)
    }

    await restContainer(deps, config)
    deps.store.setResourceState(resource.id, 'sleeping')
    deps.activity?.reset(resource.id)

    // Only once the new image has proven it serves: the tags older than
    // the few kept for rollback go (issue #84). Logged, never thrown: the
    // deploy succeeded, and a layer left on disk is not a reason to say
    // otherwise.
    await pruneAfterDeploy(deps, project.name, resource.name, built.tag)

    const final = deps.store.getResource(resource.id)
    if (final === null || final.kind !== 'app') {
      throw new HobbyError('internal', `app ${resource.id} vanished during deploy`)
    }
    return { resource: final, image: built.tag, logs: built.logs }
  } catch (err) {
    if (wasUndeployed) {
      // A first deploy that fails here (the readiness probe, most commonly)
      // can still have created and started a real container before it threw.
      // Rolling `state` back to `undeployed` below is correct, but it also
      // makes that container invisible to everything else in the daemon:
      // skipReconcile (packages/app/src/kind.ts:39-40) hides an `undeployed`
      // resource from reconcile.ts entirely, and the hibernator's
      // `state !== 'running'` gate (packages/cli/src/daemon/hibernator.ts:35,
      // :100) never reaches it either. Nothing left would ever stop it, so it
      // is stopped and removed right here, before the state write. Best
      // effort: a failure to clean up must not mask the original deploy
      // error, which is what the user actually needs to see.
      try {
        await deps.runtime.stop(resource.config.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
        await deps.runtime.remove(resource.config.containerName)
      } catch {
        // Deliberately swallowed, see the comment above.
      }
    }
    if (wasUndeployed) {
      deps.store.setResourceState(resource.id, 'undeployed')
      throw err
    }
    throw await rollBackDeploy(deps, resource, project.networkName, replaced, err)
  }
}

async function pruneAfterDeploy(deps: AppDeps, projectName: string, resourceName: string, tag: string): Promise<void> {
  for (const failure of await pruneImageTags(deps.runtime, buildRepository(projectName, resourceName), tag)) {
    console.error(`app ${resourceName}: ${failure}`)
  }
}

// Whether the app is serving right now, which is what decides between the
// two deploy paths. The store's word alone is not enough: a container that
// died behind the daemon is recorded `running` until reconcile notices, and
// keeping "it" up would keep nothing up.
async function isServing(deps: AppDeps, resource: AppResource): Promise<boolean> {
  if (resource.state !== 'running') {
    return false
  }
  // A frozen container reports running and serves nothing.
  const status = await deps.runtime.inspect(resource.config.containerName)
  return status.running && status.paused !== true
}

function drainMs(deps: AppDeps): number {
  const configured = deps.config.deployDrainMs
  return typeof configured === 'number' && Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_DEPLOY_DRAIN_MS
}

// The zero-downtime redeploy of a running app (Phase A1 of
// docs/availability/specs/2026-11-18-standby-pair-design.md).
//
//   1. Create the new container under the other of the two alternating names
//      (alternateContainerName) on a freshly allocated host port, and start it.
//   2. Wait for the same readiness probe every wake uses. If it fails, the new
//      container is removed and the error is thrown with nothing else changed:
//      the store still names the old container and port, so the old one never
//      stopped serving and no route moved.
//   3. Switch: ONE store write of the whole config, new name and new port
//      together. That write is the route switch. The HTTP router resolves
//      every request from the store (createHttpProxyDeps in
//      packages/cli/src/daemon/context.ts, `port: resource.config.hostPort`),
//      and Caddy never dials an app at all: it has one static catch-all route
//      to the router (CaddyFallback in packages/cli/src/daemon/caddy.ts), so
//      there is no second place to update and nothing to get out of step.
//   4. Drain: wait drainMs. A request the router already dialed to the old
//      port is an open socket to the old container and finishes there; every
//      request resolved after step 3 goes to the new port.
//   5. Stop and remove the old container. Best effort and logged: the deploy
//      has already succeeded, and a leftover is removed by the next rolling
//      deploy (whose alternate name it holds) or by destroyApp.
//
// The state stays `running` throughout, so the router never treats the app as
// asleep mid-deploy and never wakes it on the way.
async function rollOver(deps: AppDeps, previous: AppResource, network: string, next: AppConfig): Promise<void> {
  const oldName = previous.config.containerName
  // The old port is still in the store, so allocatePort skips it; the probe
  // in allocateHostPort skips anything else bound on the host.
  const hostPort = await allocateHostPort(deps.store, PORT_RANGE_FROM, PORT_RANGE_TO, [previous.config.hostPort])
  const candidate: AppConfig = { ...next, containerName: alternateContainerName(oldName), hostPort }

  // A leftover under the alternate name is from a rolling deploy the daemon
  // did not live to finish. No config names it, so nothing serves from it.
  await deps.runtime.stop(candidate.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
  await deps.runtime.remove(candidate.containerName)

  // The deploy is activity: without this, a build longer than the idle
  // threshold would let the hibernator sleep the old container mid-deploy.
  deps.activity?.touch(previous.id)

  try {
    await deps.runtime.ensureNetwork(network)
    await deps.runtime.ensureCreated(containerSpec(deps, candidate, network))
    await deps.runtime.start(candidate.containerName)

    const probe = (deps.appProbeFactory ?? defaultProbeFactory(deps))(candidate)
    const result = await waitListening({
      probe,
      pollMs: deps.config.readinessPollMs,
      timeoutMs: deps.config.wakeTimeoutMs,
      status: () => deps.runtime.inspect(candidate.containerName),
    })
    if (!result.ready) {
      // Before the removal below: an exit on boot reads the new container's
      // last log lines, which go with it.
      throw await notReady(deps, candidate, result)
    }
  } catch (err) {
    await removeContainerQuietly(deps, candidate.containerName)
    throw err
  }

  deps.store.updateResourceConfig(previous.id, candidate)
  deps.store.setResourceState(previous.id, 'running')
  deps.store.touchResource(previous.id, new Date())
  deps.activity?.touch(previous.id)

  await (deps.appDrainWait ?? ((ms: number) => delay(ms)))(drainMs(deps))

  try {
    await deps.runtime.stop(oldName, { timeoutSec: STOP_TIMEOUT_SEC })
    await deps.runtime.remove(oldName)
  } catch (err) {
    console.error(`app ${previous.name}: the new container serves, but the previous one (${oldName}) could not be removed: ${errorMessage(err)}`)
  }
}

// A redeploy that fails puts the previous version back (issue #78). The
// previous tag was always kept on disk for exactly this ("so a failed
// deploy can roll back to an image that is known to have served",
// build.ts's buildTag), and then nothing ever rolled back to it: the new
// image was committed to config before the readiness probe, so a server.js
// that threw on line 1 replaced a working site with a 504.
//
// Three cases. Nothing was replaced yet (the build failed): the previous
// container is untouched and still serves, so the state goes back to what
// it was and that is the whole rollback. Something was replaced: the
// previous config is written back and its container recreated from the
// previous image, left asleep so the next request wakes it, which is the
// same resting state every successful deploy ends in. No previous version
// to go back to (the last deploy had already failed, or there never was an
// image): `failed`, as before. A rollback that itself fails is also
// `failed`, with the deploy's own error still the one thrown, since it is
// the one that says what to fix.
async function rollBackDeploy(
  deps: AppDeps,
  previous: AppResource,
  network: string,
  replaced: boolean,
  err: unknown
): Promise<unknown> {
  const restorable = previous.config.image !== null && (previous.state === 'sleeping' || previous.state === 'running')
  if (!restorable) {
    deps.store.setResourceState(previous.id, 'failed')
    return err
  }
  if (!replaced) {
    deps.store.setResourceState(previous.id, previous.state)
    // A running app reaches here from rollOver too, whose new container has
    // already been removed: the old one was never stopped, and saying so is
    // the whole answer to "is my site down".
    return withRollbackNote(
      err,
      previous.state === 'running'
        ? `nothing was changed: ${previous.name} kept serving ${previous.config.image} from its running container throughout, and the new container was removed`
        : `nothing was changed: ${previous.name} still serves ${previous.config.image}`
    )
  }
  try {
    deps.store.updateResourceConfig(previous.id, previous.config)
    await replaceContainer(deps, previous.config, network)
    deps.store.setResourceState(previous.id, 'sleeping')
    deps.activity?.reset(previous.id)
  } catch {
    deps.store.setResourceState(previous.id, 'failed')
    return err
  }
  return withRollbackNote(err, `the previous image ${previous.config.image} was put back and serves on the next request`)
}

function withRollbackNote(err: unknown, note: string): unknown {
  if (!(err instanceof HobbyError)) {
    return err
  }
  return new HobbyError(err.code, err.message, err.hint === undefined ? note : `${err.hint}; ${note}`)
}

export async function probeApp(deps: AppDeps, resource: AppResource): Promise<boolean> {
  return (deps.appProbeFactory ?? defaultProbeFactory(deps))(resource.config)()
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// Removes a container left under the alternate name by a rolling deploy that
// did not finish: a daemon that died during rollOver's drain leaves the old
// container running with no config naming it, and one that died before the
// switch leaves an unrouted new one. Either way the alternate name is never
// the one serving, since config.containerName is the only name anything
// routes to. Called by reconcile at daemon start (packages/cli/src/daemon/
// reconcile.ts). Returns the name removed, or null when there was nothing.
//
// Takes the deploy lock even though reconcile runs before the daemon accepts
// any request (cmdDaemon calls it before startDaemon), so a later caller that
// runs it while the daemon is serving cannot remove a deploy's new container
// mid-probe. The resource is re-read inside the lock for the same reason.
export async function removeStrayAppContainer(deps: AppDeps, resource: AppResource): Promise<string | null> {
  return withDeployLock(resource.id, async () => {
    const fresh = deps.store.getResource(resource.id)
    if (fresh === null || fresh.kind !== 'app') {
      return null
    }
    const recorded = fresh.config.containerName
    const stray = alternateContainerName(recorded)
    // Unreachable by construction (the alternate of a name is never the
    // name), stated anyway because this function's one job is to never
    // touch the recorded container.
    if (stray === recorded || !(await deps.runtime.inspect(stray)).exists) {
      return null
    }
    await deps.runtime.stop(stray, { timeoutSec: STOP_TIMEOUT_SEC })
    await deps.runtime.remove(stray)
    return stray
  })
}

// Narrowing helper for callers holding a Resource from the store.
export function asApp(resource: Resource): AppResource {
  if (resource.kind !== 'app') {
    throw new HobbyError('internal', `resource ${resource.id} is a ${resource.kind}, not an app`)
  }
  return resource
}
