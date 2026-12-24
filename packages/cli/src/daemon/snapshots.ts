// Whole-project snapshots: quiesce, clone, manifest. ADR 0016.
//
// The unit is the project rather than the resource because a project holds a
// postgres, the workers with Durable Object state, and the queue holding
// undelivered messages about all of it. Backing one up without the others
// produces a copy that is internally inconsistent in a way nobody notices until
// they restore it.

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import {
  expectKind,
  guardFor,
  HobbyError,
  isDiskFullError,
  resolvePgdataPath,
  validateName,
  type ActivityGuardResult,
  type CloneMechanism,
  type Paths,
  type Project,
  type Resource,
  type ResourceConfig,
  type ResourceId,
  type ResourceKind,
  type ResourceState,
  allocateHostPort,
} from '@hobby.sh/core'
import { APP_PORT_RANGE } from '@hobby.sh/app'
import { createPostgresFromClone } from '@hobby.sh/pg'
import { WORKER_PORT_RANGE } from '@hobby.sh/worker'
import { basebackupPostgres, type UnpackOptions } from './basebackup.js'
import { holdProjectAsleep, holdProjectExclusive, type DaemonContext, type ReleaseHold } from './context.js'
import { createInFleet } from './fleet/index-node.js'
import { treeOpsFor } from './tree-ops.js'

// Sortable, and lowercase because restore builds project names out of this and
// validateName (packages/core/src/names.ts:10) allows only /^[a-z][a-z0-9-]/.
// An uppercase T or Z from toISOString would produce a snapshot that takes
// cleanly and cannot be restored, discovered on the worst day.
export function snapshotId(nowMs: number, suffix: string): string {
  const iso = new Date(nowMs).toISOString()
  const stamp = iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '').toLowerCase()
  return `${stamp}-${suffix}`
}

// The verify project is named from the suffix alone, never
// `<project>-verify-<id>`: project names cap at 63 characters, and a long
// project name plus a full id crosses it, so verification would start failing
// on exactly the installs that have been running longest.
export function verifyProjectName(id: string): string {
  const suffix = id.slice(id.indexOf('-') + 1)
  return `verify-${suffix}`
}

export function snapshotsRoot(paths: Paths): string {
  return join(paths.home, 'snapshots')
}

export function projectSnapshotsDir(paths: Paths, project: string): string {
  return join(snapshotsRoot(paths), project)
}

export function snapshotDir(paths: Paths, project: string, id: string): string {
  return join(projectSnapshotsDir(paths, project), id)
}

export const DEFAULT_QUIESCE_ATTEMPTS = 5
export const DEFAULT_QUIESCE_WAIT_MS = 2000

export interface QuiesceOptions {
  attempts?: number
  waitMs?: number
  sleepFor?: (ms: number) => Promise<void>
  guard?: (resource: Resource) => Promise<ActivityGuardResult>
  // Called right after each successful stop, in stop order, the same moment
  // the local `stopped` array below is pushed to. quiesce's own return value
  // is only reached if every stop in the project succeeds; a caller that
  // must resume whatever DID stop even when a later one throws (takeSnapshot)
  // has no other way to learn that partial progress, since the throw
  // discards quiesce's local array along with the rest of its stack frame.
  onStopped?: (id: ResourceId) => void
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function defaultSleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Deliberately stricter than the hibernator, which treats both non-idle
// guard results (active and unreachable) as "not idle, leave it alone and
// try again next tick" (hibernator.ts's tick, the guardResult handling at
// lines 154-165). A skipped sleep there costs a few idle megabytes. A
// skipped resource inside a snapshot produces a backup that is missing a
// database and does not say so, so an unreachable guard fails the whole
// snapshot here instead of being quietly deferred.
export async function waitForIdle(
  resource: Resource,
  guard: (resource: Resource) => Promise<ActivityGuardResult>,
  attempts: number,
  waitMs: number,
  sleepFor: (ms: number) => Promise<void>
): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await guard(resource)
    if (result === 'idle') {
      return
    }
    if (result === 'unreachable') {
      throw new HobbyError(
        'conflict',
        `could not confirm ${resource.name} is idle`,
        'a snapshot taken while a resource cannot answer its activity guard would be recorded as good without being known to be'
      )
    }
    if (attempt < attempts) {
      await sleepFor(waitMs)
    }
  }
  throw new HobbyError(
    'conflict',
    `${resource.name} is still active after ${attempts} attempts`,
    'retry when it is idle, or stop it yourself first'
  )
}

// Returns the ids it stopped, in stop order, so resume (below) can bring
// them back in the reverse of that order. Every running resource's guard is
// consulted before anything is stopped: stopping resource one and then
// failing resource two would leave the project half down with no snapshot
// to show for it, which is worse than refusing outright before touching
// anything.
export async function quiesce(ctx: DaemonContext, project: Project, opts: QuiesceOptions = {}): Promise<ResourceId[]> {
  const attempts = opts.attempts ?? DEFAULT_QUIESCE_ATTEMPTS
  const waitMs = opts.waitMs ?? DEFAULT_QUIESCE_WAIT_MS
  const sleepFor = opts.sleepFor ?? defaultSleepFor
  const guard = opts.guard ?? ((resource: Resource): Promise<ActivityGuardResult> => guardFor(ctx.kinds, ctx, resource))

  const running = ctx.store.listResources(project.id).filter((resource) => resource.state === 'running')

  for (const resource of running) {
    await waitForIdle(resource, guard, attempts, waitMs, sleepFor)
  }

  const stopped: ResourceId[] = []
  for (const resource of running) {
    await ctx.kinds.get(resource.kind).stop(ctx, resource)
    stopped.push(resource.id)
    opts.onStopped?.(resource.id)
  }
  return stopped
}

// Failures are returned rather than thrown: by the time resume runs, the
// clone quiesce made room for is already on disk and good, and reporting
// "the snapshot failed" because one resource did not restart would send a
// reader looking in the wrong place. Started in reverse of quiesce's stop
// order, the usual shutdown-then-startup symmetry.
//
// `failed`, when given, also receives each failure keyed by resource id, in
// the shape a hold's release takes (ReleaseHold, context.ts): every caller
// resumes under holdProjectAsleep, and handing it these is what lets a
// connection waiting on the fence learn that its database did not come
// back, rather than start it once more by itself.
export async function resume(ctx: DaemonContext, ids: ResourceId[], failed?: Map<string, string>): Promise<string[]> {
  const failures: string[] = []
  for (const id of [...ids].reverse()) {
    const resource = ctx.store.getResource(id)
    if (resource === null) {
      continue
    }
    try {
      await ctx.kinds.get(resource.kind).start(ctx, resource)
    } catch (err: unknown) {
      failures.push(`restart ${resource.name}: ${errorMessage(err)}`)
      failed?.set(resource.id, errorMessage(err))
    }
  }
  return failures
}

// How one resource's data got into the snapshot.
//
//   clone        cloneTree of a directory nothing was writing to: a resource
//                quiesce stopped, or one that was already asleep. What
//                every snapshot did before --online, and what a manifest
//                without the field means (readManifest fills it in).
//   basebackup   pg_basebackup of a running postgres, through its own
//                container (basebackup.ts). The PGDATA carries a
//                backup_label, and its first start runs recovery to the
//                backup's end point.
export type CaptureMethod = 'clone' | 'basebackup'

export interface SnapshotResourceEntry {
  id: string
  kind: ResourceKind
  name: string
  // For a quiesced snapshot, the state after quiesce, so `sleeping` for
  // anything it stopped. For an online one, the state the resource was in
  // and stayed in for the whole capture: takeOnlineSnapshot fails rather
  // than record a resource that changed state under it.
  stateAtSnapshot: ResourceState
  method: CaptureMethod
  config: ResourceConfig
  durableObjectClasses: string[]
}

export interface SnapshotVerification {
  status: 'unverified' | 'verified' | 'failed'
  at: string | null
  detail: string | null
}

export interface SnapshotManifest {
  version: 1
  snapshotId: string
  createdAt: string
  clone: CloneMechanism
  // `id` is the project's id when the snapshot was taken. A snapshot is
  // filed under its project's name and outlives the project, and a name can
  // be reused, so the name alone must not decide whose snapshot this is: a
  // person limited to some projects is matched on the id. Absent on
  // snapshots taken before 2026-12-04, which then belong to nobody's list.
  project: { id?: string; name: string; sleepAfterSeconds: number | null }
  resources: SnapshotResourceEntry[]
  verification: SnapshotVerification
}

export interface TakeSnapshotOptions {
  now?: () => number
  suffix?: () => string
  quiesce?: QuiesceOptions
}

// Only a worker has Durable Object classes, and only once it has deployed. The
// names exist in the manifest for exactly one consumer: restore, which needs
// them to compute the OLD storage keys it is renaming away from.
function durableObjectClassesOf(config: ResourceConfig): string[] {
  if (!('manifest' in config)) {
    return []
  }
  const manifest = config.manifest
  if (manifest === null) {
    return []
  }
  return manifest.durableObjects.map((entry) => entry.className)
}

function projectOrThrow(ctx: DaemonContext, name: string): Project {
  const project = ctx.store.getProjectByName(name)
  if (project === null) {
    throw new HobbyError('project_not_found', `no project named ${name}`, 'run `hobby ls` to see what exists')
  }
  return project
}

export async function takeSnapshot(
  ctx: DaemonContext,
  projectName: string,
  opts: TakeSnapshotOptions = {}
): Promise<SnapshotManifest> {
  const nowMs = (opts.now ?? Date.now)()
  const suffix = (opts.suffix ?? (() => randomUUID().slice(0, 6)))()
  const project = projectOrThrow(ctx, projectName)

  const id = snapshotId(nowMs, suffix)
  const finalDir = snapshotDir(ctx.paths, project.name, id)
  // Built under .partial and renamed only once the manifest is on disk, so a
  // crash mid-clone leaves nothing that list will ever offer on the worst day.
  const partialDir = `${finalDir}.partial`

  // Declared before the try, and filled in by quiesce's onStopped as it
  // goes, because quiesce itself can throw partway through a multi-resource
  // project: one kind handler's stop can succeed while the next one throws
  // (postgresKindHandler.stop forwards to stopPostgres,
  // packages/pg/src/postgres.ts's stopPostgres, which marks the resource
  // failed and rethrows on a real Docker error). quiesce's own return value
  // is unreachable in that case, so onStopped is the only way this array
  // ends up holding the resources that genuinely did stop. quiesce now runs
  // inside the try below so that partial progress is resumed in finally
  // exactly like a clean quiesce's would be.
  const stopped: ResourceId[] = []
  // Taken before quiesce and released only after resume, so nothing can wake
  // a resource between the stop and the clone (holdProjectAsleep's comment,
  // packages/cli/src/daemon/context.ts, has the pool-reconnect case that
  // makes this ordinary rather than rare). Outside the try: a refusal here
  // has stopped nothing and cloned nothing, so there is nothing to undo.
  // Copies and removals go through tree-ops.ts: on Linux with a non-root
  // daemon, a PGDATA (and a worker's state directory) belongs to a container
  // user, and the native operation is refused.
  const ops = treeOpsFor(ctx, ctx.store.listResources(project.id))
  const release = holdProjectAsleep(ctx, project.id, project.name, 'a snapshot')
  try {
    await quiesce(ctx, project, { ...opts.quiesce, onStopped: (resourceId) => stopped.push(resourceId) })

    await mkdir(partialDir, { recursive: true })
    const result = await ops.clone(join(ctx.paths.projectsDir, project.name), join(partialDir, 'data'))
    const clone = result.mechanism

    const manifest: SnapshotManifest = {
      version: 1,
      snapshotId: id,
      createdAt: new Date(nowMs).toISOString(),
      clone,
      project: { id: project.id, name: project.name, sleepAfterSeconds: project.sleepAfterSeconds },
      resources: ctx.store.listResources(project.id).map((resource) => ({
        id: resource.id,
        kind: resource.kind,
        name: resource.name,
        stateAtSnapshot: resource.state,
        method: 'clone',
        config: resource.config,
        durableObjectClasses: durableObjectClassesOf(resource.config),
      })),
      verification: { status: 'unverified', at: null, detail: null },
    }
    await writeFile(join(partialDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await rename(partialDir, finalDir)

    return manifest
  } catch (err: unknown) {
    await ops.remove(partialDir)
    throw explainSnapshotFailure(err, partialDir)
  } finally {
    // Safe to await unguarded only because resume (above) already catches
    // every start() failure itself and returns failure strings rather than
    // throwing. If that contract ever changed, a throw here would replace
    // whatever error the try/catch above was already carrying.
    const failed = new Map<string, string>()
    const failures = await resume(ctx, stopped, failed)
    for (const failure of failures) {
      console.error(`snapshot: ${failure}`)
    }
    release(failed)
  }
}

// A full disk is the one failure a snapshot has that the operator can fix
// and the daemon cannot (issue #139). cloneTree's copy, pg_basebackup's
// unpack and the manifest write all raise it as a plain fs error (ENOSPC, or
// EDQUOT under a quota), which toHobbyError would otherwise log and hand
// back as "internal error". Named here instead: the path that ran out of
// room, and what to do. Every other error passes through untouched. Where
// the snapshot was being written is the thing to say, because the partial
// directory has already been removed by the time this is thrown.
export function explainSnapshotFailure(err: unknown, partialDir: string): unknown {
  if (!isDiskFullError(err)) {
    return err
  }
  const dest = (err as { dest?: unknown }).dest
  const path = (err as { path?: unknown }).path
  const where = typeof dest === 'string' ? dest : typeof path === 'string' ? path : partialDir
  return new HobbyError(
    'disk_full',
    `no space left on device while writing ${where}`,
    `the filesystem holding ${partialDir} is full. free space there, delete a snapshot you no longer need ` +
      '(hobby snapshot ls, hobby snapshot rm), or move HOBBY_HOME to a bigger disk. nothing was kept: the ' +
      'partial snapshot was removed. hobby init shows free space'
  )
}

// Why a project cannot be snapshotted online, or null when it can. Read by
// takeOnlineSnapshot before it takes anything, and by the snapshot route's
// pinned refusal (refusePausingPinned, routes.ts), which suggests --online
// only to a project that would actually be accepted.
//
// Postgres only, because postgres is the only kind with a way to be copied
// consistently while it runs. A worker's Durable Object sqlite files, a
// queue's messages.sqlite and whatever an app writes have no online backup
// protocol hobby can drive, and a byte copy of any of them while they are
// being written is the hot copy ADR 0016 refuses to file as good. Refusing
// the whole project, rather than quiescing the other kinds and copying only
// postgres online, keeps the promise the flag makes: nothing is paused.
export function onlineSnapshotRefusal(ctx: DaemonContext, project: Project): string | null {
  const others = ctx.store.listResources(project.id).filter((resource) => resource.kind !== 'postgres')
  if (others.length > 0) {
    const names = others.map((resource) => `${resource.name} (${resource.kind})`).join(', ')
    return (
      `project ${project.name} holds ${names}, and only postgres has an online copy mechanism: ` +
      'app, worker and queue state can only be snapshotted by stopping it'
    )
  }
  return null
}

export interface TakeOnlineSnapshotOptions {
  now?: () => number
  suffix?: () => string
  unpack?: UnpackOptions
}

// Where the snapshot's copy of a running postgres's PGDATA goes, relative to
// the snapshot's data/ directory: the same place a clone of the whole project
// directory puts it, so restore (restoreSnapshot and restoreInPlace below),
// which only ever clones data/ back wholesale, cannot tell the two apart.
// Derived from the stored dataDir and resolvePgdataPath
// (packages/core/src/config.ts), never re-assembled from names, and refused
// if the dataDir is somehow not inside the project directory, because then
// an offline clone would not have captured it either and no path under
// data/ is the right one.
function pgdataRelativePath(ctx: DaemonContext, projectName: string, dataDir: string): string {
  const projectDir = join(ctx.paths.projectsDir, projectName)
  const rel = relative(projectDir, resolvePgdataPath(dataDir))
  if (rel === '' || rel.startsWith('..') || rel.startsWith(sep)) {
    throw new HobbyError(
      'internal',
      `data directory ${dataDir} is not inside ${projectDir}`,
      'take the snapshot without --online'
    )
  }
  return rel
}

// A snapshot with no pause: ADR 0016's 2026-09-19 note.
//
// The differences from takeSnapshot, each deliberate:
//
//   - Nothing is quiesced, stopped or resumed. A running postgres is copied
//     with pg_basebackup inside its own container (basebackupPostgres,
//     basebackup.ts); a sleeping one is already at rest and is cloned
//     exactly as takeSnapshot would.
//   - The project is held with holdProjectExclusive, not holdProjectAsleep:
//     the same mutual exclusion (a second snapshot or any restore of the
//     project is refused while this runs), without fencing wakes, since
//     there is no stopped resource for a wake to make hot.
//   - Every resource gets an activity handle (ActivityTracker.open,
//     packages/proxy/src/activity.ts) for the whole capture. That is the
//     hibernator decision. A touch would not do: it restarts the idle clock
//     once, and a backup longer than sleepAfterSeconds would then be slept
//     under. A wake fence would do too much: it blocks wakes, the opposite
//     of the point. An open handle is exactly "something is connected",
//     which is also the plain truth for a running database while
//     pg_basebackup's session is attached, and the hibernator already skips
//     any resource with a live connection and re-reads that count
//     immediately before it stops anything (tick, hibernator.ts). For a
//     sleeping resource the handle is what stops a wake-then-sleep inside
//     the clone window from going unnoticed: a resource woken mid-clone
//     cannot be put back to sleep by the hibernator until the handle is
//     closed, so the state check after the clone sees it. An explicit
//     `hobby sleep` is not the hibernator and is not held off; if it lands
//     mid-backup it kills the session and the snapshot fails.
//   - Each resource's state is read before its capture and again after,
//     and any change fails the snapshot. A running postgres stopped under
//     pg_basebackup fails the exec anyway; the re-read catches the stop
//     that lands just after the stream ended, and a sleeping one that woke
//     during its clone, which no process would report.
//
// Any failure removes the .partial directory, the same promise takeSnapshot
// makes: nothing half-written is ever left where listSnapshots looks.
export async function takeOnlineSnapshot(
  ctx: DaemonContext,
  projectName: string,
  opts: TakeOnlineSnapshotOptions = {}
): Promise<SnapshotManifest> {
  const nowMs = (opts.now ?? Date.now)()
  const suffix = (opts.suffix ?? (() => randomUUID().slice(0, 6)))()
  const project = projectOrThrow(ctx, projectName)

  const refusal = onlineSnapshotRefusal(ctx, project)
  if (refusal !== null) {
    throw new HobbyError('conflict', refusal, `take it without --online: hobby snapshot ${project.name}`)
  }

  const id = snapshotId(nowMs, suffix)
  const finalDir = snapshotDir(ctx.paths, project.name, id)
  const partialDir = `${finalDir}.partial`

  // Outside the try, like takeSnapshot's hold: a refusal here has touched
  // nothing, so there is nothing to undo.
  // Copies and removals go through tree-ops.ts: on Linux with a non-root
  // daemon, a PGDATA (and a worker's state directory) belongs to a container
  // user, and the native operation is refused.
  const ops = treeOpsFor(ctx, ctx.store.listResources(project.id))
  const release = holdProjectExclusive(ctx, project.id, project.name, 'a snapshot')
  const handles: Array<ReturnType<DaemonContext['activity']['open']>> = []
  try {
    const resources = ctx.store.listResources(project.id).map((resource) => expectKind(resource, 'postgres'))
    // Every state is checked before anything is copied, for the same reason
    // quiesce consults every guard before stopping anything: failing on the
    // third resource after copying two is a slower way to the same refusal.
    const unsettled = resources.filter((resource) => resource.state !== 'running' && resource.state !== 'sleeping')
    if (unsettled.length > 0) {
      throw new HobbyError(
        'conflict',
        `cannot snapshot ${project.name} online while ${unsettled.map((r) => `${r.name} is ${r.state}`).join(', ')}`,
        'retry once it is running or asleep'
      )
    }
    for (const resource of resources) {
      handles.push(ctx.activity.open(resource.id))
    }

    await mkdir(join(partialDir, 'data'), { recursive: true })
    const entries: SnapshotResourceEntry[] = []
    let clone: CloneMechanism = 'reflink'
    for (const listed of resources) {
      // Re-read at its turn rather than trusted from the listing above: a
      // wake is not fenced here, so a resource that was asleep when the
      // snapshot began may be running by the time the ones before it are
      // copied, and must then be backed up online rather than cloned hot.
      const current = ctx.store.getResource(listed.id)
      if (current === null) {
        throw new HobbyError('conflict', `${listed.name} was deleted during the snapshot`, 'nothing was kept; retry the snapshot')
      }
      const resource = expectKind(current, 'postgres')
      const before = resource.state
      if (before !== 'running' && before !== 'sleeping') {
        throw new HobbyError(
          'conflict',
          `cannot snapshot ${resource.name} online while it is ${before}`,
          'nothing was kept; retry once it is running or asleep'
        )
      }
      let method: CaptureMethod
      if (before === 'running') {
        const dest = join(partialDir, 'data', pgdataRelativePath(ctx, project.name, resource.config.dataDir))
        await basebackupPostgres(ctx, resource, dest, `hobby snapshot ${id}`, opts.unpack)
        method = 'basebackup'
        // A tar written out byte by byte is a full copy by any measure that
        // matters to ADR 0016's free-space reasoning.
        clone = 'copy'
      } else {
        const result = await ops.clone(
          ctx.paths.resourceDir(project.name, resource.name),
          join(partialDir, 'data', resource.name)
        )
        method = 'clone'
        if (result.mechanism === 'copy') {
          clone = 'copy'
        }
      }

      const after = ctx.store.getResource(resource.id)?.state
      if (after !== before) {
        throw new HobbyError(
          'conflict',
          `${resource.name} went from ${before} to ${after ?? 'deleted'} while it was being copied, so the copy cannot be trusted`,
          'nothing was kept; retry the snapshot'
        )
      }
      entries.push({
        id: resource.id,
        kind: resource.kind,
        name: resource.name,
        stateAtSnapshot: before,
        method,
        config: resource.config,
        durableObjectClasses: durableObjectClassesOf(resource.config),
      })
    }

    const manifest: SnapshotManifest = {
      version: 1,
      snapshotId: id,
      createdAt: new Date(nowMs).toISOString(),
      clone,
      project: { id: project.id, name: project.name, sleepAfterSeconds: project.sleepAfterSeconds },
      resources: entries,
      verification: { status: 'unverified', at: null, detail: null },
    }
    await writeFile(join(partialDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await rename(partialDir, finalDir)
    return manifest
  } catch (err: unknown) {
    await ops.remove(partialDir)
    throw explainSnapshotFailure(err, partialDir)
  } finally {
    for (const handle of handles) {
      ctx.activity.close(handle)
    }
    release()
  }
}

export interface FoundSnapshot {
  manifest: SnapshotManifest
  dir: string
  project: string
}

async function readManifest(dir: string): Promise<SnapshotManifest | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
    if (!isSnapshotManifest(parsed)) {
      return null
    }
    // Written before online snapshots existed, when every resource was a
    // clone. Filled in here, once, so no reader has to remember that an
    // absent method means clone.
    return {
      ...parsed,
      resources: parsed.resources.map((entry) => ({ ...entry, method: entry.method ?? 'clone' })),
    }
  } catch {
    return null
  }
}

// Narrowing rather than casting, per the repo's global constraint. A manifest
// written by a future version with a higher `version` is refused here rather
// than half-read, because a restore driven by a partly understood manifest is
// the one failure this whole feature exists to prevent.
function isSnapshotManifest(value: unknown): value is SnapshotManifest {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record: Record<string, unknown> = { ...value }
  return (
    record.version === 1 &&
    typeof record.snapshotId === 'string' &&
    typeof record.createdAt === 'string' &&
    Array.isArray(record.resources)
  )
}

async function readdirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

// Directories ending .partial are a takeSnapshot in progress or one that
// crashed mid-clone (the try/catch in takeSnapshot above). Either way they
// are not a snapshot yet, and offering one here is exactly what the
// rename-into-place in takeSnapshot exists to prevent.
export async function listSnapshots(ctx: DaemonContext, projectName: string): Promise<SnapshotManifest[]> {
  const dir = projectSnapshotsDir(ctx.paths, projectName)
  const entries = (await readdirOrEmpty(dir)).filter((entry) => !entry.endsWith('.partial'))
  const manifests: SnapshotManifest[] = []
  for (const entry of entries.sort().reverse()) {
    const manifest = await readManifest(join(dir, entry))
    if (manifest !== null) {
      manifests.push(manifest)
    }
  }
  return manifests
}

// Ids are unique across the install, not per project (snapshotId above mints
// them from a timestamp and a random suffix), so resolving one means scanning
// every project's snapshot directory rather than requiring the caller to
// already know which project it lives under.
//
// The id arrives from a URL (the snapshot routes in
// packages/cli/src/daemon/routes.ts) and is joined into a path below, and
// deleteSnapshot rm -rf's whatever this resolves. Anything not shaped like
// snapshotId's own output is therefore not found, rather than a `..` that
// walks out of snapshots/.
const SNAPSHOT_ID = /^[0-9]{8}t[0-9]{6}z-[a-z0-9]+$/

export async function findSnapshot(ctx: DaemonContext, id: string): Promise<FoundSnapshot | null> {
  if (!SNAPSHOT_ID.test(id)) {
    return null
  }
  for (const project of await readdirOrEmpty(snapshotsRoot(ctx.paths))) {
    const dir = snapshotDir(ctx.paths, project, id)
    const manifest = await readManifest(dir)
    if (manifest !== null) {
      return { manifest, dir, project }
    }
  }
  return null
}

export async function deleteSnapshot(ctx: DaemonContext, id: string): Promise<void> {
  const found = await findSnapshot(ctx, id)
  if (found === null) {
    throw new HobbyError('resource_not_found', `no snapshot ${id}`, 'run `hobby snapshot ls <project>`')
  }
  // A snapshot's data keeps its container owners (tree-ops.ts).
  await treeOpsFor(ctx, found.manifest.resources).remove(found.dir)
}

export async function writeVerification(found: FoundSnapshot, verification: SnapshotVerification): Promise<void> {
  const updated: SnapshotManifest = { ...found.manifest, verification }
  await writeFile(join(found.dir, 'manifest.json'), `${JSON.stringify(updated, null, 2)}\n`, 'utf8')
}

export interface RestoreOptions {
  as?: string
  inPlace?: boolean
  // In-place only, and for the same test seam takeSnapshot's own `quiesce`
  // option exists for: a restore over a running project stops it first.
  quiesce?: QuiesceOptions
  // Removes the new project when a fleet node could not keep its name (ADR
  // 0024 F4). routes.ts passes undoCreate; a parameter so this file does not
  // import the route module, as in expiry.ts.
  remove?: (ctx: DaemonContext, name: string) => Promise<void>
}

export interface RestoreResult {
  project: Project
  resources: Resource[]
  // In-place only; always empty for a restore into a new project, which
  // starts nothing. One entry per resource that was running before the
  // restore and did not come back on the restored data.
  restartFailures: string[]
  // In-place only. Where the data the restore replaced still sits, or null
  // once it has been removed. Non-null means the restore did not fully
  // succeed (something failed to restart on the restored data), or the old
  // data could not be deleted; either way it is the operator's to inspect,
  // never ours to delete.
  preRestoreDir: string | null
}

// Every field below either names the old project, embeds the old resource id,
// or is unique per machine. Each one is a SILENT failure if missed: the restore
// succeeds and the copy quietly shares something with the original.
//
// Postgres does not come through here: createPostgresFromClone
// (packages/pg/src/postgres.ts) builds its config and, unlike a row rewrite,
// creates its container, which a postgres needs and an app or worker does
// not (their start paths call ensureCreated themselves). A queue does not
// either: it has no container and no port (its hostPort is the unused 0 that
// createQueueResource in routes.ts writes), so it keeps its config verbatim
// rather than being handed a port nothing will ever bind.
//
// Ports come from each kind's own range (APP_PORT_RANGE, WORKER_PORT_RANGE),
// never a range of this file's own: an earlier version allocated every kind
// from 15000 to 19999, which put a restored postgres below the range every
// other postgres lives in, and an app or worker inside it.
//
// Two things are deliberately NOT rewritten, and both are the restore
// silently losing something if they were:
//
// - durableObjectUniqueKeyModifier keeps the snapshot's value. workerd
//   derives every object's storage identity from it (uniqueKeyFor,
//   packages/worker/src/worker.ts): the directory under .../<worker>/do/ AND
//   the per-object sqlite file name inside it. An earlier version set it to
//   the new resource id and renamed the directory to match, which kept the
//   directory and orphaned every file in it (issue #175): the restored worker
//   came up with an empty Counter beside the original's 8 KB one.
// - databaseResourceId is remapped through `idMap`, the snapshot's resource
//   ids to the restored rows' ids, rather than kept. Kept, a restored app
//   stayed bound to the SOURCE project's database (issue #176), writing into
//   the original from a project that claims to be a copy of it.
async function rewriteConfig(
  ctx: DaemonContext,
  config: ResourceConfig,
  projectName: string,
  resourceName: string,
  idMap: ReadonlyMap<string, string>
): Promise<ResourceConfig> {
  if ('queueToken' in config) {
    const hostPort = await allocateHostPort(ctx.store, WORKER_PORT_RANGE.from, WORKER_PORT_RANGE.to)
    return {
      ...config,
      containerName: `hobby-${projectName}-${resourceName}`,
      hostPort,
      controlPort: await allocateHostPort(ctx.store, WORKER_PORT_RANGE.from, WORKER_PORT_RANGE.to, [hostPort]),
      queueToken: randomUUID(),
      hostname: `${resourceName}.${projectName}.${ctx.config.domain}`,
      databaseResourceId: remapDatabase(config.databaseResourceId, idMap, resourceName),
    }
  }

  if ('hostname' in config) {
    return {
      ...config,
      containerName: `hobby-${projectName}-${resourceName}`,
      hostPort: await allocateHostPort(ctx.store, APP_PORT_RANGE.from, APP_PORT_RANGE.to),
      hostname: `${resourceName}.${projectName}.${ctx.config.domain}`,
      databaseResourceId: remapDatabase(config.databaseResourceId, idMap, resourceName),
    }
  }

  return config
}

// A binding names a sibling in the same project (resolveDatabaseUrl,
// packages/app/src/app.ts), and a snapshot captures the whole project, so a
// bound id with no entry in the map is a manifest this code does not
// understand. Refusing beats the alternative of restoring the app unbound
// and letting it fail at its first query with no mention of why.
function remapDatabase(
  databaseResourceId: ResourceId | null,
  idMap: ReadonlyMap<string, string>,
  resourceName: string
): ResourceId | null {
  if (databaseResourceId === null) {
    return null
  }
  const mapped = idMap.get(databaseResourceId)
  if (mapped === undefined) {
    throw new HobbyError(
      'internal',
      `${resourceName} is bound to database ${databaseResourceId}, which is not in the snapshot`,
      'the snapshot manifest is inconsistent; take a fresh snapshot of the source project'
    )
  }
  return mapped as ResourceId
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

// The destructive variant: the project's data directory is replaced by the
// snapshot's, under the same project and the same resource ids.
//
// Resource ids, not just names, must match the snapshot exactly, and a
// project whose resource set has changed since is refused. Same ids is what
// makes this restore need none of the rewriting a restore into a new project
// does (rewriteConfig above): ports, container names, hostnames, queue
// tokens and database bindings are already the ones on disk, and Durable
// Object storage keys never change in either shape (rewriteConfig's comment). A resource added since the snapshot has no data
// in it and would be silently emptied; one deleted since has no row to
// restore it into. Guessing at either is how a restore quietly loses
// something, so the answer for a changed project is `--as`, beside it.
//
// Restores data, not configuration. Each row keeps its current config, which
// means its current image: a worker's or app's image is a timestamped tag
// (workerTag, packages/worker/src/worker.ts) that may since have been
// pruned, and the snapshot never captured the image itself. Code comes back
// by deploying it, data comes back from here.
//
// Order, and why:
//   1. Clone the snapshot into a staging directory beside the live one. The
//      project is still running and untouched; this is the slow step on a
//      filesystem without reflinks, and nothing is down while it runs.
//   2. Hold the project asleep and quiesce it, with the same guard and the
//      same fail-loudly rule a snapshot uses (quiesce above).
//   3. Rename the live directory aside, rename staging into its place. Both
//      renames are within projects/, so on one filesystem, so atomic, and the
//      pre-restore data is never copied or deleted on the way. If the second
//      rename fails, the first is undone.
//   4. Resume what was running, on the restored data.
//   5. Only when every resumed resource came back is the set-aside data
//      deleted. Until then it stays at <project>.pre-restore-<id> in
//      projects/, a name validateName (packages/core/src/names.ts) can never
//      produce for a project, and its path is returned to the caller.
//
// A daemon that dies between steps 3 and 5 leaves both directories on disk,
// which is the point: nothing in this sequence is the only copy of anything
// until the restore has been seen to work.
async function restoreInPlace(ctx: DaemonContext, found: FoundSnapshot, opts: RestoreOptions): Promise<RestoreResult> {
  const id = found.manifest.snapshotId
  const name = found.manifest.project.name
  const project = ctx.store.getProjectByName(name)
  if (project === null) {
    throw new HobbyError(
      'project_not_found',
      `project ${name} no longer exists, so there is nothing to restore over`,
      `restore it as a new project instead: hobby snapshot restore ${name} ${id} --as ${name}`
    )
  }
  // A released project's data directory belongs to the user's own compose
  // stack (ejectRoute with release, packages/cli/src/daemon/routes.ts), and
  // may be open in a postgres hobby did not start and cannot stop.
  if (project.releasedAt != null) {
    throw new HobbyError(
      'conflict',
      `project ${name} was released and is no longer managed by hobby`,
      `run \`hobby adopt ${name}\` first, after stopping the stack it was released to`
    )
  }

  const current = ctx.store.listResources(project.id)
  const snapshotIds = new Set(found.manifest.resources.map((entry) => entry.id))
  const currentIds = new Set(current.map((resource) => resource.id))
  const added = current.filter((resource) => !snapshotIds.has(resource.id)).map((resource) => resource.name)
  const removed = found.manifest.resources.filter((entry) => !currentIds.has(entry.id)).map((entry) => entry.name)
  if (added.length > 0 || removed.length > 0) {
    const changes = [
      ...(added.length > 0 ? [`added since: ${added.join(', ')}`] : []),
      ...(removed.length > 0 ? [`removed since: ${removed.join(', ')}`] : []),
    ]
    throw new HobbyError(
      'conflict',
      `project ${name} no longer has the resources snapshot ${id} was taken of (${changes.join('; ')})`,
      `restore it beside the original instead: hobby snapshot restore ${name} ${id} --as <new-name>`
    )
  }

  const liveDir = join(ctx.paths.projectsDir, name)
  // The copy and every removal below go through tree-ops.ts: on Linux with a non-root
  // daemon, a PGDATA (and a worker's state directory) belongs to a container
  // user, and the native operation is refused.
  const ops = treeOpsFor(ctx, [...found.manifest.resources, ...current])
  const stagingDir = `${liveDir}.restoring-${id}`
  const asideDir = `${liveDir}.pre-restore-${id}`

  // Never deleted on our own initiative: a directory under this name is the
  // pre-restore data of an earlier in-place restore that did not finish, and
  // it may be the only copy of it.
  if (await pathExists(asideDir)) {
    throw new HobbyError(
      'conflict',
      `${asideDir} already exists`,
      'it holds the data an earlier in-place restore replaced and did not finish with. Move it somewhere safe, or delete it once you know nothing in it is needed'
    )
  }

  // A staging directory, by contrast, was never swapped in, so it is a
  // leftover from a restore that died during step 1 and holds nothing that
  // is not also in the snapshot. cloneTree refuses a destination that exists
  // (assertDestinationAbsent, packages/core/src/copy.ts), so it goes.
  await ops.remove(stagingDir)
  try {
    await ops.clone(join(found.dir, 'data'), stagingDir)
  } catch (err: unknown) {
    await ops.remove(stagingDir)
    throw err
  }

  const liveExisted = await pathExists(liveDir)
  // Same reason as takeSnapshot's `stopped`: filled by onStopped as quiesce
  // goes, so a quiesce that throws partway still resumes what it stopped.
  const stopped: ResourceId[] = []
  let restartFailures: string[] = []
  let release: ReleaseHold | null = null
  try {
    release = holdProjectAsleep(ctx, project.id, project.name, 'a restore')
    await quiesce(ctx, project, { ...opts.quiesce, onStopped: (resourceId) => stopped.push(resourceId) })

    if (liveExisted) {
      await rename(liveDir, asideDir)
    }
    try {
      await rename(stagingDir, liveDir)
    } catch (err: unknown) {
      if (liveExisted) {
        await rename(asideDir, liveDir)
      }
      throw err
    }
  } catch (err: unknown) {
    await ops.remove(stagingDir)
    throw err
  } finally {
    // resume never throws (its own comment above), which is what makes an
    // unguarded await safe in a finally that may be carrying an error.
    const failed = new Map<string, string>()
    restartFailures = await resume(ctx, stopped, failed)
    for (const failure of restartFailures) {
      console.error(`restore: ${failure}`)
    }
    release?.(failed)
  }

  let preRestoreDir: string | null = liveExisted ? asideDir : null
  if (preRestoreDir !== null && restartFailures.length === 0) {
    try {
      await ops.remove(preRestoreDir)
      preRestoreDir = null
    } catch (err: unknown) {
      // ops.remove retries as root in a container when the daemon is
      // refused (tree-ops.ts), so this fails only if that fails too: no
      // local image, or Docker unreachable. The restore itself has
      // succeeded by now; the leftover is reported, not turned into a
      // failure.
      console.error(`restore: could not remove ${preRestoreDir}: ${errorMessage(err)}`)
    }
  }

  const resources = ctx.store.listResources(project.id)
  return { project, resources, restartFailures, preRestoreDir }
}

export async function restoreSnapshot(
  ctx: DaemonContext,
  id: string,
  opts: RestoreOptions
): Promise<RestoreResult> {
  const found = await findSnapshot(ctx, id)
  if (found === null) {
    throw new HobbyError('resource_not_found', `no snapshot ${id}`, 'run `hobby snapshot ls <project>`')
  }
  if (opts.inPlace === true) {
    return restoreInPlace(ctx, found, opts)
  }

  const target = opts.as ?? `${found.manifest.project.name}-restored`
  validateName(target)
  if (ctx.store.getProjectByName(target) !== null) {
    throw new HobbyError('name_taken', `a project named ${target} already exists`, 'pass a different --as name')
  }

  // The same check branch.ts's preflight makes, for the same reason: nothing
  // in the store owns this path (the check above), so whatever is there was
  // left by something else, most often a project removed while part of its
  // tree could not be. cloneTree refuses an existing destination on its own,
  // but as a plain Error that reached the CLI as a bare "internal error"
  // (issue #178); naming the path, and the fact that no project owns it, is
  // what makes it something the user can act on.
  const targetDir = join(ctx.paths.projectsDir, target)
  if (await pathExists(targetDir)) {
    throw new HobbyError(
      'conflict',
      `${targetDir} already exists, but no project named ${target} does`,
      'it is left over from something else; move it aside or pass a different --as name'
    )
  }

  return createInFleet(ctx, target, {
    make: (projectId) => restoreAs(ctx, found, target, targetDir, projectId),
    async undo() {
      if (opts.remove === undefined) throw new Error(`nothing was given to remove ${target} with`)
      await opts.remove(ctx, target)
    },
  })
}

async function restoreAs(ctx: DaemonContext, found: FoundSnapshot, target: string, targetDir: string, projectId: string | undefined): Promise<RestoreResult> {
  // Through tree-ops.ts so a PGDATA keeps its container owner and mode.
  await treeOpsFor(ctx, found.manifest.resources).clone(join(found.dir, 'data'), targetDir)

  const project = ctx.store.createProject({
    name: target,
    sleepAfterSeconds: found.manifest.project.sleepAfterSeconds,
    ...(projectId === undefined ? {} : { id: projectId }),
  })
  // The same data as the project it came from, so the same IP allowlist
  // (the 2026-11-17 allowlist amendment in docs/proxy/CLAUDE.md), copied from
  // that project as it is now. The manifest does not record one, so a
  // snapshot restored after its project was deleted comes back open; the
  // amendment says so.
  const source = ctx.store.getProjectByName(found.manifest.project.name)
  if (source?.allowlist != null) {
    ctx.store.setProjectAllowlist(project.id, [...source.allowlist])
  }

  // Two passes. Every row is created first so that `idMap` (snapshot id to
  // restored id) is complete before any config is rewritten: an app's
  // databaseResourceId names a postgres that may come later in the manifest
  // than the app does, and rewriting it in manifest order would find no
  // entry for it.
  const idMap = new Map<string, string>()
  const resources: Resource[] = []
  const pending: Array<{ entry: SnapshotResourceEntry; id: string }> = []
  for (const entry of found.manifest.resources) {
    // A postgres is the one kind whose start needs a container to exist
    // already (startPostgres calls runtime.start and nothing else), so it
    // gets a real container, created and left stopped, bound to the cloned
    // data directory above. Recording only a row was the first version of
    // this, and every wake of the restored database then failed with "No
    // such container". createPostgresFromClone's comment has the rest.
    if (entry.kind === 'postgres' && 'dataDir' in entry.config) {
      const restored = await createPostgresFromClone(ctx, { project, name: entry.name, source: entry.config })
      idMap.set(entry.id, restored.id)
      resources.push(restored)
      continue
    }

    // Created with the snapshot's config; the rewrite below replaces it once
    // every id is known.
    const created = ctx.store.createResource({
      projectId: project.id,
      kind: entry.kind,
      name: entry.name,
      config: entry.config,
    })
    idMap.set(entry.id, created.id)
    pending.push({ entry, id: created.id })
  }

  for (const { entry, id } of pending) {
    ctx.store.updateResourceConfig(id, await rewriteConfig(ctx, entry.config, target, entry.name, idMap))

    // Never `running`: nothing has been started, and a row claiming otherwise
    // is exactly the lie reconcile.ts exists to catch.
    // A queue is `running` from creation and forever, and an app or worker
    // that had never been deployed has no image to wake with: both keep the
    // state they were snapshotted in. Anything else rests asleep and is
    // created on its first wake (ensureCreated in the app and worker start
    // paths).
    const keepsState = entry.kind === 'queue' || entry.stateAtSnapshot === 'undeployed'
    ctx.store.setResourceState(id, keepsState ? entry.stateAtSnapshot : 'sleeping')

    const reloaded = ctx.store.getResource(id)
    if (reloaded !== null) {
      resources.push(reloaded)
    }
  }

  return { project, resources, restartFailures: [], preRestoreDir: null }
}
