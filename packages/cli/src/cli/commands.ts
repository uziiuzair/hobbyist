// One function per verb. Every command takes the parsed positionals and
// flags for its own subcommand (main.ts owns dispatch and flag *parsing*;
// this file owns what each verb actually does) plus a Ctx carrying the
// pieces a command might need, and returns the process exit code directly,
// never process.exit. Errors are always thrown (HobbyError, UsageError, or
// a DaemonUnreachableError from client.ts) and handled in exactly one place,
// main.ts's handleError, so a command never has to decide its own exit code
// for a failure path.

import { spawn, spawnSync } from 'node:child_process'
import { hostname } from 'node:os'
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { generateRecoveryKey, recoveryKeyFile } from '../daemon/fleet/recovery.js'
import { REMOVED_BY_MESH } from '../daemon/fleet/removed-sign.js'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join as joinPath, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertSocketPathFits,
  DEFAULT_POSTGRES_NAME,
  HobbyError,
  parseTarget,
  resolvePgdataPath,
  type ErrorCode,
  type HobbyConfig,
  type Paths,
  type Project,
  readBoxConfig,
} from '@hobby.sh/core'
import { findWranglerManifest } from '@hobby.sh/worker'
import { createDaemonContext } from '../daemon/context.js'
import { runPreflight } from '../daemon/preflight.js'
import { reconcile } from '../daemon/reconcile.js'
import { acquireDaemonLock, DAEMON_LOCK_PATH, DAEMON_SIGNAL_PROTOCOL, inspectDaemonLock } from '../daemon/single-instance.js'
import type { DaemonLockStatus } from '../daemon/single-instance.js'
import { startDaemon } from '../daemon/server.js'
import { attachProxy, dialProxy, isAlive, proxySocketPath } from '../daemon/proxy-link.js'
import { sigtermModeFromEnv, writeRestartRequest } from '../daemon/restart-request.js'
import { MIN_PASSWORD_LENGTH, hasOperatorCredential, setOperatorPassword } from '../daemon/studio/auth.js'
import { issueToken, readTokens, revokeToken } from '../daemon/studio/tokens.js'
import type { WireResource } from '../daemon/wire.js'
import {
  createRemoteClient,
  DaemonUnreachableError,
  type Api,
  type ExtensionsResponse,
  type SetSettingsResponse,
  type SettingsResponse,
  type IgnoredKey,
  type ProjectResponse,
  type RawResponse,
  createAdminOverSocket,
  createOrgOverSocket,
  fleetExportOverSocket,
  fleetRecoveryKeyOverSocket,
  fleetInitOverSocket,
  fleetInviteOverSocket,
  fleetJoinOverSocket,
  fleetStatusOverSocket,
  type FleetListing,
  type FleetStatusResponse,
  fleetNamesRepairOverSocket,
  fleetLeaveOverSocket,
  fleetRemoveOverSocket,
  fleetForgetProjectsOverSocket,
  fleetReconcileOverSocket,
  fleetVoterAllowOverSocket,
  fleetVoterDemoteOverSocket,
  fleetVotersPromoteOverSocket,
  orgStateOverSocket,
  setAdminPasswordOverSocket,
  setAdminRoleOverSocket,
} from './client.js'
import { CLI_VERSION } from '../version.js'
import { activeRemote, forgetRemote, listRemotes, saveRemote } from './remote.js'
import { EXIT_NOT_BUILT, EXIT_UPDATE_AVAILABLE, exitCodeForError } from './exit.js'
import {
  allowlistTrailer,
  branchCopyNote,
  branchTrailer,
  diskWarning,
  parseDuration,
  hostNetworkingWarning,
  preflightBlockers,
  proxyBindNote,
  reflinkWarning,
  tmpfsWarning,
  renderAllowlist,
  renderDuration,
  renderPreflight,
  renderQueueLine,
  renderQueueMessageLine,
  renderQueueTuningLine,
  renderResourceLine,
  renderSnapshotLine,
  sleepPolicyTrailer,
} from './output.js'

// Io is defined in main.ts, which owns run() and is the file the brief
// names for the exported signature `run(argv, io)`; imported here as a
// type only, so this does not create a runtime circular dependency between
// the two files (main.ts imports these command functions at runtime).
import type { Io } from './main.js'

export type Flags = Record<string, string | boolean | string[]>

export interface Ctx {
  io: Io
  api: Api
  paths: Paths
  config: HobbyConfig
}

export class UsageError extends Error {}

// Thrown by a command that is part of the planned surface and not built yet
// (docs/cli/specs/2026-12-01-new-grammar.md). main.ts's handleError turns it
// into two plain lines and EXIT_NOT_BUILT. `command` is what the person typed
// after `hobby`, and `willDo` finishes the sentence "it will ...", so the
// message says what is coming instead of only what is missing.
export class NotBuiltError extends Error {
  constructor(
    readonly command: string,
    readonly willDo: string
  ) {
    super(`hobby ${command} is not built yet`)
    this.name = 'NotBuiltError'
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// The daemon API's error envelope (HobbyError.toWire, packages/core/src/errors.ts)
// as one JSON line, for every failure printed under --json (issue #109):
// main.ts's handleError for anything thrown, and the two commands below
// that report a failure with a return code rather than a throw (cmdStudio,
// cmdLogout). `daemon_unreachable` is the one code that is not an
// ErrorCode, since it is the client's own condition (exit 5, exit.ts).
// `not_built` is the other: a planned command that does not exist yet (exit
// 7), which the daemon never hears about at all.
export function errorEnvelope(code: ErrorCode | 'daemon_unreachable' | 'not_built', message: string, hint?: string): string {
  return JSON.stringify({ error: hint === undefined ? { code, message } : { code, message, hint } })
}

// Owner-only, on both ~/.hobby and ~/.hobby/projects. Everything under
// there is a secret or a database: state.db holds every resource's
// superuser password as plaintext JSON, studio-credential holds the
// operator hash, hobby.sock is the unauthenticated control plane, and
// projects/ holds the PGDATA directories themselves. Created without an
// explicit mode, these landed 0755 and every local user could read the lot.
// The socket and the credential file already reasoned this way; the
// directories holding them did not.
const HOME_DIR_MODE = 0o700

// mkdir's `mode` is masked by the process umask, and POSIX ignores it
// entirely for a directory that already exists, which is the case that
// matters most here: an install created by an earlier build already has a
// 0755 ~/.hobby, and only an explicit chmod fixes it. Both calls together
// make the mode true on a fresh install and on an upgrade alike.
async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: HOME_DIR_MODE })
  await chmod(path, HOME_DIR_MODE)
}

function flagString(flags: Flags, name: string): string | undefined {
  const value = flags[name]
  return typeof value === 'string' ? value : undefined
}

function flagList(flags: Flags, name: string): string[] {
  const value = flags[name]
  return Array.isArray(value) ? value : []
}

// The positional a target-taking verb was given, or the project this
// directory is linked to when it was given none (issue #98). `hobby link`
// has always printed "commands run from here default to that project", and
// until this every verb but `create` ignored the link. With neither, the
// verb's own usage line, unchanged.
function targetOrLinked(c: Ctx, positionals: string[], usage: string): string {
  const target = positionals[0] ?? c.config.project ?? undefined
  if (target === undefined) {
    throw new UsageError(usage)
  }
  return target
}

// Resolves a CLI target (`project` or `project/resource`) to exactly one
// resource. Ambiguity, per the spec, is an error listing the candidates,
// never a guess: a bare project name with more than one resource throws
// `ambiguous_target`, the same ErrorCode the daemon uses for this exact
// situation, so it maps through exit.ts identically regardless of which
// side of the socket noticed it.
//
// `linked` is the project this directory is linked to (`hobby link`, ADR
// 0018), or null. In a linked directory a bare name is tried first as a
// resource OF the linked project, so `hobby logs web` next to a hobby.json
// pointing at `blog` means `blog/web` (issue #98: before this it meant "the
// project named web", which did not exist, and the link was useless for
// every verb but create). Only when the linked project has no resource by
// that name does the bare name fall through to its original meaning, a
// project. A `project/resource` target never consults the link: the slash
// already said everything.
export async function resolveTarget(
  api: Api,
  target: string,
  linked: string | null = null
): Promise<{ project: Project; resource: WireResource }> {
  const { project: projectName, resource: resourceName } = parseTarget(target)

  if (resourceName === null && linked !== null && linked !== projectName) {
    const linkedDetail = await api.getProject(linked)
    const inLinked = linkedDetail.resources.find((r) => r.name === projectName)
    if (inLinked !== undefined) {
      return { project: linkedDetail.project, resource: inLinked }
    }
  }

  const detail = await api.getProject(projectName)

  if (resourceName !== null) {
    const resource = detail.resources.find((r) => r.name === resourceName)
    if (resource === undefined) {
      throw new HobbyError(
        'resource_not_found',
        `no resource named ${resourceName} in project ${projectName}`,
        detail.resources.length === 0
          ? `project ${projectName} has no resources`
          : `known resources: ${detail.resources.map((r) => r.name).join(', ')}`
      )
    }
    return { project: detail.project, resource }
  }

  if (detail.resources.length === 0) {
    throw new HobbyError('resource_not_found', `project ${projectName} has no resources`)
  }
  if (detail.resources.length === 1) {
    return { project: detail.project, resource: detail.resources[0] as WireResource }
  }
  throw new HobbyError(
    'ambiguous_target',
    `project ${projectName} has more than one resource: ${detail.resources.map((r) => r.name).join(', ')}`,
    `specify project/resource, for example ${projectName}/${detail.resources[0]?.name}`
  )
}

// The queue-scoped sibling of resolveTarget above, for `hobby queue peek /
// send / purge / rm / set`, all of which take a target that must resolve to
// one queue, never any other kind. A bare project name disambiguates against
// the project's QUEUES only, not every resource in it: a project holding one
// postgres and one queue is not ambiguous for these commands, because a
// postgres was never a candidate answer to "which queue do you mean". A
// `project/name` target that names something real but not a queue is a
// distinct error from "no such resource", because the resource is there, it
// is just the wrong kind for this command.
export async function resolveQueueTarget(
  api: Api,
  target: string
): Promise<{ project: Project; resource: WireResource }> {
  const { project: projectName, resource: resourceName } = parseTarget(target)
  const detail = await api.getProject(projectName)

  if (resourceName !== null) {
    const resource = detail.resources.find((r) => r.name === resourceName)
    if (resource === undefined) {
      throw new HobbyError(
        'resource_not_found',
        `no resource named ${resourceName} in project ${projectName}`,
        detail.resources.length === 0
          ? `project ${projectName} has no resources`
          : `known resources: ${detail.resources.map((r) => r.name).join(', ')}`
      )
    }
    if (resource.kind !== 'queue') {
      throw new HobbyError('usage', `${projectName}/${resourceName} is a ${resource.kind}, not a queue`)
    }
    return { project: detail.project, resource }
  }

  const queues = detail.resources.filter((r) => r.kind === 'queue')
  if (queues.length === 0) {
    throw new HobbyError('resource_not_found', `project ${projectName} has no queues`)
  }
  if (queues.length === 1) {
    return { project: detail.project, resource: queues[0] as WireResource }
  }
  throw new HobbyError(
    'ambiguous_target',
    `project ${projectName} has more than one queue: ${queues.map((r) => r.name).join(', ')}`,
    `specify project/queue, for example ${projectName}/${queues[0]?.name}`
  )
}

// `hobby init` never talks to the daemon over the socket: there is nothing
// listening on it yet, since starting that listener is the very thing init
// is preparing the host for. It builds its own short-lived DaemonContext
// (the same factory the real daemon uses, see daemon/context.ts) and calls
// runPreflight in-process, which is the same function GET /v1/preflight
// calls once the daemon exists. This deliberately does not start the daemon
// as a background process: `hobby daemon` (below) is the long-running verb,
// and how it gets supervised (systemd, launchd, or run by hand) is called
// out as an open question in docs/cli/CLAUDE.md, not something this task
// resolves.
export async function cmdInit(io: Io, paths: Paths, config: HobbyConfig, json: boolean): Promise<number> {
  // The same check startDaemon makes before it binds (issue #107): a
  // HOBBY_HOME deep enough to push the socket past sun_path used to pass
  // init and fail the daemon with a raw EINVAL.
  assertSocketPathFits(paths.socketPath)
  await ensurePrivateDir(paths.home)
  await ensurePrivateDir(paths.projectsDir)

  const ctx = createDaemonContext({ paths, config })
  let report
  try {
    report = await runPreflight(ctx)
  } finally {
    ctx.store.close()
  }

  if (json) {
    io.out(JSON.stringify(report))
  } else {
    for (const line of renderPreflight(report)) {
      io.out(line)
    }
  }

  // Always to stderr, in both --json and human mode: advisory text must
  // never land on the same stream as the JSON body or corrupt the output of
  // anyone piping/parsing `hobby init`'s stdout.
  const warning = reflinkWarning(report)
  if (warning !== null) {
    io.err(warning)
  }
  const tmpfs = tmpfsWarning(report)
  if (tmpfs !== null) {
    io.err(tmpfs)
  }

  const hostNetworkingIssue = hostNetworkingWarning(report)
  if (hostNetworkingIssue !== null) {
    io.err(hostNetworkingIssue)
  }

  const lowDisk = diskWarning(report)
  if (lowDisk !== null) {
    io.err(lowDisk)
  }

  io.err(proxyBindNote(config.proxyHost, config.proxyTls?.hostname ?? null))

  if (!report.runtimeAvailable) {
    io.err('the container runtime is not reachable; hobby refuses to continue until it is')
    return exitCodeForError('runtime_unavailable')
  }

  // A daemon already holds the machine-wide lock (issue #108): the ports
  // above are its, so neither "already in use" nor "host is ready. run
  // hobby daemon" is the right ending. Say which daemon, and stop.
  if (report.daemon !== null && report.daemon.running && !report.daemon.self) {
    io.err(
      `a hobby daemon is already running (pid ${report.daemon.pid}), serving ${report.daemon.home}. ` +
        'nothing to start; use it, or stop it first.'
    )
    return 0
  }

  // Never "ready" for a configuration `hobby daemon` will refuse (issue
  // #108): a taken port, an address this machine does not have, a
  // proxyHost that cannot be resolved. Exit 4, the conflict code, since
  // what blocks it is something already occupying what the daemon needs.
  const blockers = preflightBlockers(report)
  if (blockers.length > 0) {
    for (const reason of blockers) {
      io.err(reason)
    }
    io.err('host is not ready: fix the above, then run `hobby init` again.')
    return exitCodeForError('conflict')
  }

  if (!json) {
    io.out('host is ready. run `hobby daemon` to start the daemon.')
  }
  return 0
}

// The long-running verb. Builds a real DaemonContext, reconciles state
// against the runtime (per task-4-report.md, this is the caller's job, not
// startDaemon's), then binds both listeners and blocks. Under normal
// operation this promise never settles: startDaemon's own SIGTERM/SIGINT
// handlers (packages/cli/src/daemon/server.ts) call process.exit directly
// once shutdown finishes, which is a pre-existing property of that code,
// not something introduced here. It only returns if startDaemon itself
// throws before ever binding (a live daemon already on the socket, a port
// already bound), in which case that throw propagates normally.
export async function cmdDaemon(io: Io, paths: Paths, config: HobbyConfig): Promise<number> {
  await ensurePrivateDir(paths.home)
  await ensurePrivateDir(paths.projectsDir)
  // Read before the lock so a bad value refuses to start rather than
  // surfacing at the first SIGTERM (restart-request.ts).
  const sigterm = sigtermModeFromEnv(io.env)

  // Before reconcile, not after. Reconcile inspects and starts containers, so
  // a second daemon that gets that far has already touched the first one's
  // resources before finding out it should not exist.
  const lock = acquireDaemonLock(paths.home)

  const ctx = createDaemonContext({ paths, config })
  try {
    // Authority mode (HOBBY_FLEET_ROLE=authority) holds no projects and runs
    // no Docker, so there is nothing to reconcile, and asking Docker would
    // fail on a box that has none.
    if (config.fleetRole !== 'authority') await reconcile(ctx)
    // The proxy runs as its own process and outlives a restart
    // (docs/proxy/specs/2026-11-18-proxy-outlives-the-daemon.md), unless
    // HOBBY_PROXY_MODE=in-process asks for the old single-process shape.
    const inProcess = io.env.HOBBY_PROXY_MODE === 'in-process'
    await startDaemon(ctx, {
      socketPath: paths.socketPath,
      apiPort: config.apiPort,
      onShutdown: () => lock.release(),
      sigterm,
      ...(inProcess ? {} : { proxyProcess: {} }),
    })
  } catch (err) {
    lock.release()
    throw err
  }
  io.out(`hobby daemon listening on ${paths.socketPath}`)
  await new Promise<void>(() => {
    // Deliberately never resolves; see the file comment above.
  })
  return 0
}

// Before `daemon stop` or `daemon restart` signals the pid in the lock, it
// must be sure the signal means what this CLI thinks it means, to the daemon
// this CLI is configured for. Two ways that goes wrong, both refused:
//
//   - the daemon predates the signal protocol (lock `signals` < 1). Its SIGTERM
//     is a shutdown with the proxy inside the process, so a "restart" ends
//     every proxied session at once, and its daemon is slow to finish stopping
//     while the port is already closed. This is the state of every box during
//     an upgrade: the code is swapped, `hobby` runs the new CLI, and the old
//     daemon is still the one in the lock.
//   - the daemon serves a different HOBBY_HOME. The lock is machine-wide, so
//     without this a CLI pointed at one home signals the daemon of another.
function assertSignalTarget(status: DaemonLockStatus, home: string, verb: 'restart' | 'stop'): void {
  if (status.signals < DAEMON_SIGNAL_PROTOCOL) {
    throw new HobbyError(
      'conflict',
      `the running daemon (pid ${status.pid}, started ${status.startedAt}) is from an earlier hobby that does not understand \`hobby daemon ${verb}\``,
      verb === 'restart'
        ? 'signalling it would stop it and the proxy inside it, ending every session. Restart it through its supervisor instead (`systemctl restart hobby`), which ends sessions once; from then on `hobby daemon restart` keeps them'
        : 'stop it through its supervisor instead (`systemctl stop hobby`)'
    )
  }
  if (resolvePath(status.home) !== resolvePath(home)) {
    throw new HobbyError(
      'conflict',
      `the running daemon (pid ${status.pid}) serves ${status.home}, not ${home}`,
      `this command is configured for ${home} (HOBBY_HOME); run it with HOBBY_HOME=${status.home} if that daemon is the one you mean`
    )
  }
}

// `hobby daemon stop`: the full stop. The daemon stops its resources as it
// always has and, unlike SIGTERM (a restart, which leaves the proxy process
// and its sessions up), stops the proxy process too. Sent as SIGUSR2 to the
// pid in the daemon lock, so it is a verb about a process on this box, like
// `hobby daemon` itself, and has no API route or MCP tool: a client talking
// through the daemon has no business ending it. With no daemon running, a
// proxy left behind by a restart is stopped directly over its socket.
export async function cmdDaemonStop(
  io: Io,
  paths: Paths,
  opts: { lockPath?: string; timeoutMs?: number } = {}
): Promise<number> {
  const timeoutMs = opts.timeoutMs ?? 120_000
  const status = inspectDaemonLock(opts.lockPath ?? DAEMON_LOCK_PATH)
  if (status !== null && status.running && !status.self) {
    assertSignalTarget(status, paths.home, 'stop')
    process.kill(status.pid, 'SIGUSR2')
    const deadline = Date.now() + timeoutMs
    while (isAlive(status.pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (isAlive(status.pid)) {
      throw new HobbyError(
        'internal',
        `the daemon (pid ${status.pid}) is still stopping after ${Math.round(timeoutMs / 1000)}s`,
        'it stops resources one at a time; check its log, or wait and run this again'
      )
    }
    io.out(`daemon stopped (pid ${status.pid}, serving ${status.home}), with the proxy`)
    return 0
  }
  const dialed = await dialProxy(proxySocketPath(paths.home))
  if (dialed !== null) {
    const link = await attachProxy(dialed, { wake: async () => {}, activity: { open: (r) => ({ resourceId: r, id: 0 }), close: () => {} }, refusalRetryAt: () => null }, true, () => {})
    await link.stopProxy()
    io.out(`no daemon was running; stopped the proxy it left (pid ${link.pid})`)
    return 0
  }
  io.out('nothing to stop: no daemon and no proxy are running')
  return 0
}

// `hobby daemon restart`: a restart that keeps the proxy and its sessions,
// asked for explicitly. Under the shipped systemd unit a plain SIGTERM is a
// full stop (HOBBY_SIGTERM=stop, since systemd gives `stop` and `restart` the
// same SIGTERM), so this is the way to restart there without ending sessions.
// It writes a restart request naming the daemon's pid and sends SIGTERM
// (restart-request.ts); the daemon shuts down in restart mode and exits
// RESTART_EXIT_CODE, which the unit's RestartForceExitStatus= turns into a
// new start. Like `hobby daemon stop`, a verb about a process on this box
// with no API route or MCP tool. It waits for a new daemon to take the lock
// and says so; with no supervisor to start one, it says that instead.
export async function cmdDaemonRestart(
  io: Io,
  paths: Paths,
  opts: { lockPath?: string; timeoutMs?: number; restartWaitMs?: number } = {}
): Promise<number> {
  const lockPath = opts.lockPath ?? DAEMON_LOCK_PATH
  const timeoutMs = opts.timeoutMs ?? 120_000
  const restartWaitMs = opts.restartWaitMs ?? 30_000
  const status = inspectDaemonLock(lockPath)
  if (status === null || !status.running || status.self) {
    throw new HobbyError('usage', 'no daemon is running, so there is nothing to restart', 'start it with `hobby daemon` (or `systemctl start hobby`)')
  }
  assertSignalTarget(status, paths.home, 'restart')
  writeRestartRequest(status.home, status.pid)
  process.kill(status.pid, 'SIGTERM')
  const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  let deadline = Date.now() + timeoutMs
  while (isAlive(status.pid) && Date.now() < deadline) {
    await sleepMs(100)
  }
  if (isAlive(status.pid)) {
    throw new HobbyError(
      'internal',
      `the daemon (pid ${status.pid}) is still shutting down after ${Math.round(timeoutMs / 1000)}s`,
      'it stops idle resources one at a time; check its log, or wait and run this again'
    )
  }
  deadline = Date.now() + restartWaitMs
  while (Date.now() < deadline) {
    const next = inspectDaemonLock(lockPath)
    if (next !== null && next.running && next.pid !== status.pid) {
      io.out(`daemon restarted (pid ${status.pid} to ${next.pid}); the proxy and its open sessions stayed up`)
      return 0
    }
    await sleepMs(200)
  }
  throw new HobbyError(
    'internal',
    `the daemon (pid ${status.pid}) stopped for a restart, leaving the proxy and its sessions up, but no new daemon started within ${Math.round(restartWaitMs / 1000)}s`,
    'start it with `hobby daemon`; under systemd the unit restarts it itself (RestartForceExitStatus=75 in scripts/hobby.service), so check `systemctl status hobby`'
  )
}

// The product's central promise: one command, one Postgres. Three calls
// (create the project, create its `postgres` resource named `primary`,
// fetch the connection string), because there is no single route that does
// all three; createResource's own createPostgres already blocks until
// Postgres is ready before returning (packages/pg/src/postgres.ts), which is
// what satisfies "waits for readiness" here without an extra start call.
// `hobby deploy [path]`: the one verb for putting code on the box.
//
// The kind is detected from what is in the directory rather than asked for,
// because the user already told us by what they wrote: a wrangler manifest
// means a Worker, a Dockerfile means a container. Both present is an error
// that asks which, rather than a guess, since guessing wrong means building
// the wrong thing and only finding out when it does not serve.
//
// Deliberately not a `git push` flow. That needs a receiving repository, a
// hook, and a build triggered by someone else's commit, none of which is one
// box's worth of complexity, and `hobby deploy` from the directory you are
// already standing in is the same number of keystrokes.
export type DeployKind = 'app' | 'worker'

// Only an app or a worker has a hostname; a postgres resource is reached on
// 5432 through the proxy and has none. Narrowed here rather than at each
// print site.
function hostnameOf(resource: WireResource): string {
  return resource.kind === 'app' || resource.kind === 'worker' ? resource.config.hostname : ''
}

// `AppConfig.image`/`WorkerConfig.image` are `string | null`
// (packages/core/src/types.ts's `ResourceConfigBase.image`, widened once
// `undeployed` became a real state nothing has built yet). A template
// literal stringifies `null` silently, with no compile error, which is
// exactly what cmdDeploy's create-new branch below used to do at this
// file's old line 308. Provably unreachable through cmdDeploy alone today
// (its create-new branch always supplies a real `source`, so
// createAppResource/createWorkerResource either build a real image or
// throw before this print is ever reached), but a defensive fix rather than
// a documented invariant is the right shape for output code: it costs
// nothing to be correct for a null it does not currently receive, and a
// future caller of this same branch is not a hypothetical, it is exactly
// the shape of mistake Task 8 already found two more instances of, in
// renderCompose's app and worker loops (packages/cli/src/daemon/routes.ts,
// both now guarded by `isDeployed`). The postgres loop in that same
// function was never at risk: `PostgresConfig.image` is narrowed to
// non-nullable `string` (types.ts:80), so comparing it to `null` does not
// even compile. Task 8 also found a Caddyfile bug in the same review, but a
// differently shaped one, not a fourth instance of this one: its caller was
// passing every app and worker resource, deployed or not, into
// `renderCaddyfile`, whose `hostname`/`hostPort` parameters are never null,
// so nothing there was a null reaching a template literal.
function imageLine(image: string | null): string {
  return image === null ? '(not built yet)' : image
}

export function detectDeployKind(files: { dockerfile: boolean; wrangler: boolean }): DeployKind {
  if (files.dockerfile && files.wrangler) {
    throw new UsageError(
      'this directory has both a Dockerfile and a wrangler manifest, so it is ambiguous. Pass --kind app or --kind worker.'
    )
  }
  if (files.wrangler) {
    return 'worker'
  }
  if (files.dockerfile) {
    return 'app'
  }
  throw new UsageError(
    'nothing to deploy here: expected a Dockerfile (for an app) or wrangler.toml, wrangler.jsonc or wrangler.json (for a worker)'
  )
}

// The three spellings findWranglerManifest (packages/worker/src/manifest.ts)
// reads. Detection used to check only the first two, so a directory with
// just a wrangler.json was "nothing to deploy here" while `--kind worker`
// deployed it fine (issue #77).
const WRANGLER_FILES = ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json']

function hasWranglerManifest(dir: string): boolean {
  return WRANGLER_FILES.some((file) => existsSync(joinPath(dir, file)))
}

// The `name` field of the manifest in `dir`, or undefined when there is
// none or the manifest does not parse. A worker's resource name defaults
// to it, as wrangler's does (issue #87); a manifest the daemon would refuse
// is left for the daemon to refuse, with its own message, rather than
// reported here as a naming problem.
function workerNameFromManifest(dir: string): string | undefined {
  try {
    return findWranglerManifest(dir).manifest.name ?? undefined
  } catch {
    return undefined
  }
}

export interface DeployTarget {
  path: string
  project?: string
  name?: string
}

// `hobby deploy [path] --project <p> [--name n]`: ONE positional, the path,
// defaulting to the current directory. A second optional positional for the
// resource name cannot be disambiguated from the first (`hobby deploy site`
// could mean "deploy the directory named site" or "deploy here, calling it
// site", and nothing in the surrounding argv picks correctly either way),
// so the name is a flag with a derived default instead: `hobby deploy
// ./site` targets a resource called `site`, the same ergonomic Fly and
// Wrangler both use. `--name` overrides it explicitly.
//
// Exported and pure (positionals/flags in, a plain object out, no Ctx, no
// filesystem, no daemon) so this derivation, the one genuinely tricky part
// of `hobby deploy`'s argument shape, is directly testable; see
// packages/cli/test/parse.test.ts. When `path` is the default `.`, there is
// nothing to take a basename of without knowing the caller's own working
// directory, which this function deliberately never reads (that would make
// it depend on whatever directory happened to invoke the test, not just its
// arguments), so `name` comes back `undefined` and cmdDeploy below resolves
// that one case from `c.io.cwd`, the same testable cwd every other command
// in this file already goes through.
export function parseDeploy(positionals: string[], flags: Flags): DeployTarget {
  const path = positionals[0] ?? '.'
  const explicit = typeof flags['name'] === 'string' ? flags['name'] : undefined
  return {
    path,
    project: typeof flags['project'] === 'string' ? flags['project'] : undefined,
    name: explicit ?? (path === '.' ? undefined : basename(resolvePath(path))),
  }
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

// The dotenv subset `hobby deploy --env-file` reads: `KEY=VALUE` per line,
// blank lines and `#` comments skipped, an optional `export ` prefix, and
// one matching pair of surrounding quotes stripped from the value. Only the
// first `=` splits, so a value may contain more of them (a connection string
// with query parameters, a base64 secret with padding). No interpolation and
// no escape handling: `$OTHER` and `\n` arrive in the container exactly as
// written, which is the least surprising thing a file of secrets can do.
//
// Exported and pure (text in, a map out, no filesystem) so the format is
// directly testable; see packages/cli/test/parse.test.ts. A bad key names
// its line, because a 28-line file with one typo is otherwise a hunt.
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).trim()
    if (line.length === 0 || line.startsWith('#')) {
      continue
    }
    const body = line.startsWith('export ') ? line.slice('export '.length).trimStart() : line
    const eq = body.indexOf('=')
    if (eq === -1) {
      throw new UsageError(`env file line ${i + 1}: expected KEY=VALUE`)
    }
    const key = body.slice(0, eq).trim()
    if (!ENV_KEY.test(key)) {
      throw new UsageError(
        `env file line ${i + 1}: ${JSON.stringify(key)} is not a valid variable name (letters, digits and _, not starting with a digit)`
      )
    }
    let value = body.slice(eq + 1).trim()
    if (value.length >= 2) {
      const first = value[0]
      if ((first === '"' || first === "'") && value[value.length - 1] === first) {
        value = value.slice(1, -1)
      }
    }
    env[key] = value
  }
  return env
}

// `K=V` arguments, from `hobby deploy --env K=V` and `hobby env set <target>
// K=V...`. Same key rule and same first-`=` split as parseEnvFile, no
// quote stripping: the shell already did that.
export function parseEnvAssignments(assignments: string[]): Record<string, string> {
  const env: Record<string, string> = {}
  for (const assignment of assignments) {
    const eq = assignment.indexOf('=')
    if (eq === -1) {
      throw new UsageError(`expected KEY=VALUE, got ${JSON.stringify(assignment)}`)
    }
    const key = assignment.slice(0, eq)
    if (!ENV_KEY.test(key)) {
      throw new UsageError(
        `${JSON.stringify(key)} is not a valid variable name (letters, digits and _, not starting with a digit)`
      )
    }
    env[key] = assignment.slice(eq + 1)
  }
  return env
}

// Every source of variables a deploy or `hobby env set` accepts, merged in
// the order a user would expect to win: an explicit `--env K=V` beats the
// same key in `--env-file`. Undefined when neither was given, which the
// callers read as "keep what is there".
async function envFromFlags(c: Ctx, flags: Flags): Promise<Record<string, string> | undefined> {
  let env: Record<string, string> | undefined
  const envFileFlag = flagString(flags, 'env-file')
  if (envFileFlag !== undefined) {
    const envPath = resolvePath(c.io.cwd, envFileFlag)
    if (!existsSync(envPath)) {
      throw new UsageError(`--env-file: no such file ${envPath}`)
    }
    env = parseEnvFile(await readFile(envPath, 'utf8'))
  }
  const assignments = flagList(flags, 'env')
  if (assignments.length > 0) {
    env = { ...(env ?? {}), ...parseEnvAssignments(assignments) }
  }
  return env
}

function deployKindConflict(project: string, name: string, existingKind: string): UsageError {
  return new UsageError(
    `${project}/${name} is a ${existingKind}, and a deploy would replace it. Pick another name with --name, or remove it first.`
  )
}

// A count and never the values: an env file is where the secrets live, and
// terminal scrollback and CI logs are where they leak.
function printEnvCount(c: Ctx, env: Record<string, string> | undefined, source?: string): void {
  if (env === undefined) {
    return
  }
  const count = Object.keys(env).length
  c.io.out(`  env       ${count} ${count === 1 ? 'variable' : 'variables'}${source === undefined ? '' : ` (from ${source})`}`)
}

// The wrangler convention for local secrets: a dotenv file beside the
// manifest, gitignored, that `wrangler dev` reads and `wrangler deploy`
// does not. Here it is read on deploy, because this box is where the
// worker runs (issue #74).
const DEV_VARS = '.dev.vars'

// Every wrangler key the daemon read and did not act on, one line each,
// where the user is looking. The spec promised "every ignored key printed
// at deploy time" and the daemon kept the promise only to its own stderr
// (issue #76). A redeploy prints them again: the manifest is re-read every
// time, and a key added since the last deploy is news.
function printIgnored(c: Ctx, ignored: IgnoredKey[] | undefined): void {
  for (const entry of ignored ?? []) {
    c.io.out(`  ignoring  ${entry.key}: ${entry.reason}`)
  }
}

// The build output, on stderr so `--json` stdout stays the object. On
// failure the daemon puts the whole `docker build` output in the hint of
// its `build_failed` error (packages/core/src/docker.ts), and it used to
// reach the terminal only as one long `hint:` line; here it is printed as a
// block and the hint shortened to point at it (issue #93). On success it
// is printed only under --verbose, since a working build's output is noise
// most of the time.
function printBuildOutput(c: Ctx, logs: string | undefined): void {
  if (logs === undefined || logs.trim().length === 0) {
    return
  }
  c.io.err('build output:')
  for (const line of logs.trimEnd().split('\n')) {
    c.io.err(`  ${line}`)
  }
}

async function reportingBuildFailure<T>(c: Ctx, json: boolean, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (!json && err instanceof HobbyError && err.code === 'build_failed' && err.hint !== undefined && err.hint.trim().length > 0) {
      printBuildOutput(c, err.hint)
      throw new HobbyError(err.code, err.message, 'the build output is above')
    }
    throw err
  }
}

// A project this deploy created and then failed to put anything into is
// removed again (issue #80): `hobby deploy --name j` into a project that
// did not exist used to leave an empty `qacomp7` behind after the name was
// refused. Only when the project is still empty: a failed first deploy that
// left a `failed` row is something the user retries, not something to
// delete from under them. Same shape as cmdNew's rollback, including the
// rule that the original failure is the one reported.
async function removeProjectIfEmpty(c: Ctx, projectName: string): Promise<void> {
  try {
    const detail = await c.api.getProject(projectName)
    if (detail.resources.length > 0) {
      return
    }
    await c.api.deleteProject(projectName)
  } catch (cleanupErr) {
    c.io.err(
      `could not remove the project ${projectName} this deploy created: ${errorMessage(cleanupErr)}. ` +
        `remove it with: hobby rm ${projectName}`
    )
  }
}

export async function cmdDeploy(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const parsed = parseDeploy(positionals, flags)
  const path = resolvePath(c.io.cwd, parsed.path)
  // --project, then the linked project, then the directory's own name. The
  // middle step is issue #98: `hobby link blog; hobby deploy` used to create
  // a brand new project named after the directory, which is the one thing a
  // user who just linked the directory cannot have meant.
  const projectName = parsed.project ?? c.config.project ?? basename(path)
  const json = flags.json === true

  const portFlag = typeof flags['port'] === 'string' ? Number(flags['port']) : undefined
  if (portFlag !== undefined && !Number.isInteger(portFlag)) {
    throw new UsageError(`--port must be a whole number, got ${String(flags['port'])}`)
  }

  // The kind first, from flags and the directory alone: nothing below that
  // talks to the daemon needs to run for a directory with neither a
  // Dockerfile nor a manifest, and a worker's name depends on knowing it
  // is a worker.
  const kindFlag = typeof flags['kind'] === 'string' ? flags['kind'] : undefined
  if (kindFlag !== undefined && kindFlag !== 'app' && kindFlag !== 'worker') {
    throw new UsageError(`unknown --kind: ${kindFlag}. Expected app or worker.`)
  }
  // --dockerfile names a file relative to [path], which is the build
  // context (issue #146): a monorepo deploys each of its apps from the root
  // with its own Dockerfile, which the single `<path>/Dockerfile` check
  // could not express. --build-arg is repeatable and persisted with the
  // source, so a redeploy rebuilds with the same values. --context is the
  // worker-side answer to the same problem (issue #147): the directory
  // holding the manifest stays [path], and the install runs from the root.
  const dockerfileFlag = flagString(flags, 'dockerfile')
  const buildArgs = parseEnvAssignments(flagList(flags, 'build-arg'))
  const contextFlag = flagString(flags, 'context')
  const kind =
    kindFlag ??
    detectDeployKind({
      dockerfile: existsSync(joinPath(path, dockerfileFlag ?? 'Dockerfile')),
      wrangler: hasWranglerManifest(path),
    })
  if (kind === 'worker' && (dockerfileFlag !== undefined || Object.keys(buildArgs).length > 0)) {
    throw new UsageError('--dockerfile and --build-arg are for apps. A worker is built from its wrangler manifest.')
  }
  if (kind === 'app' && contextFlag !== undefined) {
    throw new UsageError(
      '--context is for workers. For an app, [path] is the build context: pass the root as the path and --dockerfile for the file.'
    )
  }
  const context = contextFlag === undefined ? undefined : resolvePath(c.io.cwd, contextFlag)
  // Only what was given goes on the wire, so a redeploy that names neither
  // keeps the Dockerfile, build args and context the resource was last
  // built with (readSourceInput, packages/cli/src/daemon/routes.ts).
  const source = {
    path,
    ...(dockerfileFlag === undefined ? {} : { dockerfile: dockerfileFlag }),
    ...(Object.keys(buildArgs).length === 0 ? {} : { buildArgs }),
    ...(context === undefined ? {} : { context }),
  }

  // --name, then for a worker the manifest's own `name`, as wrangler names
  // it (issue #87), then the directory's basename.
  const explicitName = flagString(flags, 'name')
  const name = explicitName ?? (kind === 'worker' ? workerNameFromManifest(path) : undefined) ?? parsed.name ?? basename(path)

  // A read, never a write: whether the project exists yet, and whether it
  // already holds a resource by this name, has to be known before anything
  // below decides whether to mutate anything. Actually creating a missing
  // project is deferred past every validation that can still fail (an
  // unrecognized --kind, a directory with neither a Dockerfile nor a
  // wrangler manifest), the same property the pre-existing code already
  // had: a failed `hobby deploy` must never leave an empty project behind
  // for the same reason cmdNew rolls one back on a failed first resource.
  let projectExists = true
  let existing: WireResource | undefined
  try {
    const detail = await c.api.getProject(projectName)
    existing = detail.resources.find((r) => r.name === name)
  } catch (err) {
    if (!(err instanceof HobbyError) || err.code !== 'project_not_found') {
      throw err
    }
    projectExists = false
  }

  // Whatever is in the directory, `hobby deploy` can only ever produce an
  // app or a worker, so a name already held by anything else (a postgres,
  // today the only other kind) is refused before anything is sent. This is
  // what lets a deploy onto a name held by a different kind refuse rather
  // than silently replacing it, per this task's own rule.
  if (existing !== undefined && existing.kind !== 'app' && existing.kind !== 'worker') {
    throw deployKindConflict(projectName, name, existing.kind)
  }

  // Read on this machine and sent as a JSON map, so it behaves the same
  // against a remote daemon (ADR 0018) as against a local one: the file
  // never has to exist on the box. Read before anything below mutates, so a
  // missing or malformed file leaves no empty project behind.
  let env = await envFromFlags(c, flags)
  let envSource: string | undefined

  // The rarer half of the same rule, now that the deploy's own kind is
  // known: an app redeployed as though it were a worker, or the reverse,
  // from a name it does not own.
  if (existing !== undefined && existing.kind !== kind) {
    throw deployKindConflict(projectName, name, existing.kind)
  }

  // An app deploy reads the Dockerfile and nothing else. A wrangler manifest
  // sitting beside it (reachable only with an explicit --kind app, since
  // detectDeployKind refuses the pair otherwise) is not read, including its
  // `vars`, and saying so is the difference between "hobby forgot" and
  // "hobby is deliberately not touching this" (issue #152). On stderr so
  // `--json` stdout stays the object.
  if (kind === 'app' && hasWranglerManifest(path)) {
    c.io.err('note: the wrangler manifest beside this Dockerfile is not read for an app; its vars do not reach the container. Use --env-file.')
  }

  // A worker with no explicit variables on the command line takes its
  // secrets from a `.dev.vars` beside the manifest when there is one, the
  // file wrangler itself reads for local runs. Explicit flags win over it
  // rather than merging, so what was sent is exactly one thing the user can
  // name. Plain `[vars]` still come from the manifest at start, under these.
  if (env === undefined && kind === 'worker' && existsSync(joinPath(path, DEV_VARS))) {
    env = parseEnvFile(await readFile(joinPath(path, DEV_VARS), 'utf8'))
    envSource = DEV_VARS
  }

  // --database binds a sibling postgres, which is how an app gets DATABASE_URL
  // (packages/app/src/app.ts's resolveDatabaseUrl). The daemon route has always
  // accepted databaseResourceId and the CLI had no way to send it, so an app
  // could not be pointed at its own project's database without editing state
  // by hand. Resolved before the project is created, because a database in a
  // project that does not exist yet cannot be found, and the lookup against
  // an existing project must not leave a new one behind if it fails.
  let databaseResourceId: string | undefined
  const databaseFlag = flagString(flags, 'database')
  if (databaseFlag !== undefined) {
    const { resource: database } = await resolveTarget(
      c.api,
      databaseFlag.includes('/') ? databaseFlag : `${projectName}/${databaseFlag}`
    )
    if (database.kind !== 'postgres') {
      throw new UsageError(`--database must name a postgres resource, and ${databaseFlag} is a ${database.kind}`)
    }
    databaseResourceId = database.id
  }

  // A project is created on first deploy rather than required up front. The
  // alternative, making the user run `hobby new` first, means two commands
  // for the thing CLAUDE.md promises takes one.
  if (!projectExists) {
    await c.api.createProject(projectName)
  }

  try {
    if (existing !== undefined) {
      // `env` omitted keeps whatever the app already has; sent, it replaces
      // the whole set (deployApp, packages/app/src/app.ts). The same for
      // --port and --database (issue #81): both used to be accepted and
      // dropped on a redeploy, so the obvious fix for a wrong port did
      // nothing.
      const result = await reportingBuildFailure(c, json, () =>
        c.api.deployResource(existing.id, {
          source,
          ...(env === undefined ? {} : { env }),
          ...(portFlag === undefined ? {} : { containerPort: portFlag }),
          ...(databaseResourceId === undefined ? {} : { databaseResourceId }),
        })
      )
      if (json) {
        c.io.out(
          JSON.stringify(
            { resource: result.resource, image: result.image, url: result.url ?? null, ignored: result.ignored ?? [] },
            null,
            2
          )
        )
        return 0
      }
      if (flags.verbose === true) {
        printBuildOutput(c, result.logs)
      }
      c.io.out(`deployed ${projectName}/${name}`)
      c.io.out(`  image     ${result.image}`)
      c.io.out(`  url       ${result.url ?? `https://${hostnameOf(result.resource)}`}`)
      printEnvCount(c, env, envSource)
      printIgnored(c, result.ignored)
      c.io.out('')
      // A live app is rolled over with no gap (Phase A1), so it is still
      // serving; only an app that was asleep, failed or new is left asleep.
      // A live worker is swapped instead (swapWorker,
      // packages/worker/src/worker.ts): requests are held while the old
      // container drains and the new one starts, and WebSockets open on the
      // old one are closed, which is worth saying because a client sees it.
      c.io.out(
        result.resource.state !== 'running'
          ? 'It is asleep. The first request wakes it.'
          : result.resource.kind === 'worker'
            ? 'It is serving the new version. Requests that arrived during the swap were held and served by it; WebSockets open on the old version were closed.'
            : 'It is serving the new version. The old container was stopped after the drain.'
      )
      return 0
    }

    const created = await reportingBuildFailure(c, json, () =>
      c.api.createResource(
        projectName,
        kind === 'worker'
          ? {
              kind: 'worker',
              name,
              source,
              ...(databaseResourceId === undefined ? {} : { databaseResourceId }),
              ...(env === undefined ? {} : { env }),
            }
          : {
              kind: 'app',
              name,
              source,
              ...(portFlag === undefined ? {} : { port: portFlag }),
              ...(databaseResourceId === undefined ? {} : { databaseResourceId }),
              ...(env === undefined ? {} : { env }),
            }
      )
    )
    const { resource, ignored } = created

    if (json) {
      c.io.out(JSON.stringify({ resource, url: created.url ?? null, ignored: ignored ?? [] }, null, 2))
      return 0
    }
    if (flags.verbose === true) {
      printBuildOutput(c, created.logs)
    }
    c.io.out(`deployed ${projectName}/${name}`)
    c.io.out(`  image     ${imageLine(resource.config.image)}`)
    // The daemon says where it is reached (issue #94): `https://` only with
    // Caddy on, otherwise the HTTP router's own port. The fallback is for a
    // daemon older than the field.
    c.io.out(`  url       ${created.url ?? `https://${hostnameOf(resource)}`}`)
    printEnvCount(c, env, envSource)
    printIgnored(c, ignored)
    c.io.out('')
    c.io.out('It is asleep. The first request wakes it.')
    return 0
  } catch (err) {
    if (!projectExists) {
      await removeProjectIfEmpty(c, projectName)
    }
    throw err
  }
}

// `hobby env set|ls|unset`: variables and secrets on an app or a worker
// after it exists (issue #74), over POST /v1/resources/:id/env. Values are
// never printed by any of the three, and `ls` reads key names off the
// redacted wire config, so the CLI has no path that could print one.
//
// The target follows the link like every other target verb (targetOrLinked):
// `hobby env set K=V` in a linked directory is the common case, and it is
// told apart from `hobby env set <target> K=V` by the first argument
// containing an `=`, which no target can.
const ENV_USAGE = 'usage: hobby env set <target> K=V... [--env-file <f>] | hobby env ls <target> | hobby env unset <target> K...'

function envTargetAndRest(c: Ctx, args: string[], takesTarget: (arg: string) => boolean): { target: string; rest: string[] } {
  const first = args[0]
  if (first !== undefined && takesTarget(first)) {
    return { target: first, rest: args.slice(1) }
  }
  return { target: targetOrLinked(c, [], ENV_USAGE), rest: args }
}

async function resolveEnvTarget(c: Ctx, target: string): Promise<{ project: Project; resource: WireResource }> {
  const found = await resolveTarget(c.api, target, c.config.project)
  if (found.resource.kind !== 'app' && found.resource.kind !== 'worker') {
    throw new UsageError(`${target} is a ${found.resource.kind}, and only an app or a worker has environment variables to set`)
  }
  return found
}

function printEnvOutcome(c: Ctx, label: string, keys: string[], stopped: boolean): void {
  c.io.out(label)
  for (const key of keys) {
    c.io.out(`  ${key}`)
  }
  c.io.out(
    stopped
      ? 'It was running and has been stopped. The next request wakes it with the new values.'
      : 'Applied on its next wake.'
  )
}

export async function cmdEnvSet(c: Ctx, args: string[], flags: Flags): Promise<number> {
  const { target, rest } = envTargetAndRest(c, args, (arg) => !arg.includes('='))
  const fromFlags = await envFromFlags(c, flags)
  const fromArgs = parseEnvAssignments(rest)
  const set = { ...(fromFlags ?? {}), ...fromArgs }
  if (Object.keys(set).length === 0) {
    throw new UsageError('hobby env set: nothing to set. Pass K=V arguments or --env-file <f>.')
  }
  const { project, resource } = await resolveEnvTarget(c, target)
  const result = await c.api.setEnv(resource.id, { set })
  if (flags.json) {
    c.io.out(JSON.stringify({ set: Object.keys(set).sort(), keys: result.keys, stopped: result.stopped }))
    return 0
  }
  const count = Object.keys(set).length
  printEnvOutcome(c, `set ${count} ${count === 1 ? 'variable' : 'variables'} on ${project.name}/${resource.name}:`, Object.keys(set).sort(), result.stopped)
  return 0
}

export async function cmdEnvUnset(c: Ctx, args: string[], flags: Flags): Promise<number> {
  // `hobby env unset <target> K...` or, linked, `hobby env unset K...`: with
  // two or more arguments the first is the target; with one and a link,
  // it is a key.
  const { target, rest } =
    args.length >= 2 || (c.config.project ?? null) === null
      ? envTargetAndRest(c, args, () => true)
      : { target: targetOrLinked(c, [], ENV_USAGE), rest: args }
  if (rest.length === 0) {
    throw new UsageError('hobby env unset: name at least one variable to remove')
  }
  const { project, resource } = await resolveEnvTarget(c, target)
  const result = await c.api.setEnv(resource.id, { unset: rest })
  if (flags.json) {
    c.io.out(JSON.stringify({ unset: rest, keys: result.keys, stopped: result.stopped }))
    return 0
  }
  printEnvOutcome(c, `unset ${rest.length} ${rest.length === 1 ? 'variable' : 'variables'} on ${project.name}/${resource.name}:`, rest, result.stopped)
  return 0
}

export async function cmdEnvLs(c: Ctx, args: string[], flags: Flags): Promise<number> {
  const target = targetOrLinked(c, args, ENV_USAGE)
  const { project, resource } = await resolveEnvTarget(c, target)
  const env = (resource.config as { env?: Record<string, string> }).env ?? {}
  const keys = Object.keys(env).sort()
  // A worker also has the manifest's own [vars], which are its too, read
  // from the file on every deploy. Listed apart, because `hobby env unset`
  // cannot remove one of those: the file is where it lives.
  const vars =
    resource.kind === 'worker'
      ? Object.keys((resource.config as { manifest?: { vars?: Record<string, string> } | null }).manifest?.vars ?? {}).sort()
      : []

  if (flags.json) {
    c.io.out(JSON.stringify({ keys, ...(resource.kind === 'worker' ? { vars } : {}) }))
    return 0
  }
  if (keys.length === 0) {
    c.io.out(`${project.name}/${resource.name} has no variables set`)
  } else {
    c.io.out(`${project.name}/${resource.name}:`)
    for (const key of keys) {
      c.io.out(`  ${key}`)
    }
  }
  if (vars.length > 0) {
    c.io.out(`from [vars] in its wrangler config (change the file and redeploy):`)
    for (const key of vars) {
      c.io.out(`  ${key}`)
    }
  }
  c.io.out('values are never printed. Set one again to change it.')
  return 0
}

export async function cmdEnv(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [sub, ...rest] = positionals
  switch (sub) {
    case 'set':
      return cmdEnvSet(c, rest, flags)
    case 'unset':
      return cmdEnvUnset(c, rest, flags)
    case 'ls':
      return cmdEnvLs(c, rest, flags)
    default:
      throw new UsageError(sub === undefined ? ENV_USAGE : `unknown env subcommand: ${sub}\n${ENV_USAGE}`)
  }
}

// `hobby cron ls [project]`: every worker schedule, with when it next fires
// and how the last firing went (issue #75). Shaped like `hobby queue ls`:
// one project when named (or linked), every project with at least one
// schedule otherwise.
export async function cmdCronLs(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const projectArg = positionals[0] ?? c.config.project ?? undefined
  const projectNames =
    projectArg !== undefined ? [projectArg] : (await c.api.listProjects()).projects.map((p) => p.name)

  const results: Array<{ project: string; crons: Awaited<ReturnType<Api['listCrons']>>['crons'] }> = []
  for (const name of projectNames) {
    const { crons } = await c.api.listCrons(name)
    if (projectArg === undefined && crons.length === 0) {
      continue
    }
    results.push({ project: name, crons })
  }

  if (flags.json) {
    c.io.out(JSON.stringify(projectArg !== undefined ? (results[0] ?? { project: projectArg, crons: [] }) : { projects: results }))
    return 0
  }
  if (results.length === 0 || results.every((r) => r.crons.length === 0)) {
    c.io.out(projectArg === undefined ? 'no worker declares a cron trigger' : `no worker in ${projectArg} declares a cron trigger`)
    return 0
  }
  for (const { crons } of results) {
    for (const entry of crons) {
      const last =
        entry.lastAt === null
          ? 'not yet'
          : `${entry.lastAt}${entry.lastOutcome === null || entry.lastOutcome.outcome === 'ok' ? '' : ` (${entry.lastOutcome.outcome})`}`
      c.io.out(`${entry.worker}  ${JSON.stringify(entry.cron)}  next ${entry.nextAt}  last ${last}`)
    }
  }
  return 0
}

export async function cmdCron(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [sub, ...rest] = positionals
  if (sub === 'ls' || sub === undefined) {
    return cmdCronLs(c, rest, flags)
  }
  throw new UsageError(`unknown cron subcommand: ${sub}\nusage: hobby cron ls [project]`)
}

export async function cmdNew(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const name = positionals[0]
  if (name === undefined) {
    throw new UsageError('usage: hobby new <name> [--empty] [--pin] [--on <node>] [--extension <ext>...] [--setting <name=value>...]')
  }

  // `--pin`: born pinned awake, for the project that must never cold-start
  // (a production database on a box whose other projects all sleep).
  // Omitting the field, not sending a number, keeps the daemon's config
  // default in charge of the unpinned case.
  const { project } = await c.api.createProject(name, flags.pin === true ? null : undefined, flagString(flags, 'on'))

  // `--empty`: a project and nothing else. A project is a namespace holding
  // typed resources (root CLAUDE.md's Scope section), not a database with a
  // name, and this is the door to that: no postgres is created, so there is
  // nothing to roll back if this branch fails, because nothing past
  // createProject was attempted. `hobby new <name>` without the flag stays
  // exactly what it always was, below: the one-command ergonomic root
  // CLAUDE.md sells, and there is no reason to spend it.
  if (flags.empty === true) {
    if (flags.json) {
      c.io.out(JSON.stringify({ project }))
      return 0
    }
    c.io.out(`project ${project.name}`)
    c.io.out('no resources yet. add one with:')
    c.io.out(`  hobby create postgres primary --project ${project.name}`)
    c.io.out(`  hobby deploy ./path --project ${project.name}`)
    return 0
  }

  // Three calls, one promise. `hobby new blog` is the command CLAUDE.md's
  // "one command gives you a project with a Postgres in it" refers to, so a
  // half-finished result is not a partial success, it is a failure that has
  // to clean up after itself.
  //
  // Without this, a resource that failed to boot (an image still pulling past
  // the readiness timeout, a port that could not bind) left the project
  // behind, and the obvious next thing to type, the same command again, got
  // 409 name_taken. The user's way out was to work out that `hobby rm` was
  // needed on a project they never successfully created.
  //
  // Only ever rolls back a project this call created: createProject would
  // have failed with name_taken if it already existed, so there is no path
  // here that deletes someone's existing work. The resource never reached
  // ready, so what this removes is at most an empty cluster initdb made
  // moments ago.
  let resource
  try {
    ;({ resource } = await c.api.createResource(project.name, {
      kind: 'postgres',
      name: DEFAULT_POSTGRES_NAME,
      ...extensionsFrom(flags),
      ...settingsFrom(flags),
    }))
  } catch (err) {
    try {
      await c.api.deleteProject(project.name)
    } catch (cleanupErr) {
      // The original failure is the one worth reporting, so the cleanup
      // failure is reported alongside it rather than replacing it: the user
      // now has a project that neither works nor was removed, and needs to
      // know it is there.
      c.io.err(
        `could not roll back the half-created project ${project.name}: ${errorMessage(cleanupErr)}. ` +
          `remove it with: hobby rm ${project.name}`
      )
    }
    throw err
  }
  const { connectionString, tailnetConnectionString, publicConnectionString } = await c.api.getConnection(resource.id)

  if (flags.json) {
    // Not one raw API response (no single route did all of this), but a
    // composite object whose every field is exactly what its own call
    // returned. Human output below reads only connectionString off this
    // same object, never a second source.
    c.io.out(
      JSON.stringify({
        project,
        resource,
        connectionString,
        tailnetConnectionString: tailnetConnectionString ?? null,
        publicConnectionString: publicConnectionString ?? null,
      })
    )
    return 0
  }

  c.io.out(connectionString)
  // Labelled second line, never a bare second string: the first line stays
  // exactly what it always was so `hobby new blog | pbcopy` keeps grabbing
  // one usable URI.
  if (tailnetConnectionString != null) c.io.out(`tailnet: ${tailnetConnectionString}`)
  if (publicConnectionString != null) c.io.out(`public: ${publicConnectionString}`)
  return 0
}

// `hobby branch <source> <name>`: a new project whose postgres resources
// start from a clone of the source's data (POST /v1/projects/:name/branch;
// packages/cli/src/daemon/branch.ts has the whole story). `branch` rather
// than `clone` or `fork`, because it is the word Neon and the roadmap both
// use, and the root CLAUDE.md names Phase 1.5 "copy-on-write branching".
//
// Unlike cmdNew, this prints no connection string. A branch keeps the
// source's password (a clone of PGDATA carries its roles with it), so the
// string is one the user already has, apart from the port, and `hobby
// connect <name>` is the one place a credential is handed out on purpose.
export async function cmdBranch(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [source, name] = positionals
  if (source === undefined || name === undefined || positionals.length > 2) {
    throw new UsageError('usage: hobby branch <source-project> <new-project> [--allow-pause] [--expires <duration>]')
  }
  const expires = flagString(flags, 'expires')
  const expiresInSeconds = expires === undefined ? undefined : expiryDuration(expires)

  const result = await c.api.branchProject(source, name, {
    allowPause: flags['allow-pause'] === true,
    ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
  })

  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    c.io.out(`branched ${source} into ${result.project.name}: asleep until something connects, and not pinned`)
    for (const resource of result.resources) {
      c.io.out(`  ${renderResourceLine(resource, Date.now(), result.project.name)}`)
    }
    if (result.paused.length > 0 && result.pausedMs !== null) {
      // Pausing stops the container, which ends every open session on it,
      // idle ones included (issue #177). Said plainly: an app pool pointed
      // at the source just lost its connections and will reconnect.
      c.io.out(
        `${source} was paused for ${result.pausedMs}ms while ${result.paused.join(', ')} was cloned; ` +
          'any open connections to it were closed and will need to reconnect'
      )
    }
    if (result.project.expiresAt != null) {
      c.io.out(`it expires at ${new Date(result.project.expiresAt).toISOString()} and is deleted then, once asleep and unpinned`)
    }
    c.io.out(`connect with: hobby connect ${result.project.name}`)
  }

  // stderr in both modes, so --json stays one parseable object on stdout
  // and neither of these can be lost in it.
  if (result.clone === 'copy') {
    c.io.err(branchCopyNote())
  }
  for (const failure of result.resumeFailures) {
    c.io.err(`${source} did not come back after the clone: ${failure}. try \`hobby wake ${source}\``)
  }
  return 0
}

function expiryDuration(text: string): number {
  const seconds = parseDuration(text)
  if (seconds === null) {
    throw new UsageError(`not a duration: ${text} (examples: 7d, 36h, 1d12h, 90m)`)
  }
  return seconds
}

// `hobby reset <branch>`: replace the branch's data with a fresh clone of
// its parent's (POST /v1/projects/:name/reset; packages/cli/src/daemon/
// reset.ts). The branch's own data is gone afterwards, so this asks for the
// branch's name to be typed back exactly as `hobby rm` does, and --yes skips
// the prompt. --allow-pause is the separate gate `hobby branch` has: it
// accepts pausing a pinned, awake parent or branch, and says nothing about
// whether the data may be replaced.
export async function cmdReset(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const name = positionals[0]
  if (name === undefined || positionals.length > 1) {
    throw new UsageError('usage: hobby reset <branch> [--allow-pause] [--yes]')
  }

  if (!flags.yes) {
    c.io.out(`type "${name}" to confirm replacing its data with a fresh copy of its parent's, this cannot be undone:`)
    const typed = await c.io.readLine()
    if (typed.trim() !== name) {
      c.io.err('confirmation did not match, aborted')
      return 1
    }
  }

  const result = await c.api.resetBranch(name, { allowPause: flags['allow-pause'] === true })

  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    c.io.out(`reset ${name} to a fresh copy of ${result.parent}`)
    for (const resource of result.resources) {
      c.io.out(`  ${renderResourceLine(resource, Date.now(), name)}`)
    }
    if (result.parentPaused.length > 0 && result.parentPausedMs !== null) {
      c.io.out(
        `${result.parent} was paused for ${result.parentPausedMs}ms while ${result.parentPaused.join(', ')} was cloned; ` +
          'any open connections to it were closed and will need to reconnect'
      )
    }
    if (result.paused.length > 0 && result.pausedMs !== null) {
      c.io.out(
        `${name} was paused for ${result.pausedMs}ms while its data was replaced; ` +
          'any open connections to it were closed and will need to reconnect'
      )
    }
  }

  if (result.clone === 'copy') {
    c.io.err(branchCopyNote())
  }
  for (const failure of result.parentResumeFailures) {
    c.io.err(`${result.parent} did not come back after the clone: ${failure}. try \`hobby wake ${result.parent}\``)
  }
  for (const failure of result.restartFailures) {
    c.io.err(`${name} did not come back on its new data: ${failure}`)
  }
  for (const dir of result.preResetDirs) {
    c.io.err(`${name}'s previous data was kept at ${dir}; remove it once you know nothing in it is needed`)
  }
  return result.restartFailures.length > 0 ? 1 : 0
}

// `hobby expire <branch> <duration>` sets when the daemon may delete a
// branch, counted from now; `hobby expire <branch> --never` clears it.
// POST /v1/projects/:name/expiry. Only a project made with `hobby branch`
// can expire, which the daemon enforces.
export async function cmdExpire(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const usage = 'usage: hobby expire <branch> <duration> | hobby expire <branch> --never'
  const [name, duration] = positionals
  const never = flags.never === true
  if (name === undefined || positionals.length > 2 || (duration === undefined) === !never) {
    throw new UsageError(usage)
  }
  const result = await c.api.setExpiry(name, never ? null : expiryDuration(duration as string))

  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else if (result.project.expiresAt == null) {
    c.io.out(`${name} no longer expires`)
  } else {
    c.io.out(
      `${name} expires at ${new Date(result.project.expiresAt).toISOString()} and is deleted then, once asleep and unpinned`
    )
  }
  return 0
}

// `hobby diff <branch>` compares a branch's schema with its parent's;
// `hobby diff <a> <b>` compares b's with a's (lines only in b are `+`).
// POST /v1/projects/:name/diff. Prints a unified diff per postgres
// resource; --json gives the structured result. Exit 0 either way, so the
// output, not the exit code, says whether anything differs, unlike
// diff(1): a failed diff and a found difference must not look alike to a
// script.
export async function cmdDiff(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  if (positionals.length === 0 || positionals.length > 2) {
    throw new UsageError('usage: hobby diff <branch> | hobby diff <project> <other-project>')
  }
  const [first, second] = positionals as [string, string | undefined]
  const result = second === undefined ? await c.api.diffSchemas(first) : await c.api.diffSchemas(second, first)

  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    for (const resource of result.resources) {
      if (resource.status === 'changed') {
        c.io.out(resource.diff.replace(/\n$/, ''))
      } else if (resource.status === 'only-old') {
        c.io.out(`${resource.name}: only in ${result.old.project}, not compared`)
      } else if (resource.status === 'only-new') {
        c.io.out(`${resource.name}: only in ${result.new.project}, not compared`)
      }
    }
    if (result.identical) {
      c.io.out(`no schema differences between ${result.old.project} and ${result.new.project}`)
    }
  }
  if (result.woke.length > 0) {
    c.io.err(`woke ${result.woke.join(', ')} to read the schema; they sleep again once idle`)
  }
  return 0
}

export async function cmdLs(c: Ctx, flags: Flags): Promise<number> {
  const { projects, defaultSleepAfterSeconds } = await c.api.listProjects()
  // GET /v1/projects alone has no resource state; "everything, with sleep
  // state" (docs/cli/CLAUDE.md) means fetching each project's detail too.
  // No single route already returns this, so --json prints this aggregated
  // array rather than one raw response body; see client.ts's ProjectsResponse
  // vs ProjectDetailResponse for why the split exists on the daemon side.
  const details = await Promise.all(projects.map((project) => c.api.getProject(project.name)))

  if (flags.json) {
    c.io.out(JSON.stringify(details))
    return 0
  }

  if (details.length === 0) {
    c.io.out('no projects yet. run `hobby new <name>` to create one.')
    return 0
  }

  for (const { project, resources } of details) {
    // A released project is still listed, because it is still here. Saying so
    // on the project line is the difference between "hobby forgot this" and
    // "hobby is deliberately not touching this", and only one of those is
    // true.
    // `!= null`, not `=== null`. This runs against whatever daemon is on the
    // socket, and a daemon built before releasedAt existed sends a project
    // with no such field at all: strict inequality against null read that
    // `undefined` as released and labelled every project on the box as handed
    // over. Loose null here is the one place it is the correct operator.
    //
    // The sleep policy trailer (issue #111) compares against the daemon's
    // own default, which it reports on the list response; a daemon older
    // than that field gets only the pin marker, never a guess from this
    // process's config (issue #110).
    const released = project.releasedAt != null ? `${project.name}  (released, not managed)` : project.name
    const parentName = project.parentId == null ? null : (projects.find((p) => p.id === project.parentId)?.name ?? null)
    c.io.out(
      `${released}${sleepPolicyTrailer(project, defaultSleepAfterSeconds)}${branchTrailer(project, parentName, Date.now())}${allowlistTrailer(project)}`
    )
    if (resources.length === 0) {
      c.io.out('  (no resources)')
      continue
    }
    for (const resource of resources) {
      c.io.out(`  ${renderResourceLine(resource, Date.now(), project.name)}`)
    }
  }
  return 0
}

// --project, or the project this directory is linked to (ADR 0018), in that
// order. An explicit flag always wins, so a linked directory never silently
// overrides what someone typed.
function projectFrom(c: Ctx, flags: Flags): string | undefined {
  return flagString(flags, 'project') ?? c.config.project ?? undefined
}

export type CreatableKind = 'postgres' | 'app' | 'worker'

// One call to the one route (`POST /v1/projects/:name/resources`, body
// `{ kind, name }`, nothing else) and the same rendering either caller
// below would otherwise have had to repeat. Shared, not duplicated, because
// `hobby create <kind> <name>` and `hobby pg create <name>` reaching the
// same code with the same body is what keeps the CLI and MCP from silently
// diverging on this route, per root CLAUDE.md's "the daemon API is the only
// control surface" seam.
async function createResourceAndReport(
  c: Ctx,
  project: string,
  kind: CreatableKind,
  name: string,
  json: boolean,
  extensions: string[] = [],
  settings: Record<string, string> = {}
): Promise<number> {
  const { resource } = await c.api.createResource(
    project,
    kind === 'postgres'
      ? {
          kind,
          name,
          ...(extensions.length > 0 ? { extensions } : {}),
          ...(Object.keys(settings).length > 0 ? { settings } : {}),
        }
      : { kind, name }
  )
  if (json) {
    c.io.out(JSON.stringify({ resource }))
  } else {
    c.io.out(renderResourceLine(resource, Date.now(), project))
  }
  return 0
}

// `hobby create <postgres|app|worker> <name> --project <p>`: the general
// form for a resource with no code yet. Deliberately no `--port`: an app's
// port describes its code (what $PORT the process inside actually listens
// on), which does not exist until a deploy supplies it, so asking for one
// here would be asking the user to answer a question about a Dockerfile
// that has not been written.
export async function cmdCreate(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [kind, name] = positionals
  if (kind !== 'postgres' && kind !== 'app' && kind !== 'worker') {
    throw new UsageError('usage: hobby create <postgres|app|worker> <name> --project <project>')
  }
  if (typeof name !== 'string' || name.length === 0) {
    throw new UsageError('usage: hobby create <kind> <name> --project <project>')
  }
  const project = projectFrom(c, flags)
  if (project === undefined) {
    throw new UsageError('usage: hobby create <kind> <name> --project <project>')
  }
  return createResourceAndReport(c, project, kind, name, flags.json === true)
}

// `--extension <name>`, repeatable, on `hobby new` and `hobby pg create`:
// declared at creation and created on the database's first boot, so it costs
// no extra wake. Absent sends no field.
function extensionsFrom(flags: Flags): { extensions?: string[] } {
  const raw = flags.extension
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  return list.length === 0 ? {} : { extensions: list }
}

// `--setting name=value`, repeatable, on `hobby new` and `hobby pg
// create`: server settings declared at creation, so the first boot already
// runs with them. The daemon validates against its allowlist; this only
// splits on the first `=`.
function settingsFrom(flags: Flags): { settings?: Record<string, string> } {
  const raw = flags.setting
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  if (list.length === 0) return {}
  return { settings: parseSettingPairs(list) }
}

function parseSettingPairs(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    if (eq <= 0) {
      throw new UsageError(`expected name=value, got ${pair}`)
    }
    out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim()
  }
  return out
}

const PG_USAGE =
  'usage: hobby pg create --project <project> <name> [--extension <ext>...] [--setting <name=value>...] | ' +
  'hobby pg ext [ls] <target> | hobby pg ext add <target> <ext>... | hobby pg ext rm <target> <ext>... | ' +
  'hobby pg config [ls] <target> [--all] | hobby pg config set <target> <name=value>... [--allow-pause] | ' +
  'hobby pg config unset <target> <name>... [--allow-pause]'

// `hobby pg create --project <p> <name>`: kept as the explicit form for
// anyone who prefers spelling out the kind, an alias for cmdCreate above
// rather than a second implementation of the same route.
//
// `hobby pg ext`: declared extensions and what is installed, over
// GET/POST /v1/resources/:id/extensions. Under the existing `pg` verb
// because extensions are a postgres-only idea, the same reason `pg create`
// lives here. `rm` undeclares and never drops (see setExtensionsRoute).
export async function cmdPg(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const sub = positionals[0]
  if (sub === 'ext') {
    return cmdPgExt(c, positionals.slice(1), flags)
  }
  if (sub === 'config') {
    return cmdPgConfig(c, positionals.slice(1), flags)
  }
  if (sub !== 'create') {
    throw new UsageError(sub === undefined ? PG_USAGE : `unknown pg subcommand: ${sub}\n${PG_USAGE}`)
  }
  const name = positionals[1]
  const project = projectFrom(c, flags)
  if (project === undefined || name === undefined) {
    throw new UsageError('usage: hobby pg create --project <project> <name> [--extension <ext>...] [--setting <name=value>...]')
  }
  return createResourceAndReport(
    c,
    project,
    'postgres',
    name,
    flags.json === true,
    extensionsFrom(flags).extensions,
    settingsFrom(flags).settings
  )
}

async function resolvePgTarget(
  c: Ctx,
  target: string,
  what: string = 'extensions'
): Promise<{ project: Project; resource: WireResource }> {
  const found = await resolveTarget(c.api, target, c.config.project)
  if (found.resource.kind !== 'postgres') {
    throw new UsageError(`${target} is a ${found.resource.kind}, and only a postgres resource has ${what}`)
  }
  return found
}

function printExtensions(c: Ctx, label: string, report: ExtensionsResponse['extensions']): void {
  c.io.out(label)
  c.io.out(`  declared: ${report.declared.length === 0 ? '(none)' : report.declared.join(', ')}`)
  if (report.installed === null) {
    c.io.out('  installed: not read, it is asleep (`hobby pg ext ls` wakes it to read)')
    return
  }
  c.io.out('  installed:')
  for (const ext of report.installed) {
    const mark = report.declared.includes(ext.name) ? '' : '  (not declared)'
    c.io.out(`    ${ext.name} ${ext.version}${mark}`)
  }
  if (report.missing !== null && report.missing.length > 0) {
    c.io.out(`  declared but not installed: ${report.missing.join(', ')} (\`hobby pg ext add\` creates them again)`)
  }
  printPreloadGaps(c, label.replace(/:$/, ''), report.needsPreload ?? [])
}

// Extensions that exist but answer every use with an error, because the
// library they need is not preloaded.
function printPreloadGaps(c: Ctx, target: string, gaps: SettingsResponse['needsPreload']): void {
  for (const gap of gaps) {
    c.io.out(
      gap.allowed
        ? `  ! ${gap.extension} needs ${gap.library} in shared_preload_libraries, which is not set: hobby pg config set ${target} shared_preload_libraries=${gap.library}`
        : `  ! ${gap.extension} needs ${gap.library} preloaded, which hobby does not allow`
    )
  }
}

// `hobby pg config`: server settings, over GET/POST
// /v1/resources/:id/settings. ls never wakes anything. set and unset
// replace the container: a sleeping database picks the settings up on its
// next wake, an awake one is restarted (a pause, so a pinned project needs
// --allow-pause), and a start that fails with them is rolled back.
async function cmdPgConfig(c: Ctx, args: string[], flags: Flags): Promise<number> {
  const first = args[0]
  const op = first === 'set' || first === 'unset' || first === 'ls' ? first : 'ls'
  const rest = op === 'ls' && first !== 'ls' ? args : args.slice(1)

  if (op === 'ls') {
    if (rest.length > 1) {
      throw new UsageError(PG_USAGE)
    }
    const target = targetOrLinked(c, rest, PG_USAGE)
    const { project, resource } = await resolvePgTarget(c, target, 'settings')
    const result = await c.api.getSettings(resource.id)
    if (flags.json) {
      c.io.out(JSON.stringify(result))
      return 0
    }
    printSettings(c, `${project.name}/${resource.name}`, result, flags.all === true)
    return 0
  }

  // `set <target> a=b...`, or in a linked directory `set a=b...`: a first
  // argument with `=` in it is a setting, never a target. `unset` reads as
  // `hobby pg ext rm` does.
  const linked = c.config.project ?? null
  const { target, items } =
    op === 'set'
      ? rest[0] !== undefined && !rest[0].includes('=')
        ? { target: rest[0], items: rest.slice(1) }
        : { target: linked ?? undefined, items: rest }
      : rest.length >= 2 || linked === null
        ? { target: rest[0], items: rest.slice(1) }
        : { target: linked, items: rest }
  if (target === undefined || items.length === 0) {
    throw new UsageError(PG_USAGE)
  }
  const { project, resource } = await resolvePgTarget(c, target, 'settings')
  const label = `${project.name}/${resource.name}`
  const input =
    op === 'set'
      ? { set: parseSettingPairs(items), allowPause: flags['allow-pause'] === true }
      : { unset: items, allowPause: flags['allow-pause'] === true }
  const result = await c.api.setSettings(resource.id, input)
  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }
  printSettingsChange(c, label, result)
  return 0
}

function printSettings(c: Ctx, label: string, result: SettingsResponse, all: boolean): void {
  const declared = Object.entries(result.settings)
  c.io.out(`${label}:`)
  if (declared.length === 0) {
    c.io.out('  (no settings declared; Postgres runs with its defaults)')
  }
  for (const [name, value] of declared) {
    const info = result.available.find((s) => s.name === name)
    c.io.out(`  ${name} = ${value}${info !== undefined ? `  (default ${info.default === '' ? 'none' : info.default})` : ''}`)
  }
  printPreloadGaps(c, label, result.needsPreload)
  if (!all) {
    c.io.out('`hobby pg config ls <target> --all` lists every setting hobby allows, with ranges and docs.')
    return
  }
  c.io.out('allowed:')
  for (const s of result.available) {
    const range = s.values !== undefined ? s.values.join('|') : s.min !== undefined ? `${s.min}..${s.max}` : s.type
    const restart = s.restartRequired ? ', restart' : ''
    c.io.out(`  ${s.name}  ${range}  (default ${s.default === '' ? 'none' : s.default}${restart})  ${s.summary}`)
  }
}

function printSettingsChange(c: Ctx, label: string, result: SetSettingsResponse): void {
  const declared = Object.entries(result.settings)
  c.io.out(`${label}:`)
  for (const [name, value] of declared) {
    c.io.out(`  ${name} = ${value}`)
  }
  if (declared.length === 0) {
    c.io.out('  (no settings declared; Postgres runs with its defaults)')
  }
  switch (result.applied) {
    case 'unchanged':
      c.io.out('nothing changed.')
      break
    case 'next-start':
      c.io.out('it is asleep: the settings apply when it next wakes. Nothing was woken.')
      break
    case 'restarted':
      c.io.out(`restarted with the new settings (paused ${result.pausedMs ?? 0}ms).`)
      // True of every restart (applyPostgresSettings, pg-settings.ts): the
      // sessions open at the stop are gone, and a connection made during the
      // pause waited on the wake hold rather than being refused.
      c.io.out('sessions open before the restart were ended; new connections made during it were held until it was back, up to the wake timeout.')
      break
  }
  printPreloadGaps(c, label, result.needsPreload)
}

async function cmdPgExt(c: Ctx, args: string[], flags: Flags): Promise<number> {
  const first = args[0]
  const op = first === 'add' || first === 'rm' || first === 'ls' ? first : 'ls'
  const rest = op === 'ls' && first !== 'ls' ? args : args.slice(1)

  if (op === 'ls') {
    if (rest.length > 1) {
      throw new UsageError(PG_USAGE)
    }
    const target = targetOrLinked(c, rest, PG_USAGE)
    const { project, resource } = await resolvePgTarget(c, target)
    const result = await c.api.getExtensions(resource.id)
    if (flags.json) {
      c.io.out(JSON.stringify(result))
      return 0
    }
    printExtensions(c, `${project.name}/${resource.name}:`, result.extensions)
    return 0
  }

  // `hobby pg ext add <target> <ext>...`, or in a linked directory with a
  // single argument, `hobby pg ext add <ext>`: the same reading as
  // `hobby env unset`.
  const linked = c.config.project ?? null
  const { target, names } =
    rest.length >= 2 || linked === null
      ? { target: rest[0], names: rest.slice(1) }
      : { target: linked, names: rest }
  if (target === undefined || names.length === 0) {
    throw new UsageError(PG_USAGE)
  }
  const { project, resource } = await resolvePgTarget(c, target)
  const result = await c.api.setExtensions(resource.id, op === 'add' ? { add: names } : { remove: names })
  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }
  printExtensions(c, `${project.name}/${resource.name}:`, result.extensions)
  if (op === 'rm') {
    c.io.out('undeclared only. Nothing was dropped; DROP EXTENSION from psql if you mean it.')
  }
  return 0
}

// Turns a postgres:// connection string into the libpq PG* environment
// variables psql itself already understands, undoing the encodeURIComponent
// that connectionString() in packages/pg/src/connstring.ts applied to the
// user and password segments when it built the string.
export function connectionEnv(connectionString: string): Record<string, string> {
  const url = new URL(connectionString)
  return {
    PGHOST: decodeURIComponent(url.hostname),
    PGPORT: url.port,
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
  }
}

// `--json` here prints just the connection string, not the psql session:
// piping `hobby connect` output somewhere only makes sense before psql ever
// starts. Without --json, this execs psql; if psql is not on PATH, the
// connection string is still printed (so the human can paste it into
// whatever client they do have) and a clear line explains why nothing else
// happened, per the brief's explicit instruction not to fail silently
// there.
//
// The connection string is deliberately never passed as a psql argv
// element (e.g. `spawnSync('psql', [connectionString], ...)`), even though
// that looks like the obvious, simplest way to write this. A child
// process's full argv is readable by every other user on the box via
// `ps aux`, `ps -ef`, and /proc/<pid>/cmdline on Linux, so a URI in argv
// would hand the generated superuser password to anyone else logged into
// the same host on every ordinary `hobby connect`, not just some error
// path. Passing PGHOST/PGPORT/PGUSER/PGDATABASE/PGPASSWORD through the
// child's environment instead keeps the password out of anything
// process-listing tools can see. The rest of the environment (io.env) is
// inherited so the user's own psql settings (PAGER, PSQLRC, PGSSLMODE, and
// so on) still apply; only the five PG* connection variables are forced.
// The remote this CLI is talking to, or null. Tolerates a Ctx with no real
// paths (command tests build one with `{}`), since a note about the remote
// must never be the reason a command fails.
function currentRemote(c: Ctx): { url: string } | null {
  try {
    return typeof c.paths?.home === 'string' ? activeRemote(c.paths, c.io.env) : null
  } catch {
    return null
  }
}

async function projectElsewhere(c: Ctx, target: string): Promise<FleetListing['projects'][number] | null> {
  const name = parseTarget(target).project
  const { fleet } = await c.api.listProjects({ fleet: true })
  return fleet?.projects.find((p) => p.name === name && p.node.id !== fleet.node.id) ?? null
}

export async function cmdConnect(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const target = targetOrLinked(c, positionals, 'usage: hobby connect <target>')
  let resource: WireResource
  try {
    ;({ resource } = await resolveTarget(c.api, target, c.config.project))
  } catch (err) {
    // On a fleet node, a project on another node: where it is, and no
    // password (ADR 0024 F5 "Reading a connection string").
    const there = err instanceof HobbyError && err.code === 'conflict' ? await projectElsewhere(c, target) : null
    if (there === null) throw err
    if (flags.json) c.io.out(JSON.stringify({ connectionString: null, node: there.node }))
    else {
      c.io.out(`${there.name} is on ${there.node.label}, at ${there.node.address}.`)
      c.io.err(`Run \`hobby connect ${target}\` on ${there.node.label} for its connection string: a password never leaves the node its database is on.`)
    }
    return 1
  }
  const { connectionString, tailnetConnectionString, publicConnectionString, node } = await c.api.getConnection(resource.id)

  // A remote daemon with the default proxyHost hands back 127.0.0.1, which
  // from this machine points at this machine (issue #113). Say so rather
  // than let psql fail on it.
  const remote = currentRemote(c)
  if (remote !== null && /@(127\.0\.0\.1|localhost|\[::1\]):/.test(connectionString) && !tailnetConnectionString && !publicConnectionString) {
    c.io.err(
      `note: this address is loopback on ${remote.url}, not reachable from here. ` +
        'set proxyHost on that box (tailnet, or an address) for one that is. https://hobbyist.sh/docs/reference/configuration/'
    )
  }

  if (flags.json) {
    c.io.out(
      JSON.stringify({
        connectionString,
        tailnetConnectionString: tailnetConnectionString ?? null,
        publicConnectionString: publicConnectionString ?? null,
        ...(node === undefined ? {} : { node }),
      })
    )
    return 0
  }

  const result = spawnSync('psql', [], {
    stdio: 'inherit',
    env: { ...c.io.env, ...connectionEnv(connectionString) },
  })
  if (result.error) {
    const err = result.error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') {
      // The string is still the useful part, and works with any client.
      // How to get psql, by platform (issue #114): Homebrew's libpq is
      // keg-only, so installing it is not enough on its own.
      c.io.out(connectionString)
      c.io.err('psql was not found on PATH')
      c.io.err('hint: install it and run this again, or paste the connection string above into any postgres client:')
      c.io.err('  macOS:          brew install libpq && brew link --force libpq   (or add $(brew --prefix libpq)/bin to PATH)')
      c.io.err('  Debian/Ubuntu:  sudo apt install postgresql-client')
      return 1
    }
    throw err
  }
  return result.status ?? 1
}

async function cmdSleepWake(c: Ctx, verb: 'sleep' | 'wake', positionals: string[], flags: Flags): Promise<number> {
  const target = targetOrLinked(c, positionals, `usage: hobby ${verb} <target>${verb === 'sleep' ? ' [--force]' : ''}`)
  const { project, resource } = await resolveTarget(c.api, target, c.config.project)
  // The API says start/stop because those are mechanical container
  // operations; the CLI says wake/sleep because that is the domain, per the
  // brief. This is the one place that translation happens.
  //
  // `hobby sleep` without --force is refused by the daemon while the
  // resource is mid-work or has sessions open (issue #162); the refusal
  // names --force. With it, what was interrupted is reported on stderr.
  if (verb === 'wake') {
    const result = await c.api.startResource(resource.id)
    if (flags.json) {
      c.io.out(JSON.stringify(result))
    } else {
      c.io.out(renderResourceLine(result.resource, Date.now(), project.name))
    }
    return 0
  }

  const result = await c.api.stopResource(resource.id, { force: flags.force === true })
  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }
  c.io.out(renderResourceLine(result.resource, Date.now(), project.name))
  const ended = result.endedConnections ?? 0
  if (ended > 0) {
    c.io.err(`terminated ${ended} open ${ended === 1 ? 'session' : 'sessions'}`)
  }
  if (result.wasBusy === true) {
    c.io.err('it was mid-work when stopped; interrupted work is retried where the kind supports it (queue batches are redelivered)')
  }
  return 0
}

export function cmdSleep(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  return cmdSleepWake(c, 'sleep', positionals, flags)
}

export function cmdWake(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  return cmdSleepWake(c, 'wake', positionals, flags)
}

function renderSleepPolicyLine(project: Project): string {
  return project.sleepAfterSeconds === null
    ? `project ${project.name}: pinned awake, never sleeps`
    : `project ${project.name}: sleeps after ${project.sleepAfterSeconds}s idle`
}

const ALLOW_USAGE = [
  'usage: hobby allow [ls] <project>',
  '       hobby allow add <project> <address|cidr>...',
  '       hobby allow rm <project> <address|cidr>...',
  '       hobby allow off <project>',
].join('\n')

// `hobby allow`: the CLI face of GET, POST and DELETE
// /v1/projects/:name/allowlist, which decide which client addresses the
// wake-on-connect proxy accepts for a project's databases. Shaped like
// `hobby pg ext`: a bare project lists, add and rm take entries, and in a
// linked directory the project may be left out. `off` is its own word
// because removing the last entry does not open the project (the daemon
// keeps it restricted to this box), and lifting a restriction should be
// something nobody does by accident.
export async function cmdAllow(c: Ctx, args: string[], flags: Flags): Promise<number> {
  const first = args[0]
  const op = first === 'add' || first === 'rm' || first === 'ls' || first === 'off' ? first : 'ls'
  const rest = op === 'ls' && first !== 'ls' ? args : args.slice(1)

  let result: ProjectResponse
  if (op === 'ls' || op === 'off') {
    if (rest.length > 1) throw new UsageError(ALLOW_USAGE)
    const project = targetOrLinked(c, rest, ALLOW_USAGE)
    result = op === 'ls' ? await c.api.getAllowlist(project) : await c.api.clearAllowlist(project)
  } else {
    const linked = c.config.project ?? null
    const { project, entries } =
      rest.length >= 2 || linked === null ? { project: rest[0], entries: rest.slice(1) } : { project: linked, entries: rest }
    if (project === undefined || entries.length === 0) throw new UsageError(ALLOW_USAGE)
    result = await c.api.setAllowlist(project, op === 'add' ? { add: entries } : { remove: entries })
  }

  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }
  for (const line of renderAllowlist(result.project)) c.io.out(line)
  if (op !== 'ls') c.io.out('applies to new connections; sessions already open are not ended.')
  return 0
}

// `hobby pin <project>` and `hobby unpin <project> [--sleep-after N]`: the
// CLI face of POST /v1/projects/:name/sleep-policy. "Pinned" is the
// hibernator's own word for a null threshold (hibernator.ts checks it
// before anything else), so the verb teaches the model rather than adding a
// second vocabulary. Sleep and wake act on a resource right now; pin and
// unpin set what the hibernator is allowed to do from now on. Different
// tense, different verb.
export async function cmdPin(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const name = targetOrLinked(c, positionals, 'usage: hobby pin <project>')
  const result = await c.api.setSleepPolicy(name, null)

  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }
  // Pinning changes what the hibernator may do from now on and wakes
  // nothing, so "pinned awake" is only true of a project whose resources
  // are all running. Anything asleep stays asleep until something connects,
  // and the line says so rather than claiming otherwise (issue #111).
  const { resources } = await c.api.getProject(name)
  if (resources.some((resource) => resource.state !== 'running')) {
    c.io.out(`project ${name}: pinned: it will not sleep once woken`)
  } else {
    c.io.out(renderSleepPolicyLine(result.project))
  }
  return 0
}

export async function cmdUnpin(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const name = targetOrLinked(c, positionals, 'usage: hobby unpin <project> [--sleep-after <seconds>]')
  const raw = flagString(flags, 'sleep-after')
  // No flag sends no value, and the daemon applies its own box-wide default
  // (setSleepPolicyRoute, packages/cli/src/daemon/routes.ts), which is what
  // "back to the box-wide default" means. This process's own
  // sleepAfterSeconds is resolved from its env and cwd and may not match
  // the daemon's (issue #110). A daemon whose default is itself null
  // refuses and asks for an explicit value, so unpin never silently
  // becomes a no-op that reports success.
  let sleepAfterSeconds: number | undefined
  if (raw !== undefined) {
    sleepAfterSeconds = Number(raw)
    if (!Number.isInteger(sleepAfterSeconds) || sleepAfterSeconds <= 0) {
      throw new UsageError('--sleep-after must be a positive whole number of seconds')
    }
  }
  const result = await c.api.setSleepPolicy(name, sleepAfterSeconds)

  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    c.io.out(renderSleepPolicyLine(result.project))
  }
  return 0
}

export async function cmdLogs(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const target = targetOrLinked(c, positionals, 'usage: hobby logs <target> [--tail N]')
  const { resource } = await resolveTarget(c.api, target, c.config.project)

  const tailRaw = flagString(flags, 'tail')
  let tail: number | undefined
  if (tailRaw !== undefined) {
    tail = Number(tailRaw)
    if (!Number.isFinite(tail) || tail <= 0) {
      throw new UsageError('--tail must be a positive number')
    }
  }

  const result = await c.api.getLogs(resource.id, tail)
  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    c.io.out(result.logs)
  }
  return 0
}

// A bare project name deletes the whole project (DELETE /v1/projects/:name,
// which tears down every resource in it, best-effort, per routes.ts).
// `project/resource` deletes only that resource. This is a different split
// from resolveTarget's "ambiguous unless exactly one resource" rule used by
// sleep/wake/logs/connect: those verbs always need one specific resource to
// act on, but `rm blog` naming just the project is not ambiguous, it is a
// request to remove the project itself, resources and all.
export async function cmdRm(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const target = positionals[0]
  if (target === undefined) {
    throw new UsageError('usage: hobby rm <target> [--yes]')
  }

  if (!flags.yes) {
    c.io.out(`type "${target}" to confirm deleting it, this cannot be undone:`)
    const typed = await c.io.readLine()
    if (typed.trim() !== target) {
      c.io.err('confirmation did not match, aborted')
      return 1
    }
  }

  const { project: projectName, resource: resourceName } = parseTarget(target)
  const result =
    resourceName === null
      ? await c.api.deleteProject(projectName)
      : await (async () => {
          const { resource } = await resolveTarget(c.api, target)
          return c.api.deleteResource(resource.id)
        })()

  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else if (result.kept !== undefined) {
    c.io.out(`deleted ${target} from hobby. it was released, so nothing on disk was touched: ${result.kept} is still there`)
  } else {
    c.io.out(`deleted ${target}`)
  }
  return 0
}

// ---------------------------------------------------------------------------
// `hobby queue <verb>`. Every one of these is a thin client of the routes
// added alongside them in packages/cli/src/daemon/routes.ts: nothing here
// opens a queue's sqlite database, per root CLAUDE.md's "the daemon API is
// the only control surface".
// ---------------------------------------------------------------------------

// `hobby queue ls [project]`: with a project, one call; without one, every
// project that has at least one queue, mirroring cmdLs's own "everything"
// shape but narrowed to this kind. A project with zero queues is left out of
// the unscoped listing rather than printed with an empty body: cmdLs shows
// "(no resources)" for every project because that view IS the inventory of
// projects, but `hobby queue ls` with no argument is answering "where are my
// queues", and a project that has none is not part of that answer.
export async function cmdQueueLs(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const projectArg = positionals[0]
  const projectNames =
    projectArg !== undefined ? [projectArg] : (await c.api.listProjects()).projects.map((p) => p.name)

  const results: Array<{ project: string; queues: Awaited<ReturnType<Api['listQueues']>>['queues'] }> = []
  for (const name of projectNames) {
    const { queues } = await c.api.listQueues(name)
    if (projectArg === undefined && queues.length === 0) {
      continue
    }
    results.push({ project: name, queues })
  }

  if (flags.json) {
    c.io.out(JSON.stringify(results))
    return 0
  }

  if (results.length === 0) {
    c.io.out('no queues yet. run `hobby queue create <name> --project <p>` to create one.')
    return 0
  }

  for (const { project, queues } of results) {
    c.io.out(project)
    for (const entry of queues) {
      c.io.out(`  ${renderQueueLine(entry)}`)
      const tuning = renderQueueTuningLine(entry)
      if (tuning !== null) {
        c.io.out(`      ${tuning}`)
      }
    }
  }
  return 0
}

// `hobby queue create <name> --project <p>`: the same shape as `hobby create
// <kind> <name> --project <p>` (cmdCreate above), not target syntax, because
// there is nothing yet to disambiguate against. A retention override is
// deliberately not a flag here: `hobby queue set <target> --retention <n>`
// is the one place that value is ever written, so there is exactly one code
// path to check when Cloudflare's bounds change rather than two.
export async function cmdQueueCreate(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const name = positionals[0]
  if (typeof name !== 'string' || name.length === 0) {
    throw new UsageError('usage: hobby queue create <name> --project <project>')
  }
  const project = projectFrom(c, flags)
  if (project === undefined) {
    throw new UsageError('usage: hobby queue create <name> --project <project>')
  }
  const { resource } = await c.api.createQueue(project, name)
  if (flags.json) {
    c.io.out(JSON.stringify({ resource }))
  } else {
    c.io.out(renderResourceLine(resource, Date.now(), project))
  }
  return 0
}

// `hobby queue peek <target> [--limit n]`: read-only, ordered oldest first.
// Never leases, so a message shown here is still exactly as deliverable to a
// real consumer afterward as it was before this ran (packages/queue/src/broker.ts's
// peek(), which never touches lease_id).
export async function cmdQueuePeek(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const target = positionals[0]
  if (target === undefined) {
    throw new UsageError('usage: hobby queue peek <target> [--limit n]')
  }
  const limitRaw = flagString(flags, 'limit')
  let limit: number | undefined
  if (limitRaw !== undefined) {
    limit = Number(limitRaw)
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new UsageError('--limit must be a positive whole number')
    }
  }

  const { resource } = await resolveQueueTarget(c.api, target)
  const { messages } = await c.api.peekQueue(resource.id, limit)

  if (flags.json) {
    c.io.out(JSON.stringify({ messages }))
    return 0
  }
  if (messages.length === 0) {
    c.io.out('(empty)')
    return 0
  }
  for (const message of messages) {
    c.io.out(renderQueueMessageLine(message))
  }
  return 0
}

// `hobby queue send <target> <json>`: one message, parsed client-side so a
// malformed payload is a UsageError naming the text the user actually typed,
// rather than a 400 from the daemon that echoes it back through a second
// layer of JSON escaping.
export async function cmdQueueSend(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [target, json] = positionals
  if (target === undefined || json === undefined) {
    throw new UsageError('usage: hobby queue send <target> <json>')
  }
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new UsageError(`the message is not valid JSON: ${json}`)
  }

  const { resource } = await resolveQueueTarget(c.api, target)
  const result = await c.api.sendMessage(resource.id, { body: value })

  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    c.io.out(`sent ${result.id}`)
  }
  return 0
}

// `hobby queue purge <target>`: irreversible, and reachable by tab
// completion the same way `wrangler queues purge` is, which is exactly why
// it borrows that command's own confirmation shape rather than a bespoke
// one: the queue's own name (not the raw target string, and not the project
// name a bare target might have been) has to be typed back, because that is
// the identity actually being destroyed. `--yes` skips it for scripting, the
// same escape hatch cmdRm already offers for the identical reason.
export async function cmdQueuePurge(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const target = positionals[0]
  if (target === undefined) {
    throw new UsageError('usage: hobby queue purge <target> [--yes]')
  }
  const { resource } = await resolveQueueTarget(c.api, target)

  if (!flags.yes) {
    c.io.out(`type "${resource.name}" to confirm purging it, this cannot be undone:`)
    const typed = await c.io.readLine()
    if (typed.trim() !== resource.name) {
      c.io.err('confirmation did not match, aborted')
      return 1
    }
  }

  const result = await c.api.purgeQueue(resource.id)
  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    c.io.out(`purged ${result.purged} message(s) from ${resource.name}`)
  }
  return 0
}

// `hobby queue rm <target> [--yes]`: the same typed-name confirmation as
// `hobby rm` (cmdRm above), scoped to a resolved queue, over the exact same
// DELETE /v1/resources/:id route `hobby rm` itself uses. That route's own
// binding refusal (routes.ts's destroyResourceRoute) is what actually
// protects a bound queue; this command adds nothing but the queue-only
// target resolution and a queue-flavoured confirmation prompt.
export async function cmdQueueRm(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const target = positionals[0]
  if (target === undefined) {
    throw new UsageError('usage: hobby queue rm <target> [--yes]')
  }
  const { resource } = await resolveQueueTarget(c.api, target)

  if (!flags.yes) {
    c.io.out(`type "${resource.name}" to confirm deleting it, this cannot be undone:`)
    const typed = await c.io.readLine()
    if (typed.trim() !== resource.name) {
      c.io.err('confirmation did not match, aborted')
      return 1
    }
  }

  const result = await c.api.deleteResource(resource.id)
  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    c.io.out(`deleted ${resource.name}`)
  }
  return 0
}

// `hobby queue set <target> --retention <seconds>`: the only thing this
// verb can change today. Bounds are enforced server-side (routes.ts's
// setRetentionRoute, against packages/queue/src/broker.ts's
// MIN/MAX_RETENTION_SECONDS) and reported as a HobbyError naming them; this
// command's own check only rejects a non-integer before making a call that
// would fail anyway, it never re-clamps or re-validates the range itself, so
// there is exactly one place the bounds live.
export async function cmdQueueSet(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const target = positionals[0]
  if (target === undefined) {
    throw new UsageError('usage: hobby queue set <target> --retention <seconds>')
  }
  const retentionRaw = flagString(flags, 'retention')
  if (retentionRaw === undefined) {
    throw new UsageError('usage: hobby queue set <target> --retention <seconds>')
  }
  const retentionSeconds = Number(retentionRaw)
  if (!Number.isInteger(retentionSeconds)) {
    throw new UsageError('--retention must be a whole number of seconds')
  }

  const { resource } = await resolveQueueTarget(c.api, target)
  const result = await c.api.setRetention(resource.id, retentionSeconds)

  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    // Echo the value that was set (issue #170), not the generic resource
    // line, which said "jobs  queue  running" and left the user to trust
    // that something changed.
    const applied = result.resource.kind === 'queue' ? result.resource.config.retentionSeconds : retentionSeconds
    c.io.out(`${result.resource.name}  retention ${renderDuration(applied)}`)
  }
  return 0
}

// `hobby queue <ls|create|peek|send|purge|rm|set> ...`: one dispatcher, the
// same shape cmdPg already uses for its own `create` subcommand, so main.ts
// parses this command's flags once (covering every subcommand's flags) and
// hands positionals[0] off as the verb.
export async function cmdQueue(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [sub, ...rest] = positionals
  switch (sub) {
    case 'ls':
      return cmdQueueLs(c, rest, flags)
    case 'create':
      return cmdQueueCreate(c, rest, flags)
    case 'peek':
      return cmdQueuePeek(c, rest, flags)
    case 'send':
      return cmdQueueSend(c, rest, flags)
    case 'purge':
      return cmdQueuePurge(c, rest, flags)
    case 'rm':
      return cmdQueueRm(c, rest, flags)
    case 'set':
      return cmdQueueSet(c, rest, flags)
    default:
      throw new UsageError(
        `usage: hobby queue <ls|create|peek|send|purge|rm|set> ...${sub === undefined ? '' : ` (got: ${sub})`}`
      )
  }
}

// POST /v1/projects/:name/eject is a pure, non-destructive read (see
// task-4-report.md): it renders a compose file from real state and does not
// stop managing the project. This command mirrors that honestly: the
// compose YAML is the only thing on stdout in human mode, so
// `hobby eject blog > docker-compose.yml` still works, and the
// data-directory listing plus a note that hobby is still managing this
// project go to stderr instead of polluting that redirect. The one thing
// that does land on disk unasked is a queue's backlog, written to
// ./queues/<name>.jsonl: unlike a compose file, there is nowhere else for a
// departing user to redirect it to, and CLAUDE.md's "you can always leave"
// does not get an exception for messages just because they are awkward to
// hand over.
export async function cmdEject(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const project = targetOrLinked(c, positionals, 'usage: hobby eject <project>')
  const release = flags.release === true
  const result = await c.api.eject(project, { release })

  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }

  // Written before anything is printed, same reasoning as the daemon side
  // (routes.ts's ejectRoute comment): a queue's backlog is user data, and
  // the compose comment above `services:` already promises these files
  // exist at this exact path once someone has read that far. Every queue in
  // the project gets a file here, including one with zero messages
  // (result.queues always carries `count: 0` rather than omitting it), so a
  // missing file can only ever mean "this project has no queue named that."
  const queues = result.queues ?? []
  if (queues.length > 0) {
    // Said before the write, not after the compose file (issue #138).
    c.io.err(`writing queue backlogs to ${resolvePath(c.io.cwd, 'queues')}/`)
    await mkdir(resolvePath(c.io.cwd, 'queues'), { recursive: true })
    for (const queue of queues) {
      await writeFile(resolvePath(c.io.cwd, 'queues', `${queue.name}.jsonl`), queue.jsonl, 'utf8')
    }
  }

  c.io.out(result.compose)
  if (queues.length > 0) {
    c.io.err("queue backlogs (hobby's broker is not part of the compose file; see the comment at its top):")
    for (const queue of queues) {
      c.io.err(`  queues/${queue.name}.jsonl (${queue.count} message${queue.count === 1 ? '' : 's'})`)
    }
    c.io.err('')
  }
  // A queue-only project has no data directory to list (issue #169), so the
  // two headings below would otherwise print with nothing under them.
  if (result.dataDirs.length > 0) {
    c.io.err('data directories:')
    for (const dir of result.dataDirs) {
      c.io.err(`  ${dir}`)
    }
    // Each directory above is the postgres home directory the compose file
    // mounts, not PGDATA itself: postgres 18's image places the real data
    // directory in a subdirectory named after the major version (see
    // docs/decisions/0003's 2026-08-07 amendment). A stock `postgres` binary,
    // or pg_dump/pg_ctl run by hand outside Hobbyist, must point at that
    // subdirectory, not the directory listed above.
    c.io.err('a stock postgres binary or pg_ctl points at the subdirectory beneath each one, for example:')
    for (const dir of result.dataDirs) {
      c.io.err(`  ${resolvePgdataPath(dir)}`)
    }
  }
  if (release) {
    c.io.err(
      `hobby has stopped acting on ${project} and deleted nothing. its databases are stopped, its records ` +
        'are still here, and the data directories above are untouched: the compose file on stdout starts ' +
        `the same data. run \`hobby adopt ${project}\` to take it back, after stopping that stack.`
    )
  } else {
    c.io.err(
      `this is a preview: hobby is still managing ${project}, and the file mounts its live data directories ` +
        'in place, so every service is behind the compose profile "hobby-released" and `docker compose up` ' +
        'starts nothing from it. pass --release to hand the project over: databases stopped, hobby out of the ' +
        'way, every record and every byte kept, and a file that is meant to be started.'
    )
  }
  return 0
}

// The other half of --release, and the reason --release is safe to type out of
// curiosity: nothing was deleted, so taking a project back is a state change
// rather than a restore.
export async function cmdAdopt(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const project = targetOrLinked(c, positionals, 'usage: hobby adopt <project>')

  const result = await c.api.adopt(project)

  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }

  c.io.out(`hobby is managing ${project} again`)
  c.io.err(
    'its databases are still stopped. anything that connects will wake one, or run `hobby wake ' +
      `${project}\` now.`
  )
  return 0
}

// ---------------------------------------------------------------------------
// `hobby snapshot`. Thin clients of the snapshot routes in
// packages/cli/src/daemon/routes.ts, which are thin themselves: the
// machinery is packages/cli/src/daemon/snapshots.ts (ADR 0016).
//
//   hobby snapshot <project> [--allow-pause]
//   hobby snapshot ls <project>
//   hobby snapshot restore <project> <id> [--as <name> | --in-place] [--allow-pause] [--yes]
//   hobby snapshot rm <project> <id> [--yes]
//
// The subcommand words are matched before a project name is, the same shape
// `hobby queue` has, so a project literally named `ls`, `restore` or `rm`
// cannot be snapshotted from this verb. validateName allows those names;
// the API route takes any name and is the way round it.
// ---------------------------------------------------------------------------

// The id is resolved inside the project the caller named rather than taken
// on trust. Ids are install-unique and the daemon could resolve one alone
// (findSnapshot, snapshots.ts), but a restore over the wrong project is not
// an error anyone should be able to make by pasting the wrong line from
// `hobby snapshot ls`, and naming the project is also what gives the
// in-place confirmation prompt something meaningful to ask for.
// Whether the project a snapshot was taken of still exists. Only the
// not-found answer is swallowed: any other failure is the daemon's to report.
async function projectExists(c: Ctx, name: string): Promise<boolean> {
  try {
    await c.api.getProject(name)
    return true
  } catch (err) {
    if (err instanceof HobbyError && err.code === 'project_not_found') {
      return false
    }
    throw err
  }
}

async function snapshotOfProject(c: Ctx, project: string, id: string): Promise<void> {
  const { snapshots } = await c.api.listSnapshots(project)
  if (!snapshots.some((snapshot) => snapshot.snapshotId === id)) {
    throw new HobbyError(
      'resource_not_found',
      `no snapshot ${id} of project ${project}`,
      `run \`hobby snapshot ls ${project}\` to see what exists`
    )
  }
}

export async function cmdSnapshotTake(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  if (positionals.length > 1) {
    throw new UsageError('usage: hobby snapshot <project> [--online | --allow-pause]')
  }
  const project = targetOrLinked(c, positionals, 'usage: hobby snapshot <project> [--online | --allow-pause]')
  const online = flags.online === true
  const allowPause = flags['allow-pause'] === true
  // Refused here as well as by the daemon (takeSnapshotRoute), so the
  // mistake costs no round trip and reads as a usage line rather than an
  // API error.
  if (online && allowPause) {
    throw new UsageError('--online and --allow-pause cannot be combined: --online pauses nothing, so there is no pause to allow')
  }
  const result = await c.api.takeSnapshot(project, { allowPause, online })

  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }

  const count = result.snapshot.resources.length
  c.io.out(
    `snapshot ${result.snapshot.snapshotId} of ${project}: ${count} resource${count === 1 ? '' : 's'}, ` +
      `${result.snapshot.clone === 'reflink' ? 'reflink clone' : 'full copy'}${online ? ', online (nothing paused)' : ''}`
  )
  c.io.out(`  ${result.dir}`)
  // A quiesced snapshot stopped every postgres that was running, which ends
  // its open sessions, idle ones included (issue #177). Name them, and the
  // flag that avoids it.
  const paused = result.snapshot.resources.filter((r) => r.stateAtSnapshot === 'running' && r.method !== 'basebackup')
  if (!online && paused.length > 0) {
    c.io.out(
      `  paused ${paused.map((r) => r.name).join(', ')} for the clone, which closed any open connections; ` +
        '`hobby snapshot --online` copies a running postgres without pausing it'
    )
  }
  // Said once, here, because it is the one visible difference an online
  // snapshot makes later: the restored database's first start replays WAL
  // from backup_label before it answers (basebackupPostgres, basebackup.ts).
  const backedUp = result.snapshot.resources.filter((resource) => resource.method === 'basebackup')
  if (backedUp.length > 0) {
    c.io.out(
      `  copied running with pg_basebackup: ${backedUp.map((resource) => resource.name).join(', ')}. ` +
        'a restore of it runs recovery on its first start'
    )
  }
  // Truthful about what resume did, from the store: a resource that did not
  // come back is `failed` in this list, and the snapshot is still good.
  for (const resource of result.resources) {
    if (resource.state === 'failed') {
      c.io.err(`${resource.name} did not start again after the snapshot. \`hobby logs ${project}/${resource.name}\` may say why`)
    }
  }
  // ADR 0016, "Consequences accepted": the limits are stated where the
  // snapshot is taken, not left for the worst day.
  c.io.err(
    'a local snapshot, on the same disk as the project: it covers a bad migration or a mistake, not losing this disk. ' +
      `restore it with \`hobby snapshot restore ${project} ${result.snapshot.snapshotId}\``
  )
  return 0
}

export async function cmdSnapshotLs(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const project = targetOrLinked(c, positionals, 'usage: hobby snapshot ls <project>')
  const result = await c.api.listSnapshots(project)
  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return 0
  }
  if (result.snapshots.length === 0) {
    c.io.out(`no snapshots of ${project}. take one with \`hobby snapshot ${project}\``)
    return 0
  }
  for (const snapshot of result.snapshots) {
    c.io.out(renderSnapshotLine(snapshot))
  }
  return 0
}

// Restore semantics, in full, because this is the verb run on the worst day:
//
// - Default, and with --as <name>: into a NEW project (`<project>-restored`
//   unless named). Nothing existing is touched and the original may keep
//   running. The new project's resources are all asleep and wake on first
//   use like anything else. Worker Durable Object state is carried across
//   under the new resource ids (renameDurableObjectDirs, snapshots.ts).
// - --in-place: REPLACES the project's data with the snapshot's, keeping its
//   resource ids, ports and connection strings, so nothing pointed at it has
//   to change. The project is stopped for the swap and whatever was running
//   is started again on the restored data. The data it replaces is set aside,
//   not deleted, until everything that was running has come back on the
//   restored data; if something does not, it stays on disk and its path is
//   printed. Refused when the project's resources have changed since the
//   snapshot (restore with --as instead), and data only: code is whatever was
//   last deployed, not what was deployed when the snapshot was taken.
//   Asks for the project name to be typed unless --yes.
// - --allow-pause: needed only to stop a pinned project that has something
//   running (in place only; a restore into a new project stops nothing).
export async function cmdSnapshotRestore(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [project, id] = positionals
  const usage = 'usage: hobby snapshot restore <project> <id> [--as <name> | --in-place] [--allow-pause] [--yes]'
  if (project === undefined || id === undefined || positionals.length > 2) {
    throw new UsageError(usage)
  }
  const as = flagString(flags, 'as')
  const inPlace = flags['in-place'] === true
  if (inPlace && as !== undefined) {
    throw new UsageError(`--as and --in-place cannot be combined. ${usage}`)
  }

  await snapshotOfProject(c, project, id)

  if (inPlace && !flags.yes) {
    c.io.out(`type "${project}" to confirm replacing its data with snapshot ${id}:`)
    const typed = await c.io.readLine()
    if (typed.trim() !== project) {
      c.io.err('confirmation did not match, aborted')
      return 1
    }
  }

  const result = await c.api.restoreSnapshot(id, {
    ...(as !== undefined ? { as } : {}),
    ...(inPlace ? { inPlace: true } : {}),
    allowPause: flags['allow-pause'] === true,
  })

  if (flags.json) {
    c.io.out(JSON.stringify(result))
    return result.restartFailures.length > 0 ? 1 : 0
  }

  if (inPlace) {
    c.io.out(`restored ${project} in place from snapshot ${id}`)
  } else if (await projectExists(c, project)) {
    c.io.out(`restored snapshot ${id} into new project ${result.project.name}. ${project} is untouched`)
  } else {
    // Snapshots outlive their project (listSnapshotsRoute answers for a
    // deleted one), so this is an ordinary way to arrive here, and "is
    // untouched" would describe a project that no longer exists (issue #181).
    c.io.out(`restored snapshot ${id} into new project ${result.project.name}. ${project} itself no longer exists; the snapshot outlived it`)
  }
  for (const resource of result.resources) {
    c.io.out(`  ${renderResourceLine(resource, Date.now(), result.project.name)}`)
  }
  for (const failure of result.restartFailures) {
    c.io.err(`did not start on the restored data: ${failure}`)
  }
  if (result.preRestoreDir !== null) {
    c.io.err(`the data this restore replaced is kept at ${result.preRestoreDir}. delete it once you are sure it is not needed`)
  }
  // Exit 1 when something that was running did not come back: the data is
  // restored, but a script checking $? should not read this as all clear.
  return result.restartFailures.length > 0 ? 1 : 0
}

export async function cmdSnapshotRm(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [project, id] = positionals
  if (project === undefined || id === undefined || positionals.length > 2) {
    throw new UsageError('usage: hobby snapshot rm <project> <id> [--yes]')
  }
  await snapshotOfProject(c, project, id)

  if (!flags.yes) {
    c.io.out(`type "${id}" to confirm deleting this snapshot, this cannot be undone:`)
    const typed = await c.io.readLine()
    if (typed.trim() !== id) {
      c.io.err('confirmation did not match, aborted')
      return 1
    }
  }

  const result = await c.api.deleteSnapshot(id)
  if (flags.json) {
    c.io.out(JSON.stringify(result))
  } else {
    c.io.out(`deleted snapshot ${id}`)
  }
  return 0
}

export async function cmdSnapshot(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  const [first, ...rest] = positionals
  switch (first) {
    case undefined:
      throw new UsageError('usage: hobby snapshot <project> | ls <project> | restore <project> <id> | rm <project> <id>')
    case 'ls':
      return cmdSnapshotLs(c, rest, flags)
    case 'restore':
      return cmdSnapshotRestore(c, rest, flags)
    case 'rm':
      return cmdSnapshotRm(c, rest, flags)
    default:
      return cmdSnapshotTake(c, positionals, flags)
  }
}

// `hobby studio passwd`: the only way the operator credential (ADR 0008,
// packages/cli/src/daemon/studio/auth.ts) is ever set or changed. Deliberate
// design, not a shortcut:
//
// - Never a daemon route, and never called through c.api: existing shell
//   access on the box is the whole root of trust (ADR 0008 again), so this
//   calls setOperatorPassword directly against paths.home, the same local
//   state cmdInit and cmdDaemon already touch. It works with the daemon
//   stopped, running, or never started at all, because nothing here opens
//   the unix socket.
// - Never a command-line argument: only io.readLine() ever supplies the
//   password, twice, and neither prompt is echoed to the terminal (see
//   ReadLineOptions.silent in main.ts). A password living in argv is
//   readable by every other user on the box via `ps`, exactly the leak
//   cmdConnect's own comment describes closing for the connection string;
//   this command has no flag or positional that could carry one in the
//   first place, so there is no argv path to close, only one to never open.
export async function cmdStudioPasswd(io: Io, paths: Paths): Promise<number> {
  await ensurePrivateDir(paths.home)

  io.out('set the studio operator password. it is stored only on this box, in')
  io.out(`${paths.home}, and is never sent anywhere else.`)
  io.out(`password (at least ${MIN_PASSWORD_LENGTH} characters):`)
  const first = await io.readLine({ silent: true })

  // Refused before the confirm prompt, so nobody types a too-short password
  // twice only to be told it was never going to be accepted. The length
  // itself comes from auth.ts's MIN_PASSWORD_LENGTH, the same constant
  // setOperatorPassword enforces below, so this check can never be looser
  // than the one that writes the credential (issue #127).
  if (first.length > 0 && first.length < MIN_PASSWORD_LENGTH) {
    io.err(`password must be at least ${MIN_PASSWORD_LENGTH} characters (got ${first.length}), nothing was changed`)
    return 1
  }

  io.out('confirm password:')
  const second = await io.readLine({ silent: true })

  if (first !== second) {
    io.err('passwords did not match, nothing was changed')
    return 1
  }

  // setOperatorPassword itself throws HobbyError('usage', ...) for an empty
  // or too-short password, which main.ts's handleError renders the same way
  // any other usage error is rendered; the length check above is a courtesy
  // that saves the confirm prompt, not a second source of truth.
  await setOperatorPassword(paths, first)
  io.out('studio operator password set.')
  // Said out loud because rotating the password is the documented recovery
  // from a leaked one, and the two credentials behave differently: a session
  // is bound to the password it logged in with (studio/routes.ts
  // currentCredential), while an API token is its own credential (ADR 0018).
  io.out('every studio browser session has ended. api tokens still work: list them with')
  io.out('`hobby token ls` and revoke any you no longer trust with `hobby token rm`.')
  return 0
}

export type BrowserOpener = (url: string) => void

function browserOpenCommand(platform: NodeJS.Platform): { cmd: string; args: string[] } | null {
  if (platform === 'darwin') return { cmd: 'open', args: [] }
  if (platform === 'linux') return { cmd: 'xdg-open', args: [] }
  if (platform === 'win32') return { cmd: 'cmd', args: ['/c', 'start', ''] }
  // Every other platform (a headless VPS with no desktop at all, which is
  // squarely this project's audience per the root CLAUDE.md) has nothing
  // sensible to exec; cmdStudio below still prints the URL either way.
  return null
}

// Best-effort and asynchronous on purpose: `open`/`xdg-open` launch the
// browser and return immediately, but spawnSync would still block `hobby
// studio` until that child process itself exits, which on some platforms is
// only when the browser itself closes. detached + unref lets the CLI exit
// right after printing the URL regardless of what the browser process does.
// A missing launcher (no desktop environment, a bare VPS) is not an error:
// the URL was already printed, which is the fallback the brief asks for.
function defaultOpenBrowser(url: string): void {
  const command = browserOpenCommand(process.platform)
  if (command === null) {
    return
  }
  try {
    const child = spawn(command.cmd, [...command.args, url], { stdio: 'ignore', detached: true })
    child.on('error', () => {
      // No GUI to open a browser in, or the launcher is not on PATH: the URL
      // is already on stdout, so this is not fatal.
    })
    child.unref()
  } catch {
    // Same reasoning: spawn itself throwing is still not fatal here.
  }
}

// `hobby studio`: prints the URL to open and opens it when it can. When
// Caddy is fronting Studio (config.caddyEnabled, plus a configured
// config.caddyStudioHost, see startDaemon's addRoute call in
// packages/cli/src/daemon/server.ts), that public host is the address that
// actually works from anywhere, so it wins. Otherwise this points straight
// at the daemon's own loopback listener (config.apiPort): the daemon serves
// both the API and Studio's built bundle on that same port
// (packages/cli/src/daemon/studio/routes.ts's createStudioApp).
export function cmdStudio(
  io: Io,
  paths: Paths,
  config: HobbyConfig,
  openBrowser: BrowserOpener = defaultOpenBrowser,
  json: boolean = false,
  remoteUrl: string | null = null
): number {
  // Logged in to a remote, Studio is that box's (issue #112): the daemon
  // serving the API serves Studio on the same origin. The local credential
  // check does not apply; the remote asks for its own password.
  if (remoteUrl !== null) {
    if (json) {
      io.out(JSON.stringify({ url: remoteUrl, remote: true }))
      return 0
    }
    io.out(remoteUrl)
    io.err("(the studio of the box you are logged in to; `hobby logout` to use this machine's)")
    openBrowser(remoteUrl)
    return 0
  }

  const url =
    config.caddyEnabled && config.caddyStudioHost !== null
      ? `https://${config.caddyStudioHost}`
      : `http://127.0.0.1:${config.apiPort}`

  if (!hasOperatorCredential(paths)) {
    // Deliberately not the login page: a login attempt against a fresh
    // install can never succeed (routes.ts's loginHandler always throws
    // unauthorized when no credential is set, by design, so a failed login
    // never reveals whether one exists), so opening it here would just be a
    // confusing dead end. Naming the fix directly is what the brief asks
    // for instead of a page nobody can get past.
    const message = 'no studio password has been set yet, so signing in could never succeed.'
    const hint = 'run `hobby studio passwd`, then `hobby studio` again.'
    if (json) {
      io.err(errorEnvelope('usage', message, hint))
    } else {
      io.err(message)
      io.err(`hint: ${hint}`)
    }
    return 1
  }

  // --json is for a script, which wants the URL and not a browser window
  // opening on whatever desktop the script runs on (issue #109).
  if (json) {
    io.out(JSON.stringify({ url }))
    return 0
  }
  io.out(url)
  openBrowser(url)
  return 0
}

// --- remote access (ADR 0018) ---------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// `hobby login <url>`: exchange the operator password for a token and store it.
//
// The password is read through Io.readLine with silent: true, the same path
// `hobby studio passwd` uses, so it never appears on screen, in scrollback, or
// in a terminal recording, and never becomes an argv element any process list
// can read.
export async function cmdLogin(
  io: Io,
  paths: Paths,
  positionals: string[],
  flags: Flags
): Promise<number> {
  const raw = positionals[0]
  if (raw === undefined) {
    throw new UsageError('usage: hobby login <url>')
  }

  let url: URL
  try {
    url = new URL(raw.includes('://') ? raw : `https://${raw}`)
  } catch {
    throw new UsageError(`not a url: ${raw}`)
  }
  const origin = url.origin

  const name = flagString(flags, 'name') ?? `${hostname()}-${Date.now().toString(36)}`

  // Unauthenticated by definition: this is the call that gets the credential,
  // so it goes through a transport with no token attached. Built BEFORE the
  // prompt, because createRemoteClient is what refuses a plain-http address
  // off loopback, and asking for a password only to refuse to send it was
  // the wrong order (issue #113).
  const anon = createRemoteClient(origin, '')

  io.err(`password for ${origin}: `)
  const password = await io.readLine({ silent: true })
  if (password.length === 0) {
    throw new HobbyError('usage', 'no password given')
  }

  let res: RawResponse
  try {
    res = await anon.request('POST', '/studio/token', { password, name })
  } catch (err) {
    // A bare host defaults to https; a daemon serving plain http answers the
    // TLS handshake with bytes OpenSSL reports as "wrong version number".
    // Name the likely fix instead of the raw error (issue #113).
    if (err instanceof DaemonUnreachableError && /wrong version number|ssl|tls|EPROTO/i.test(err.message)) {
      const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1'
      throw new HobbyError(
        'usage',
        `${origin} does not speak https`,
        loopback
          ? `did you mean http://${url.host}? plain http is accepted for a loopback address`
          : 'plain http is only accepted for a loopback address; put the daemon behind https (hobby\'s Caddy, or a tunnel that ends on this machine) and try again'
      )
    }
    throw err
  }

  if (res.status === 401) {
    throw new HobbyError('unauthorized', 'invalid credentials', 'the password is the one set by `hobby studio passwd` on that box')
  }
  // The daemon's own words, never "invalid credentials": a 429 means the
  // source address is inside a login backoff window, and the password may
  // well be right (issue #117). The message carries the seconds to wait.
  if (res.status === 429) {
    const error = isRecord(res.body) && isRecord(res.body['error']) ? res.body['error'] : {}
    const message = typeof error['message'] === 'string' ? error['message'] : 'too many attempts, try again later'
    const hint = typeof error['hint'] === 'string' ? error['hint'] : undefined
    throw new HobbyError('too_many_attempts', message, hint)
  }
  if (res.status >= 400) {
    throw new HobbyError('internal', `login failed with status ${res.status}`)
  }

  const token = isRecord(res.body) ? res.body['token'] : undefined
  if (typeof token !== 'string') {
    throw new HobbyError('internal', 'the daemon did not return a token')
  }

  saveRemote(paths, { url: origin, token, name, addedAt: new Date().toISOString() })

  if (flags.json === true) {
    io.out(JSON.stringify({ url: origin, name }))
  } else {
    io.out(`logged in to ${origin} as ${name}`)
    io.out('every command now runs against that box. `hobby logout` to stop.')
  }
  return 0
}

// `hobby logout [url]`: forget a remote. The token stays valid on the box
// until it is revoked there, and this says so rather than implying otherwise.
export function cmdLogout(io: Io, paths: Paths, positionals: string[], flags: Flags = {}): number {
  const forgotten = forgetRemote(paths, positionals[0] ?? null)
  if (forgotten === null) {
    io.err(flags.json === true ? errorEnvelope('usage', 'not logged in to anything') : 'not logged in to anything')
    return 1
  }
  if (flags.json === true) {
    io.out(JSON.stringify({ forgotten, tokenStillValid: true }))
    return 0
  }
  io.out(`forgot ${forgotten}`)
  io.out(`the token is still valid on that box. revoke it there with \`hobby token rm\` if it should not be.`)
  return 0
}

// `hobby auth whoami`: who this machine is acting as, and against which box.
// Until people can sign in as themselves there is exactly one answer to
// "who": the box operator, which is what a token from `hobby login` and the
// local unix socket both are (ADR 0018).
export function cmdAuthWhoami(io: Io, paths: Paths, flags: Flags): number {
  const remote = activeRemote(paths, io.env)
  if (flags.json === true) {
    io.out(JSON.stringify({ principal: 'box-operator', remote: remote?.url ?? null }))
    return 0
  }
  io.out(remote === null ? 'You are the box operator on this machine.' : `You are the box operator on ${remote.url}.`)
  return 0
}

// How many times a question at a terminal is asked before giving up. A typo
// should cost one more try, not the whole command.
const MAX_ASKS = 3

// Reads a new password at a terminal, without showing it: once, then once
// more to be sure. One that is too short is said so before the second
// prompt, so nobody types it twice. Either mistake means starting again, up
// to MAX_ASKS times.
async function askNewPassword(io: Io): Promise<string> {
  for (let attempt = 1; attempt <= MAX_ASKS; attempt++) {
    const last = attempt === MAX_ASKS
    io.out(`Password (${MIN_PASSWORD_LENGTH} characters or more, I will not show it):`)
    const password = await io.readLine({ silent: true })
    if (password.length < MIN_PASSWORD_LENGTH) {
      if (!last) io.out(`That one is too short. It needs ${MIN_PASSWORD_LENGTH} characters or more. Let's try again.`)
      continue
    }
    io.out('Once more, to be sure:')
    if ((await io.readLine({ silent: true })) === password) {
      return password
    }
    if (!last) io.out("Those two did not match. Let's try again.")
  }
  throw new UsageError(
    `I could not get a password I can use: it needs ${MIN_PASSWORD_LENGTH} characters or more, typed the same way twice. Nothing was changed`
  )
}

// Asks for one line that must not be empty, up to MAX_ASKS times.
async function askNonEmpty(io: Io, question: string, what: string): Promise<string> {
  for (let attempt = 1; attempt <= MAX_ASKS; attempt++) {
    io.out(question)
    const answer = (await io.readLine()).trim()
    if (answer !== '') {
      return answer
    }
    if (attempt < MAX_ASKS) io.out(`I need ${what} to continue.`)
  }
  throw new UsageError(`I need ${what}. Nothing was changed`)
}

// The password as one line from stdin, for a script.
async function readPasswordFromStdin(io: Io): Promise<string> {
  const password = await io.readLine({ silent: true })
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new UsageError(`a password needs at least ${MIN_PASSWORD_LENGTH} characters. Nothing was changed`)
  }
  return password
}

// A new admin's name, email and password: from the flags given, and at a
// terminal by asking for the rest. With no terminal every one of them has
// to be a flag, and `flagNames` says how they are spelled for this command.
async function gatherAdminDetails(
  io: Io,
  flags: Flags,
  flagNames: { name: string; email: string }
): Promise<{ name: string; email: string; password: string }> {
  const interactive = io.isTTY === true
  const nameFlag = flags[flagNames.name]
  const emailFlag = flags[flagNames.email]
  let name = typeof nameFlag === 'string' ? nameFlag : undefined
  let email = typeof emailFlag === 'string' ? emailFlag : undefined
  const passwordFromStdin = flags['password-stdin'] === true

  if (!interactive && (name === undefined || email === undefined || !passwordFromStdin)) {
    throw new UsageError(
      `with no terminal to ask at, pass --${flagNames.name}, --${flagNames.email} and --password-stdin (the password is read as one line from stdin)`
    )
  }
  if (name === undefined) {
    name = await askNonEmpty(io, 'Name:', 'a name')
  }
  if (email === undefined) {
    email = await askNonEmpty(io, 'Email:', 'an email')
  }
  if (name.trim() === '' || email.trim() === '') {
    throw new UsageError('I need both a name and an email to create an admin')
  }
  const password = passwordFromStdin ? await readPasswordFromStdin(io) : await askNewPassword(io)
  return { name, email, password }
}

// `hobby auth admin create`: make an admin account on this box (ADR 0026).
// The first one is what turns a box with only a box password into a box with
// accounts. Run on the box itself and nowhere else: main.ts refuses it when a
// remote is active, and the daemon refuses the route on its network listener.
export async function cmdAuthAdminCreate(io: Io, paths: Paths, flags: Flags): Promise<number> {
  const json = flags.json === true
  if (io.isTTY === true && !json) {
    io.out("Let's create an admin for this box.")
  }
  const details = await gatherAdminDetails(io, flags, { name: 'name', email: 'email' })
  const { admin } = await createAdminOverSocket(paths.socketPath, details)
  if (json) {
    io.out(JSON.stringify({ admin }))
    return 0
  }
  io.out('')
  io.out(`Done. ${admin.name} can now sign in to Studio with that email and password.`)
  io.out('The box password and your existing tokens still work, as before.')
  return 0
}

// `hobby auth admin passwd`: set an admin's password, for the admin who has
// lost theirs. On the box only: a shell here is the one way back in, because
// nobody over the network may reset an admin, not even another admin.
export async function cmdAuthAdminPasswd(io: Io, paths: Paths, flags: Flags): Promise<number> {
  const json = flags.json === true
  const interactive = io.isTTY === true
  let email = typeof flags.email === 'string' ? flags.email : undefined
  const passwordFromStdin = flags['password-stdin'] === true
  if (!interactive && (email === undefined || !passwordFromStdin)) {
    throw new UsageError('with no terminal to ask at, pass --email and --password-stdin')
  }
  if (email === undefined) {
    email = await askNonEmpty(io, 'Which admin? Their email:', 'their email')
  }
  if (email === '') {
    throw new UsageError('I need the admin\'s email')
  }
  const password = passwordFromStdin ? await readPasswordFromStdin(io) : await askNewPassword(io)
  const { admin } = await setAdminPasswordOverSocket(paths.socketPath, { email, password })
  if (json) {
    io.out(JSON.stringify({ admin }))
    return 0
  }
  io.out('')
  io.out(`Done. ${admin.name} has a new password, and is signed out everywhere.`)
  return 0
}

// `hobby auth admin make` and `unmake`: decide who is an admin, from the box.
// Admins normally do this in Studio. This is for when no admin can: the only
// one has left, or nobody can sign in. It takes a shell here, which is the
// root of trust.
export async function cmdAuthAdminRole(io: Io, paths: Paths, flags: Flags, admin: boolean): Promise<number> {
  const json = flags.json === true
  let email = typeof flags.email === 'string' ? flags.email : undefined
  if (email === undefined) {
    if (io.isTTY !== true) {
      throw new UsageError('with no terminal to ask at, pass --email')
    }
    email = await askNonEmpty(io, admin ? 'Who should become an admin? Their email:' : 'Which admin? Their email:', 'their email')
  }
  if (email === '') {
    throw new UsageError('I need an email')
  }
  const { account } = await setAdminRoleOverSocket(paths.socketPath, { email, admin })
  if (json) {
    io.out(JSON.stringify({ account }))
    return 0
  }
  io.out(
    admin
      ? `Done. ${account.name} is now an admin, and has been signed out so that takes effect.`
      : `Done. ${account.name} is no longer an admin, and has been signed out so that takes effect.`
  )
  return 0
}

// `hobby create org [name]`: give this box its one Organization (ADR 0025).
// On a box with no admin yet it makes one first, so the day-one flow is a
// single command. Run on the box itself, over the unix socket.
export async function cmdCreateOrg(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const json = flags.json === true
  const interactive = io.isTTY === true

  const state = await orgStateOverSocket(paths.socketPath)
  if (state.org !== null) {
    throw new HobbyError('conflict', `this box already has an Organization, ${state.org.name}`, 'a box has one Organization, or none')
  }

  let name = positionals.join(' ').trim()
  if (name === '') {
    const noted = readBoxConfig(paths)
    const notedName = noted !== null && noted.org.intent === 'wanted' ? noted.org.name : null
    if (!interactive) {
      if (notedName === null) {
        throw new UsageError('usage: hobby create org <name>')
      }
      name = notedName
    } else if (notedName !== null) {
      io.out(`From setup, I have ${notedName} noted as the name. Press enter to use it, or type another:`)
      const typed = (await io.readLine()).trim()
      name = typed === '' ? notedName : typed
    } else {
      for (let attempt = 0; attempt < 3 && name === ''; attempt++) {
        io.out('What would you like to call your Organization?')
        name = (await io.readLine()).trim()
      }
      if (name === '') {
        throw new UsageError('I need a name to create an Organization. Nothing was created')
      }
    }
  }
  // The same rule the daemon applies, asked here first so a name that will
  // be refused does not cost an admin being created for nothing.
  if (!/[a-z0-9]/i.test(name.normalize('NFKD')) || name.length > 80) {
    throw new UsageError('an Organization needs a name with at least one letter or digit in it, no longer than 80 characters')
  }

  let admin: { id: string; name: string; email: string } | null = null
  if (state.admins === 0) {
    if (interactive && !json) {
      io.out("An Organization needs an admin, so let's make you one first.")
    }
    const details = await gatherAdminDetails(io, flags, { name: 'admin-name', email: 'admin-email' })
    admin = (await createAdminOverSocket(paths.socketPath, details)).admin
  }

  const { org } = await createOrgOverSocket(paths.socketPath, name)
  if (json) {
    io.out(JSON.stringify({ org, admin }))
    return 0
  }
  io.out('')
  io.out(`Done. This box now has an Organization called ${org.name}.`)
  if (admin !== null) {
    io.out(`${admin.name} is its first admin, and can sign in to Studio with that email and password.`)
  }
  io.out('Sign in to Studio as an admin to add people.')
  return 0
}

// `hobby fleet init --name <fleet> --host <dns name> [--tls-cert <file>
// --tls-key <file>] [--recovery-key-out <file>]`: make this box the authority
// of a new fleet (ADR 0024; F1 of
// docs/fleet/specs/2026-11-23-mesh-and-membership-design.md). Run on the box
// itself, over the unix socket. The daemon makes the CAs, starts Headscale,
// brings the box onto the mesh, starts etcd as the only voter and writes the
// first fleet document. Run again with the same name and host after a
// failure, it carries on from the step that failed.
//
// The recovery key (F1 step 6) is made here, in the CLI, and only its public
// half goes to the daemon. The private half is written to
// --recovery-key-out, created 0600 before anything else happens so a bad
// path fails first and filled in before the daemon is asked, or printed
// once, after which the daemon is told it was shown. --json never carries it: a JSON body is
// what scripts log, so --json needs --recovery-key-out.
export async function cmdFleetInit(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const usage = 'usage: hobby fleet init --name <fleet> --host <dns name> [--tls-cert <file> --tls-key <file>] [--recovery-key-out <file>]'
  const name = flags.name
  const host = flags.host
  const tlsCert = flags['tls-cert']
  const tlsKey = flags['tls-key']
  const keyOut = flags['recovery-key-out']
  if (
    positionals.length > 0 ||
    typeof name !== 'string' ||
    typeof host !== 'string' ||
    (tlsCert !== undefined && typeof tlsCert !== 'string') ||
    (tlsKey !== undefined && typeof tlsKey !== 'string') ||
    (keyOut !== undefined && typeof keyOut !== 'string')
  ) {
    throw new UsageError(usage)
  }
  const json = flags.json === true
  if (json && typeof keyOut !== 'string') {
    throw new HobbyError('usage', 'with --json, give --recovery-key-out <file>', 'I never put the recovery key into JSON output, which scripts tend to log')
  }
  let keyFile: string | null = null
  if (typeof keyOut === 'string') {
    keyFile = resolvePath(io.cwd, keyOut)
    try {
      closeSync(openSync(keyFile, 'wx', 0o600))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      throw new HobbyError(
        'usage',
        code === 'EEXIST' ? `${keyFile} already exists, and I will not write a recovery key over it` : `I cannot write the recovery key to ${keyFile}: ${String(code ?? err)}`,
        'give --recovery-key-out a new file'
      )
    }
  }
  const key = await generateRecoveryKey()
  const request = {
    name,
    host,
    // The daemon reads the TLS files, from its own working directory.
    ...(typeof tlsCert === 'string' ? { tlsCert: resolvePath(io.cwd, tlsCert) } : {}),
    ...(typeof tlsKey === 'string' ? { tlsKey: resolvePath(io.cwd, tlsKey) } : {}),
    recoveryRecipient: key.recipient,
  }
  // The private half is somewhere a person can get it before the daemon
  // puts the public half to use, so stopping this command at any point
  // loses no key (the review of 2026-12-24, S6). With a file that is now:
  // it is whole and synced before the daemon hears of it. With none, the
  // daemon first holds the recipient as pending, I print the key, and only
  // then tell it the key was shown.
  let result: Awaited<ReturnType<typeof fleetInitOverSocket>>
  if (keyFile !== null) {
    writeSynced(keyFile, recoveryKeyFile(key, name), 'w')
    try {
      result = await fleetInitOverSocket(paths.socketPath, { ...request, recoveryKeyShown: true })
    } catch (err) {
      rmSync(keyFile, { force: true })
      throw err
    }
    // An earlier run made the key: this one's was not used.
    if (!result.recoveryKey.made) rmSync(keyFile, { force: true })
  } else {
    result = await fleetInitOverSocket(paths.socketPath, request)
  }
  if (result.dns.warning !== null) io.err(`warning: ${result.dns.warning}`)
  if (json) {
    io.out(JSON.stringify({ ...result, recoveryKey: { ...result.recoveryKey, file: result.recoveryKey.made ? keyFile : null } }))
    return 0
  }
  io.out(
    result.resumed
      ? `I carried on making the fleet ${result.fleet.name} from where it stopped.`
      : `I made the two certificate authorities for the fleet ${result.fleet.name}, in ${result.ca.dir}.`
  )
  io.out(`  fleet CA  sha256 ${result.ca.fleet.sha256}  valid until ${result.ca.fleet.notAfter.slice(0, 10)}`)
  io.out(`  peer CA   sha256 ${result.ca.peer.sha256}  valid until ${result.ca.peer.notAfter.slice(0, 10)}`)
  io.out('Their keys never leave this box. Keep it safe: every node of the fleet will trust them.')
  if (result.dns.verdict === 'here') {
    io.out(`${result.fleet.host} points at this box (${result.dns.confirmedBy?.address}).`)
  }
  io.out(
    `Headscale answers at ${result.headscale.serverUrl}, with ${result.headscale.tls === 'acme' ? 'a certificate from its built-in ACME' : 'the certificate you gave me'}.`
  )
  io.out(`This box is on the mesh as ${result.mesh.hostname}, at ${result.mesh.ip}.`)
  io.out(`etcd ${result.etcd.version} is running as the only voter at ${result.etcd.endpoint}, with authentication on.`)
  io.out(`The fleet document is at epoch ${result.fleetDocument.epoch}, signed by the fleet CA, with this box its only member.`)
  io.out('')
  if (!result.recoveryKey.made) {
    io.out(`The recovery key was made on an earlier run and shown then. I keep only its public half, ${result.recoveryKey.recipient}.`)
  } else if (keyFile !== null) {
    io.out(`I wrote the fleet's recovery key to ${keyFile}, readable by you only.`)
    io.out('Move it off this box now and keep it with your other recovery codes, off every box in the fleet.')
    io.out('It is the only thing that opens the authority\'s exports, so without it a lost authority cannot be replaced.')
  } else {
    if (result.recoveryKey.replacedUnconfirmed) {
      io.out('An earlier run stopped before it could show its recovery key. That key was never used; this one replaces it.')
    }
    io.out('This is the fleet\'s recovery key. I show it once and keep it nowhere:')
    io.out('')
    io.out(`  ${key.identity}`)
    io.out('')
    io.out('Write it down now and keep it with your other recovery codes, off every box in the fleet.')
    io.out('It is the only thing that opens the authority\'s exports, so without it a lost authority cannot be replaced.')
    // Shown: now the daemon may use it, and the fleet is finished.
    try {
      result = await fleetInitOverSocket(paths.socketPath, { ...request, recoveryKeyShown: true })
    } catch (err) {
      io.err('I could not tell the daemon the recovery key was shown, so the key above is not in use and the fleet is not finished.')
      io.err('Run the same command again: I will make a new key and show it.')
      throw err
    }
    io.out('')
  }
  io.out(
    result.listener.running
      ? `The fleet listener answers at ${result.listener.url}, to fleet certificates only.`
      : `The fleet listener is not running: ${result.listener.reason ?? 'unknown'}.`
  )
  return 0
}

// A 0600 file that is on disk, not only in the page cache, when this
// returns: what is written is a key the daemon is about to rely on.
function writeSynced(path: string, text: string, flag: 'w' | 'wx'): void {
  const fd = openSync(path, flag, 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// `hobby fleet authority recovery-key [--out <file>]`: a new recovery key
// for this authority (the spec's amendment of 2026-12-24). The pair is made
// here and only the public half goes to the daemon, as at init. Every export
// from now on is encrypted to the new key; the old key still opens the
// exports made before, and nothing else. For a key that was lost, or one
// that may have been seen.
export async function cmdFleetAuthorityRecoveryKey(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const out = flags.out
  if (positionals.length > 0 || (out !== undefined && typeof out !== 'string')) {
    throw new UsageError('usage: hobby fleet authority recovery-key [--out <file>]')
  }
  const json = flags.json === true
  if (json && typeof out !== 'string') {
    throw new HobbyError('usage', 'with --json, give --out <file>', 'I never put the recovery key into JSON output, which scripts tend to log')
  }
  const key = await generateRecoveryKey()
  let keyFile: string | null = null
  if (typeof out === 'string') {
    keyFile = resolvePath(io.cwd, out)
    // Whole and synced before the daemon hears of it.
    try {
      writeSynced(keyFile, recoveryKeyFile(key, 'this authority'), 'wx')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      throw new HobbyError(
        'usage',
        code === 'EEXIST' ? `${keyFile} already exists, and I will not write a recovery key over it` : `I cannot write the recovery key to ${keyFile}: ${String(code ?? err)}`,
        'give --out a new file'
      )
    }
  }
  let result: Awaited<ReturnType<typeof fleetRecoveryKeyOverSocket>>
  try {
    result = await fleetRecoveryKeyOverSocket(paths.socketPath, { recoveryRecipient: key.recipient })
  } catch (err) {
    if (keyFile !== null) rmSync(keyFile, { force: true })
    throw err
  }
  if (json) {
    io.out(JSON.stringify({ ...result, file: keyFile }))
    return 0
  }
  io.out(`This authority now encrypts its exports to a new recovery key, ${result.recipient}.`)
  io.out(`The old key, ${result.previous}, opens the exports made before now and nothing after.`)
  if (keyFile !== null) {
    io.out(`I wrote the new key to ${keyFile}, readable by you only.`)
    io.out('Move it off this box now and keep it with your other recovery codes, off every box in the fleet.')
  } else {
    io.out('This is the new recovery key. I show it once and keep it nowhere:')
    io.out('')
    io.out(`  ${key.identity}`)
    io.out('')
    io.out('Write it down now and keep it with your other recovery codes, off every box in the fleet.')
    io.out('If you lose it before then, run this command again.')
  }
  io.out('Make an export with it now: `hobby fleet authority export --out <file>`.')
  return 0
}

// `hobby fleet authority export --out <file>`: the authority's state as one
// tar encrypted to the recovery key (F7 "Losing the authority",
// fleet/export.ts). The daemon writes the file, 0600, and refuses one that
// exists. Only the recovery key opens it, and no box holds that.
export async function cmdFleetAuthorityExport(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const out = flags.out
  if (positionals.length > 0 || typeof out !== 'string') {
    throw new UsageError('usage: hobby fleet authority export --out <file>')
  }
  const result = await fleetExportOverSocket(paths.socketPath, { out: resolvePath(io.cwd, out) })
  if (flags.json === true) {
    io.out(JSON.stringify(result))
    return 0
  }
  io.out(`I wrote the authority of ${result.fleet.name} to ${result.out}, ${result.bytes} bytes, encrypted to the recovery key ${result.recipient}.`)
  io.out(`It holds the CAs, this box's certificates, the fleet document at epoch ${result.epoch}, Headscale's database and keys, tailscaled's state and an etcd snapshot.`)
  io.out('Only the recovery key opens it. Keep a copy off this box.')
  return 0
}

// `hobby fleet invite [--expires 1h] [--no-vote] [--identity] [--out <file>]`,
// on the authority (F2 "Inviting", fleet/invites.ts). The token is shown
// once, or written to a new 0600 file with --out and not shown at all. It
// is never logged, so --json, which scripts log, needs --out and never
// carries it.
export async function cmdFleetInvite(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const usage = 'usage: hobby fleet invite [--expires 1h] [--no-vote] [--identity] [--out <file>]'
  const expires = flags.expires
  const out = flags.out
  if (positionals.length > 0 || (expires !== undefined && typeof expires !== 'string') || (out !== undefined && typeof out !== 'string')) {
    throw new UsageError(usage)
  }
  const json = flags.json === true
  if (json && typeof out !== 'string') {
    throw new HobbyError('usage', 'with --json, give --out <file>', 'I never put a join token into JSON output, which scripts tend to log')
  }
  let outFile: string | null = null
  if (typeof out === 'string') {
    outFile = resolvePath(io.cwd, out)
    try {
      closeSync(openSync(outFile, 'wx', 0o600))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      throw new HobbyError(
        'usage',
        code === 'EEXIST' ? `${outFile} already exists, and I will not write a join token over it` : `I cannot write the join token to ${outFile}: ${String(code ?? err)}`,
        'give --out a new file'
      )
    }
  }
  let result: Awaited<ReturnType<typeof fleetInviteOverSocket>>
  try {
    result = await fleetInviteOverSocket(paths.socketPath, {
      ...(typeof expires === 'string' ? { expires } : {}),
      ...(flags['no-vote'] === true ? { noVote: true } : {}),
      ...(flags.identity === true ? { identity: true } : {}),
    })
  } catch (err) {
    if (outFile !== null) rmSync(outFile, { force: true })
    throw err
  }
  if (outFile !== null) writeFileSync(outFile, `${result.token}\n`, { mode: 0o600 })
  if (json) {
    io.out(JSON.stringify({ invite: result.invite, fleet: result.fleet, tokenFile: outFile }))
    return 0
  }
  const until = result.invite.expiresAt.replace('T', ' ').slice(0, 16)
  if (outFile !== null) {
    io.out(`I wrote an invite to the fleet ${result.fleet.name} to ${outFile}, readable by you only. It works once, until ${until} UTC.`)
  } else {
    io.out(`This is an invite to the fleet ${result.fleet.name}. It works once, until ${until} UTC, and I show it only now:`)
    io.out('')
    io.out(`  ${result.token}`)
    io.out('')
  }
  io.out('Move it to the new box as a file, never through a chat, and run there:')
  io.out('  hobby fleet join --token-file <file> [--name <label>]')
  if (result.invite.identity) io.out('It lets a box that has an Organization join as the fleet\'s identity node.')
  return 0
}

// `hobby fleet join --token-file <file> [--name <label>] [--replace-tailnet]`,
// or `hobby fleet join --resume`, on a data node installed with
// `install.sh --fleet` (F2 "Joining", fleet/join.ts). The CLI reads the
// token file; the daemon does the rest.
export async function cmdFleetJoin(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const usage = 'usage: hobby fleet join --token-file <file> [--name <label>] [--replace-tailnet]\n       hobby fleet join --resume'
  const tokenFile = flags['token-file']
  const label = flags.name
  const resume = flags.resume === true
  if (
    positionals.length > 0 ||
    (tokenFile !== undefined && typeof tokenFile !== 'string') ||
    (label !== undefined && typeof label !== 'string') ||
    resume === (typeof tokenFile === 'string') ||
    (resume && label !== undefined)
  ) {
    throw new UsageError(usage)
  }
  const replaceTailnet = flags['replace-tailnet'] === true
  let input: Parameters<typeof fleetJoinOverSocket>[1]
  if (typeof tokenFile === 'string') {
    let token: string
    try {
      token = readFileSync(resolvePath(io.cwd, tokenFile), 'utf8').trim()
    } catch (err) {
      throw new HobbyError('usage', `I cannot read the join token from ${tokenFile}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`)
    }
    input = { token, ...(typeof label === 'string' ? { label } : {}), ...(replaceTailnet ? { replaceTailnet } : {}) }
  } else {
    input = { resume: true, ...(replaceTailnet ? { replaceTailnet } : {}) }
  }
  const result = await fleetJoinOverSocket(paths.socketPath, input)
  if (flags.json === true) {
    io.out(JSON.stringify(result))
    return 0
  }
  io.out(
    result.resumed
      ? `I carried on and finished joining this box to the fleet ${result.fleet.name}.`
      : `This box is now a member of the fleet ${result.fleet.name}, as ${result.node.label}.`
  )
  io.out(`  node id    ${result.node.id}`)
  io.out(`  mesh       ${result.node.meshIp}`)
  io.out(`  authority  ${result.authority.listener}`)
  io.out(`The fleet document is at epoch ${result.fleetDocument.epoch}, with ${result.fleetDocument.members.length} members. This box holds its own certificates from the fleet's CA.`)
  io.out('The authority makes it a voter in the index if it qualifies; `hobby fleet status` says.')
  if (result.index !== null) {
    if (result.index.registered.length > 0) io.out(`Its projects are in the fleet's index: ${result.index.registered.join(', ')}.`)
    for (const n of result.index.nameless) io.err(`${n.name} keeps running here, but ${n.node} already has that name in the fleet.`)
    if (result.index.error !== null) io.err(`I could not put its projects in the index yet (${result.index.error}). I try again every minute.`)
  }
  return 0
}

// `hobby fleet status [--json]`, on the authority or a node (Surface,
// fleet/status.ts): the members, who votes, etcd's health as this box sees
// it, and why a node does not vote.
export async function cmdFleetStatus(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  if (positionals.length > 0) throw new UsageError('usage: hobby fleet status [--json]')
  const status = await fleetStatusOverSocket(paths.socketPath)
  if (flags.json === true) {
    io.out(JSON.stringify(status))
    return 0
  }
  if (typeof status.fault === 'string') {
    io.err(`The fleet part of this box is off: ${status.fault}.`)
    io.err("Its own projects keep running. Put the file back from a backup of this box's fleet folder, then restart the daemon.")
    return 1
  }
  if (!status.member) {
    io.out('This box is not in a fleet.')
    return 0
  }
  if (typeof status.removed === 'string') {
    // F6 "removed from fleet": said first, and plainly, since nothing below
    // can be asked of a fleet that no longer knows this box.
    if (status.removed === REMOVED_BY_MESH) {
      // Only the mesh says so, and tailscaled is logged out by other things
      // than a removal: not a reason to tell anyone to leave unasked.
      io.err(`This box was removed from the fleet ${status.fleet?.name ?? ''}, or its tailscaled was logged out of the fleet's mesh some other way: ${status.removed}.`)
      io.err('Its own projects keep running, as on a single box. `tailscale status` here says whether tailscaled is logged out, and `hobby fleet status` on the authority says whether it still lists this box. If it was removed, `hobby fleet leave --force` makes this a single box again; to bring it back, the fleet owner runs `hobby fleet forget-projects` for it on the authority, and it joins with a new invite.')
    } else {
      io.err(`This box was removed from the fleet ${status.fleet?.name ?? ''}: ${status.removed}.`)
      io.err('Its own projects keep running, as on a single box. `hobby fleet leave --force` makes it one again. To bring it back, the fleet owner runs `hobby fleet forget-projects` for it on the authority, and it joins with a new invite.')
    }
  }
  if (status.leaving !== null && status.leaving !== undefined) io.err('This box began leaving the fleet and has not finished. Run `hobby fleet leave` again to carry on.')
  io.out(`The fleet ${status.fleet?.name ?? ''} (${status.fleet?.host ?? ''}), document epoch ${status.epoch ?? 'unknown'}. This box is ${status.node?.label ?? ''}, ${status.role === 'authority' ? 'the authority' : status.role === 'voter' ? 'a voter' : 'not a voter'}.`)
  io.out(
    status.etcd.reachable
      ? `etcd has ${status.etcd.voters} voting member${status.etcd.voters === 1 ? '' : 's'}${status.etcd.learners > 0 ? ` and ${status.etcd.learners} learner${status.etcd.learners === 1 ? '' : 's'}` : ''}.`
      : `I could not reach etcd: ${status.etcd.error ?? 'no voter is listed'}.`
  )
  for (const alarm of status.etcd.alarms ?? []) {
    if (alarm.startsWith('NOSPACE')) io.err(`etcd has raised ${alarm}: the index is full and takes no writes. The authority compacts and defragments it every minute, and says in its log when it cannot.`)
    else io.err(`etcd has raised ${alarm}: that member's data failed etcd's own check, and I leave it for you to look at.`)
  }
  for (const m of status.members) {
    const health = m.health === null ? '' : m.health.ok ? `  healthy, ${m.health.ms} ms` : `  not answering: ${m.health.error ?? ''}`
    io.out(`  ${m.label.padEnd(16)} ${m.role.padEnd(9)} ${m.meshAddress.padEnd(16)} etcd ${m.etcd}${health}`)
    if (m.why !== null) io.out(`    not a voter: ${m.why}`)
  }
  if (status.voters !== null) {
    if (status.voters.change !== null) io.out(`A voter change is unfinished (${status.voters.change}); the next pass finishes or undoes it.`)
    if (status.voters.crlBehind.length > 0) io.out(`These voters wait for the newest peer revocation list: ${status.voters.crlBehind.join(', ')}.`)
    const last = status.voters.windows[status.voters.windows.length - 1]
    if (last !== undefined) io.out(`The last promotion of two had the fleet at two voters for ${last.ms} ms.`)
  }
  for (const r of status.removals ?? []) {
    io.err(`${r.kind === 'leave' ? `${r.label} is leaving` : `Removing ${r.label}`} is not finished${r.waiting === null ? '' : ` (${r.waiting})`}. I try again every minute${r.kind === 'remove' ? `, and so does \`hobby fleet remove ${r.label}\`` : ''}.`)
  }
  if (status.index !== null) printIndexStatus(io, status)
  for (const c of status.certificates) {
    if (c.level === 'error') io.err(`The ${c.file} certificate expires on ${c.notAfter.slice(0, 10)}, in under 14 days, and has not been renewed.`)
    else if (c.level === 'warning') io.out(`The ${c.file} certificate expires on ${c.notAfter.slice(0, 10)}; it renews once the authority answers.`)
  }
  return 0
}

// The project index part of `hobby fleet status` (F4).
function printIndexStatus(io: Io, status: FleetStatusResponse): void {
  const index = status.index
  if (index === null) return
  if (index.stamp !== 'ok') {
    io.err("This box's data folder does not belong to the fleet node it is set up as, so I write nothing to the fleet's index.")
    io.err('Its projects here keep running. If you moved or restored HOBBY_HOME, put back the state.db that belongs to this node and restart the daemon.')
  }
  if (index.error !== null) {
    io.err(`I could not read the project index: ${index.error}. Projects keep running; making and deleting them waits.`)
  } else {
    const away = status.members.filter((m) => m.live === false).map((m) => m.label)
    if (away.length > 0) io.out(`Not heard from lately: ${away.join(', ')}.`)
    io.out(index.projects.length === 0 ? 'No projects in the fleet yet.' : 'Projects:')
    for (const p of index.projects) io.out(`  ${p.name.padEnd(24)} ${p.node.label}${p.node.live ? '' : '  (that node is not answering)'}`)
    for (const p of index.ownerGone) io.out(`  ${p.name.padEnd(24)} ${p.node.label}  ownerGone`)
    if (index.ownerGone.length > 0) {
      const gone = [...new Set(index.ownerGone.map((p) => p.node.label))]
      io.out(`ownerGone: that node was removed, and the project is on its disk, not in the fleet. \`hobby fleet forget-projects ${gone.length === 1 ? gone[0] : '<node>'}\` on the authority frees the names.`)
    }
  }
  if (index.conflicts.length > 0) {
    io.err('Ownership in conflict, so changes to these wait. `hobby fleet names repair` on the authority settles it:')
    for (const c of index.conflicts) io.err(`  ${c.name}: ${c.reason}`)
  }
  for (const n of index.nameless) io.err(`${n.name} keeps running here without a name in the fleet: ${n.node} has it. Move its data to a new name and delete this one when you are ready.`)
  if (index.recreated.length > 0) {
    io.out('Names I found missing from the index and put back (an interrupted delete, or another node removing names):')
    for (const r of index.recreated) io.out(`  ${r.name}  ${r.at}`)
  }
  if (index.candidates.length > 0) {
    io.out(`In the index for this node, with no project here: ${index.candidates.map((c) => c.name).join(', ')}.`)
    io.out(index.held ? 'That is a lot at once, so I left them. If they really are gone, `hobby fleet reconcile --apply` removes them.' : 'The next pass removes them.')
  }
  if (index.reconcileError !== null) io.err(`The last pass over the index did not finish: ${index.reconcileError}`)
}

// `hobby projects`: every project in the fleet and the node it is on, from
// any node (F5 "Before Phase E"). On a box in no fleet, its own projects.
export async function cmdProjects(c: Ctx, positionals: string[], flags: Flags): Promise<number> {
  if (positionals.length > 0) throw new UsageError('usage: hobby projects [--json]')
  const { projects, fleet } = await c.api.listProjects({ fleet: true })
  if (flags.json === true) {
    c.io.out(JSON.stringify({ projects, fleet: fleet ?? null }))
    return 0
  }
  if (fleet === undefined || fleet === null) {
    if (projects.length === 0) c.io.out('no projects yet. `hobby new <name>` makes one')
    for (const p of projects) c.io.out(p.name)
    return 0
  }
  if (fleet.error !== null) {
    for (const p of projects) c.io.out(`${p.name.padEnd(24)} ${fleet.node.label}`)
    c.io.err(`These are the projects on ${fleet.node.label} only. I could not read the fleet's index: ${fleet.error}`)
    return 1
  }
  if (fleet.projects.length === 0) c.io.out('No projects in the fleet yet. `hobby new <name>` makes one.')
  for (const p of fleet.projects) c.io.out(`${p.name.padEnd(24)} ${p.node.label}${p.node.live ? '' : '  (that node is not answering)'}`)
  for (const p of fleet.ownerGone) c.io.out(`${p.name.padEnd(24)} ${p.node.label}  (ownerGone: that node was removed, and the project is on its disk)`)
  const listed = new Set([...fleet.projects.map((p) => p.id)])
  const disputed = new Set(fleet.conflicts.map((x) => x.name))
  for (const p of projects) if (!listed.has(p.id) && !disputed.has(p.name)) c.io.out(`${p.name.padEnd(24)} ${fleet.node.label}  (here, not in the index)`)
  for (const x of fleet.conflicts) c.io.err(`ownership of ${x.name} is in conflict, see "hobby fleet status"`)
  return 0
}

// `hobby fleet reconcile [--apply]`: this node's pass over the index, now.
export async function cmdFleetReconcile(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  if (positionals.length > 0) throw new UsageError('usage: hobby fleet reconcile [--apply] [--json]')
  const result = await fleetReconcileOverSocket(paths.socketPath, { apply: flags.apply === true })
  if (flags.json === true) {
    io.out(JSON.stringify(result))
    return 0
  }
  if (result.registered.length > 0) io.out(`I put these in the index: ${result.registered.join(', ')}.`)
  if (result.recreated.length > 0) io.out(`I put back missing names: ${result.recreated.join(', ')}.`)
  if (result.removed.length > 0) io.out(`I removed records with no project here: ${result.removed.join(', ')}.`)
  if (result.candidates.length > 0) {
    io.out(`These are in the index for this node, and I have no project for them: ${result.candidates.map((c) => c.name).join(', ')}.`)
    io.out('That is a lot at once, so I left them. If they really are gone, run `hobby fleet reconcile --apply`.')
  }
  for (const c of result.conflicts) io.err(`${c.name} is in conflict: ${c.reason}. \`hobby fleet names repair\` on the authority settles it.`)
  for (const n of result.nameless) io.err(`${n.name} keeps running here without a name in the fleet: ${n.node} has it.`)
  if (Object.values(result).every((list) => list.length === 0)) io.out('The index matches the projects on this box.')
  return 0
}

// `hobby fleet names repair [--yes]`, on the authority: every change printed
// first, then done once confirmed, and only if the index still says the same.
export async function cmdFleetNamesRepair(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  if (positionals.length > 0) throw new UsageError('usage: hobby fleet names repair [--yes] [--json]')
  const plan = await fleetNamesRepairOverSocket(paths.socketPath, {})
  const json = flags.json === true
  if (plan.changes.length === 0 && plan.conflicts.length === 0) {
    io.out(json ? JSON.stringify(plan) : 'Every name already points at its project, and nothing is in conflict. I changed nothing.')
    return 0
  }
  if (!json) {
    io.out(plan.changes.length === 0 ? 'No name needs to change. Repairing records these owners as settled, which ends the conflicts below.' : 'I would change these names:')
    for (const c of plan.changes) {
      const from = c.fromLabel === null ? 'nothing' : c.fromLabel
      io.out(c.toLabel === null ? `  ${c.name}: remove it (it points at ${from}, and no node has the project)` : `  ${c.name}: from ${from} to ${c.toLabel}`)
      if (c.lastSeenLabel !== null) io.err(`    careful: I last confirmed this project on ${c.lastSeenLabel}, not ${c.toLabel ?? ''}. If you did not expect that, stop and find out why.`)
    }
    if (plan.conflicts.length > 0) io.out('In conflict now:')
    for (const c of plan.conflicts) io.out(`  ${c.name}: ${c.reason}`)
  }
  if (flags.yes !== true) {
    if (json) {
      io.out(JSON.stringify(plan))
      return 0
    }
    io.out('type "repair" to do this:')
    if ((await io.readLine()).trim() !== 'repair') {
      io.err('confirmation did not match, so I changed nothing')
      return 1
    }
  }
  const done = await fleetNamesRepairOverSocket(paths.socketPath, { changes: plan.changes })
  if (json) io.out(JSON.stringify(done))
  else if (done.applied) io.out('Done. Every node follows within a minute.')
  if (done.skipped.length > 0) io.err(`These changed while I worked, so I left them and settled nothing: ${done.skipped.join(', ')}. Run it again.`)
  else for (const c of done.conflicts) io.err(`Still in conflict: ${c.name}: ${c.reason}`)
  return done.applied && done.conflicts.length === 0 ? 0 : 1
}

// `hobby fleet leave [--force] [--drop-identity]`, on a data node (F6,
// fleet/leave.ts). Every project on the box keeps running.
export async function cmdFleetLeave(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  if (positionals.length > 0) throw new UsageError('usage: hobby fleet leave [--force] [--drop-identity] [--json]')
  const result = await fleetLeaveOverSocket(paths.socketPath, { force: flags.force === true, dropIdentity: flags['drop-identity'] === true })
  if (flags.json === true) {
    io.out(JSON.stringify(result))
    return 0
  }
  const fleet = result.fleet === null ? 'its fleet' : `the fleet ${result.fleet}`
  if (result.forced) {
    io.out(`This box is out of ${fleet} on its own side: I stopped its etcd, logged it out of the mesh, and removed its fleet keys and settings.`)
    if (result.removeCommand !== null) {
      io.err(`The fleet may still list this box, since I did not ask it. On the authority, run:`)
      io.err(`  ${result.removeCommand}`)
      io.err('Until then its place in the fleet, and in etcd if it voted, is still held.')
    }
  } else {
    io.out(`This box has left ${fleet}. The authority took it out, and I stopped its etcd, logged it out of the mesh, and removed its fleet keys and settings.`)
    if (result.released.length > 0) io.out(`These names are free in the fleet again: ${result.released.join(', ')}.`)
    if (result.replacedBy !== null) io.out(`${result.replacedBy} was made a voter in its place.`)
    if (result.alsoDemoted.length > 0) io.out(`${result.alsoDemoted.join(' and ')} stopped voting too, so the fleet keeps an odd number of voters.`)
  }
  for (const note of result.notes) io.out(`  ${note}`)
  io.out(result.projects === 0 ? 'It is a single box again.' : `Its ${result.projects === 1 ? 'project keeps' : `${result.projects} projects keep`} running, and it is a single box again.`)
  return 0
}

// `hobby fleet remove <node> [--yes]`, on the authority (F6,
// fleet/removal.ts), for a node that is gone or must be cut off.
export async function cmdFleetRemove(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const [node, ...extra] = positionals
  if (node === undefined || extra.length > 0) throw new UsageError('usage: hobby fleet remove <node> [--yes] [--json]')
  const json = flags.json === true
  if (flags.yes !== true) {
    if (json) throw new UsageError('hobby fleet remove --json needs --yes: it cannot ask')
    io.out(`Removing ${node} cuts it off the fleet for good: off the mesh, out of etcd, its certificates revoked. Its projects stay on its own disk, and the fleet keeps their names until you forget them.`)
    io.out(`type "${node}" to remove it:`)
    if ((await io.readLine()).trim() !== node) {
      io.err('confirmation did not match, so I removed nothing')
      return 1
    }
  }
  const result = await fleetRemoveOverSocket(paths.socketPath, node)
  if (json) {
    io.out(JSON.stringify(result))
    return 0
  }
  if (result.already) {
    io.out(`${result.node.label} was removed from the fleet already. I changed nothing.`)
    return 0
  }
  io.out(`${result.node.label} is out of the fleet: off the mesh first, ${result.wasVoter ? 'then out of etcd, ' : ''}then out of the fleet document with its certificates revoked and its etcd user deleted.`)
  if (result.replacedBy !== null) io.out(`${result.replacedBy} was made a voter in its place.`)
  if (result.alsoDemoted.length > 0) io.out(`${result.alsoDemoted.join(' and ')} stopped voting too, so the fleet keeps an odd number of voters.`)
  for (const note of result.notes) io.out(`  ${note}`)
  if (result.wasVoter) io.out(`The voters are ${result.voters.join(', ')}.`)
  if (result.ownerGone.length > 0) {
    io.out(`Its projects are still on its disk, and their names stay taken, marked ownerGone: ${result.ownerGone.join(', ')}.`)
    io.out(`\`hobby fleet forget-projects ${result.node.label}\` deletes those records and frees the names. I cannot bring the projects back on another node.`)
  }
  return 0
}

// `hobby fleet forget-projects <node> [--yes]`, on the authority (F6):
// what it would delete is printed first, then done once confirmed.
export async function cmdFleetForgetProjects(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const [node, ...extra] = positionals
  if (node === undefined || extra.length > 0) throw new UsageError('usage: hobby fleet forget-projects <node> [--yes] [--json]')
  const json = flags.json === true
  const plan = await fleetForgetProjectsOverSocket(paths.socketPath, node, {})
  // Nothing to delete and nothing to take off the document's removed list.
  // A node still on that list is forgotten all the same, or it would stay
  // listed for ever (the F6 review, M1).
  if (plan.keys === 0 && !plan.listed && flags.yes !== true) {
    io.out(json ? JSON.stringify(plan) : `The index holds nothing of ${plan.node.label}. I changed nothing.`)
    return 0
  }
  if (!json && plan.keys === 0) {
    io.out(`The index holds nothing of ${plan.node.label} any more, and the fleet document still lists it as removed. I would take it off that list.`)
  } else if (!json) {
    io.out(`I would delete what ${plan.node.label} left in the index:`)
    if (plan.projects.length > 0) io.out(`  project records: ${plan.projects.join(', ')}`)
    if (plan.names.length > 0) io.out(`  names, free for any node after: ${plan.names.join(', ')}`)
    io.out("The data itself is on that box's disk and is not touched. The fleet forgets it had these projects.")
  }
  if (flags.yes !== true) {
    if (json) {
      io.out(JSON.stringify(plan))
      return 0
    }
    io.out('type "forget" to do this:')
    if ((await io.readLine()).trim() !== 'forget') {
      io.err('confirmation did not match, so I deleted nothing')
      return 1
    }
  }
  const done = await fleetForgetProjectsOverSocket(paths.socketPath, node, { confirm: plan })
  if (json) io.out(JSON.stringify(done))
  else io.out(`Done. The fleet no longer lists ${done.node.label}'s projects${done.names.length > 0 ? `, and ${done.names.join(', ')} can be used again` : ''}.`)
  return 0
}

// `hobby fleet voters promote | demote <node> | allow <node>`, on the
// authority (F3, fleet/voters.ts). Promotion also runs by itself every
// minute; this runs a pass now.
export async function cmdFleetVoters(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const usage = 'usage: hobby fleet voters promote\n       hobby fleet voters demote <node>\n       hobby fleet voters allow <node>'
  const [verb, node, ...extra] = positionals
  if (extra.length > 0 || (verb === 'promote' && node !== undefined) || ((verb === 'demote' || verb === 'allow') && node === undefined)) throw new UsageError(usage)
  if (verb === 'promote') {
    const result = await fleetVotersPromoteOverSocket(paths.socketPath)
    if (flags.json === true) {
      io.out(JSON.stringify(result))
      return 0
    }
    if (result.resumed !== null) io.out(`I ${result.resumed.charAt(0).toLowerCase()}${result.resumed.slice(1)}.`)
    if (result.promoted.length > 0) {
      io.out(`I promoted ${result.promoted.join(' and ')} to voters${result.windowMs !== null ? `. The fleet had two voters for ${result.windowMs} ms` : ''}.`)
    } else {
      io.out('No node was promoted.')
    }
    io.out(`The voters are ${result.voters.join(', ')}.`)
    for (const [id, why] of Object.entries(result.reasons)) io.out(`  ${id}: ${why}`)
    return 0
  }
  if (verb === 'demote') {
    const result = await fleetVoterDemoteOverSocket(paths.socketPath, node as string)
    if (flags.json === true) {
      io.out(JSON.stringify(result))
      return 0
    }
    io.out(result.demoted.length > 0 ? `${result.demoted.join(' and ')} no longer ${result.demoted.length === 1 ? 'votes' : 'vote'}: taken out of etcd, then their peer certificates revoked.` : 'No voter was demoted.')
    if (result.replacedBy !== null) io.out(`${result.replacedBy} was promoted first, so the fleet kept its number of voters.`)
    for (const note of result.notes) io.out(`  ${note}`)
    io.out(`The voters are ${result.voters.join(', ')}. ${node as string} stays out of voting until \`hobby fleet voters allow ${node as string}\`.`)
    return 0
  }
  if (verb === 'allow') {
    const result = await fleetVoterAllowOverSocket(paths.socketPath, node as string)
    if (flags.json === true) {
      io.out(JSON.stringify(result))
      return 0
    }
    io.out(`${result.node} may vote again; the next pass promotes it if it qualifies.`)
    return 0
  }
  throw new UsageError(usage)
}

// What `hobby add` will one day offer. Capabilities, not software: a person
// asks for mail, and which mail server sits behind it is Hobbyist's choice
// (ADR 0025, proposed). None of these is built, and the listing says so.
export const PLANNED_CAPABILITIES = ['mail', 'drive', 'chat', 'meet'] as const

// `hobby add` lists the catalogue; `hobby add <capability>` is a planned
// command for each name in it and a usage error for anything else, so a typo
// reads as a typo and not as "coming soon".
// Whether this box has no Organization, as far as a quick local look can
// tell. `hobby add` only uses it to choose between two "not yet" messages,
// so anything short of a clear answer (no daemon, an old daemon, a remote
// box) is "cannot tell", and the caller says what it always said.
async function boxHasNoOrg(paths: Paths, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    if (activeRemote(paths, env) !== null) {
      return false
    }
    return (await orgStateOverSocket(paths.socketPath)).org === null
  } catch {
    return false
  }
}

export async function cmdAdd(io: Io, paths: Paths, positionals: string[], flags: Flags): Promise<number> {
  const capability = positionals[0]
  if (capability === undefined) {
    if (flags.json === true) {
      io.out(JSON.stringify({ planned: PLANNED_CAPABILITIES, built: [] }))
      return 0
    }
    io.out('Here is what I am planning to offer. None of these is built yet.')
    io.out('')
    for (const name of PLANNED_CAPABILITIES) {
      io.out(`  ${name}`)
    }
    io.out('')
    io.out('I will let you know here when one is ready.')
    return 0
  }
  if (!(PLANNED_CAPABILITIES as readonly string[]).includes(capability)) {
    throw new UsageError(`I do not know "${capability}". What I am planning to offer is mail, drive, chat and meet.`)
  }
  // Apps belong to an Organization (ADR 0025: a solo box has none). Say
  // that first when it is the nearer obstacle. Still exit 7: nothing was
  // added, and making the Organization would not make this capability exist.
  if (await boxHasNoOrg(paths, io.env)) {
    if (flags.json === true) {
      io.err(
        JSON.stringify({
          error: {
            code: 'not_built',
            message: 'this box has no Organization yet, and apps need one',
            hint: 'run hobby create org to make one',
          },
        })
      )
    } else {
      io.err('This box has no Organization yet, and apps need one.')
      io.err('Run hobby create org to make one.')
    }
    return EXIT_NOT_BUILT
  }
  throw new NotBuiltError(`add ${capability}`, `add ${capability} to your organization and sign your people in to it`)
}

export function cmdRemote(io: Io, paths: Paths, positionals: string[], flags: Flags): number {
  const sub = positionals[0] ?? 'ls'
  if (sub !== 'ls') {
    throw new UsageError(`unknown remote subcommand: ${sub}`)
  }
  const { current, remotes } = listRemotes(paths)
  if (flags.json === true) {
    io.out(JSON.stringify({ current, remotes: remotes.map((r) => ({ url: r.url, name: r.name, addedAt: r.addedAt })) }))
    return 0
  }
  if (remotes.length === 0) {
    io.out('no remotes. `hobby login <url>` to add one.')
    return 0
  }
  for (const r of remotes) {
    io.out(`${r.url === current ? '*' : ' '} ${r.url}  ${r.name}`)
  }
  return 0
}

// `hobby link <project>`: write the project name into the hobby.json this
// directory resolves to, so commands below it stop needing --project.
//
// The file written is the one resolveConfig already reads by walking up from
// cwd (packages/core/src/config.ts), which is the same file that carries
// proxyHost and the rest. One project file, not a second one.
export async function cmdLink(
  c: Ctx,
  positionals: string[],
  flags: Flags
): Promise<number> {
  const name = positionals[0]
  if (name === undefined) {
    throw new UsageError('usage: hobby link <project>')
  }

  // Fail if the project is not there, rather than writing a file that points
  // at nothing and letting the next command produce the confusing error.
  await c.api.getProject(name)

  const target = joinPath(c.io.cwd, 'hobby.json')
  let existing: Record<string, unknown> = {}
  if (existsSync(target)) {
    try {
      const parsed: unknown = JSON.parse(await readFile(target, 'utf8'))
      if (isRecord(parsed)) existing = parsed
    } catch {
      throw new HobbyError('usage', `${target} is not valid json`, 'fix or remove it, then run this again')
    }
  }

  existing['project'] = name
  await writeFile(target, `${JSON.stringify(existing, null, 2)}\n`)

  if (flags.json === true) {
    c.io.out(JSON.stringify({ project: name, file: target }))
  } else {
    c.io.out(`${target} now points at ${name}`)
    c.io.out('commands run from here default to that project: deploy goes into it, and a verb given no target acts on it.')
  }
  return 0
}

// `hobby token create|ls|rm`: the box side of ADR 0018. Deliberately local
// only, reached through the unix socket, so tokens are minted by someone with
// shell access on the box rather than by anyone holding an existing token.
export async function cmdToken(
  io: Io,
  paths: Paths,
  positionals: string[],
  flags: Flags
): Promise<number> {
  const sub = positionals[0]

  if (sub === 'create') {
    const name = positionals[1]
    if (name === undefined) {
      throw new UsageError('usage: hobby token create <name>')
    }
    const token = await issueToken(paths, name)
    if (flags.json === true) {
      io.out(JSON.stringify({ name, token }))
    } else {
      io.out(token)
      io.err('')
      io.err('this is the only time it is shown. store it now.')
      io.err(`on the other machine: hobby login <url>, or set it directly.`)
    }
    return 0
  }

  if (sub === 'ls' || sub === undefined) {
    const tokens = readTokens(paths)
    if (flags.json === true) {
      io.out(JSON.stringify(tokens.map(({ name, createdAt, tail }) => ({ name, createdAt, tail }))))
      return 0
    }
    if (tokens.length === 0) {
      io.out('no tokens. `hobby token create <name>` to make one.')
      return 0
    }
    for (const t of tokens) {
      io.out(`${t.name}  ...${t.tail}  ${t.createdAt}`)
    }
    return 0
  }

  if (sub === 'rm') {
    const name = positionals[1]
    if (name === undefined) {
      throw new UsageError('usage: hobby token rm <name>')
    }
    if (!revokeToken(paths, name)) {
      throw new HobbyError('resource_not_found', `no token named ${name}`, 'run `hobby token ls` to see them')
    }
    if (flags.json === true) {
      io.out(JSON.stringify({ revoked: name }))
      return 0
    }
    io.out(`revoked ${name}`)
    io.out('any machine holding it is locked out immediately.')
    return 0
  }

  throw new UsageError(`usage: hobby token <create|ls|rm> ... (got: ${sub})`)
}

// `hobby update`: fetch the newest release and rebuild in place.
//
// Deliberately a thin wrapper over the checkout rather than a downloader of
// binaries. install.sh already knows how to build and install a launcher, and
// scripts/web-install.sh already knows how to move a checkout forward, so this
// reuses both instead of inventing a third path that can drift from them.
//
// Runs against tags, not main. Someone typing `hobby update` is asking for the
// newest release, and main is whatever was merged an hour ago.
// `hobby version [--json]`: this binary's version, and the daemon's if one
// answers (issue #96). Two numbers, not one, because ADR 0018 lets this CLI
// talk to a box it was not installed on, and a bug report that says "alpha.4"
// has to say which side. An unreachable daemon is `null`, not an error: the
// question "what version am I running" has an answer without one. A daemon
// older than GET /v1/version answers it with `usage` (unknown route), which
// is reported as "older than this CLI" rather than as a failure.
export async function cmdVersion(c: Ctx, flags: Flags): Promise<number> {
  let daemon: string | null = null
  let reachable = false
  try {
    const res = await c.api.version()
    reachable = true
    daemon = res.version
  } catch (err) {
    if (err instanceof HobbyError && err.code === 'usage') {
      reachable = true
    } else if (!(err instanceof DaemonUnreachableError)) {
      throw err
    }
  }

  if (flags.json) {
    c.io.out(JSON.stringify({ cli: CLI_VERSION, daemon, daemonReachable: reachable }))
    return 0
  }
  c.io.out(`hobby   ${CLI_VERSION}`)
  if (!reachable) {
    c.io.out('daemon  not reachable')
  } else if (daemon === null) {
    c.io.out('daemon  older than this CLI (it has no /v1/version route)')
  } else {
    c.io.out(`daemon  ${daemon}`)
  }
  return 0
}

// The checkout this CLI runs from: this file is packages/cli/dist/src/cli/
// commands.js, four levels under the repo root. A hand install (`git clone
// && ./install.sh`) points the launcher at that clone, which is not
// $HOBBY_HOME/src (issue #136), so the running checkout is what `hobby
// update` should update. Null when this code is not inside a git checkout.
export function runningCheckout(): string | null {
  const root = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
  return existsSync(joinPath(root, '.git')) && existsSync(joinPath(root, 'install.sh')) ? root : null
}

export async function cmdUpdate(io: Io, paths: Paths, flags: Flags, checkout: string | null = runningCheckout()): Promise<number> {
  // HOBBY_SRC_DIR wins when set, then the checkout the launcher runs from,
  // then the web installer's default; one of the three is where this code
  // came from.
  const src = process.env.HOBBY_SRC_DIR ?? checkout ?? joinPath(paths.home, 'src')

  if (!existsSync(joinPath(src, '.git'))) {
    throw new HobbyError(
      'usage',
      `${src} is not a checkout, so there is nothing to update`,
      'if you installed somewhere else, set HOBBY_SRC_DIR to it'
    )
  }

  const git = (args: string[]): string => {
    const res = spawnSync('git', ['-C', src, ...args], { encoding: 'utf8' })
    if (res.status !== 0) {
      const verb = args.find((arg) => !arg.startsWith('-') && arg !== 'versionsort.suffix=-') ?? args[0]
      throw new HobbyError('internal', `git ${verb} failed`, (res.stderr || '').trim() || undefined)
    }
    return (res.stdout || '').trim()
  }

  // A tag when on one, else the short sha, so "updated X -> Y" compares like
  // with like (issue #136).
  const before = git(['describe', '--tags', '--always'])

  io.err('==> Fetching releases')
  // --force because the remote decides what a tag points at. Without it, a tag
  // that was moved (a release re-cut before anyone had it) makes fetch refuse
  // with "would clobber existing tag" and update dies for a reason the user
  // cannot act on. Measured: retagging a release broke update on a box holding
  // the old ref.
  git(['fetch', '--tags', '--force', '--quiet', 'origin'])

  // Sorted by version, newest last, so this picks the highest tag rather than
  // the most recently created one. versionsort.suffix=- is what makes a
  // pre-release sort BEFORE its final: without it git's version sort puts
  // v0.1.0-alpha.10 after v0.1.0, and the first box on a final release would
  // have been "updated" back onto an alpha (issue #134).
  const tags = git(['-c', 'versionsort.suffix=-', 'tag', '--list', 'v*', '--sort=v:refname'])
    .split('\n')
    .filter((t) => t.length > 0)
  const latest = tags[tags.length - 1]
  if (latest === undefined) {
    throw new HobbyError('internal', 'no release tags found', 'the remote has no v* tags to update to')
  }

  // Not through git(): --exact-match exits nonzero on any commit that is not a
  // tag, which is a normal state (a box moved to main by hand), not an error.
  // Throwing here made update unusable from exactly the checkouts that most
  // needed moving back onto a release.
  const described = spawnSync('git', ['-C', src, 'describe', '--tags', '--exact-match'], { encoding: 'utf8' })
  const current = described.status === 0 ? (described.stdout || '').trim() : null
  // The same object either way under --json (issue #109), so a script
  // reads `updateAvailable` rather than parsing a bare tag or the words
  // "already on". `current` is null on a checkout that is not on a tag.
  if (current === latest) {
    io.out(flags.json === true ? JSON.stringify({ current, latest, updateAvailable: false }) : `already on ${latest}`)
    return 0
  }

  if (flags['check'] === true) {
    // A distinct exit code, so a script can tell "update available" from
    // "current" without parsing (issue #136): 0 is current, this is not.
    io.out(flags.json === true ? JSON.stringify({ current, latest, updateAvailable: true }) : latest)
    return EXIT_UPDATE_AVAILABLE
  }

  // Tracked modifications only. `bun install` leaves an untracked bun.lock in
  // every built checkout, so counting untracked files here made update refuse
  // on any box that had ever been built, which is all of them. A checkout
  // cannot lose an untracked file anyway; if one collides with a path the new
  // tag adds, git says so itself.
  //
  // Refuse rather than discard: a checkout with local edits is someone's work,
  // even under ~/.hobby/src.
  if (git(['status', '--porcelain', '--untracked-files=no']).length > 0) {
    throw new HobbyError(
      'conflict',
      `${src} has uncommitted changes`,
      'commit or stash them, then run this again'
    )
  }

  io.err(`==> Updating to ${latest}`)
  git(['checkout', '--quiet', latest])

  io.err('==> Rebuilding')
  // HOBBY_INSTALL_QUIET skips the first-install welcome text the script
  // otherwise prints after a rebuild (issue #136).
  const build = spawnSync(joinPath(src, 'install.sh'), [], {
    stdio: 'inherit',
    cwd: src,
    env: { ...process.env, HOBBY_INSTALL_QUIET: '1' },
  })
  if (build.status !== 0) {
    // The checkout has already moved, so say so: leaving someone believing
    // they are still on the old version would be worse than the failure.
    throw new HobbyError(
      'internal',
      'the rebuild failed',
      `the checkout is now at ${latest}. Fix the error above and run ${src}/install.sh again.`
    )
  }

  if (flags.json === true) {
    io.out(JSON.stringify({ updated: true, from: before, to: latest }))
    return 0
  }
  io.out(`updated ${before} -> ${latest}`)
  io.out('restart the daemon for it to take effect.')
  return 0
}
