// The postgres resource kind: create, start, stop, destroy. This is the
// only place in the package that touches the store and the compute runtime
// together; readiness.ts and connstring.ts are pure helpers this file calls.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import {
  expectKind,
  HobbyError,
  validateName,
  type ActivitySink,
  type ComputeRuntime,
  type ContainerSpec,
  type HobbyConfig,
  type Paths,
  type PostgresConfig,
  type PostgresResource,
  type Project,
  type Resource,
  type Store,
  allocateHostPort,
  hostPortProbe,
} from '@hobby.sh/core'
import { pgProbe, waitReady, type ProbeOutcome } from './readiness.js'
import { realExtensionOps, type ExtensionOps } from './extensions.js'
import { missingPreloads, refuseMissingPreloads, settingsCommand, type PostgresSettings } from './settings.js'

export interface PgDeps {
  store: Store
  runtime: ComputeRuntime
  paths: Paths
  config: HobbyConfig
  // Whether a host port is free, asked before a start (a port another
  // process holds fails the wake at once, issue #56) and after a failed one
  // to tell "another process holds this port" from "not ready yet".
  // Optional; a test injects one particular answer. Otherwise the runtime
  // answers if it has a view (the fake does), and production gets a real
  // bind on loopback: hostPortProbe in core's ports.ts.
  isHostPortFree?: (port: number) => Promise<boolean>
  // Where "this resource just became usable / stopped being usable" is
  // reported. Optional so a caller building a PgDeps from just
  // { store, runtime, paths, config } still satisfies this interface; the
  // daemon always supplies one, because DaemonContext's own `activity`
  // field (the proxy's ActivityTracker) structurally is an ActivitySink.
  // These two calls are what make hibernation honest for a resource woken
  // by `hobby wake` or Studio rather than by a proxy connection: without
  // them the tracker never hears about it, idleSeconds stays null, and the
  // hibernator skips it forever. See core's ActivitySink.
  activity?: ActivitySink
  // Optional seam for tests. Defaults to pgProbe, which opens a real `pg`
  // connection against the allocated host port. There is no other way to
  // exercise createPostgres/startPostgres against createFakeRuntime, which
  // never has an actual Postgres listening on that port: without this, the
  // readiness wait inside createPostgres would always run out its full
  // timeout and land the resource in `failed`, not `sleeping`. Additive and
  // optional, so any caller building a PgDeps from just
  // { store, runtime, paths, config } still satisfies this interface.
  // Returns ProbeOutcome rather than boolean so a fake can also play a server
  // that answers with an error (see readiness.ts); `async () => true` is
  // still a valid fake.
  probeFactory?: (config: PostgresConfig) => () => Promise<ProbeOutcome>
  // Optional seam for tests. Defaults to createDefaultRemoveDataDir's
  // container-based removal below, not a plain fs.rm: on Linux the data
  // directory ends up owned by root or by the container's postgres uid (see
  // createDefaultRemoveDataDir's comment), so the host user running the
  // daemon cannot unlink its contents directly. destroyPostgres also needs
  // to be tested against a removeDataDir that genuinely fails (a busy disk,
  // a permission error) to pin down that a real failure is collected and
  // thrown rather than swallowed; forcing the real container-based removal
  // to fail deterministically would mean relying on OS-level or Docker-level
  // tricks, which is fragile and platform-dependent. Additive and optional,
  // same reasoning as probeFactory above.
  removeDataDir?: (path: string) => Promise<void>
  // Optional seam for tests, same reasoning as probeFactory: against the
  // fake runtime there is no Postgres to run CREATE EXTENSION in. Production
  // leaves it unset and gets realExtensionOps (extensions.ts).
  extensions?: ExtensionOps
}

const SUPERUSER = 'postgres'
const POSTGRES_CONTAINER_PORT = 5432
// Not PGDATA itself. PostgreSQL 18's official image refuses to start when a
// bind mount lands directly at /var/lib/postgresql/data (exit 1, log says to
// mount the home directory instead); the entrypoint then places the real
// data directory at <mount>/18/docker. See docs/decisions/0003's 2026-08-07
// amendment and core's resolvePgdataPath, which derives that subdirectory
// for anyone who needs the true on-disk PGDATA rather than this mount point.
const POSTGRES_HOME_CONTAINER_PATH = '/var/lib/postgresql'

// Wide open on purpose: leaves headroom below the well-known port range and
// clear of the daemon's own ports (proxyPort 5432, studioPort 8443, apiPort
// 7432 from HobbyConfig's defaults).
const PORT_RANGE_FROM = 15432
const PORT_RANGE_TO = 25432

// 16 random bytes as hex is exactly 32 characters, matching the brief's "32
// character random password" precisely rather than approximately (base64
// would need padding trimmed to hit 32 exactly; hex does not).
const PASSWORD_BYTES = 16

// Always a clean stop, on a timeout, never a kill: see docker.ts's own
// comment on why a SIGKILLed Postgres pays for crash recovery on the next
// wake, inside a user's first query.
const STOP_TIMEOUT_SEC = 30

// Exported for the eject route's tests and the settings route, which must
// agree with it on the server arguments. `command` is present only when
// settings are declared, so a resource without any keeps the image's own
// CMD, byte for byte the container it always had.
export function containerSpec(config: PostgresConfig, network: string): ContainerSpec {
  const command = settingsCommand(config.settings)
  return {
    name: config.containerName,
    image: config.image,
    env: {
      POSTGRES_PASSWORD: config.password,
      POSTGRES_USER: config.superuser,
      // The database inside is named after the project, not `postgres`,
      // because the proxy routes on the database name a client sends in its
      // startup packet (see core's parseRoutingKey). POSTGRES_DB is what
      // makes the official image's entrypoint create it on first boot.
      POSTGRES_DB: config.database,
    },
    ports: [{ host: config.hostPort, container: POSTGRES_CONTAINER_PORT }],
    binds: [{ host: config.dataDir, container: POSTGRES_HOME_CONTAINER_PATH }],
    network,
    ...(command.length > 0 ? { command } : {}),
  }
}

export async function createPostgres(
  deps: PgDeps,
  opts: { project: Project; name: string; extensions?: string[]; settings?: PostgresSettings }
): Promise<PostgresResource> {
  validateName(opts.name)
  const extensions = opts.extensions ?? []
  const settings = opts.settings ?? {}
  // Before anything is allocated: an extension that only works with a
  // preloaded library is refused here, naming the setting, rather than
  // created and left broken. Declaring the library in the same create
  // (--setting shared_preload_libraries=...) satisfies it, since the first
  // boot already runs with the declared settings.
  refuseMissingPreloads(missingPreloads(extensions, settings), settings, `${opts.project.name}/${opts.name}`)

  const hostPort = await allocateHostPort(deps.store, PORT_RANGE_FROM, PORT_RANGE_TO, [], hostPortProbe(deps))
  const password = randomBytes(PASSWORD_BYTES).toString('hex')
  const containerName = `hobby-${opts.project.name}-${opts.name}`
  const dataDir = deps.paths.resourcePath(opts.project.name, opts.name, 'pgdata')

  const config: PostgresConfig = {
    image: deps.config.image,
    containerName,
    dataDir,
    hostPort,
    superuser: SUPERUSER,
    password,
    database: opts.project.name,
    ...(extensions.length > 0 ? { extensions } : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  }

  const resource = deps.store.createResource({
    projectId: opts.project.id,
    kind: 'postgres',
    name: opts.name,
    config,
  })

  try {
    // Deliberately no --user on the container we are about to create (see
    // containerSpec / ContainerSpec: there is no such field, and that is not
    // an oversight), and deliberately no pre-created dataDir either. Verified
    // against real Linux: this process pre-creating dataDir with mode 0700
    // makes it owned by whoever runs the daemon, but the official image's
    // entrypoint starts as root, creates a version subdirectory inside it,
    // and only then re-execs as its own uid (70, `postgres`, on alpine).
    // That uid cannot write into a 0700 directory someone else owns, so the
    // very next boot dies with "mkdir: can't create directory '/var/lib/
    // postgresql/18/': Permission denied". This looks fine on macOS only
    // because Docker Desktop and OrbStack mask host/container uid mismatches
    // inside their VM; it is real and fatal on Linux, which is every VPS
    // this project targets.
    //
    // The fix is to not create dataDir at all and instead create only its
    // ancestor (the project/resource directory this process does own), then
    // let Docker create the bind mount's source directory itself when the
    // container is created below. Docker does that as root, so the
    // entrypoint's own chown of PGDATA to its uid succeeds on first boot.
    // destroyPostgres's createDefaultRemoveDataDir is the matching other
    // half: since Docker, not this process, now owns dataDir, an ordinary
    // fs.rm as the host user can no longer remove it on Linux either.
    await mkdir(dirname(dataDir), { recursive: true })

    await deps.runtime.ensureNetwork(opts.project.networkName)
    await deps.runtime.ensureCreated(containerSpec(config, opts.project.networkName))
    await deps.runtime.start(containerName)

    const probe = (deps.probeFactory ?? pgProbe)(config)
    const result = await waitReady({
      config,
      pollMs: deps.config.readinessPollMs,
      timeoutMs: deps.config.wakeTimeoutMs,
      probe,
    })

    if (!result.ready) {
      deps.store.setResourceState(resource.id, 'failed')
      throw new HobbyError(
        'wake_failed',
        result.broken === undefined
          ? `postgres for ${opts.project.name}/${opts.name} did not become ready during initial boot`
          : `postgres for ${opts.project.name}/${opts.name} answered its first readiness probe with an error: ${result.broken}`,
        `waited ${result.waitedMs}ms across ${result.attempts} attempts`
      )
    }

    // Declared extensions are applied on this first boot, while Postgres is
    // already up for initdb, so creating with extensions costs no extra
    // start. A failure here (an extension the image does not ship) is held
    // until after the clean stop below, then the whole resource is torn
    // down: a database the caller asked to have `vector` in, without it,
    // is not what they asked for, and leaving it behind would make the
    // obvious retry fail with name_taken.
    let extensionFailure: unknown
    if (extensions.length > 0) {
      try {
        await (deps.extensions ?? realExtensionOps).apply(config, extensions)
      } catch (err) {
        extensionFailure = err
      }
    }

    // Boot once so initdb and CREATE DATABASE happen, then stop cleanly.
    // Sleeping, not running, is the correct resting state for a system whose
    // entire premise is sleep: a clean stop here is what keeps the *next*
    // start out of crash recovery.
    await deps.runtime.stop(containerName, { timeoutSec: STOP_TIMEOUT_SEC })
    deps.store.setResourceState(resource.id, 'sleeping')

    if (extensionFailure !== undefined) {
      const row = deps.store.getResource(resource.id)
      if (row !== null) {
        try {
          await destroyPostgres(deps, expectKind(row, 'postgres'))
        } catch (cleanupErr) {
          console.error(`could not remove ${opts.project.name}/${opts.name} after its extensions failed: ${errorMessage(cleanupErr)}`)
        }
      }
      throw extensionFailure
    }
  } catch (err) {
    // The wake_failed branch above already recorded `failed`; every other
    // failure path here (mkdir, ensureNetwork, ensureCreated, start, the
    // final stop) still needs the row to reflect that creation did not
    // finish cleanly, so it does not read as `creating` forever.
    if (!(err instanceof HobbyError && err.code === 'wake_failed') && deps.store.getResource(resource.id) !== null) {
      deps.store.setResourceState(resource.id, 'failed')
    }
    throw err
  }

  const final = deps.store.getResource(resource.id)
  if (final === null) {
    throw new HobbyError('internal', `resource ${resource.id} vanished immediately after creation`)
  }
  // The store can only ever promise `Resource`, the union. This row was
  // written three statements ago with kind 'postgres', so the narrowing is a
  // formality, but expectKind is the one place that formality is checked
  // rather than asserted.
  return expectKind(final, 'postgres')
}

// The second way a postgres resource comes into existence: around a data
// directory that already holds a cluster, rather than one initdb is about to
// make. Two callers: branching (packages/cli/src/daemon/branch.ts) and a
// snapshot restored into a new project (restoreSnapshot,
// packages/cli/src/daemon/snapshots.ts). Each has already cloned a data
// directory to exactly the path this function derives, and this function
// makes that directory a resource.
//
// What is new and what is kept is decided by what the cloned PGDATA itself
// contains, because the stored config is only worth anything while it
// agrees with it:
//
//   - New: the container name, the host port and the data directory path.
//     These are properties of the box, not of the cluster, and sharing any
//     of them with the source is how the branch would end up writing into
//     the source's data or refusing to start on a port the source holds.
//   - Kept: the superuser, the password and the database name. They live
//     INSIDE the cluster (pg_authid and pg_database, copied byte for byte),
//     and the image's POSTGRES_PASSWORD, POSTGRES_USER and POSTGRES_DB are
//     read by its entrypoint only when it runs initdb on an empty directory,
//     which this one is not. A freshly generated password stored here would
//     be a password Postgres has never heard of, and every connection
//     string built from it would fail authentication. Rotating the branch's
//     password is a real ALTER ROLE against the running branch, not
//     something a config field can do. `database` stays the source's name
//     for the same reason: that is the database the clone holds, and the
//     proxy already rewrites the startup packet's database from the project
//     name to config.database (packages/proxy/src/proxy.ts, finalDatabase),
//     so `psql .../<branch>` through the proxy reaches it unchanged.
//   - Kept: the image. The clone was written by the source's Postgres major
//     version, and a different major cannot open it.
//
// The container is created and left stopped, never started here. The data
// directory is already initialised, so there is no first boot to perform,
// and sleeping is how every freshly made postgres rests (createPostgres
// stops its own after initdb for the same reason). Creating it now rather
// than on first wake matters: startPostgres only ever calls runtime.start,
// which against Docker needs a container that already exists.
export async function createPostgresFromClone(
  deps: PgDeps,
  opts: { project: Project; name: string; source: PostgresConfig }
): Promise<PostgresResource> {
  validateName(opts.name)

  const config: PostgresConfig = {
    image: opts.source.image,
    containerName: `hobby-${opts.project.name}-${opts.name}`,
    dataDir: deps.paths.resourcePath(opts.project.name, opts.name, 'pgdata'),
    hostPort: await allocateHostPort(deps.store, PORT_RANGE_FROM, PORT_RANGE_TO, [], hostPortProbe(deps)),
    superuser: opts.source.superuser,
    password: opts.source.password,
    database: opts.source.database,
    // Kept for the same reason as the password: the extensions themselves
    // are in the cloned catalog, so the declaration that made them comes
    // along with them.
    ...(opts.source.extensions !== undefined && opts.source.extensions.length > 0
      ? { extensions: [...opts.source.extensions] }
      : {}),
    // Kept as well: the cloned catalog may hold an extension that only
    // works with a library the source preloads (pg_stat_statements), and
    // the settings are part of how the source's Postgres was run.
    ...(opts.source.settings !== undefined && Object.keys(opts.source.settings).length > 0
      ? { settings: { ...opts.source.settings } }
      : {}),
  }

  const resource = deps.store.createResource({
    projectId: opts.project.id,
    kind: 'postgres',
    name: opts.name,
    config,
  })

  try {
    await deps.runtime.ensureNetwork(opts.project.networkName)
    await deps.runtime.ensureCreated(containerSpec(config, opts.project.networkName))
  } catch (err) {
    // Same reasoning as createPostgres's catch: a row left in `creating`
    // reads as an operation still in flight, forever.
    deps.store.setResourceState(resource.id, 'failed')
    throw err
  }
  deps.store.setResourceState(resource.id, 'sleeping')

  const final = deps.store.getResource(resource.id)
  if (final === null) {
    throw new HobbyError('internal', `resource ${resource.id} vanished immediately after creation`)
  }
  return expectKind(final, 'postgres')
}

// The third way a postgres resource meets a cloned data directory: not a new
// resource around it (createPostgresFromClone above) but an existing one
// whose data directory has just been replaced by a clone, which is what
// `hobby reset` does to a branch (packages/cli/src/daemon/reset.ts). The
// caller has already stopped the container and swapped the directory in at
// resource.config.dataDir.
//
// The split is createPostgresFromClone's, for the same reasons:
//
//   - Kept from the resource: its container name, host port and data
//     directory path. They are properties of the box and of this resource,
//     and keeping them is the point of a reset: whatever was pointed at the
//     branch is still pointed at it afterwards.
//   - Taken from the source: the superuser, password and database name,
//     because they live inside the cluster that was just cloned, and the
//     image, because the clone was written by the source's major version.
//     A branch's own values were the source's anyway when it was made; this
//     only matters if the source's stored config has changed since.
//
// The container is removed and created again, stopped, rather than reused:
// its spec carries the image and the bind, and recreating is what makes a
// changed image take effect. Removing a stopped container loses nothing,
// since the data lives in the bind mount.
export async function rebindPostgresToClone(
  deps: PgDeps,
  opts: { project: Project; resource: PostgresResource; source: PostgresConfig }
): Promise<PostgresResource> {
  const config: PostgresConfig = {
    ...opts.resource.config,
    image: opts.source.image,
    superuser: opts.source.superuser,
    password: opts.source.password,
    database: opts.source.database,
  }
  // Settings are taken from the source too, the way the image is: a reset
  // makes the branch its parent again, and the parent's cloned catalog may
  // hold an extension that only works with a library the parent preloads.
  // A branch's own settings were the parent's when it was made.
  if (opts.source.settings !== undefined && Object.keys(opts.source.settings).length > 0) {
    config.settings = { ...opts.source.settings }
  } else {
    delete config.settings
  }
  // Written first: the data directory already holds the source's cluster,
  // so the old credentials are wrong from this moment whether or not the
  // container work below succeeds.
  deps.store.updateResourceConfig(opts.resource.id, config)
  try {
    await deps.runtime.remove(config.containerName)
    await deps.runtime.ensureNetwork(opts.project.networkName)
    await deps.runtime.ensureCreated(containerSpec(config, opts.project.networkName))
  } catch (err) {
    deps.store.setResourceState(opts.resource.id, 'failed')
    throw err
  }
  deps.store.setResourceState(opts.resource.id, 'sleeping')
  deps.activity?.reset(opts.resource.id)

  const final = deps.store.getResource(opts.resource.id)
  if (final === null) {
    throw new HobbyError('internal', `resource ${opts.resource.id} vanished while its data was being replaced`)
  }
  return expectKind(final, 'postgres')
}

// Replaces a stopped postgres container with one built from `config`, the
// data directory untouched. What a settings change needs, since docker
// cannot change a container's command in place and Postgres does not
// re-read command-line settings on reload. The caller has the resource
// stopped and wakes held off (packages/cli/src/daemon/pg-settings.ts);
// this writes the config first, the same order rebindPostgresToClone
// uses, so the stored row and the container never disagree for longer
// than the two docker calls take.
export async function recreatePostgresContainer(
  deps: PgDeps,
  opts: { project: Project; resource: PostgresResource; config: PostgresConfig }
): Promise<PostgresResource> {
  deps.store.updateResourceConfig(opts.resource.id, opts.config)
  await deps.runtime.remove(opts.config.containerName)
  await deps.runtime.ensureNetwork(opts.project.networkName)
  await deps.runtime.ensureCreated(containerSpec(opts.config, opts.project.networkName))
  const final = deps.store.getResource(opts.resource.id)
  if (final === null) {
    throw new HobbyError('internal', `resource ${opts.resource.id} vanished while its container was recreated`)
  }
  return expectKind(final, 'postgres')
}

// A start that failed readiness used to leave its container running (issue
// #59): the next wake's `docker start` was then a no-op on an already
// running container, and every attempt after the first waited out the whole
// wakeTimeoutMs again until someone ran `hobby sleep` by hand. Stopping
// here is what makes the next attempt a real start. Best effort: a stop that
// fails must not replace the readiness error, which is the one that says
// why the start failed.
//
// Then one diagnosis the readiness probe cannot make on its own. With the
// container stopped, docker has let go of the published port, so a port
// still held now is held by some other process (#60's second half), and
// that is a different fix from "look at the logs". Checked after the stop
// on purpose: before it, docker itself holds the port and the answer would
// be a false alarm on every failed start.
async function stopAfterFailedStart(deps: PgDeps, config: PostgresConfig): Promise<string> {
  try {
    await deps.runtime.stop(config.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
  } catch {
    // Deliberately swallowed, see above.
  }
  const free = await hostPortProbe(deps)(config.hostPort)
  return free ? '' : `; host port ${config.hostPort} is held by another process, free it and try again`
}

// Whether some other process holds the resource's host port before this
// start (issue #56). Asked first because it is the cheap answer: one bind and
// close on loopback. Only a held port pays for `inspect`, since a container
// that is already running holds its own port through docker, and that is not
// a fault. An inspect that fails proves nothing either way, so it reads as
// not held and the wake goes ahead exactly as it did before this check.
//
// Why before the start rather than only after a failed one
// (stopAfterFailedStart): with the port held, the readiness probe reaches the
// other process, which hangs up or answers nonsense, and a hang-up looks the
// same as docker's published port before postgres listens inside (the #9
// amendment in docs/proxy/CLAUDE.md). So the probe cannot tell, and the wake
// waited out the whole wakeTimeoutMs before the client heard anything.
async function hostPortHeldByAnother(deps: PgDeps, config: PostgresConfig): Promise<boolean> {
  if (await hostPortProbe(deps)(config.hostPort)) {
    return false
  }
  const status = await deps.runtime.inspect(config.containerName).catch(() => null)
  return status !== null && !status.running
}

export async function startPostgres(deps: PgDeps, resource: PostgresResource): Promise<void> {
  deps.store.setResourceState(resource.id, 'starting')

  if (await hostPortHeldByAnother(deps, resource.config)) {
    deps.store.setResourceState(resource.id, 'failed')
    const label = `${deps.store.getProject(resource.projectId)?.name ?? resource.projectId}/${resource.name}`
    throw new HobbyError(
      'wake_failed',
      `postgres ${label} cannot start: host port ${resource.config.hostPort} is held by another process`,
      'free it, then `hobby wake` retries it (`lsof -i :' + String(resource.config.hostPort) + '` names the process)'
    )
  }

  // A `starting` (or, in stopPostgres below, `stopping`) state that outlives
  // the operation that set it is a lie the reconcile and hibernation tasks
  // will believe. Any throw here, not just a failed readiness wait, must
  // record `failed` before propagating.
  try {
    await deps.runtime.start(resource.config.containerName)
  } catch (err) {
    deps.store.setResourceState(resource.id, 'failed')
    throw err
  }

  const probe = (deps.probeFactory ?? pgProbe)(resource.config)
  const result = await waitReady({
    config: resource.config,
    pollMs: deps.config.readinessPollMs,
    timeoutMs: deps.config.wakeTimeoutMs,
    probe,
    status: () => deps.runtime.inspect(resource.config.containerName),
  })
  // Errors name the project and resource (issue #58), the same way the
  // refusal path already does, not the resource UUID nobody can find in
  // `hobby ls`.
  const label = `${deps.store.getProject(resource.projectId)?.name ?? resource.projectId}/${resource.name}`

  // The container exited before postgres ever answered (issue #55): a data
  // directory it refuses, a config error, a wrong image. Reported after one
  // poll with the exit code and the last lines it printed, instead of a
  // timeout 30 seconds later that blames the wrong thing.
  if (!result.ready && result.exited !== undefined) {
    deps.store.setResourceState(resource.id, 'failed')
    let tail = ''
    try {
      tail = (await deps.runtime.logs(resource.config.containerName, { tail: 20 })).trim()
    } catch {
      // Best effort: the crash is the error, not the missing log.
    }
    const code = result.exited.exitCode
    throw new HobbyError(
      'wake_failed',
      `postgres ${label} exited${code === null ? '' : ` with code ${code}`} after ${result.waitedMs}ms, before it accepted connections`,
      tail.length === 0
        ? 'the container crashed on boot and printed nothing; `hobby logs` shows anything it prints on the next attempt'
        : `the container crashed on boot. the last lines it printed:\n${tail}`
    )
  }

  // A server that answered with an error is a different failure from one
  // that never answered, and it is reported as one: wake_failed rather than
  // wake_timeout, carrying the server's own message, and reached after one
  // probe instead of after the whole wakeTimeoutMs. Both record `failed`
  // and throw; the throw is what the daemon's buildWake
  // (packages/cli/src/daemon/context.ts) records as a failed wake and
  // refuses to repeat until a backoff runs out or an explicit start clears
  // it, which is what keeps a resource whose boot reliably fails from
  // getting a fresh container start per incoming connection.
  if (!result.ready && result.broken !== undefined) {
    const portNote = await stopAfterFailedStart(deps, resource.config)
    deps.store.setResourceState(resource.id, 'failed')
    throw new HobbyError(
      'wake_failed',
      `postgres ${label} is up but refused its readiness probe: ${result.broken}`,
      `answered after ${result.waitedMs}ms across ${result.attempts} attempts; fix the cause, then \`hobby wake\` retries it${portNote}`
    )
  }

  if (!result.ready) {
    const portNote = await stopAfterFailedStart(deps, resource.config)
    deps.store.setResourceState(resource.id, 'failed')
    throw new HobbyError(
      'wake_timeout',
      `postgres ${label} did not become ready within ${deps.config.wakeTimeoutMs}ms`,
      `waited ${result.waitedMs}ms across ${result.attempts} attempts${portNote}; HOBBY_WAKE_TIMEOUT_MS sets how long a wake may take`
    )
  }

  deps.store.setResourceState(resource.id, 'running')
  deps.store.touchResource(resource.id, new Date())
  // The resource is usable as of right now, whoever asked for it: a proxy
  // connection, `hobby wake`, or Studio. The idle clock has to start here,
  // not only when a proxy connection later closes, or a resource woken from
  // the CLI or Studio would have no idle clock at all and would never sleep.
  deps.activity?.touch(resource.id)
}

export async function stopPostgres(deps: PgDeps, resource: PostgresResource): Promise<void> {
  deps.store.setResourceState(resource.id, 'stopping')
  try {
    await deps.runtime.stop(resource.config.containerName, { timeoutSec: STOP_TIMEOUT_SEC })
  } catch (err) {
    deps.store.setResourceState(resource.id, 'failed')
    throw err
  }
  deps.store.setResourceState(resource.id, 'sleeping')
  // The connection count and idle clock described a container that is now
  // stopped. Carrying them forward is what made a resource woken a moment
  // later get slept again on the very next tick, on an idle time measured
  // against the previous run.
  deps.activity?.reset(resource.id)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type ExecFn = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>

function defaultExec(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(error)
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

// Docker, not this process, created dataDir (see createPostgres's comment on
// why it stopped pre-creating that directory). The official image's
// entrypoint starts as root and chowns PGDATA to its own uid on first boot,
// so on Linux the tree ends up owned by root, by the container's postgres
// uid (70 on alpine), or both, never by whoever is running the daemon. An
// ordinary fs.rm as that host user then fails with EACCES, because removing
// a directory's entries requires write permission on the directory holding
// them, and the host user has none. Left uncaught, that failure was still
// being collected and rethrown by destroyPostgres below, which meant the
// resource row was deleted while root-owned data sat on disk forever, with
// no path to remove it short of sudo.
//
// The fix runs the removal inside a throwaway container that, like every
// container this project creates, runs as root by default: it bind-mounts
// the *parent* of dataDir (never dataDir's own container mount point, which
// the postgres entrypoint already claimed) and rm -rf's the one entry that
// belongs to this resource. It reuses the resource's own postgres image
// rather than pulling a separate cleanup image, since that image is already
// local by the time a resource exists to destroy. Skipping the container
// entirely when dataDir does not exist matters for the same reason
// fs.rm(..., { force: true }) used to: a resource can reach destroyPostgres
// having failed in createPostgres before Docker ever created dataDir, and
// that must stay a no-op rather than a docker run that may try (and, on an
// offline box, fail) to pull an image nothing else needs yet.
function createDefaultRemoveDataDir(
  image: string,
  exec: ExecFn = defaultExec
): (path: string) => Promise<void> {
  return async function removeDataDir(path: string): Promise<void> {
    if (!existsSync(path)) {
      return
    }
    const parent = dirname(path)
    const target = basename(path)
    await exec('docker', [
      'run',
      '--rm',
      '-v',
      `${parent}:/hobby-remove`,
      image,
      'rm',
      '-rf',
      `/hobby-remove/${target}`,
    ])
  }
}

// Teardown is best-effort and resilient step by step: a resource can reach
// this function having never had a container created at all (e.g.
// createPostgres failed at mkdir or ensureNetwork, before ensureCreated
// ever ran). A missing container or a missing data directory is not a
// failure: runtime.stop()/remove() both resolve as no-ops for a container
// that is already gone (see docker.ts), and createDefaultRemoveDataDir
// already skips its own container run and returns cleanly when dataDir does
// not exist. A single failing step must not prevent the
// remaining steps from running, and the row must always be deleted last:
// it is the source of truth for "this resource exists," and a `failed` row
// with nothing left to tear down would otherwise be permanently stuck with
// no path to remove it.
//
// But an actual failure (the Docker daemon unreachable, an `rm` blocked by
// permissions or a busy disk) is a different thing entirely, and must not
// be discarded: deleting the row while quietly leaving a container or data
// directory behind would tell the caller their data is gone when it may
// still be sitting on disk. So each step's real failure is collected, not
// swallowed; the row is still deleted unconditionally (the record must not
// survive); and only then, if anything failed, is a single error thrown
// that names every step that did and says plainly that something may
// remain on disk. Deleting the row first and throwing second is
// deliberate, in that order.
export async function destroyPostgres(deps: PgDeps, resource: PostgresResource): Promise<void> {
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

  const removeDataDir = deps.removeDataDir ?? createDefaultRemoveDataDir(resource.config.image)
  try {
    await removeDataDir(resource.config.dataDir)
  } catch (err) {
    failures.push(`remove data directory: ${errorMessage(err)}`)
  }

  deps.store.deleteResource(resource.id)
  // Same reasoning as stopPostgres, one step further: there is not even a
  // resource left for this activity to describe, and without this the
  // tracker would keep an entry for every resource ever destroyed.
  deps.activity?.reset(resource.id)

  if (failures.length > 0) {
    throw new HobbyError(
      'internal',
      `resource ${resource.id} is no longer managed, but ${failures.length} teardown step(s) failed: ${failures.join('; ')}`,
      'a container or the data directory may still remain on disk and may need manual cleanup'
    )
  }
}
