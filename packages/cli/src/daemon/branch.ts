// Branching a project: a new project whose postgres resources start from a
// clone of the source's data directories. Phase 1.5, issue #19.
//
// The mechanism is the one docs/branching/research/2026-08-07-cloning-a-
// stopped-data-directory.md proposed, not ADR 0005's `CREATE DATABASE ...
// STRATEGY = FILE_COPY`: a cleanly stopped PGDATA is internally consistent,
// so it can be cloned at the filesystem level (cloneTree, packages/core/src/
// copy.ts, the same primitive snapshots use) and started as a new instance.
// That needs no SQL and no particular Postgres version, and on a platform
// whose resting state is asleep, most sources are already stopped.
//
// An awake source is quiesced first, through the exact quiesce and resume
// snapshots use (packages/cli/src/daemon/snapshots.ts), and the pause is
// measured and reported. What is deliberately NOT done is clone a running
// data directory and rely on PostgreSQL 18 to make that safe: the root
// CLAUDE.md says that path must be benchmarked before it is relied on, and
// it has not been. A reflink copy of a running PGDATA is not atomic across
// files, so the result would be a torn directory that may well start, and
// would be wrong in a way nobody sees until much later.
//
// Destroying a branch is the existing `hobby rm <branch>`, because a branch
// is an ordinary project the moment this returns. Since 2026-11-17 the
// branch records its parent (Project.parentId) and may carry an expiry
// (Project.expiresAt): reset.ts resets a branch to its parent, expiry.ts
// deletes expired branches, schema-diff.ts compares schemas. Removing the
// source still never touches a branch (each owns its own copy); the parent
// id simply stops resolving.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  HobbyError,
  validateName,
  type CloneMechanism,
  type CloneResult,
  type PostgresResource,
  type Project,
  type Resource,
  type ResourceId,
} from '@hobby.sh/core'
import { createPostgresFromClone } from '@hobby.sh/pg'
import { holdProjectAsleep, type DaemonContext, type ReleaseHold } from './context.js'
import { createInFleet } from './fleet/index-node.js'
import { quiesce, resume, type QuiesceOptions } from './snapshots.js'
import { treeOpsFor } from './tree-ops.js'

export interface BranchOptions {
  // The pinned-project guard's explicit override. See assertPauseAllowed.
  allowPause?: boolean
  // When the expiry sweep may delete the branch (expiry.ts). Absent or null
  // means never, which is the default: expiry is opt-in.
  expiresAt?: Date | null
  // Forwarded to quiesce, so a test can supply a guard instead of the real
  // pg_stat_activity check and skip the real two-second retry wait.
  quiesce?: QuiesceOptions
  // Test seams. Production uses treeOpsFor's clone (tree-ops.ts: cloneTree,
  // retried as root in a container when the daemon is refused) and Date.now.
  clone?: (src: string, dst: string) => Promise<CloneResult>
  now?: () => number
}

export interface BranchResult {
  project: Project
  resources: Resource[]
  // 'copy' if any resource degraded to a byte copy (ext4), since one slow
  // resource is enough to make the whole branch a full copy's cost on disk.
  clone: CloneMechanism
  // The names of the source's resources that were stopped for the clone and
  // started again afterwards. Empty for a source that was already asleep.
  paused: string[]
  // Wall time from the start of quiescing to the end of resuming, so an
  // upper bound: it includes quiesce's idle check, during which the source
  // was still serving. Null when nothing was paused.
  pausedMs: number | null
  // Source resources that did not come back after the clone. The branch is
  // still good (the clone was complete before resume began), so these are
  // reported rather than thrown, the same split takeSnapshot makes. The
  // store already records each of them as `failed`, because startPostgres
  // does that itself on any failed start.
  resumeFailures: string[]
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isPostgres(resource: Resource): resource is PostgresResource {
  return resource.kind === 'postgres'
}

// A pinned project (sleepAfterSeconds === null, the same test the
// hibernator's tick uses before anything else, packages/cli/src/daemon/
// hibernator.ts) is one its operator has said must stay awake, and the
// daemon honours that even across its own restart (resourcesToStopOnShutdown,
// packages/cli/src/daemon/server.ts, leaves pinned projects running).
// Branching one with anything running would stop it for the length of the
// clone, which on ext4 is the length of a full byte copy. That is exactly the
// interruption pinning exists to prevent, so it takes an explicit yes rather
// than happening as a side effect of an unrelated command.
//
// Only a pinned project with something RUNNING is refused. A pinned project
// that is fully asleep (stopped by hand with `hobby sleep`) pauses nothing,
// and an unpinned one has already agreed to be stopped whenever it goes
// idle, so neither needs the flag.
export function assertPauseAllowed(
  source: Project,
  running: Resource[],
  allowPause: boolean,
  what: string = 'branching it',
  howLong: string = 'for the length of the clone'
): void {
  if (source.sleepAfterSeconds !== null || running.length === 0 || allowPause) {
    return
  }
  throw new HobbyError(
    'conflict',
    `project ${source.name} is pinned awake, and ${what} would stop ${running.map((r) => r.name).join(', ')} ${howLong}`,
    'pass --allow-pause (API: "allowPause": true) to accept the pause, or `hobby sleep` it first'
  )
}

// The same refusal preflight makes for the source, shared with reset.ts,
// which clones from a parent exactly as a branch clones from its source.
export function refuseReleasedSource(source: Project): void {
  if (source.releasedAt !== null) {
    throw new HobbyError(
      'conflict',
      `project ${source.name} was released and is no longer managed by hobby`,
      `run \`hobby adopt ${source.name}\` first, after stopping the stack you started from its compose file`
    )
  }
}

// The resources a clone may be taken of: every one a postgres, and every
// one at rest or running. Shared with reset.ts for its parent, which is a
// clone source in exactly the sense a branch's source is. See preflight
// below for why each refusal exists.
export function cloneableSourceResources(ctx: DaemonContext, source: Project): PostgresResource[] {
  const all = ctx.store.listResources(source.id)
  if (all.length === 0) {
    throw new HobbyError('usage', `project ${source.name} has no resources, so there is nothing to branch`, 'use `hobby new <name> --empty` for an empty project')
  }

  // Postgres only, for now, and refused rather than skipped. Every other kind
  // carries state that is keyed to the resource's identity rather than its
  // directory: a worker's Durable Object storage is named after its resource
  // id (worker.ts's uniqueKeyFor), a queue's consumer binding and a worker's
  // queue token are ids and secrets that must not be shared with the source,
  // and an app or worker hostname is a routed Caddy name. restoreSnapshot's
  // rewriteConfig (snapshots.ts) shows how large that rewrite surface is,
  // and each missed field there is a silent failure. Quietly leaving those resources out would instead produce a
  // branch that looks complete and is not. A branch that refuses is the
  // honest first version; one that handles them is a later, separate change.
  const other = all.filter((resource) => resource.kind !== 'postgres')
  if (other.length > 0) {
    throw new HobbyError(
      'usage',
      `branching copies postgres resources only, and ${source.name} also holds ${other.map((r) => `${r.name} (${r.kind})`).join(', ')}`,
      'branching projects with apps, workers or queues is not supported yet'
    )
  }
  const resources = all.filter(isPostgres)

  // Only the two resting states are safe to reason about. `starting` and
  // `stopping` are a container mid-transition, which is neither a clean stop
  // to clone nor a running instance quiesce knows how to stop (it only
  // stops `running`), and `failed` means the store does not know what the
  // container is doing. Refusing is cheap: each of these resolves on its own
  // in seconds, or with a `hobby wake`/`hobby sleep`.
  const unsettled = resources.filter((resource) => resource.state !== 'running' && resource.state !== 'sleeping')
  if (unsettled.length > 0) {
    throw new HobbyError(
      'conflict',
      `cannot branch ${source.name} while ${unsettled.map((r) => `${r.name} is ${r.state}`).join(', ')}`,
      'retry once it is running or asleep'
    )
  }
  return resources
}

// Every check that can refuse the request, run before anything is written
// or stopped. Returns the source and its postgres resources.
function preflight(ctx: DaemonContext, sourceName: string, targetName: string, allowPause: boolean): {
  source: Project
  resources: PostgresResource[]
} {
  validateName(targetName)

  const source = ctx.store.getProjectByName(sourceName)
  if (source === null) {
    throw new HobbyError('project_not_found', `no project named ${sourceName}`, 'run `hobby ls` to see what exists')
  }

  // A released project's data directory belongs to whatever the user started
  // from the compose file eject gave them, and may be open in a Postgres this
  // daemon does not know about. Cloning it would be cloning a live directory
  // with nothing able to quiesce it.
  refuseReleasedSource(source)

  if (ctx.store.getProjectByName(targetName) !== null) {
    throw new HobbyError('name_taken', `a project named ${targetName} already exists`, 'pick a different name for the branch')
  }

  // Nothing in the store owns this path (the check above), so whatever is
  // there was left by something else: a project removed while its data
  // directory could not be, or a directory someone made by hand. Refusing
  // is the only safe answer. Cloning into it would fail anyway (cloneTree
  // refuses an existing destination), but the cleanup after that failure
  // would then remove a directory this call never created. Checking here,
  // before anything is written, is what makes "everything under this path
  // is ours" true for the cleanup in discardBranch.
  const targetDir = join(ctx.paths.projectsDir, targetName)
  if (existsSync(targetDir)) {
    throw new HobbyError(
      'conflict',
      `${targetDir} already exists, but no project named ${targetName} does`,
      'it is left over from something else; move it aside or pick a different name'
    )
  }

  const resources = cloneableSourceResources(ctx, source)

  assertPauseAllowed(
    source,
    resources.filter((resource) => resource.state === 'running'),
    allowPause
  )

  return { source, resources }
}

interface RestMark {
  lastActiveAt: number | null
}

// Called twice around the clone: once to prove every source container is
// really stopped before a byte is copied, and once to prove nothing woke it
// while the copy ran. The store's `sleeping` is not trusted on its own for
// the first question, because the store can be wrong about a container
// (reconcile.ts exists for exactly that), and a clone of a data directory a
// live Postgres is writing is the one failure here that nothing downstream
// would catch.
//
// The second question matters because nothing stops a wake during a clone:
// the proxy wakes on connect, and a clone on ext4 can run for minutes. A
// wake that finished bumps lastActiveAt (startPostgres touches it on every
// successful start, and nothing else writes it for a postgres), and one
// still in flight shows as a running container or a non-sleeping state.
// Either way the copy may be torn, so the whole branch is discarded.
// (Since 2026-11-18 a source that was awake is held asleep for its clone,
// cloneSourceAtRest below, so this catches a wake only of a source that was
// asleep to begin with, or one that slipped in before the hold.)
export async function assertAtRest(ctx: DaemonContext, resources: PostgresResource[], marks?: Map<ResourceId, RestMark>): Promise<Map<ResourceId, RestMark>> {
  const next = new Map<ResourceId, RestMark>()
  for (const original of resources) {
    const current = ctx.store.getResource(original.id)
    const status = await ctx.runtime.inspect(original.config.containerName)
    const lastActiveAt = current?.lastActiveAt?.getTime() ?? null
    const before = marks?.get(original.id)
    const woke = before !== undefined && before.lastActiveAt !== lastActiveAt
    if (current === null || current.state !== 'sleeping' || status.running || woke) {
      throw new HobbyError(
        'conflict',
        marks === undefined
          ? `${original.name} is not stopped, so its data directory cannot be cloned safely`
          : `${original.name} was woken while it was being cloned, so the copy may be torn and was discarded`,
        'retry the branch; nothing was created'
      )
    }
    next.set(original.id, { lastActiveAt })
  }
  return next
}

export interface CloneAtRestOptions {
  // Where each source resource's data directory is cloned to. Must not exist
  // (cloneTree refuses an existing destination).
  destination: (resource: PostgresResource) => string
  // Prefixes the console line logged for a source that did not come back.
  label: string
  quiesce?: QuiesceOptions
  clone: (src: string, dst: string) => Promise<CloneResult>
  now: () => number
}

export interface CloneAtRestResult {
  clone: CloneMechanism
  paused: string[]
  pausedMs: number | null
  resumeFailures: string[]
}

// The clone sequence branching has always used, lifted out so reset.ts
// clones a parent through exactly the same steps rather than a second copy
// of them: quiesce what is running (the caller has already applied the
// pinned guard), prove every source container is stopped, clone, prove
// nothing woke during the clone, then resume. The source's pause is the
// clone and nothing more. A throw from here leaves whatever was cloned
// before it for the caller to remove, since only the caller knows whether
// those destinations are its own.
export async function cloneSourceAtRest(
  ctx: DaemonContext,
  source: Project,
  resources: PostgresResource[],
  opts: CloneAtRestOptions
): Promise<CloneAtRestResult> {
  const running = resources.filter((resource) => resource.state === 'running')
  const stopped: ResourceId[] = []
  const mechanisms: CloneMechanism[] = []
  let pausedMs: number | null = null
  let resumeFailures: string[] = []

  // An awake source is held asleep from before its stop until after its
  // resume (Phase A3, 2026-11-18), the hold a settings change and a snapshot
  // take. Without it a client connecting mid-clone woke the source, which
  // failed the branch (assertAtRest below discards a copy whose source
  // woke). With it the client waits on the fence (buildWake, context.ts) and is served by
  // the resumed source, bounded by the proxy's wakeTimeoutMs: a slow copy
  // (ext4, a large source) can outlast that, and that client then gets the
  // proxy's wake timeout instead of tearing the branch. A source that was
  // asleep is not held: nothing restarts it, and a wake during its clone is
  // still caught by assertAtRest as before. Taken outside the try, so a
  // refusal (another operation holds the source) has stopped nothing.
  const release: ReleaseHold | null =
    running.length > 0 ? holdProjectAsleep(ctx, source.id, source.name, `a ${opts.label}`) : null
  const failed = new Map<string, string>()

  const pauseStartedAt = running.length > 0 ? opts.now() : null
  try {
    if (running.length > 0) {
      await quiesce(ctx, source, { ...opts.quiesce, onStopped: (id) => stopped.push(id) })
    }
    const marks = await assertAtRest(ctx, resources)
    for (const resource of resources) {
      const result = await opts.clone(resource.config.dataDir, opts.destination(resource))
      mechanisms.push(result.mechanism)
    }
    await assertAtRest(ctx, resources, marks)
  } finally {
    // Resumed before the caller makes anything of the clone, so the
    // source's pause is the clone and nothing more. Safe to await here for
    // the same reason takeSnapshot's finally is: resume collects start
    // failures rather than throwing them.
    resumeFailures = await resume(ctx, stopped, failed)
    release?.(failed)
    // Logged as well as returned: when the clone itself failed, the error
    // propagating from the try above replaces the return value, and a
    // source that did not come back must not go unmentioned.
    for (const failure of resumeFailures) {
      console.error(`${opts.label}: ${failure}`)
    }
    if (pauseStartedAt !== null) {
      pausedMs = opts.now() - pauseStartedAt
    }
  }

  return {
    clone: mechanisms.includes('copy') ? 'copy' : 'reflink',
    paused: running.map((resource) => resource.name),
    pausedMs,
    resumeFailures,
  }
}

// Undoes a branch that did not finish: the containers and network made for
// it, the rows, and the cloned files. Everything here was created by this
// call and nothing else, which preflight's directory check and the early
// createProject (which reserves the name) are what guarantee.
//
// Usually the clone's files are the daemon's own and a plain rm works. When
// the clone needed the container fallback (a non-root daemon on Linux,
// tree-ops.ts) they kept the source's container owner, so the removal goes
// through the same fallback.
async function discardBranch(ctx: DaemonContext, project: Project, source: Resource[]): Promise<string[]> {
  const failures: string[] = []
  const resources = ctx.store.listResources(project.id)
  const ops = treeOpsFor(ctx, [...resources, ...source])
  for (const resource of resources) {
    try {
      await ctx.runtime.remove(resource.config.containerName)
    } catch (err) {
      failures.push(`remove container ${resource.config.containerName}: ${errorMessage(err)}`)
    }
  }
  try {
    await ctx.runtime.removeNetwork(project.networkName)
  } catch (err) {
    failures.push(`remove network ${project.networkName}: ${errorMessage(err)}`)
  }
  ctx.store.deleteProject(project.id)
  const dir = join(ctx.paths.projectsDir, project.name)
  try {
    await ops.remove(dir)
  } catch (err) {
    failures.push(`remove ${dir}: ${errorMessage(err)}`)
  }
  return failures
}

export async function branchProject(
  ctx: DaemonContext,
  sourceName: string,
  targetName: string,
  opts: BranchOptions = {}
): Promise<BranchResult> {
  const { source, resources } = preflight(ctx, sourceName, targetName, opts.allowPause === true)
  // On a fleet node the name is reserved in the index for as long as the
  // clone takes (ADR 0024 F4).
  return createInFleet(ctx, targetName, {
    make: (id) => makeBranch(ctx, source, resources, targetName, opts, id),
    undo: async (made) => {
      const leftovers = await discardBranch(ctx, made.project, resources)
      if (leftovers.length > 0) throw new Error(leftovers.join('; '))
    },
  })
}

async function makeBranch(
  ctx: DaemonContext,
  source: Project,
  resources: PostgresResource[],
  targetName: string,
  opts: BranchOptions,
  id: string | undefined
): Promise<BranchResult> {
  const now = opts.now ?? Date.now
  const sourceName = source.name
  const clone = opts.clone ?? treeOpsFor(ctx, resources).clone

  // Created first, before anything is cloned, so the name is reserved for the
  // whole of what may be a minutes-long copy on ext4. Created last, a
  // concurrent `hobby new <same name>` could land in the middle, and this
  // call's own failure cleanup would then remove that project's directory.
  //
  // The box-wide default, never the source's policy: a branch is for
  // experiments, and inheriting a pin would keep a throwaway copy awake
  // forever. This is the same value `hobby new` without --pin gets
  // (createProjectRoute, routes.ts).
  //
  // The parent is recorded by id (Project.parentId's comment has why), and
  // the expiry only if the caller asked for one.
  const project = ctx.store.createProject({
    name: targetName,
    sleepAfterSeconds: ctx.config.sleepAfterSeconds,
    parentId: source.id,
    expiresAt: opts.expiresAt ?? null,
    ...(id === undefined ? {} : { id }),
  })
  // A branch holds the same data and the same passwords as its source, so
  // it starts with the source's IP allowlist, copied now. A copy, not a
  // link: each project's list changes on its own after this (the 2026-11-17
  // allowlist amendment in docs/proxy/CLAUDE.md).
  if (source.allowlist != null) {
    ctx.store.setProjectAllowlist(project.id, [...source.allowlist])
  }

  try {
    const cloned = await cloneSourceAtRest(ctx, source, resources, {
      destination: (resource) => ctx.paths.resourcePath(targetName, resource.name, 'pgdata'),
      label: 'branch',
      ...(opts.quiesce === undefined ? {} : { quiesce: opts.quiesce }),
      clone,
      now,
    })

    const created: Resource[] = []
    for (const resource of resources) {
      created.push(await createPostgresFromClone(ctx, { project, name: resource.name, source: resource.config }))
    }

    return {
      project,
      resources: created,
      clone: cloned.clone,
      paused: cloned.paused,
      pausedMs: cloned.pausedMs,
      resumeFailures: cloned.resumeFailures,
    }
  } catch (err: unknown) {
    const leftovers = await discardBranch(ctx, project, resources)
    if (leftovers.length > 0) {
      throw new HobbyError(
        'internal',
        `branching ${sourceName} failed (${errorMessage(err)}), and cleaning up the partial branch also failed: ${leftovers.join('; ')}`,
        `the ${targetName} project record is gone, but a container, network or directory may remain and need removing by hand`
      )
    }
    throw err
  }
}
