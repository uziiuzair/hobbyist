// The exact route list from the task brief, dispatched by hand rather than
// through a framework (the global constraint is plain node:http, no web
// framework). Fixed, small and enumerable, a manual match is more legible
// here than a regex router would be, and it is the only place in the
// package that needs to know the URL shape at all.
//
// Every handler either returns a { status, body } pair or throws. dispatch
// never catches: handleRequest is the single place that turns a throw into
// a wire-shaped error response, so every route gets identical error
// handling for free and none of them can accidentally diverge from it.

import { callerOf, matchRoute, type ProjectFinder, type RouteAccess, type RouteDef, type RouteResult } from './route-table.js'
import {
  addPerson,
  assertAdminInput,
  countAdmins,
  createAdmin,
  createOrg,
  getOrg,
  listChanges,
  listPeople,
  recordChange,
  type Access,
  addProjectToAssignment,
  assertAssignment,
  type Assignment,
  can,
  canSeeProject,
  describeAccess,
  describeAccessInFull,
  permissionInfo,
  permissionsOf,
  setAssignment,
  dropProjectEverywhere,
  type Permission,
  removePerson,
  resetPassword,
  roleOf,
  setAdmin,
  setAdminByEmail,
  setAdminPassword,
  setCliAccess,
  type Identity,
} from '@hobby.sh/identity'
import { ensureIdentity } from './identity.js'
import { replaceRecoveryRecipient } from './fleet/authority.js'
import { exportAuthority } from './fleet/export.js'
import { initFleet } from './fleet/init.js'
import { createInvite } from './fleet/invites.js'
import { isFleetMember, joinFleet } from './fleet/join.js'
import { fleetFault, fleetStatus } from './fleet/status.js'
import { reconcileIndex } from './fleet/index-loop.js'
import { conflictRefusal, createInFleet, listFleet, refusalElsewhere, releaseAfterDelete, requireDeletable, requirePlacementHere, thisNode } from './fleet/index-node.js'
import type { NameChange } from './fleet/index-view.js'
import { repairNames } from './fleet/names-repair.js'
import { allowVoter, demoteVoter, promoteVoters } from './fleet/voters.js'
import { leaveFleet } from './fleet/leave.js'
import { forgetProjects, removeNode } from './fleet/removal.js'
import { accessOfCaller } from './studio/authorize.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_PORT_BIND,
  HobbyError,
  guardFor,
  type ActivityGuardResult,
  canonicalAllowlist,
  openDatabaseReadOnly,
  validateName,
  type AppResource,
  type PostgresResource,
  type QueueConfig,
  type QueueResource,
  type ResourceId,
  type SqliteDatabase,
  type Store,
  type WorkerResource,
  type Project,
  type Resource,
} from '@hobby.sh/core'
import { createAppResource, deployApp, type AppSource } from '@hobby.sh/app'
import {
  connectionString,
  createPostgres,
  missingPreloads,
  realExtensionOps,
  refuseMissingPreloads,
  reportExtensions,
  runQuery,
  settingCatalog,
  settingsCommand,
  validateExtensionNames,
  validateSettings,
  type ExtensionReport,
} from '@hobby.sh/pg'
import {
  DEFAULT_RETENTION_SECONDS,
  MAX_RETENTION_SECONDS,
  MIN_RETENTION_SECONDS,
  decodeBody,
  depth as queueDepth,
  encodeBody,
  enqueue,
  openQueueDb,
  peek,
  purge,
  queueDbPath,
  type ContentType,
  type LeasedMessage,
  type PeekedMessage,
  type PeekedState,
} from '@hobby.sh/queue'
import {
  buildRunnerManifest,
  createWorkerResource,
  deployWorker,
  describeIgnored,
  ignoredEntries,
  type IgnoredKey,
  findWranglerManifest,
  resolveWorkerSourcePath,
} from '@hobby.sh/worker'
import { branchProject } from './branch.js'
import { parseExpiresInSeconds, setBranchExpiry } from './expiry.js'
import { resetBranch } from './reset.js'
import { applyPostgresSettings } from './pg-settings.js'
import { diffSchemas } from './schema-diff.js'
import { CLI_VERSION } from '../version.js'
import { listCrons } from './crons.js'
import { clearWakeRefusal, getOrCreateWake, waitForProjectAwakeable, wakeBoundDatabase, type DaemonContext } from './context.js'
import { readImportRequest, runImport } from './import.js'
import { runPreflight } from './preflight.js'
import { treeOpsFor } from './tree-ops.js'
import {
  deleteSnapshot,
  findSnapshot,
  type SnapshotManifest,
  listSnapshots,
  onlineSnapshotRefusal,
  restoreSnapshot,
  snapshotDir,
  takeOnlineSnapshot,
  takeSnapshot,
} from './snapshots.js'
import { toWireResource, toWireResources, toWireSnapshotManifest, type WireResource } from './wire.js'


const MAX_BODY_BYTES = 64 * 1024
// The enqueue route's own limit (issue #165): a single message may be
// MAX_MESSAGE_BYTES (128000) of body, and codec.ts's encoding plus the JSON
// envelope around it add to that, so the default 64 KB request limit made
// the documented message limit unreachable from the CLI and MCP. Generous
// rather than exact, because enqueue() itself is what refuses an oversized
// message with a message naming the real limit; this only has to let that
// request reach it.
const ENQUEUE_BODY_BYTES = 1024 * 1024
// Past this, an oversized request is cut off rather than drained: draining
// exists so a client gets the 400 instead of a reset socket, not so the
// daemon reads an unbounded stream to be polite.
const DRAIN_CEILING_BYTES = 8 * 1024 * 1024
const DEFAULT_LOG_TAIL = 200

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// An oversized body is drained and then refused at 'end' rather than
// destroyed mid-stream (issue #165): destroying the socket before the 4xx is
// written left the CLI reporting "cannot reach the hobby daemon: socket hang
// up" for a 70 KB `hobby queue send`, which is the wrong diagnosis for a
// request the daemon received perfectly well. The chunks past the limit are
// dropped, not buffered, so draining costs nothing but time, and
// DRAIN_CEILING_BYTES still cuts off a client that keeps going.
function readJsonBody(req: IncomingMessage, limit: number = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    let tooLarge = false

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      reject(err)
    }

    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (tooLarge || size > limit) {
        tooLarge = true
        chunks.length = 0
        if (size > DRAIN_CEILING_BYTES) {
          fail(new HobbyError('usage', `request body too large: more than ${DRAIN_CEILING_BYTES} bytes`, `the limit is ${limit} bytes`))
          req.destroy()
        }
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (settled) return
      if (tooLarge) {
        fail(new HobbyError('usage', `request body too large: ${size} bytes`, `the limit is ${limit} bytes`))
        return
      }
      if (chunks.length === 0) {
        settled = true
        resolve({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        settled = true
        resolve(parsed)
      } catch {
        fail(new HobbyError('usage', 'invalid JSON body', 'the request body must be valid JSON'))
      }
    })

    req.on('error', fail)
  })
}

function getProjectByNameOrThrow(ctx: DaemonContext, name: string): Project {
  const project = ctx.store.getProjectByName(name)
  if (project === null) {
    throw new HobbyError('project_not_found', `no project named ${name}`)
  }
  return project
}

function getResourceOrThrow(ctx: DaemonContext, id: string): Resource {
  const resource = ctx.store.getResource(id)
  if (resource === null) {
    throw new HobbyError('resource_not_found', `no resource with id ${id}`)
  }
  return resource
}

// The narrowing gate for the handful of routes that are genuinely
// Postgres-only: a connection string and an ad-hoc SQL query mean nothing
// for an app or a worker. Everything else in this file dispatches through
// the kind registry instead and never needs to know.
//
// `usage`, not `internal`: asking Studio for a connection string against an
// app is a reasonable mistake for a caller to make, and the message names
// the actual kind so the caller can see why.
function expectPostgres(resource: Resource, what: string): PostgresResource {
  if (resource.kind !== 'postgres') {
    throw new HobbyError(
      'usage',
      `resource ${resource.name} is a ${resource.kind}, and ${what} is only meaningful for a postgres resource`
    )
  }
  return resource
}

// The same narrowing gate as expectPostgres, for the handful of routes below
// that are genuinely queue-only: peeking, sending and purging messages, and
// setting retention, mean nothing for a postgres, app or worker resource.
function expectQueue(resource: Resource, what: string): QueueResource {
  if (resource.kind !== 'queue') {
    throw new HobbyError(
      'usage',
      `resource ${resource.name} is a ${resource.kind}, and ${what} is only meaningful for a queue`
    )
  }
  return resource
}

function getOwningProjectOrThrow(ctx: DaemonContext, resource: Resource): Project {
  const project = ctx.store.getProject(resource.projectId)
  if (project === null) {
    throw new HobbyError(
      'internal',
      `resource ${resource.id} has no owning project (project ${resource.projectId} is gone)`
    )
  }
  return project
}

// The one shape a sleep policy can take on the wire: null pins the project
// awake (the hibernator checks it before anything else and skips the
// project entirely), a positive whole number of seconds is the project's
// own idle threshold. `undefined` means the caller did not send the field
// at all, which createProjectRoute maps to the box-wide config default.
// Everything else, including fractions, zero, negatives and the string
// "null", is a usage error rather than a coercion: the difference between
// "sleeps aggressively" and "never sleeps" is not one a typo should cross.
function parseSleepAfterSeconds(raw: unknown, route: string): number | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw
  throw new HobbyError(
    'usage',
    'sleepAfterSeconds must be a positive whole number of seconds, or null to pin the project awake',
    `${route} expects { "sleepAfterSeconds": number | null }`
  )
}

async function createProjectRoute(ctx: DaemonContext, req: IncomingMessage): Promise<Project> {
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const name = fields['name']
  if (typeof name !== 'string' || name.length === 0) {
    throw new HobbyError('usage', 'name is required', 'POST /v1/projects expects { "name": string }')
  }
  validateName(name)
  refuseSleepPolicyForDeveloper(req, 'sleepAfterSeconds' in fields)
  const sleepAfterSeconds = parseSleepAfterSeconds(fields['sleepAfterSeconds'], 'POST /v1/projects')
  const on = fields['on']
  if (on !== undefined) {
    if (typeof on !== 'string' || on.length === 0) throw new HobbyError('usage', 'on must be a node of this fleet, by label or id')
    await requirePlacementHere(ctx, name, on)
  }
  return createInFleet(ctx, name, {
    make: async (id) =>
      ctx.store.createProject({
        name,
        sleepAfterSeconds: sleepAfterSeconds === undefined ? ctx.config.sleepAfterSeconds : sleepAfterSeconds,
        ...(id === undefined ? {} : { id }),
      }),
    undo: () => undoCreate(ctx, name),
  })
}

// The control surface for a policy the model has carried since Phase 1:
// Project.sleepAfterSeconds was always per-project in the store and in the
// hibernator (null means pinned, checked before anything else), but every
// project was created with the box-wide default and nothing could change it
// afterward. This route makes "this one project never sleeps, the rest of
// the box does" reachable without touching the wedge for any other project.
//
// An absent field means the daemon's own default (ctx.config.sleepAfterSeconds),
// the same rule createProjectRoute applies, so `hobby unpin` with no
// --sleep-after sends nothing and gets the box-wide value rather than
// whatever the CLI process resolved from its own env and cwd (issue #110).
// A box whose default is itself null has nothing to fall back to, and
// writing null would make unpin a no-op that reports success, so that one
// case asks for an explicit value.
async function setSleepPolicyRoute(ctx: DaemonContext, req: IncomingMessage, name: string): Promise<RouteResult> {
  const project = getProjectByNameOrThrow(ctx, name)
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  let sleepAfterSeconds: number | null
  if (!('sleepAfterSeconds' in fields)) {
    if (ctx.config.sleepAfterSeconds === null) {
      throw new HobbyError(
        'usage',
        'this box has no default idle threshold (sleepAfterSeconds is null in the daemon config), so pass one',
        'hobby unpin <project> --sleep-after <seconds>, or POST { "sleepAfterSeconds": number }'
      )
    }
    sleepAfterSeconds = ctx.config.sleepAfterSeconds
  } else {
    // parseSleepAfterSeconds returns undefined only for an absent field,
    // and the `in` check above has already handled that, so this is
    // number | null.
    sleepAfterSeconds = parseSleepAfterSeconds(fields['sleepAfterSeconds'], 'POST /v1/projects/:name/sleep-policy') ?? null
  }
  ctx.store.setProjectSleepAfterSeconds(project.id, sleepAfterSeconds)
  return { status: 200, body: { project: ctx.store.getProject(project.id) } }
}

// GET, POST and DELETE /v1/projects/:name/allowlist: which client addresses
// the wake-on-connect proxy accepts for this project (the 2026-11-17
// allowlist amendment in docs/proxy/CLAUDE.md). The list lives on the project
// row and the proxy reads it per connection (createProxyDeps), so a change
// applies to the next connection; sessions already open are not cut.
//
// POST adds and removes entries, canonicalised (core's canonicalAllowlist),
// so `10.1.2.3/8` is stored and removed as `10.0.0.0/8`. Adding to an open
// project restricts it. Removing the last entry leaves it restricted to the
// box itself: taking an address away must never open the project to every
// address. Only DELETE lifts the restriction, which is `hobby allow off`.
async function setAllowlistRoute(ctx: DaemonContext, req: IncomingMessage, name: string): Promise<RouteResult> {
  const route = 'POST /v1/projects/:name/allowlist'
  const expects = `${route} expects { "add"?: string[], "remove"?: string[] }`
  const project = getProjectByNameOrThrow(ctx, name)
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const entriesOf = (raw: unknown, field: string): string[] => {
    if (raw === undefined) return []
    if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string')) {
      throw new HobbyError('usage', `${field} must be an array of strings`, expects)
    }
    return canonicalAllowlist(raw as string[])
  }
  const add = entriesOf(fields['add'], 'add')
  const remove = entriesOf(fields['remove'], 'remove')
  if (add.length === 0 && remove.length === 0) {
    throw new HobbyError('usage', 'nothing to change', expects)
  }
  const both = add.filter((entry) => remove.includes(entry))
  if (both.length > 0) {
    throw new HobbyError('usage', `${both.join(', ')} is both added and removed in one request`)
  }
  const current = project.allowlist ?? []
  const absent = remove.filter((entry) => !current.includes(entry))
  if (absent.length > 0) {
    throw new HobbyError(
      'not_found',
      `${absent.join(', ')} ${absent.length === 1 ? 'is' : 'are'} not on project ${project.name}'s allowlist`,
      current.length === 0 ? 'its allowlist is empty' : `it holds: ${current.join(', ')}`
    )
  }
  const next = canonicalAllowlist([...current.filter((entry) => !remove.includes(entry)), ...add])
  ctx.store.setProjectAllowlist(project.id, next)
  return { status: 200, body: { project: ctx.store.getProject(project.id) } }
}

// What a browser or curl reaches an app or worker at. With Caddy, its
// hostname over TLS; without, the daemon's own HTTP router on httpPort,
// which is the only thing listening (issue #94: the CLI used to print an
// https:// URL that refused connections on every box with Caddy off, which
// is the default).
function publicUrl(ctx: DaemonContext, resource: Resource): string | undefined {
  if (resource.kind !== 'app' && resource.kind !== 'worker') {
    return undefined
  }
  const { hostname } = resource.config
  return ctx.config.caddyEnabled ? `https://${hostname}` : `http://${hostname}:${ctx.config.httpPort}`
}

// The database a create or deploy body binds, by id (`databaseResourceId`)
// or by name within the project (`database`), as `hobby deploy --database`
// names it. Absent is undefined (keep what is there, for a deploy); an
// explicit null unbinds. A name or id that is not a postgres in this
// project is refused before anything is built.
function readDatabaseBinding(ctx: DaemonContext, project: Project, fields: Record<string, unknown>): ResourceId | null | undefined {
  const byId = fields['databaseResourceId']
  const byName = fields['database']
  if (byId === undefined && byName === undefined) {
    return undefined
  }
  if (byId === null || byName === null) {
    return null
  }
  const resources = ctx.store.listResources(project.id)
  const match =
    typeof byId === 'string'
      ? resources.find((r) => r.id === byId)
      : typeof byName === 'string'
        ? resources.find((r) => r.name === byName)
        : undefined
  if (match === undefined) {
    throw new HobbyError(
      'resource_not_found',
      `no resource ${typeof byName === 'string' ? `named ${byName}` : String(byId)} in project ${project.name}`,
      `--database names a postgres resource in the same project; run \`hobby ls\` to see them`
    )
  }
  if (match.kind !== 'postgres') {
    throw new HobbyError('usage', `--database must name a postgres resource, and ${match.name} is a ${match.kind}`)
  }
  return match.id
}

async function getProjectRoute(ctx: DaemonContext, req: IncomingMessage, name: string): Promise<RouteResult> {
  const project = getProjectByNameOrThrow(ctx, name)
  const resources = ctx.store.listResources(project.id)
  return { status: 200, body: { project: projectFor(req, project), resources: await toWireResources(ctx, resources) } }
}

// Best-effort teardown, same shape as destroyPostgres's own contract: every
// resource is deleted from the store regardless of whether its container or
// data directory actually came down cleanly (destroyPostgres guarantees
// that on its own), failures are collected rather than swallowed, and a
// single error naming all of them is thrown only after the project row
// itself is gone. Marking each resource `destroying` before tearing it down
// is what lets reconcile resume this exact operation if the daemon dies
// partway through it, see reconcile.ts.
// Exported for the branch expiry sweep (expiry.ts), which deletes an
// expired branch through exactly the teardown `hobby rm` runs rather than a
// second one.
export async function deleteProject(ctx: DaemonContext, name: string): Promise<void> {
  await deleteProjectRoute(ctx, name)
}

// Taking back a project that was only just made. Never refused for an index
// out of reach, as a delete is, because losing the index is one reason to be
// here: reconcile removes whatever record is left (ADR 0024 F4).
export async function undoCreate(ctx: DaemonContext, name: string): Promise<void> {
  const project = getProjectByNameOrThrow(ctx, name)
  try {
    await deleteLocalProject(ctx, project)
  } finally {
    await releaseAfterDelete(ctx, project)
  }
}

// On a fleet node the index is asked first and told last (ADR 0024 F4). The
// row goes even when the teardown reports failures, so the name is released
// then too.
async function deleteProjectRoute(ctx: DaemonContext, name: string): Promise<RouteResult> {
  const project = getProjectByNameOrThrow(ctx, name)
  await requireDeletable(ctx, project)
  try {
    return await deleteLocalProject(ctx, project)
  } finally {
    if (ctx.store.getProject(project.id) === null) await releaseAfterDelete(ctx, project)
  }
}

async function deleteLocalProject(ctx: DaemonContext, project: Project): Promise<RouteResult> {
  const name = project.name
  const resources = ctx.store.listResources(project.id)
  // A released project's data directory is open in the user's own compose
  // stack (issue #172): deleting it here destroyed the cluster they had just
  // ejected to, from under a running postgres. "I have left, now clean hobby
  // up" is the obvious next step after `hobby eject --release`, so it is
  // answered by forgetting the rows and hobby's own stopped containers, and
  // never by touching anything on disk.
  if (project.releasedAt != null) {
    return forgetReleasedProject(ctx, project, resources)
  }
  const failures: string[] = []

  for (const resource of resources) {
    ctx.store.setResourceState(resource.id, 'destroying')
    try {
      await ctx.kinds.get(resource.kind).destroy(ctx, resource)
    } catch (err) {
      failures.push(`${resource.name}: ${errorMessage(err)}`)
    }
  }

  // The project's network goes with it. Nothing else ever removed one, so
  // every project ever created left a network behind on the box: harmless
  // individually, and a growing list in `docker network ls` that the user
  // cannot attribute to anything still running. Attempted after the
  // containers, because a network with an attached container cannot be
  // removed, and collected rather than thrown for the same reason as the
  // resource failures above.
  try {
    await ctx.runtime.removeNetwork(project.networkName)
  } catch (err) {
    failures.push(`remove network ${project.networkName}: ${errorMessage(err)}`)
  }

  // Each kind removes what it owns (a postgres its data directory, a queue
  // its sqlite), and a worker deliberately leaves its Durable Object and
  // state directories behind on a single-resource rm (destroyWorker's
  // comment, packages/worker/src/worker.ts). Deleting the whole project is a
  // different instruction: the user typed the project's name to confirm
  // losing it, and what the kinds left under projects/<name> (empty parent
  // directories, a worker's do/ and state/, a bundle/) made restoring or
  // branching to that name fail with "destination already exists" (issue
  // #178). Only attempted once every kind succeeded: a failed teardown
  // leaves its data where it is for the manual cleanup the error names.
  //
  // A worker's state directory holds files its container wrote as root, so
  // a non-root daemon on Linux is refused here; tree-ops.ts retries as root
  // in a container. Its image candidates come from `resources`, listed
  // before the kinds ran, because destroyWorker has removed the worker's own
  // image by now and tree-ops.ts falls back to images that stay local.
  const projectDir = join(ctx.paths.projectsDir, project.name)
  if (failures.length === 0) {
    try {
      await treeOpsFor(ctx, resources).remove(projectDir)
    } catch (err) {
      failures.push(`remove ${projectDir}: ${errorMessage(err)}`)
    }
  } else {
    // Something was left for manual cleanup, so the tree stays. The one
    // exception is a project directory that is already empty, which is
    // only a leftover (issue #114).
    await removeDirIfEmpty(projectDir)
  }

  ctx.store.deleteProject(project.id)
  await forgetProjectInLists(ctx, project.id)

  if (failures.length > 0) {
    throw new HobbyError(
      'internal',
      `project ${name} was deleted, but ${failures.length} teardown step(s) did not complete cleanly: ${failures.join('; ')}`,
      'a container, network or data directory may still remain and may need manual cleanup'
    )
  }

  return { status: 200, body: { deleted: true } }
}

// The released half of deleteProjectRoute. Hobby's own containers were
// stopped by the release and are removed here because nothing else ever
// will; the rows go; the network goes if it can. The data directories, a
// worker's do/ and state/, a queue's backlog: all of it stays exactly where
// the compose file hobby handed over expects to find it, and the response
// says so, so `hobby rm` can print it.
async function forgetReleasedProject(
  ctx: DaemonContext,
  project: Project,
  resources: Resource[]
): Promise<RouteResult> {
  const failures: string[] = []
  for (const resource of resources) {
    ctx.store.setResourceState(resource.id, 'destroying')
    if ('containerName' in resource.config) {
      const containerName = resource.config.containerName
      try {
        if ((await ctx.runtime.inspect(containerName)).exists) {
          await ctx.runtime.stop(containerName, { timeoutSec: 10 })
          await ctx.runtime.remove(containerName)
        }
      } catch (err) {
        failures.push(`${resource.name}: ${errorMessage(err)}`)
      }
    }
    ctx.store.deleteResource(resource.id)
    ctx.activity.reset(resource.id)
  }
  try {
    await ctx.runtime.removeNetwork(project.networkName)
  } catch (err) {
    failures.push(`remove network ${project.networkName}: ${errorMessage(err)}`)
  }
  ctx.store.deleteProject(project.id)
  await forgetProjectInLists(ctx, project.id)

  const kept = join(ctx.paths.projectsDir, project.name)
  if (failures.length > 0) {
    throw new HobbyError(
      'internal',
      `project ${project.name} is no longer managed and nothing under ${kept} was touched, but ${failures.length} ` +
        `cleanup step(s) did not complete cleanly: ${failures.join('; ')}`,
      'a container or network may still remain and may need manual cleanup'
    )
  }
  return { status: 200, body: { deleted: true, kept } }
}

// POST /v1/projects/:name/branch, the one route behind `hobby branch`, so
// Studio (whose /v1 gate forwards here, studio/routes.ts) and MCP get the
// same behaviour as the CLI without a second implementation. All of the
// work, and every reason for it, is in branch.ts; this only reads the body.
//
// allowPause is accepted only as a literal true. Anything else, including
// the string "true", leaves the pinned-project guard in force, because the
// guard exists to stop a pinned project being paused by accident and a loose
// reading of the override is how that accident would happen.
async function branchProjectRoute(ctx: DaemonContext, req: IncomingMessage, sourceName: string): Promise<RouteResult> {
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const name = fields['name']
  if (typeof name !== 'string' || name.length === 0) {
    throw new HobbyError(
      'usage',
      'name is required',
      'POST /v1/projects/:name/branch expects { "name": string, "allowPause"?: boolean, "expiresInSeconds"?: number }'
    )
  }
  const allowPause = fields['allowPause']
  if (allowPause !== undefined && typeof allowPause !== 'boolean') {
    throw new HobbyError('usage', 'allowPause must be a boolean', 'send true to accept pausing a pinned project')
  }
  // Resolved against the daemon's clock, before anything is cloned, so a
  // malformed expiry refuses the branch rather than leaving one behind.
  const expiresInSeconds = parseExpiresInSeconds(fields['expiresInSeconds'], 'POST /v1/projects/:name/branch')
  const expiresAt = expiresInSeconds === undefined || expiresInSeconds === null ? null : new Date(Date.now() + expiresInSeconds * 1000)
  const result = await branchProject(ctx, sourceName, name, { allowPause: allowPause === true, expiresAt })
  return {
    status: 201,
    body: {
      project: result.project,
      resources: await toWireResources(ctx, result.resources),
      clone: result.clone,
      paused: result.paused,
      pausedMs: result.pausedMs,
      resumeFailures: result.resumeFailures,
    },
  }
}

// POST /v1/projects/:name/reset: replace a branch's data with a fresh clone
// of its parent's (reset.ts has the order and every refusal). Destructive
// for the branch, so the CLI and MCP gate it on a typed confirmation and
// confirm: true respectively, as they gate `rm`; the route itself takes the
// same allowPause override `branch` does, as a literal boolean only.
async function resetBranchRoute(ctx: DaemonContext, req: IncomingMessage, name: string): Promise<RouteResult> {
  const route = 'POST /v1/projects/:name/reset'
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const allowPause = readOptionalBoolean(fields, 'allowPause', route)
  // A reset replaces the branch's data with its parent's, and may pause the
  // parent to copy it. The gate checked the branch. The parent has to be the
  // caller's to see as well, or resetting would be a way to read, and stop,
  // a project that is not in their list.
  const parentId = ctx.store.getProjectByName(name)?.parentId
  if (typeof parentId === 'string' && !canSeeProject(accessOfRequest(req), parentId)) {
    throw new HobbyError('forbidden', 'the project this one was branched from is not one of yours', 'ask an admin to reset it, or to give you that project')
  }
  const result = await resetBranch(ctx, name, { allowPause })
  return {
    status: 200,
    body: {
      project: result.project,
      parent: result.parent.name,
      resources: await toWireResources(ctx, result.resources),
      clone: result.clone,
      parentPaused: result.parentPaused,
      parentPausedMs: result.parentPausedMs,
      parentResumeFailures: result.parentResumeFailures,
      paused: result.paused,
      pausedMs: result.pausedMs,
      restartFailures: result.restartFailures,
      preResetDirs: result.preResetDirs,
    },
  }
}

// POST /v1/projects/:name/expiry: set (`expiresInSeconds`: a number of
// seconds from now, on the daemon's clock) or clear (`null`) a branch's
// expiry. The field is required, so an empty body is a usage error rather
// than a silent clear. Refused for a project that was not made as a branch.
async function setExpiryRoute(ctx: DaemonContext, req: IncomingMessage, name: string): Promise<RouteResult> {
  const route = 'POST /v1/projects/:name/expiry'
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const expiresInSeconds = parseExpiresInSeconds(fields['expiresInSeconds'], route)
  if (expiresInSeconds === undefined) {
    throw new HobbyError('usage', 'expiresInSeconds is required', `${route} expects { "expiresInSeconds": number | null }, null to clear it`)
  }
  const project = setBranchExpiry(ctx, name, expiresInSeconds, Date.now())
  return { status: 200, body: { project } }
}

// POST /v1/projects/:name/diff: the schema of :name compared against
// `against`, or against its recorded parent when that is absent. A POST and
// not a GET because it wakes every database it compares (schema-diff.ts).
async function diffSchemasRoute(ctx: DaemonContext, req: IncomingMessage, name: string): Promise<RouteResult> {
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const against = fields['against']
  if (against !== undefined && (typeof against !== 'string' || against.length === 0)) {
    throw new HobbyError('usage', 'against must be a project name', 'POST /v1/projects/:name/diff expects { "against"?: string }')
  }
  // The other side of the comparison is read too, so it has to be the
  // caller's to see. A named one that is not answers as one that does not
  // exist. The default, the project this was branched from, cannot be
  // hidden that way (its id is on the branch), so it is refused plainly.
  const access = accessOfRequest(req)
  if (typeof against === 'string') {
    const other = ctx.store.getProjectByName(against)
    if (other !== null && !canSeeProject(access, other.id)) {
      throw new HobbyError('project_not_found', `no project named ${against}`, 'run `hobby ls` to see what exists')
    }
  } else {
    const parentId = ctx.store.getProjectByName(name)?.parentId
    if (typeof parentId === 'string' && !canSeeProject(access, parentId)) {
      throw new HobbyError('forbidden', 'the project this one was branched from is not one of yours', 'name a project to compare against, or ask an admin')
    }
  }
  return { status: 200, body: await diffSchemas(ctx, name, against) }
}

// The default port an app's process is asked to listen on. Handed to the
// container as $PORT, so an image that reads it needs no configuration at
// all, and an image that hardcodes something else declares it here.
const DEFAULT_APP_PORT = 3000

// What a request said about where to build from, with nothing filled in:
// the two callers default differently. A create defaults the Dockerfile
// name; a redeploy keeps whatever the resource was last built with, so a
// plain `hobby deploy` does not reset an app deployed with --dockerfile
// back to `Dockerfile` (issue #146).
interface SourceInput {
  path: string
  dockerfile?: string
  buildArgs?: Record<string, string>
  // Workers only: the build context when it is not `path` (issue #147).
  // Null clears a stored one; absent keeps it.
  context?: string | null
}

function readSourceInput(body: Record<string, unknown>): SourceInput | null {
  const source = body['source']
  if (!isRecord(source)) {
    return null
  }
  const path = source['path']
  if (typeof path !== 'string' || path.length === 0) {
    return null
  }
  const dockerfile = source['dockerfile']
  const context = source['context']
  return {
    path,
    ...(typeof dockerfile === 'string' && dockerfile.length > 0 ? { dockerfile } : {}),
    ...('buildArgs' in source ? { buildArgs: validatedEnv(readStringMap(source['buildArgs'])) } : {}),
    ...(typeof context === 'string' && context.length > 0 ? { context } : context === null ? { context: null } : {}),
  }
}

function appSourceFrom(input: SourceInput, previous: AppSource | null): AppSource {
  const buildArgs = input.buildArgs ?? previous?.buildArgs
  return {
    path: input.path,
    dockerfile: input.dockerfile ?? previous?.dockerfile ?? 'Dockerfile',
    ...(buildArgs === undefined || Object.keys(buildArgs).length === 0 ? {} : { buildArgs }),
  }
}

function readStringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {}
  }
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      out[key] = entry
    }
  }
  return out
}

// What a POSIX environment accepts as a name. Checked here, at the control
// surface, not only in the CLI's env-file parser: the MCP server and a raw
// POST reach this route too, and a key with a space or an `=` in it would
// not fail loudly, it would be dropped or mangled by docker and the app
// would see nothing.
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

function validatedEnv(env: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(env)) {
    if (!ENV_KEY.test(key)) {
      throw new HobbyError(
        'usage',
        `${JSON.stringify(key)} is not a valid environment variable name`,
        'letters, digits and _, not starting with a digit'
      )
    }
  }
  return env
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

// POST /v1/resources/:id/env, body { set?: {K: V}, unset?: [K], replace?:
// {K: V} }: the one way to change an app's or a worker's variables after it
// exists (issue #74). `replace` is the whole new set; otherwise `unset`
// is applied, then `set` merged, onto what is there. Persisted to the
// resource's config, which every start reads fresh (containerSpec in
// packages/app/src/app.ts, buildRunnerManifest in
// packages/worker/src/worker.ts), so nothing is rebuilt: an env change is
// a config change, not a deploy.
//
// A running resource is stopped, not restarted. The next request wakes it
// with the new values, which is the same mechanism every other change
// here rides on (the wedge: everything sleeps, everything wakes on
// demand), and it means the caller is told honestly that the old process
// is gone rather than left to wonder whether it was. An undeployed
// resource takes the values too; they apply at its first deploy.
//
// The response carries key names and never values: the wire shape redacts
// env (packages/cli/src/daemon/wire.ts), and this route does not get an
// exception to that.
async function envRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const resource = getResourceOrThrow(ctx, id)
  if (resource.kind !== 'app' && resource.kind !== 'worker') {
    throw new HobbyError(
      'usage',
      `${resource.name} is a ${resource.kind}, and only an app or a worker has environment variables to set`
    )
  }
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const set = validatedEnv(readStringMap(fields['set']))
  const unset = readStringList(fields['unset'])
  const replace = 'replace' in fields ? validatedEnv(readStringMap(fields['replace'])) : undefined

  const next: Record<string, string> = replace ?? { ...(resource.config.env ?? {}) }
  for (const key of unset) {
    delete next[key]
  }
  Object.assign(next, set)

  ctx.store.updateResourceConfig(resource.id, { ...resource.config, env: next })

  let stopped = false
  if (resource.state === 'running') {
    await ctx.kinds.get(resource.kind).stop(ctx, getResourceOrThrow(ctx, id))
    stopped = true
  }
  // The container, not just the process, has to go. Both kinds hand the
  // environment to docker at container CREATION (containerSpec in
  // packages/app/src/app.ts and packages/worker/src/worker.ts), and both
  // start paths call ensureCreated, which is a no-op for a container that
  // already exists. A stopped container restarted on the next wake would
  // come back with the OLD environment, config notwithstanding: found by
  // running it, where an app whose MODE was changed answered with the
  // previous value after a stop and a wake. Removing it here makes the next
  // start build a fresh container from the config just written. Best
  // effort: a resource that has never started has no container to remove.
  try {
    await ctx.runtime.remove(resource.config.containerName)
  } catch (err) {
    console.error(`env: could not remove container ${resource.config.containerName}: ${err instanceof Error ? err.message : String(err)}`)
  }

  return {
    status: 200,
    body: {
      resource: await toWireResource(ctx, getResourceOrThrow(ctx, id)),
      keys: Object.keys(next).sort(),
      stopped,
    },
  }
}

// The one place a queue resource is built: from `hobby queue create` /
// POST /v1/projects/:name/resources with kind 'queue' (createResourceRoute
// below), and from syncWorkerQueueBindings (further down) auto-creating one
// a deployed worker's manifest names but that does not exist yet, matching
// the spec's own promise that a queue named in a binding is created if
// missing, the same way Cloudflare itself behaves.
//
// No dedicated createQueueResource function exists in @hobby.sh/queue
// (unlike createPostgres/createAppResource/createWorkerResource): a queue's
// row is just its defaults, so validateName plus store.createResource is
// the whole of it.
//
// The four tuning fields are seeded null, not DEFAULT_CONSUMER_OPTIONS's
// concrete numbers: see QueueConfig's own comment (packages/core/src/types.ts)
// for why a stamped default is a second source of truth that drifts. A
// producer-only queue, or one auto-created for a not-yet-deployed consumer,
// genuinely has no tuning configured yet, and null says so honestly.
//
// Exported, alongside syncWorkerQueueBindings below, so routes.test.ts can
// exercise the manifest-to-store wiring directly against a DaemonContext
// without also having to drive a full worker deploy (a real build and a
// real readiness probe, which this daemon's test harness has no seam to
// fake for a worker the way postgres's probeFactory lets it fake postgres).
// Nothing in production calls either of these except the two routes below.
export async function createQueueResource(ctx: DaemonContext, project: Project, name: string): Promise<QueueResource> {
  validateName(name)
  const config: QueueConfig = {
    // image, containerName and hostPort are unused for this kind (see
    // QueueConfig's own comment on ResourceConfigBase): every field here
    // matches the shape kind-dispatch and queue-kind tests already fix as
    // this kind's zero value, so a resource built by this route and one
    // built by a test fixture are never distinguishable later.
    image: '',
    containerName: '',
    hostPort: 0,
    retentionSeconds: DEFAULT_RETENTION_SECONDS,
    consumerResourceId: null,
    maxBatchSize: null,
    maxBatchTimeoutSeconds: null,
    maxRetries: null,
    retryDelaySeconds: null,
    deadLetterQueue: null,
  }
  const resource = ctx.store.createResource({ projectId: project.id, kind: 'queue', name, config })
  // start() only creates the sqlite file (queueKindHandler.start,
  // packages/queue/src/kind.ts): synchronous, cheap, and nothing to poll
  // for readiness the way a container has. A queue is `running` from the
  // moment it exists and never anything else (queue-kind.test.ts's own
  // header comment), which is what lets the hibernator and reconcile both
  // treat every queue row identically forever.
  await ctx.kinds.get('queue').start(ctx, resource)
  ctx.store.setResourceState(resource.id, 'running')
  const created = getResourceOrThrow(ctx, resource.id)
  if (created.kind !== 'queue') {
    throw new HobbyError('internal', `queue ${name} was created but reads back as a ${created.kind}`)
  }
  return created
}

// `ignored` is the worker kind's list of wrangler keys it read and did not
// act on, with reasons, and is empty for every other kind. It rides on the
// response so the CLI can print it where the user is looking (issue #76);
// the daemon's own stderr line below is kept for the daemon log.
async function createResourceRoute(
  ctx: DaemonContext,
  req: IncomingMessage,
  projectName: string
): Promise<{ resource: Resource; ignored: IgnoredKey[]; logs: string }> {
  const project = getProjectByNameOrThrow(ctx, projectName)
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const kind = fields['kind']
  const name = fields['name']

  if (typeof name !== 'string' || name.length === 0) {
    throw new HobbyError(
      'usage',
      'name is required',
      'POST /v1/projects/:name/resources expects { "kind": "postgres" | "app" | "worker", "name": string }'
    )
  }

  // Creating an app or a worker builds and runs it in the same call, so it
  // takes the permission to run code as well as the route's own. A database
  // or a queue does not.
  if (kind === 'app' || kind === 'worker') {
    requirePermission(req, 'app.deploy', project.id, 'Creating an app or a worker')
  }

  if (kind === 'postgres') {
    const extensions =
      fields['extensions'] === undefined
        ? []
        : validateExtensionNames(fields['extensions'], 'POST /v1/projects/:name/resources')
    const settings = validateSettings(fields['settings'], 'POST /v1/projects/:name/resources')
    return { resource: await createPostgres(ctx, { project, name, extensions, settings }), ignored: [], logs: '' }
  }

  if (kind === 'app') {
    const input = readSourceInput(fields)
    refuseServerPathForDeveloper(req, input !== null)
    const source = input === null ? null : appSourceFrom(input, null)
    const image = typeof fields['image'] === 'string' && fields['image'].length > 0 ? fields['image'] : null
    const rawPort = fields['port']
    const containerPort = typeof rawPort === 'number' && Number.isInteger(rawPort) ? rawPort : DEFAULT_APP_PORT
    // A database in this same project, and no other: bound by id from
    // anywhere on the box, an app would be handed another project's
    // superuser connection string.
    const databaseResourceId = readDatabaseBinding(ctx, project, fields) ?? null

    // The build output rides on the response the same way a redeploy's
    // does (deployResourceRoute), so `hobby deploy --verbose` can print it
    // on a first deploy too (issue #93).
    let logs = ''
    const resource = await createAppResource(ctx, {
      project,
      name,
      source,
      image,
      containerPort,
      env: validatedEnv(readStringMap(fields['env'])),
      databaseResourceId,
      onBuildLogs: (built) => {
        logs = built
      },
    })
    return { resource, ignored: [], logs }
  }

  if (kind === 'worker') {
    // Sourceless is legal now: the row, its id and its hostname are
    // allocated first, and code arrives later through deploy (see
    // createWorkerResource, packages/worker/src/worker.ts). readAppSource
    // already returns null when no source was given, so there is nothing
    // left to reject here.
    const source = readSourceInput(fields)
    refuseServerPathForDeveloper(req, source !== null)
    // A database in this same project, and no other: bound by id from
    // anywhere on the box, an app would be handed another project's
    // superuser connection string.
    const databaseResourceId = readDatabaseBinding(ctx, project, fields) ?? null

    // A worker created WITH a source builds and deploys in this one call
    // (createWorkerResource, packages/worker/src/worker.ts), never through
    // deployResourceRoute: that is the path `hobby deploy` takes for a
    // brand new worker, and it is a genuinely separate call site from a
    // redeploy of an existing one. The same pre-build legality check that
    // guards a redeploy has to guard this path too, or a worker's very
    // first deploy could still build an image, start a container and prove
    // it serves, then get refused for a queue binding conflict discoverable
    // from its manifest alone: the identical bug this fix round exists to
    // close, reachable through the other door. `workerId: null` because
    // this resource does not exist yet: it cannot already be any queue's
    // recorded consumer, so it always loses a conflict against one that is.
    if (source !== null) {
      const found = findWranglerManifest(source.path)
      assertQueueBindingsAreLegal(ctx.store, project, null, name, found.manifest.queues)
    }

    const result = await createWorkerResource(ctx, {
      project,
      name,
      sourcePath: source === null ? null : source.path,
      databaseResourceId,
      ...('env' in fields ? { env: validatedEnv(readStringMap(fields['env'])) } : {}),
      ...(source?.context === undefined ? {} : { context: source.context }),
    })
    // Every wrangler key we read and did not act on, reported at the moment
    // the user is watching. Silence here is how a platform earns a
    // reputation for lying about a config file the user believes is
    // authoritative.
    for (const line of describeIgnored(result.ignored)) {
      console.error(`worker ${name}: ignoring ${line}`)
    }
    await syncWorkerQueueBindings(ctx, project, result.resource)
    return { resource: result.resource, ignored: ignoredEntries(result.ignored), logs: result.logs }
  }

  if (kind === 'queue') {
    return { resource: await createQueueResource(ctx, project, name), ignored: [], logs: '' }
  }

  throw new HobbyError(
    'usage',
    `unsupported resource kind: ${String(kind)}`,
    `registered kinds: ${ctx.kinds.kinds().join(', ')}`
  )
}

// The shape both a parsed WranglerManifest and a stored WorkerManifest
// already satisfy structurally, which is what lets one predicate check both
// the PRE-deploy manifest (nothing built yet) and the POST-deploy one
// (defense in depth inside syncWorkerQueueBindings) without a conversion
// step between them.
interface QueueBindingsToCheck {
  producers: Array<{ queue: string }>
  consumers: Array<{ queue: string; deadLetterQueue: string | null }>
}

// Two things a manifest's queue bindings can conflict about, and both are
// knowable from the store alone: no image built, no container started, no
// readiness probe run. Called BEFORE any build, from createResourceRoute
// (a worker's first-ever deploy, created with a source in one call) and
// deployResourceRoute (every deploy after that), so a deploy that cannot
// legally take its declared bindings never builds an image at all. This
// was a real bug in the previous fix round: the same check ran only AFTER
// deployWorker had already built the image, started the container, and
// proven it served, so a refused deploy still left the user with a running
// worker whose queue() handler would never receive anything, and an error
// message on the terminal that contradicted the container in front of them.
//
// `workerId: null` means "a worker that does not exist yet" (a brand new
// resource being created and deployed in the same call): it can never
// already be the id recorded as some queue's consumer, so it always loses
// a conflict against an existing binding, which is the correct answer for
// something that has no history yet.
//
// Called again from inside syncWorkerQueueBindings, unconditionally, as
// defense in depth: that function is exported and callable directly (this
// file's own tests do exactly that), and a caller that reaches it without
// going through either pre-check must not be able to steal a binding or
// squat a name silently just because it skipped a step.
function assertQueueBindingsAreLegal(
  store: Store,
  project: Project,
  workerId: string | null,
  workerName: string,
  queues: QueueBindingsToCheck
): void {
  const names = new Set<string>()
  for (const producer of queues.producers) {
    names.add(producer.queue)
  }
  for (const consumer of queues.consumers) {
    names.add(consumer.queue)
    if (consumer.deadLetterQueue !== null) {
      names.add(consumer.deadLetterQueue)
    }
  }

  for (const name of names) {
    const existing = store.getResourceByName(project.id, name)
    if (existing !== null && existing.kind !== 'queue') {
      throw new HobbyError(
        'usage',
        `${workerName}'s wrangler config names a queue "${name}", but ${project.name}/${name} is already a ${existing.kind}`,
        `rename the queue in ${workerName}'s wrangler config, or rename the existing ${existing.kind}`
      )
    }
  }

  for (const consumer of queues.consumers) {
    const existing = store.getResourceByName(project.id, consumer.queue)
    if (existing === null || existing.kind !== 'queue') {
      continue
    }
    if (existing.config.consumerResourceId !== null && existing.config.consumerResourceId !== workerId) {
      const other = store.getResource(existing.config.consumerResourceId)
      const otherName = other === null ? existing.config.consumerResourceId : other.name
      throw new HobbyError(
        'usage',
        `queue ${existing.name} already has worker ${otherName} as its consumer, and worker ${workerName} also declares itself one`,
        `a queue can have exactly one consumer; remove the [[queues.consumers]] block naming ${existing.name} from ${workerName} or from ${otherName}`
      )
    }
  }
}

// The spec's own promise: a queue named in a deployed manifest's producers,
// consumers, or a consumer's dead letter queue is created if it does not
// exist yet, the same way Cloudflare itself auto-creates a missing one.
// Runs on every worker deploy that produces a non-null manifest, which is
// what lets a queue binding written into wrangler.toml be usable the moment
// the deploy that declares it succeeds, with no separate `hobby queue
// create` step required first.
//
// Three things happen here, in order:
//   1. legality: assertQueueBindingsAreLegal, see its own comment. Always
//      passes here in production, because both callers already ran it
//      before building anything; kept as a real check rather than an
//      assertion because this function is directly testable and reachable.
//   2. every named queue exists, created via createQueueResource above (the
//      same defaults `hobby queue create` uses) if it did not already.
//   3. every consumer entry claims its queue: consumerResourceId is set to
//      this worker, and its non-null tuning keys are copied onto the row
//      (QueueConfig's own comment explains why only non-null ones).
//   4. any queue this worker used to consume that its current manifest no
//      longer names is released back to consumerResourceId: null. A stale
//      pointer would leave the tick delivering to a worker with no handler
//      for it, which is worse than delivering to nobody.
//
// Lives beside deployResourceRoute rather than inside deployWorker
// (packages/worker/src/worker.ts) because this is a join between a
// manifest and OTHER resources in the same project, and WorkerDeps
// deliberately carries no KindRegistry: nothing else in that package ever
// creates a sibling resource, and giving it one only for this would widen a
// dependency the rest of that package does not need. By the time this
// function runs, deployWorker (or createWorkerResource, for a first
// deploy) has already parsed and persisted the manifest and started and
// stopped the container to prove it serves; only the HTTP response, which
// is what "reported deployed" means to a caller, is still pending.
export async function syncWorkerQueueBindings(ctx: DaemonContext, project: Project, worker: WorkerResource): Promise<void> {
  const manifest = worker.config.manifest
  if (manifest === null) {
    return
  }

  assertQueueBindingsAreLegal(ctx.store, project, worker.id, worker.name, manifest.queues)

  // Every name this manifest references at all, producer or consumer or
  // dead letter target, deduplicated: a name in more than one role is only
  // ever created once.
  const names = new Set<string>()
  for (const producer of manifest.queues.producers) {
    names.add(producer.queue)
  }
  for (const consumer of manifest.queues.consumers) {
    names.add(consumer.queue)
    if (consumer.deadLetterQueue !== null) {
      names.add(consumer.deadLetterQueue)
    }
  }

  const byName = new Map<string, QueueResource>()
  for (const name of names) {
    const existing = ctx.store.getResourceByName(project.id, name)
    if (existing === null) {
      byName.set(name, await createQueueResource(ctx, project, name))
      continue
    }
    // assertQueueBindingsAreLegal above already ruled out a name held by a
    // different kind; this narrow is for the type checker, not a second
    // policy decision.
    if (existing.kind === 'queue') {
      byName.set(name, existing)
    }
  }

  for (const consumerEntry of manifest.queues.consumers) {
    const queue = byName.get(consumerEntry.queue)
    if (queue === undefined) {
      continue
    }
    // The manifest REPLACES the stored tuning, key by key, null included
    // (issue #166): a key deleted from wrangler.toml must fall back to the
    // broker's default on the next deploy, exactly as QueueConfig's own
    // comment promises. Copying only non-null values, as this once did, left
    // a removed `retry_delay` or `dead_letter_queue` in force forever.
    const config: QueueConfig = {
      ...queue.config,
      consumerResourceId: worker.id,
      maxBatchSize: consumerEntry.maxBatchSize,
      maxBatchTimeoutSeconds: consumerEntry.maxBatchTimeoutSeconds,
      maxRetries: consumerEntry.maxRetries,
      retryDelaySeconds: consumerEntry.retryDelaySeconds,
      deadLetterQueue: consumerEntry.deadLetterQueue,
    }
    ctx.store.updateResourceConfig(queue.id, config)
    byName.set(queue.name, { ...queue, config })
  }

  // Release a stale claim: this worker consumed a queue before and its
  // current manifest no longer names it. Scoped to consumerResourceId ===
  // worker.id specifically, never to a queue this worker merely produces to
  // or does not mention at all, so an unrelated queue's binding is never
  // touched by someone else's deploy.
  const stillConsumed = new Set(manifest.queues.consumers.map((c) => c.queue))
  for (const candidate of ctx.store.listResources(project.id)) {
    if (candidate.kind !== 'queue') {
      continue
    }
    if (candidate.config.consumerResourceId !== worker.id) {
      continue
    }
    if (stillConsumed.has(candidate.name)) {
      continue
    }
    ctx.store.updateResourceConfig(candidate.id, { ...candidate.config, consumerResourceId: null })
  }
}

// Rebuild an app from its source and prove the result serves before calling
// it deployed. Postgres has no equivalent and answers `usage` rather than
// pretending: there is nothing to build.
async function deployResourceRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const resource = getResourceOrThrow(ctx, id)
  const body = await readJsonBody(req)
  const source = isRecord(body) ? readSourceInput(body) : null
  refuseServerPathForDeveloper(req, source !== null)

  if (resource.kind === 'app') {
    const fields = isRecord(body) ? body : {}
    // Only a present field replaces the app's env. An absent one keeps it,
    // so a plain redeploy never wipes variables set on an earlier one. The
    // same rule for the port and the bound database (issue #81): `hobby
    // deploy --port 8080` onto an existing app used to be dropped on the
    // floor, and the redeploy failed again on the old port.
    const env = 'env' in fields ? validatedEnv(readStringMap(fields['env'])) : undefined
    const rawPort = fields['containerPort'] ?? fields['port']
    if (rawPort !== undefined && !(typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort > 0)) {
      throw new HobbyError('usage', 'containerPort must be a positive whole number', 'the port the process listens on inside the container')
    }
    const databaseResourceId = readDatabaseBinding(ctx, getOwningProjectOrThrow(ctx, resource), fields)
    const result = await deployApp(ctx, resource, {
      ...(source === null ? {} : { source: appSourceFrom(source, resource.config.source) }),
      ...(env === undefined ? {} : { env }),
      ...(rawPort === undefined ? {} : { containerPort: rawPort as number }),
      ...(databaseResourceId === undefined ? {} : { databaseResourceId }),
    })
    // A deploy that proved the new code serves is as good as `hobby wake`
    // for the refusal's purposes (issue #57): whatever the last wake failed
    // on has been replaced. Without this, the first request after a fixed
    // redeploy was still answered with "its last wake failed" until the
    // backoff ran out on its own.
    clearWakeRefusal(ctx, resource.id)
    return {
      status: 200,
      body: {
        resource: await toWireResource(ctx, result.resource),
        image: result.image,
        logs: result.logs,
        url: publicUrl(ctx, result.resource),
      },
    }
  }

  if (resource.kind === 'worker') {
    const project = getOwningProjectOrThrow(ctx, resource)
    // Refuse BEFORE deployWorker ever builds an image, not after. The
    // conflict is knowable from the parsed manifest and the store alone, no
    // build or readiness probe required, and finding out after the fact was
    // a real bug in the previous round: a refused deploy still left a
    // genuinely running, serving container behind, with an error message on
    // the terminal that contradicted it, and a queue() handler that would
    // silently never receive anything because consumerResourceId still
    // pointed at the other worker. resolveWorkerSourcePath and
    // findWranglerManifest are the identical two calls deployWorker is
    // about to make internally; parsing the manifest twice is the accepted
    // cost of catching this before committing anything, not a new failure
    // mode, since any error either call raises here is the exact error
    // deployWorker would have raised at the same point anyway.
    const sourcePath = resolveWorkerSourcePath(resource, project.name, source === null ? undefined : source.path)
    const found = findWranglerManifest(sourcePath)
    assertQueueBindingsAreLegal(ctx.store, project, resource.id, resource.name, found.manifest.queues)

    // Same contract as the app branch above: a present `env` replaces the
    // worker's set (WorkerConfig.env), an absent one keeps it.
    const env = isRecord(body) && 'env' in body ? validatedEnv(readStringMap(body['env'])) : undefined
    const databaseResourceId = readDatabaseBinding(ctx, project, isRecord(body) ? body : {})
    const result = await deployWorker(ctx, resource, {
      ...(source === null ? {} : { sourcePath: source.path }),
      ...(source?.context === undefined ? {} : { context: source.context }),
      ...(env === undefined ? {} : { env }),
      ...(databaseResourceId === undefined ? {} : { databaseResourceId }),
    })
    for (const line of describeIgnored(result.ignored)) {
      console.error(`worker ${resource.name}: ignoring ${line}`)
    }
    // By now the manifest is parsed and persisted and the container has
    // proven it serves; the only thing still pending is the HTTP response,
    // which is what "reported deployed" means to a caller. The legality
    // check just above means syncWorkerQueueBindings's own defense-in-depth
    // copy of it can never actually fire here.
    await syncWorkerQueueBindings(ctx, project, result.resource)
    // Same as the app branch (issue #57): a deploy that proved the new code
    // serves clears a refusal left by an earlier failed wake.
    clearWakeRefusal(ctx, resource.id)
    return {
      status: 200,
      body: {
        resource: await toWireResource(ctx, result.resource),
        image: result.image,
        ignored: ignoredEntries(result.ignored),
        logs: result.logs,
        url: publicUrl(ctx, result.resource),
      },
    }
  }

  throw new HobbyError(
    'usage',
    `resource ${resource.name} is a ${resource.kind}, and only an app or a worker can be deployed`
  )
}

// The directory a resource's parts lived under, once its kind has removed
// what it owns. Non-recursive on purpose: rmdir only succeeds on an empty
// directory, so a worker's deliberately kept do/ and state/ (destroyWorker)
// stay exactly where they are, and only the empty shell `hobby rm` used to
// leave behind goes (issue #114). Best effort, never a failure of the rm.
async function removeDirIfEmpty(path: string): Promise<void> {
  try {
    await rmdir(path)
  } catch {
    // Not empty, not there, or not ours to remove: all fine.
  }
}

// The three lifecycle routes are kind-agnostic and were the last places in
// the daemon that named Postgres. `hobby rm`, `hobby sleep` and `hobby wake`
// now mean the same thing for a database, an app and a worker, which is what
// makes the wedge ("everything sleeps, everything wakes on demand") one
// mechanism rather than three.
// Every worker in the queue's own project whose DEPLOYED manifest names this
// queue, as a consumer, as a producer, or as the dead letter queue of a
// queue it consumes, plus the stored consumer relationship itself. Two
// sources rather than one: consumerResourceId is the join drainableQueues
// (daemon/queues.ts) already trusts for delivery, but nothing before this
// route has ever required it to be set, so a worker whose manifest declares
// a binding is checked too, independently, so a producer that would start
// throwing `env.X.send()` errors the moment this queue vanished is caught
// even when consumerResourceId was never wired up. The dead letter check
// (issue #156) reads both the manifest and the stored QueueConfig of every
// other queue in the project, because deleting a dead letter queue a
// consumer still routes to silently recreates it on the next dead letter.
// Returns the first binder found with how it binds; there is exactly one
// refusal message to write regardless of how many exist.
function findBindingWorker(
  ctx: DaemonContext,
  queue: QueueResource
): { worker: WorkerResource; role: 'binding' | 'dead letter' } | null {
  if (queue.config.consumerResourceId !== null) {
    const consumer = ctx.store.getResource(queue.config.consumerResourceId)
    if (consumer !== null && consumer.kind === 'worker') {
      return { worker: consumer, role: 'binding' }
    }
  }
  const siblings = ctx.store.listResources(queue.projectId)
  for (const candidate of siblings) {
    if (candidate.kind !== 'worker' || candidate.config.manifest === null) {
      continue
    }
    const { producers, consumers } = candidate.config.manifest.queues
    if (producers.some((p) => p.queue === queue.name) || consumers.some((c) => c.queue === queue.name)) {
      return { worker: candidate, role: 'binding' }
    }
    if (consumers.some((c) => c.deadLetterQueue === queue.name)) {
      return { worker: candidate, role: 'dead letter' }
    }
  }
  for (const candidate of siblings) {
    if (candidate.kind !== 'queue' || candidate.config.deadLetterQueue !== queue.name) {
      continue
    }
    if (candidate.config.consumerResourceId === null) {
      continue
    }
    const consumer = ctx.store.getResource(candidate.config.consumerResourceId)
    if (consumer !== null && consumer.kind === 'worker') {
      return { worker: consumer, role: 'dead letter' }
    }
  }
  return null
}

async function destroyResourceRoute(ctx: DaemonContext, id: string): Promise<RouteResult> {
  const resource = getResourceOrThrow(ctx, id)
  // Same reason as deleteProjectRoute's released branch: a single resource's
  // destroy removes its data directory, which a released project's compose
  // stack is running on. Forgetting the whole project keeps the data;
  // adopting it first makes this an ordinary delete again.
  const owner = getOwningProjectOrThrow(ctx, resource)
  if (owner.releasedAt != null) {
    throw new HobbyError(
      'conflict',
      `${resource.name} belongs to ${owner.name}, which was released and is no longer managed by hobby`,
      `run \`hobby rm ${owner.name}\` to forget the whole project (its data stays on disk), or \`hobby adopt ${owner.name}\` first`
    )
  }
  // Refused before anything is torn down, and before state ever moves to
  // `destroying`: deleting a queue out from under a worker that still binds
  // it turns a working `env.X.send()`/`queue()` handler into a silent
  // failure the moment the container is next deployed or restarted, with
  // nothing in the worker's own logs pointing back at a queue that used to
  // exist. `hobby rm` and `hobby queue rm` both go through this one route
  // (root CLAUDE.md: the daemon API is the only control surface), so neither
  // can diverge from the other on this.
  if (resource.kind === 'queue') {
    const binder = findBindingWorker(ctx, resource)
    if (binder !== null) {
      throw new HobbyError(
        'usage',
        binder.role === 'dead letter'
          ? `queue ${resource.name} is still the dead letter queue of a queue worker ${binder.worker.name} consumes, refusing to delete it`
          : `queue ${resource.name} is still bound to worker ${binder.worker.name}, refusing to delete it`,
        binder.role === 'dead letter'
          ? `remove dead_letter_queue = "${resource.name}" from ${binder.worker.name}'s wrangler config and redeploy, or delete ${binder.worker.name} first`
          : `remove the queue binding from ${binder.worker.name}'s wrangler config and redeploy, or delete ${binder.worker.name} first`
      )
    }
  }
  ctx.store.setResourceState(resource.id, 'destroying')
  await ctx.kinds.get(resource.kind).destroy(ctx, resource)
  await removeDirIfEmpty(ctx.paths.resourceDir(owner.name, resource.name))
  return { status: 200, body: { deleted: true } }
}

// Shared refusal for the two lifecycle routes below, checked before either
// dispatches to the kind registry. An `undeployed` resource has never had a
// container (that is the whole point of the state, see ADR 0014's
// "`undeployed` is a state, not a derived condition"), so letting either verb
// through corrupts it: `stop` (runtime.stop on a container that never
// existed is a documented no-op) completed and wrote `sleeping` with `image`
// still null, which is verbatim the failure the state exists to prevent,
// `hobby ls` claiming a resource can wake when it never can. `start` fell
// through to containerSpec's internal assertion (packages/app/src/app.ts:98-104,
// packages/worker/src/worker.ts:183-189) and wrote `failed`, an irreversible
// state change for what is actually the user's own mistake.
//
// `usage`, not `internal`: asking to sleep or wake a resource you just
// created is a reasonable mistake, not a daemon bug. The message matches the
// identical refusal in resolve (packages/cli/src/daemon/context.ts:322-329),
// so the proxy and the CLI say the same thing about how to fix this.
function refuseUndeployed(ctx: DaemonContext, resource: Resource): void {
  if (resource.state !== 'undeployed') {
    return
  }
  const project = ctx.store.getProject(resource.projectId)
  if (project === null) {
    throw new HobbyError(
      'internal',
      `resource ${resource.id} has no owning project (project ${resource.projectId} is gone)`
    )
  }
  const command = `hobby deploy <path> --project ${project.name} --name ${resource.name}`
  throw new HobbyError(
    'usage',
    `${resource.name} has no code deployed yet, run \`${command}\` from the directory holding its code`,
    `run \`${command}\` from the directory holding its code`
  )
}

async function startResourceRoute(ctx: DaemonContext, id: string): Promise<RouteResult> {
  let resource = getResourceOrThrow(ctx, id)
  refuseUndeployed(ctx, resource)
  // The same refusal the proxies make (issue #173): an explicit `hobby wake`
  // of a released project started hobby's container on a data directory the
  // user's compose stack was already serving, two postmasters on one PGDATA.
  // Checked here, before clearWakeRefusal below, so a refused release cannot
  // be worked around by asking twice.
  refuseReleased(getOwningProjectOrThrow(ctx, resource))
  // An explicit `hobby wake` in the middle of a snapshot is the same hot
  // clone an automatic wake would cause (holdProjectAsleep's comment,
  // packages/cli/src/daemon/context.ts), so it waits the same way. Re-read
  // afterwards: the snapshot's own resume may have started it already.
  await waitForProjectAwakeable(ctx, resource.projectId, resource.id)
  resource = getResourceOrThrow(ctx, id)
  // An explicit start is the way out of a refused wake that does not wait
  // for its backoff (issue #10, see buildWake in context.ts): someone looked
  // and wants it tried again now. The kind handler is called directly, never
  // through buildWake, so the start itself cannot be refused; clearing first
  // means the implicit wakes after it are not refused either, and that a
  // later failure starts the backoff again from its first step. A failure of
  // this start is deliberately not recorded as a refusal: the person who ran
  // `hobby wake` has the error in front of them, and refusing the automatic
  // wakes because of it would only undo what they asked for.
  clearWakeRefusal(ctx, resource.id)
  // Same as an automatic wake (buildWake): an app or worker's bound database
  // comes up first. Only the app's own refusal is cleared above, not the
  // database's: `hobby wake web` asks for web, and a database still inside
  // its backoff answers with its own refusal, which names `hobby wake` for
  // the database itself.
  await wakeBoundDatabase(ctx, resource)
  await ctx.kinds.get(resource.kind).start(ctx, resource)
  return { status: 200, body: { resource: await toWireResource(ctx, getResourceOrThrow(ctx, id)) } }
}

// What a manual sleep would interrupt, in words a user can act on. The kind
// guards answer only active/idle/unreachable (ActivityGuardResult), so the
// description is per kind rather than per cause.
function busyDescription(resource: Resource): string {
  switch (resource.kind) {
    case 'postgres':
      return 'a query or transaction is running, or a client session is open (through the proxy or directly)'
    case 'worker':
      return 'a queue batch is in flight or a Durable Object alarm is due within 30s'
    default:
      return 'it is busy'
  }
}

// Body: { "force"?: boolean }. Without force, the same guards the hibernator
// consults before an automatic sleep are consulted here (issue #162), and
// open proxied sessions count too (issue #73): `hobby sleep` used to stop a
// worker mid-batch, or a database with a psql session open, silently and
// at once. A guard that cannot answer ('unreachable') does not block a
// manual sleep, unlike an automatic one: the person asking can see the
// resource and is the one who decides.
async function stopResourceRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const resource = getResourceOrThrow(ctx, id)
  refuseUndeployed(ctx, resource)
  const body = await readJsonBody(req)
  const force = isRecord(body) && body['force'] === true
  const label = `${getOwningProjectOrThrow(ctx, resource).name}/${resource.name}`

  const connections = ctx.activity.count(resource.id)
  let guardResult: ActivityGuardResult = 'idle'
  if (resource.state === 'running') {
    try {
      guardResult = await guardFor(ctx.kinds, ctx, resource)
    } catch {
      guardResult = 'unreachable'
    }
  }
  if (!force && (guardResult === 'active' || connections > 0)) {
    const reasons: string[] = []
    if (guardResult === 'active') {
      reasons.push(busyDescription(resource))
    }
    if (connections > 0) {
      reasons.push(`${connections} open ${connections === 1 ? 'session' : 'sessions'} through the proxy would be terminated`)
    }
    throw new HobbyError(
      'conflict',
      `${label} is in use: ${reasons.join('; ')}`,
      `wait for it to go idle, or run \`hobby sleep ${label} --force\` to stop it anyway`
    )
  }

  await ctx.kinds.get(resource.kind).stop(ctx, resource)
  // A manual sleep is someone looking at the resource, the same signal an
  // explicit `hobby wake` is (issue #114): the refusal a failed wake left
  // should not outlive it, or `hobby ls` keeps saying "wake refused" about a
  // resource the user just handled.
  clearWakeRefusal(ctx, resource.id)
  console.error(`sleep: ${label} (${resource.kind}) stopped by request${force ? ' (--force)' : ''}`)
  return {
    status: 200,
    body: {
      resource: await toWireResource(ctx, getResourceOrThrow(ctx, id)),
      // What the stop interrupted, for the CLI to report (issue #73).
      endedConnections: connections,
      wasBusy: guardResult === 'active',
    },
  }
}

// Always rendered as though the client will reach it through the proxy
// (viaProxy: true), even though nothing in this task starts that proxy: the
// proxy's port is the one users are meant to keep using, wired or not, see
// packages/proxy/src/proxy.ts's ProxyDeps.database contract. Host is
// 127.0.0.1 because M1 only runs on one box the caller is already on;
// HobbyConfig has no field yet for an externally reachable host, and adding
// one is out of scope here.
async function connectionRoute(ctx: DaemonContext, id: string): Promise<RouteResult> {
  // Genuinely postgres-only, unlike the lifecycle routes above: there is no
  // such thing as a connection string for an app or a worker, and an app's
  // reachable address is its hostname, served over HTTP. Answered with
  // `usage` rather than `internal` because asking for one is a reasonable
  // mistake for a caller to make, not a bug in the daemon.
  const resource = expectPostgres(getResourceOrThrow(ctx, id), 'a connection string')
  const project = ctx.store.getProject(resource.projectId)
  if (project === null) {
    throw new HobbyError('internal', `resource ${id} has no owning project (project ${resource.projectId} is gone)`)
  }
  const value = connectionString(project, resource, {
    host: '127.0.0.1',
    proxyPort: ctx.config.proxyPort,
    viaProxy: true,
  })
  // The tailnet variant is the same proxy on the same port, reached over
  // the box's MagicDNS name: the 0.0.0.0 bind already answers there, this
  // route only reports the address (docs/proxy/research/
  // 2026-08-13-postgres-over-tailnet.md). Null when no detector is wired
  // (tests, and any future caller of createApp that opts out) or when the
  // box has no running tailscaled.
  //
  // With proxyTls on, a tailnet peer is another machine like any other and
  // must use TLS (ADR 0019), so its string carries sslmode=require too.
  // `require`, not `verify-full`: the certificate is for proxyTls.hostname,
  // not the MagicDNS name, so full verification over this string would fail.
  const tailnetHost = ctx.detectTailnet === undefined ? null : await ctx.detectTailnet()
  const tlsSuffix = ctx.config.proxyTls === null ? '' : '?sslmode=require'
  const tailnetValue =
    tailnetHost === null
      ? null
      : `${connectionString(project, resource, {
          host: tailnetHost,
          proxyPort: ctx.config.proxyPort,
          viaProxy: true,
        })}${tlsSuffix}`
  // The public variant exists only when the proxy has a certificate (ADR
  // 0019): the hostname the certificate is for, and sslmode=require, since
  // the proxy refuses plaintext from other machines and a string that fails
  // on first use is worse than none. `require` rather than `verify-full`
  // because libpq's verify-full wants a root certificate file on the client,
  // and the certificate is publicly trusted anyway, so node-postgres, which
  // verifies by default, checks it regardless.
  const tls = ctx.config.proxyTls
  const publicValue =
    tls === null
      ? null
      : `${connectionString(project, resource, {
          host: tls.hostname,
          proxyPort: ctx.config.proxyPort,
          viaProxy: true,
        })}?sslmode=require`
  // On a fleet node, which node this is (ADR 0024 F5). From this box's own
  // files, never the index: a connection to a project here must not depend
  // on it.
  const node = await thisNode(ctx).catch(() => null)
  return {
    status: 200,
    body: { connectionString: value, tailnetConnectionString: tailnetValue, publicConnectionString: publicValue, ...(node === null ? {} : { node }) },
  }
}

async function logsRoute(ctx: DaemonContext, id: string, url: URL): Promise<RouteResult> {
  const resource = getResourceOrThrow(ctx, id)
  // Same refusal as the lifecycle routes: an undeployed resource has no
  // container, so runtime.logs would otherwise surface a raw runtime error
  // ("no such container") instead of telling the caller what to actually do.
  refuseUndeployed(ctx, resource)
  const tailParam = url.searchParams.get('tail')
  const parsedTail = tailParam === null ? Number.NaN : Number(tailParam)
  const tail = Number.isFinite(parsedTail) && parsedTail > 0 ? Math.floor(parsedTail) : DEFAULT_LOG_TAIL
  const logs = await ctx.runtime.logs(resource.config.containerName, { tail })
  return { status: 200, body: { logs } }
}

// True once a first deploy has produced an image (ResourceConfigBase.image's
// comment, packages/core/src/types.ts:63: "null until a first deploy has
// produced one"). Keyed on the config field a deploy actually writes, not on
// `state`, deliberately: `undeployed` means no code has ever landed here,
// `failed` means code landed and a later deploy broke it, and a `failed`
// resource still carries whatever image last worked (deployApp's own
// wasUndeployed guard, packages/app/src/app.ts:453, only resets state back to
// `undeployed` when there was never an image to roll back to). Checking
// `state` here instead would also mis-skip one real edge case: a first
// deploy that builds an image and then fails before it proves it listens
// rolls `state` back to `undeployed` (packages/app/src/app.ts:508) while
// `config.image` is already the freshly built tag. Matches the guard
// deployApp and deployWorker already use for the identical question
// (packages/app/src/app.ts:433, packages/worker/src/worker.ts:555).
function isDeployed(resource: AppResource | WorkerResource): boolean {
  return resource.config.image !== null
}

function renderComposeHeader(ctx: DaemonContext, projectName: string, shape: 'preview' | 'released'): string[] {
  const projectDir = join(ctx.paths.projectsDir, projectName)
  const lines = [
    `# Generated by \`hobby eject ${projectName}${shape === 'released' ? ' --release' : ''}\`.`,
    '#',
    '# Every volume below is a directory hobby already owns, mounted in place:',
    `#   ${projectDir}`,
    '# Nothing was copied. Deleting that directory, HOBBY_HOME, or hobby itself',
    `# deletes this stack's data. \`hobby rm ${projectName}\` after a release leaves it`,
    '# untouched; to uninstall hobby, move the directories first and edit the',
    '# volume paths below to match.',
  ]
  if (shape === 'preview') {
    lines.push(
      '#',
      `# PREVIEW. hobby is still managing ${projectName}, and starting this file`,
      '# beside it would run a second postgres on the same live data directory,',
      '# with both accepting writes until a restart kept one and dropped the',
      `# other. Every service here is behind the profile \`${PREVIEW_PROFILE}\`, so`,
      '# `docker compose up` starts nothing from this file. For the file that is',
      `# meant to be started, run \`hobby eject ${projectName} --release\`: it stops`,
      "# hobby's containers first and emits the same services without the profile.",
      '# (With hobby stopped for good and the risk understood:',
      `#   docker compose --profile ${PREVIEW_PROFILE} up -d)`
    )
  }
  return lines
}

// A plain, literal rendering of what containerSpec (packages/pg/src/postgres.ts)
// actually asked Docker to create, not an aspiration: image, container name,
// the real generated credentials, the real host port and the real data
// directory. This is deliberately the whole implementation for this task:
// no side effects, nothing stopped, nothing deleted, no files written to
// disk. Real `hobby eject` (moving the daemon out of the way entirely) is
// portability/'s job and is not built here, see the task report.
//
// An app or worker with no image is skipped rather than rendered, and named
// in the returned `skipped` list: a compose service with no image cannot
// start, and `image: ${cfg.image}` below is a template literal, which
// stringifies `null` with no compile error, which is why nothing caught it
// before. Postgres needs no such guard: PostgresConfig.image is narrowed to
// `string` (packages/core/src/types.ts:80), and comparing a non-nullable
// string to `null` does not compile (TS2367), so the type system itself
// proves the postgres loop below can never emit `image: null`.
//
// Two shapes, and the difference is whether `docker compose up` starts
// anything. Every volume is hobby's own directory mounted in place, nothing
// is copied (issue #180), so a file started while hobby still manages the
// project runs a second postgres on the live data directory: the shared host
// port is the only thing that stops it, editing that port is the first thing
// someone does when compose says "port is already allocated", and both
// clusters then accept writes until a restart keeps one and drops the other
// (issue #174, reproduced). The preview shape therefore puts every service
// behind the compose profile `hobby-released`, which `up` does not start
// unless asked for by name, and says so in its header; the released shape is
// the plain, startable file, because `--release` has already stopped hobby's
// containers. Both headers name the directory the data lives in and what
// deleting it means, because the earlier file said nothing and docs promised
// "uninstallable with nothing lost".
export const PREVIEW_PROFILE = 'hobby-released'

function renderCompose(
  ctx: DaemonContext,
  projectName: string,
  resources: PostgresResource[],
  apps: AppResource[] = [],
  workers: WorkerResource[] = [],
  shape: 'preview' | 'released' = 'released'
): { compose: string; skipped: string[] } {
  // Every postgres resource in this project, by id, so an app's
  // databaseResourceId can be rewritten to the compose service name below.
  const byId = new Map(resources.map((resource) => [resource.id, resource]))
  const lines: string[] = [...renderComposeHeader(ctx, projectName, shape), 'services:']
  const guard = (): void => {
    if (shape === 'preview') {
      lines.push(`    profiles: ["${PREVIEW_PROFILE}"]`)
    }
  }
  const skipped: string[] = []
  for (const resource of resources) {
    const cfg = resource.config
    lines.push(`  ${resource.name}:`)
    guard()
    lines.push(`    image: ${cfg.image}`)
    // Deliberately no container_name. Pinning it to the name Hobbyist uses
    // means the emitted file cannot start while Hobbyist still manages this
    // project, which is exactly the state eject leaves you in today. Verified
    // against real Docker: compose refuses with a name conflict, and the whole
    // point of eject is that the result stands on its own. Letting compose
    // derive the name costs nothing and makes the file genuinely independent.
    lines.push('    restart: unless-stopped')
    lines.push('    environment:')
    lines.push(`      POSTGRES_USER: ${cfg.superuser}`)
    // The second, deliberate place the real password crosses the wire (see
    // wire.ts's own file comment): a docker-compose.yml with no working
    // password in it cannot start Postgres, which would make `hobby eject`
    // (CLAUDE.md's "you can always leave" promise, priority one of three)
    // hand back a file that lies about being able to stand alone. This is
    // not the resource-payload leak Item 1 closes, it is eject's entire
    // reason to exist.
    lines.push(`      POSTGRES_PASSWORD: ${cfg.password}`)
    lines.push(`      POSTGRES_DB: ${cfg.database}`)
    lines.push('    ports:')
    // With the same explicit loopback bind the daemon itself publishes this
    // container with (packages/core/src/docker.ts's buildCreateArgs, and
    // DEFAULT_PORT_BIND for why). This function's whole contract is that it
    // is a literal rendering of what Hobbyist actually asked Docker to
    // create, so a bare "25555:5432" here would hand the departing user a
    // compose file that publishes their database on every interface when
    // Hobbyist never did, at exactly the moment they stop having Hobbyist
    // to notice it for them.
    lines.push(`      - "${DEFAULT_PORT_BIND}:${cfg.hostPort}:5432"`)
    lines.push('    volumes:')
    // The postgres home directory, not PGDATA itself: postgres 18's image
    // refuses to start when the bind mount lands directly at
    // /var/lib/postgresql/data (see docs/decisions/0003's 2026-08-07
    // amendment). A compose file mounted at the old path would hand a
    // departing user a stack that exits 1 on `docker compose up`, which
    // would break eject's whole reason to exist.
    lines.push(`      - "${cfg.dataDir}:/var/lib/postgresql"`)
    // The same server arguments containerSpec gives the container hobby
    // runs (settingsCommand, packages/pg/src/settings.ts), so the ejected
    // stack starts with the settings it was running with (ADR 0003
    // invariant 3). Absent when none are declared, which leaves the
    // image's own CMD, as before. A flow sequence of JSON strings is valid
    // YAML, and every value was allowlisted and normalized, so none needs
    // escaping beyond the quotes.
    const command = settingsCommand(cfg.settings)
    if (command.length > 0) {
      lines.push(`    command: [${command.map((arg) => JSON.stringify(arg)).join(', ')}]`)
    }
  }

  for (const app of apps) {
    const cfg = app.config
    // No image, no service: see isDeployed's comment above for why this
    // checks `config.image` rather than `state`. Reported rather than
    // dropped, reusing the skip-reporting mechanism abe7582 added for a kind
    // that cannot be ejected at all: silence here would read as "hobby
    // exported everything" at exactly the moment the user has stopped being
    // able to ask.
    if (!isDeployed(app)) {
      skipped.push(`${app.name}: never deployed, so there is no image to run`)
      continue
    }
    lines.push(`  ${app.name}:`)
    guard()
    lines.push(`    image: ${cfg.image}`)
    // Emitted alongside `image:` rather than instead of it when we built it
    // from source. compose accepts both and treats the image as the tag for
    // what it builds, so the file starts immediately from the image already
    // on disk AND can be rebuilt from the same Dockerfile later. An ejected
    // stack that can only ever run one frozen image is not the "you can
    // always leave" promise, it is a snapshot.
    if (cfg.source !== null) {
      lines.push('    build:')
      lines.push(`      context: ${cfg.source.path}`)
      lines.push(`      dockerfile: ${cfg.source.dockerfile}`)
      const buildArgs = Object.entries(cfg.source.buildArgs ?? {})
      if (buildArgs.length > 0) {
        lines.push('      args:')
        for (const [key, value] of buildArgs) {
          lines.push(`        ${key}: ${JSON.stringify(value)}`)
        }
      }
    }
    lines.push('    restart: unless-stopped')
    lines.push('    environment:')
    lines.push(`      PORT: "${cfg.containerPort}"`)
    const database = cfg.databaseResourceId === null ? undefined : byId.get(cfg.databaseResourceId)
    if (database !== undefined) {
      // Rewritten to the COMPOSE service name, not the hobby container name.
      // Inside the emitted stack the database answers to `primary`, not to
      // `hobby-blog-primary`, so carrying the hobby name through would hand
      // the user an app that starts and then cannot reach its database, which
      // is a worse failure than not emitting it at all because it looks like
      // it worked.
      const db = database.config
      const user = encodeURIComponent(db.superuser)
      const password = encodeURIComponent(db.password)
      lines.push(`      DATABASE_URL: postgres://${user}:${password}@${database.name}:5432/${db.database}`)
    }
    for (const [key, value] of Object.entries(cfg.env)) {
      lines.push(`      ${key}: ${JSON.stringify(value)}`)
    }
    lines.push('    ports:')
    lines.push(`      - "${DEFAULT_PORT_BIND}:${cfg.hostPort}:${cfg.containerPort}"`)
  }

  for (const worker of workers) {
    const cfg = worker.config
    // Same guard as the app loop above, and load-bearing here in a second,
    // sharper way: buildRunnerManifest (packages/worker/src/worker.ts:135)
    // THROWS when config.manifest is null, and deployWorker always writes
    // image and manifest together in the same updateResourceConfig call,
    // never one without the other (packages/worker/src/worker.ts:590-610;
    // createWorkerResource's no-source path sets both null together too,
    // packages/worker/src/worker.ts:322-334), so `!isDeployed(worker)` here
    // guarantees `cfg.manifest !== null` at the call below. Without this
    // guard, one undeployed worker throws out of renderCompose entirely,
    // aborting eject for every healthy postgres in the same project, which
    // is exactly the failure eject exists to prevent.
    if (!isDeployed(worker)) {
      skipped.push(`${worker.name}: never deployed, so there is no image to run`)
      continue
    }
    lines.push(`  ${worker.name}:`)
    guard()
    lines.push(`    image: ${cfg.image}`)
    // No `build:` counterpart to the app kind's, deliberately. A worker's
    // Dockerfile is generated by hobby and lives under hobby's own home
    // directory, so pointing an ejected stack at it would make the file
    // depend on hobby still being installed, which is the opposite of what
    // ejecting means. The image is self-contained; rebuilding it is
    // `wrangler`'s job once you have left.
    lines.push('    restart: unless-stopped')
    lines.push('    environment:')
    const manifest = buildRunnerManifest(ctx, worker)
    const database = cfg.databaseResourceId === null ? undefined : byId.get(cfg.databaseResourceId)
    if (database !== undefined && manifest.hyperdrives !== undefined) {
      // Same rewrite as the app kind's DATABASE_URL, for the same reason:
      // inside the emitted stack the database answers to its compose service
      // name, not to `hobby-blog-primary`.
      const db = database.config
      const user = encodeURIComponent(db.superuser)
      const password = encodeURIComponent(db.password)
      manifest.hyperdrives = {
        ...manifest.hyperdrives,
        DB: `postgres://${user}:${password}@${database.name}:5432/${db.database}`,
      }
    }
    // An ejected worker has no queue (ADR 0013, and the notice
    // renderQueueEjectNotice prepends to this file): the broker is hobby's,
    // and it does not come along. Stripping the endpoint and the token here
    // (issue #169) is what makes that true rather than aspirational. Before
    // this, the compose file carried a live bearer token and the daemon's
    // enqueue URL, so an "ejected" worker kept producing into hobby's broker.
    // The binding names stay, so the runner still mounts env.X and the shim
    // answers send() with an error that says why (runtime-image.ts).
    manifest.queueEndpoint = null
    manifest.queueToken = null
    lines.push(`      HOBBY_WORKER_MANIFEST: ${JSON.stringify(JSON.stringify(manifest))}`)
    lines.push('    ports:')
    lines.push(`      - "${DEFAULT_PORT_BIND}:${cfg.hostPort}:${cfg.containerPort}"`)
    lines.push('    volumes:')
    // Both mounts, because a worker that comes up with an empty durable
    // object directory has lost its data as surely as a postgres pointed at
    // an empty PGDATA.
    lines.push(`      - "${ctx.paths.resourcePath(projectName, worker.name, 'state')}:/hobby/state"`)
    lines.push(`      - "${ctx.paths.resourcePath(projectName, worker.name, 'do')}:/hobby/do"`)
  }

  return { compose: `${lines.join('\n')}\n`, skipped }
}

// The Caddy half of eject. ADR 0009 is explicit that emitting the compose
// file alone leaks the promise: "an ejected app that no longer serves is not
// an ejected app." A Caddyfile is emitted rather than the JSON we push to the
// admin API, because the departing user is going to hand-edit this, and
// nobody hand-edits Caddy JSON.
//
// Deliberately points at the published host ports rather than at container
// names: this Caddy is not necessarily inside the compose network, and the
// ports are published on loopback either way.
function renderCaddyfile(routed: Array<{ hostname: string; hostPort: number }>): string {
  if (routed.length === 0) {
    return ''
  }
  const lines: string[] = []
  for (const entry of routed) {
    lines.push(`${entry.hostname} {`)
    lines.push(`\treverse_proxy ${DEFAULT_PORT_BIND}:${entry.hostPort}`)
    lines.push('}')
    lines.push('')
  }
  return lines.join('\n')
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

// Studio's Tables, Sql and Schema views (packages/studio/src/api.ts's
// runQuery) all rest on this one route. Waking happens through
// getOrCreateWake(ctx), the exact same idempotent, single-flight function
// the wake-on-connect proxy itself uses (see context.ts's own comment):
// a sleeping resource is woken and this call waits for real readiness
// (startPostgres never resolves early, see packages/pg/src/postgres.ts)
// before the query is ever attempted, which is what makes Studio's waking
// banner honest rather than theatrical. A resource already `running` skips
// the wake entirely, the same guard the proxy's own handleStartup uses.
//
// params is always passed straight through to runQuery, which hands it to
// the driver's own parameterized query path; this function never touches
// the SQL string itself.
async function queryRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const resource = expectPostgres(getResourceOrThrow(ctx, id), 'running SQL')
  const body = await readJsonBody(req)
  const sql = isRecord(body) ? body['sql'] : undefined
  const rawParams = isRecord(body) ? body['params'] : undefined

  if (typeof sql !== 'string' || sql.length === 0) {
    throw new HobbyError(
      'usage',
      'sql is required',
      'POST /v1/resources/:id/query expects { "sql": string, "params"?: unknown[] }'
    )
  }
  if (rawParams !== undefined && !isUnknownArray(rawParams)) {
    throw new HobbyError(
      'usage',
      'params must be an array',
      'POST /v1/resources/:id/query expects { "sql": string, "params"?: unknown[] }'
    )
  }
  const params = rawParams ?? []

  if (resource.state !== 'running') {
    await getOrCreateWake(ctx)(resource.id)
  }

  // The resource may have been replaced or re-configured by the wake above
  // (it was not, in practice, startPostgres never touches config, but
  // re-reading is what the proxy's own handleStartup does after a wake and
  // matching that is cheap insurance against relying on a config snapshot
  // that raced a concurrent change).
  const ready = expectPostgres(getResourceOrThrow(ctx, id), 'running SQL')
  // A query is activity, exactly as much as a proxy connection is, and the
  // hibernator has to hear about it from here because nothing else will:
  // Studio's Tables, Sql and Schema views never open a proxy connection.
  // Marked before the query runs so a hibernator tick that starts while a
  // long query is in flight already sees the resource as active, and again
  // in the finally so the idle threshold is measured from when the query
  // finished rather than from when it started. The finally also covers a
  // failed query: a statement that errored is still someone using this
  // database right now.
  ctx.activity.touch(ready.id)
  try {
    const result = await runQuery(ready.config, sql, params)
    return { status: 200, body: result }
  } finally {
    ctx.activity.touch(ready.id)
  }
}

// GET and POST /v1/resources/:id/extensions: the declared extensions of a
// postgres resource, and what its database actually has installed, with
// versions (docs/engine/CLAUDE.md, 2026-11-17 amendment).
//
// Both wake a sleeping database the way the query route does, through the
// same single-flight getOrCreateWake: "what is installed" is a question
// only a running Postgres can answer, and asking it is an explicit,
// per-resource request (like Studio's SQL), never a list page. The
// declared list alone is on every wire resource (config.extensions) and
// costs no wake. Every connection here carries HOBBY_APPLICATION_NAME, so
// it never counts as someone using the database.
//
// POST { add?: string[], remove?: string[] }. `add` is applied with
// CREATE EXTENSION IF NOT EXISTS ... CASCADE before the declaration is
// written, so a name the image does not ship is refused and the stored
// declaration never names something that is not there. The whole declared
// list is re-applied, not just the additions, which also repairs one that
// was dropped by hand. `remove` only undeclares: nothing is ever dropped,
// because DROP EXTENSION drops the objects that depend on it, and a
// platform that deletes a column of vectors because a list got shorter is
// the "losing data quietly" this project refuses to ship. A remove-only
// change touches no running Postgres and wakes nothing.
function declaredExtensions(resource: PostgresResource): string[] {
  return resource.config.extensions ?? []
}

async function wakeForExtensions(ctx: DaemonContext, resource: PostgresResource): Promise<PostgresResource> {
  if (resource.state !== 'running') {
    await getOrCreateWake(ctx)(resource.id)
  }
  return expectPostgres(getResourceOrThrow(ctx, resource.id), 'extensions')
}

async function getExtensionsRoute(ctx: DaemonContext, id: string): Promise<RouteResult> {
  const resource = await wakeForExtensions(ctx, expectPostgres(getResourceOrThrow(ctx, id), 'extensions'))
  ctx.activity.touch(resource.id)
  const installed = await (ctx.extensions ?? realExtensionOps).list(resource.config)
  const report: ExtensionReport = reportExtensions(declaredExtensions(resource), installed, resource.config.settings)
  return { status: 200, body: { extensions: report } }
}

async function setExtensionsRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const route = 'POST /v1/resources/:id/extensions'
  const resource = expectPostgres(getResourceOrThrow(ctx, id), 'extensions')
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const add = fields['add'] === undefined ? [] : validateExtensionNames(fields['add'], route)
  const remove = fields['remove'] === undefined ? [] : validateExtensionNames(fields['remove'], route)
  if (add.length === 0 && remove.length === 0) {
    throw new HobbyError('usage', 'nothing to change', `${route} expects { "add"?: string[], "remove"?: string[] }`)
  }
  const both = add.filter((name) => remove.includes(name))
  if (both.length > 0) {
    throw new HobbyError('usage', `${both.join(', ')} is both added and removed in one request`)
  }

  const current = declaredExtensions(resource)
  const next = [...current.filter((name) => !remove.includes(name)), ...add.filter((name) => !current.includes(name))]

  // Before any wake: an added extension that only works with a preloaded
  // library (pg_stat_statements) is refused while that library is not in
  // the resource's shared_preload_libraries, and the hint is the exact
  // `hobby pg config set` that preloads it. Once it is preloaded, the add
  // goes ahead as any other.
  if (add.length > 0) {
    const project = getOwningProjectOrThrow(ctx, resource)
    refuseMissingPreloads(missingPreloads(add, resource.config.settings), resource.config.settings, `${project.name}/${resource.name}`)
  }

  if (add.length === 0) {
    ctx.store.updateResourceConfig(resource.id, { ...resource.config, extensions: next })
    const installed =
      resource.state === 'running' ? await (ctx.extensions ?? realExtensionOps).list(resource.config) : null
    return { status: 200, body: { extensions: reportExtensions(next, installed, resource.config.settings), removed: remove } }
  }

  const ready = await wakeForExtensions(ctx, resource)
  ctx.activity.touch(ready.id)
  try {
    const installed = await (ctx.extensions ?? realExtensionOps).apply(ready.config, next)
    // Re-read before writing: the wake may have changed state, never config,
    // but the write must not resurrect a stale state field either.
    const latest = expectPostgres(getResourceOrThrow(ctx, id), 'extensions')
    ctx.store.updateResourceConfig(latest.id, { ...latest.config, extensions: next })
    return { status: 200, body: { extensions: reportExtensions(next, installed, latest.config.settings), removed: remove } }
  } finally {
    ctx.activity.touch(ready.id)
  }
}

// GET and POST /v1/resources/:id/settings: the server settings a postgres
// resource declares (packages/pg/src/settings.ts for the allowlist,
// packages/cli/src/daemon/pg-settings.ts for how a change is applied).
//
// GET never wakes anything: the declaration is the stored config, and what
// Postgres runs with is exactly that, as command-line arguments, from the
// next start on. It also carries the allowlist (`available`), so the CLI
// and MCP can show ranges and docs links without a second route.
//
// POST { set?: { name: value }, unset?: string[], allowPause?: boolean }.
// A sleeping database gets a new stopped container at once and the
// settings on its next wake; an awake one is restarted, which is a pause,
// so a pinned project needs allowPause.
async function getSettingsRoute(ctx: DaemonContext, id: string): Promise<RouteResult> {
  const resource = expectPostgres(getResourceOrThrow(ctx, id), 'settings')
  return {
    status: 200,
    body: {
      settings: resource.config.settings ?? {},
      needsPreload: missingPreloads(resource.config.extensions ?? [], resource.config.settings),
      available: settingCatalog(),
    },
  }
}

async function setSettingsRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const route = 'POST /v1/resources/:id/settings'
  const resource = expectPostgres(getResourceOrThrow(ctx, id), 'settings')
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const set = fields['set']
  const unset = fields['unset']
  if (set !== undefined && !isRecord(set)) {
    throw new HobbyError('usage', 'set must be an object of name to value', `${route} expects { "set": { "shared_buffers": "256MB" } }`)
  }
  if (unset !== undefined && (!Array.isArray(unset) || unset.some((name) => typeof name !== 'string'))) {
    throw new HobbyError('usage', 'unset must be an array of setting names', `${route} expects { "unset": ["shared_buffers"] }`)
  }
  if ((set === undefined || Object.keys(set).length === 0) && (unset === undefined || unset.length === 0)) {
    throw new HobbyError('usage', 'nothing to change', `${route} expects { "set"?: object, "unset"?: string[], "allowPause"?: boolean }`)
  }
  const allowPause = readOptionalBoolean(fields, 'allowPause', route)
  const project = getOwningProjectOrThrow(ctx, resource)
  const result = await applyPostgresSettings(ctx, project, resource, {
    ...(set !== undefined ? { set } : {}),
    ...(unset !== undefined ? { unset: unset as string[] } : {}),
    allowPause,
  })
  return {
    status: 200,
    body: {
      resource: await toWireResource(ctx, result.resource),
      settings: result.settings,
      applied: result.applied,
      pausedMs: result.pausedMs,
      needsPreload: result.needsPreload,
    },
  }
}

// Two calls in one route, and what `release` does NOT do is the design.
//
// Without `release` this is a pure read: a compose file rendered from real
// state, nothing written, nothing stopped, the project still managed. That
// stays the default, because the common use is looking at the file.
//
// With `release`, hobby stops acting on the project and keeps every record of
// it. Containers are stopped, the rows stay, the config stays, the credentials
// stay, the data directory is untouched, the network stays. The project is
// marked released and from then on hobby will not wake it, hibernate it, or
// reconcile it, because whatever the user started from that compose file now
// owns the data directory and two Postgres processes on one PGDATA is
// corruption. `hobby adopt` clears the mark and takes it back.
//
// An earlier version deleted the project instead. That was wrong for a reason
// worth writing down: --release is a flag someone types once, out of
// curiosity, on a project they care about, and if their export turns out to be
// botched there was no way back. Handing something over and destroying the
// only record of it are different operations, and only one of them is what
// this verb means. Deleting is what `hobby rm` is for, and it asks first.
//
// The full backlog of one queue, not a page: peek() takes a limit, and
// eject's whole point is handing over everything the project holds, so
// truncating this at some default page size (peekQueueRoute's
// DEFAULT_PEEK_LIMIT) would silently drop messages at exactly the moment
// nobody is left to notice. depth() first, then a peek() sized to it: peek's
// SQL carries no WHERE clause narrower than "every row in this table", so a
// limit equal to the row count returns the whole table in one call.
function readFullBacklog(path: string): LeasedMessage[] {
  return withQueueDbReadOnly<LeasedMessage[]>(path, [], (db) => {
    const total = queueDepth(db)
    return total === 0 ? [] : peek(db, total)
  })
}

// One line per message, decoded rather than left as codec.ts's encoded
// string. The reader of this file has, by definition, no hobbyist
// installation left to decode it with: codec.ts is not exported from
// @hobby.sh/queue's public surface (see index.ts), so an encoded string
// handed to a departing user is unreadable unless they go excavate that file
// out of this repository first. decodeMessageBody already carries the
// fallback peekQueueRoute relies on for the identical reason: a body this
// queue did not itself write, or one that fails to decode, is written out as
// the raw stored string rather than aborting the whole export.
// A queue message decoded through codec.ts can be a Map, a Set, a Date, a
// BigInt, a RegExp, or `undefined` (codec.ts's own Node union: 'map' | 'set'
// | 'date' | 'big' | 'regexp' | 'undef'), because that codec exists
// precisely to carry the types Cloudflare's structured-clone-compatible
// queue bodies support and plain JSON cannot. Handing a decoded value
// straight to JSON.stringify is silently wrong for most of that list,
// checked with `node -e` rather than assumed:
//
//   JSON.stringify(new Map([[1, 2]]))  -> '{}'    every entry gone
//   JSON.stringify(new Set([1, 2]))    -> '{}'    every entry gone
//   JSON.stringify(/abc/gi)            -> '{}'    pattern and flags gone
//   JSON.stringify(10n)                -> throws  aborts the whole export
//   JSON.stringify({ a: undefined })   -> '{}'    the key silently vanishes
//   JSON.stringify(new Date(0))        -> a bare ISO string, indistinguishable
//                                          from a real string the sender wrote
//
// toJsonSafe runs before JSON.stringify ever sees the value and turns each of
// those into a small, self-describing, JSON-safe wrapper: $map, $set,
// $date, $bigint, $regexp, $undefined. Lossless and readable without any of
// hobby's code: `["map",[[1,2]]]`, the codec's OWN encoding, was already
// more recoverable by hand than the '{}' this replaces, so the bar this
// clears is "at least as recoverable as the thing it decoded," not merely
// "does not crash." The convention is documented once, in the compose
// comment (renderQueueEjectNotice), not as a header line inside the JSONL
// files themselves: every line of every JSONL file stays exactly one
// message object, so the simplest possible consumer
// (`lines.map(JSON.parse)`) never has to know to skip a non-message first
// row.
//
// A visited-set guards a case codec.ts also supports and none of the above
// does: a circular or shared reference (codec.ts represents both with its
// own index-based node array). A plain recursive walk, or a raw
// JSON.stringify, throws "Converting circular structure to JSON" for a
// self-referential object, which would fail eject for the WHOLE project
// over one oddly-shaped message. A repeated ancestor becomes
// `{ "$circular": true }` instead: lossy for that one reference, but the
// rest of the backlog, and every other queue, still comes out intact.
const CIRCULAR_MARKER = { $circular: true }

function toJsonSafe(value: unknown, ancestors: ReadonlySet<unknown> = new Set()): unknown {
  if (value === undefined) {
    return { $undefined: true }
  }
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'bigint') {
    return { $bigint: value.toString() }
  }
  if (value instanceof Date) {
    return { $date: value.toISOString() }
  }
  if (value instanceof RegExp) {
    return { $regexp: { source: value.source, flags: value.flags } }
  }
  if (ancestors.has(value)) {
    return CIRCULAR_MARKER
  }
  const seenHere = new Set(ancestors)
  seenHere.add(value)
  if (value instanceof Map) {
    return {
      $map: Array.from(value.entries()).map(([key, item]) => [toJsonSafe(key, seenHere), toJsonSafe(item, seenHere)]),
    }
  }
  if (value instanceof Set) {
    return { $set: Array.from(value.values()).map((item) => toJsonSafe(item, seenHere)) }
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonSafe(item, seenHere))
  }
  // Everything else codec.ts can decode is a plain object (its own 'object'
  // tag, built from Object.entries on the way in), so walking own
  // enumerable properties here mirrors exactly what encodeBody read.
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = toJsonSafe(item, seenHere)
  }
  return out
}

interface QueueBacklogLine {
  id: string
  body: unknown
  attempts: number
  enqueuedAt: number
}

function toBacklogLine(message: LeasedMessage): QueueBacklogLine {
  return {
    id: message.id,
    body: toJsonSafe(decodeMessageBody(message)),
    attempts: message.attempts,
    // timestampMs is broker.ts's own alias for the enqueued_at column
    // (readyRows, leaseBatch, peek all select "enqueued_at AS timestamp"),
    // not a delivery or visibility time, so this is a direct rename, not a
    // reinterpretation.
    enqueuedAt: message.timestampMs,
  }
}

// JSON Lines, not a JSON array: a script reading the handover can process one
// message at a time without holding the whole backlog in memory, the same
// reason the broker itself never materialises a full result set. An empty
// queue renders as an empty string (see ejectRoute for why a queue that
// genuinely holds nothing still gets a file rather than no file at all).
function renderBacklogJsonl(messages: LeasedMessage[]): string {
  if (messages.length === 0) {
    return ''
  }
  return `${messages.map((message) => JSON.stringify(toBacklogLine(message))).join('\n')}\n`
}

interface QueueBacklog {
  name: string
  jsonl: string
  count: number
}

// Prepended to the compose file, not appended: this is what someone reads
// first when they open the file to see what they got, which is the only
// place a claim this important is guaranteed to be seen. A leading `#` line
// is a comment to docker compose (verified against real docker compose:
// `docker compose -f <file> config` on a file starting with one parses
// identically to the same file without it), so this changes nothing about
// whether the stack starts.
//
// ADR 0013 keeps the broker outside the runtime on purpose, which is exactly
// why there is no queue service to render here the way postgres, apps and
// workers get one: there is no container to hand over. What crosses instead
// is the data, written to queues/<name>.jsonl alongside this file, and this
// comment is what stops a departing user from assuming their queues came
// with them just because their database and their workers did.
function renderQueueEjectNotice(backlogs: QueueBacklog[]): string {
  const lines = [
    "# hobby's queue broker is not part of this stack. postgres, apps and",
    '# workers run in containers here; queues never did (ADR 0013), so an',
    "# ejected worker has nothing behind env.QUEUE.send() or a queue() handler,",
    '# even though its code is unchanged.',
    '#',
    '# Each queue below still had a backlog, and it was written to disk before',
    '# this file was generated, one JSON object per line (id, body, attempts,',
    '# enqueuedAt):',
    ...backlogs.map(
      (backlog) => `#   ${backlog.name}: queues/${backlog.name}.jsonl (${backlog.count} message${backlog.count === 1 ? '' : 's'})`
    ),
    '#',
    '# A body is plain JSON wherever the original value was plain JSON. Where',
    '# it was not (a JS Map, Set, Date, BigInt, RegExp, or `undefined`), it is a',
    '# small tagged wrapper instead of being silently emptied:',
    '#   Map        { "$map": [[key, value], ...] }',
    '#   Set        { "$set": [value, ...] }',
    '#   Date       { "$date": "<ISO 8601 string>" }',
    '#   BigInt     { "$bigint": "<digits>" }',
    '#   RegExp     { "$regexp": { "source": "...", "flags": "..." } }',
    '#   undefined  { "$undefined": true }',
    '# A value that refers back to itself, directly or through a shared',
    '# reference, reads as { "$circular": true } at the repeat.',
    '#',
    "# Wire your own broker (SQS, a self-hosted NATS, plain Postgres, whatever",
    "# you choose) and replay those files into it by hand; hobby's broker does",
    '# not come with you.',
    '',
  ]
  return `${lines.join('\n')}\n`
}

// The compose file is still rendered before anything else runs, because it is
// rendered from the store rows, credentials included, and it is the artifact
// the whole call exists to produce.
async function ejectRoute(ctx: DaemonContext, name: string, release: boolean): Promise<RouteResult> {
  const project = getProjectByNameOrThrow(ctx, name)
  const resources = ctx.store.listResources(project.id)
  // All three kinds are rendered: the call to renderCompose below, at :778,
  // emits a service for postgres, app and worker alike. ADR 0007 is explicit that a
  // kind which cannot be ejected does not ship, and EJECTABLE just below is
  // what keeps that true. What is filtered is not the kind but whether a
  // compute resource has ever been deployed: an app or worker with no image
  // is skipped and reported rather than rendered, see isDeployed's comment
  // above renderCompose and the skip-reporting note a few lines down.
  const postgresResources = resources.filter((r) => r.kind === 'postgres')
  const appResources = resources.filter((r) => r.kind === 'app')
  const workerResources = resources.filter((r) => r.kind === 'worker')
  const queueResources = resources.filter((r): r is QueueResource => r.kind === 'queue')
  // Every kind registered today can be ejected, which is what ADR 0007
  // requires before a kind ships. 'queue' earns its place here differently
  // from the other three: it never becomes a compose service (no container,
  // no image, ADR 0013), it hands over its backlog as queues/<name>.jsonl
  // instead, computed a few lines down. Kept as a computed list rather than
  // deleted so the next kind cannot quietly ship without one.
  const EJECTABLE: ReadonlySet<string> = new Set(['postgres', 'app', 'worker', 'queue'])
  const notEjectable = resources
    .filter((r) => !EJECTABLE.has(r.kind))
    .map((r) => `${r.name} (${r.kind})`)
  // renderCompose skips (and reports) any app or worker with no image: an
  // undeployed resource has never produced one, so there is no code to run
  // (isDeployed's comment above renderCompose). Its skip messages join
  // `notEjectable` below rather than a second field, reusing the one
  // skip-reporting mechanism abe7582 added instead of inventing another. When
  // every resource lands in that list, the refusal a few lines down fires
  // instead of returning a `services:` header with nothing under it: see that
  // check for why an empty compose file is not an acceptable 200.
  const rendered = renderCompose(
    ctx,
    project.name,
    postgresResources,
    appResources,
    workerResources,
    release ? 'released' : 'preview'
  )
  // The same isDeployed predicate renderCompose used, applied here so Caddy
  // never routes a hostname to a service renderCompose just skipped. ADR 0009
  // is explicit that "an ejected app that no longer serves is not an ejected
  // app," and a compose stack with no service behind a hostname is exactly
  // that, even though `hostname` and `hostPort` are both allocated at
  // creation (createAppResource, packages/app/src/app.ts; createWorkerResource,
  // packages/worker/src/worker.ts) and so are never null themselves, unlike
  // `image`.
  const deployedApps = appResources.filter(isDeployed)
  const deployedWorkers = workerResources.filter(isDeployed)
  const skippedReasons = [...notEjectable, ...rendered.skipped]

  // Nothing renderable: refuse rather than hand back a file that cannot
  // start. `services:` with nothing under it is not valid compose (verified
  // against real docker compose: `docker compose -f <file> config` on a bare
  // `services:` key fails with "services must be a mapping"), so returning
  // 200 here would hand the departing user a file docker cannot even parse,
  // at exactly the moment they are trying to leave, which fails CLAUDE.md's
  // "you can always leave" worse than saying plainly there is nothing here
  // yet. Two distinct shapes land here now that a project is not guaranteed
  // a postgres the instant it exists: every resource present was skipped
  // (Task 4 let a project hold only undeployed compute, and a later task
  // adds `hobby new --empty`), or the project holds no resources at all. The
  // message distinguishes the two, reusing skippedReasons so it never says
  // less than what renderCompose already knows: this is either "come back
  // once something has deployed" or "there is genuinely nothing here yet,"
  // never "hobby lost your data."
  const nothingToRender = postgresResources.length + deployedApps.length + deployedWorkers.length === 0
  if (nothingToRender && queueResources.length === 0) {
    throw new HobbyError(
      'usage',
      skippedReasons.length > 0
        ? `${name} has nothing to eject yet: ${skippedReasons.join('; ')}`
        : `${name} has no resources yet, so there is nothing to eject`,
      skippedReasons.length > 0
        ? 'deploy at least one app or worker, or wait for a resource to finish creating, then eject again'
        : 'create a resource first (hobby pg create, or deploy an app or worker), then eject again'
    )
  }

  // Read here, before `body` exists and well before the release branch below
  // touches anything: CLAUDE.md's first promise is "you can always leave",
  // and a queue's backlog is user data exactly as much as a postgres data
  // directory is. Reading it after --release had torn a container down would
  // be the same mistake `queueKindHandler.stop()` (a no-op today) happens
  // not to punish yet; computing the backlog in this same data-gathering
  // phase as `rendered` above means it never depends on that staying true.
  const queueBacklogs: QueueBacklog[] = queueResources.map((resource) => {
    const messages = readFullBacklog(queueDbPath(ctx.paths, project.name, resource.name))
    return { name: resource.name, jsonl: renderBacklogJsonl(messages), count: messages.length }
  })

  // A project holding only queues (issue #169) still ejects: its backlog is
  // user data, and "you can always leave" cannot wait for a database to
  // exist. There is no container to render, and `services:` with nothing
  // under it is not valid compose (verified: `docker compose config` fails
  // with "services must be a mapping"), so the file is the queue notice and
  // a comment saying why there is nothing else, never a bare `services:`.
  const queueOnlyCompose = (): string =>
    renderQueueEjectNotice(queueBacklogs) +
    [
      `# ${name} holds no database, app or deployed worker, so there is no service`,
      '# to run here: the queue backlogs above are the whole handover.',
      ...skippedReasons.map((reason) => `# skipped: ${reason}`),
      '',
    ].join('\n')

  const body = {
    // The queue notice is prepended, never appended, so it is the first
    // thing visible when the file is opened. Only rendered when this
    // project actually holds a queue: a project with none gets the exact
    // compose file it always did, with no disclaimer about a capability it
    // never touched.
    compose: nothingToRender
      ? queueOnlyCompose()
      : queueBacklogs.length === 0
        ? rendered.compose
        : renderQueueEjectNotice(queueBacklogs) + rendered.compose,
    // ADR 0009: without this, an ejected app comes up on a loopback port with
    // nothing routing a hostname to it, which is a running container rather
    // than a working site.
    caddyfile: renderCaddyfile([
      ...deployedApps.map((r) => ({ hostname: r.config.hostname, hostPort: r.config.hostPort })),
      ...deployedWorkers.map((r) => ({ hostname: r.config.hostname, hostPort: r.config.hostPort })),
    ]),
    dataDirs: postgresResources.map((resource) => resource.config.dataDir),
    released: release,
    notEjectable: skippedReasons,
    // One entry per queue in the project, EVERY queue, including one with
    // count 0: a missing entry must always mean "this project has no queue
    // named that," never "hobby forgot to hand it over," and the only way to
    // keep that distinction real is to always report, never omit on empty.
    queues: queueBacklogs,
  }

  if (!release) {
    return { status: 200, body }
  }

  // Stopped, not removed. A stopped container holds no port and no data
  // directory, so the compose file can start cleanly beside it, and leaving it
  // in place is what makes `hobby adopt` a state change rather than a rebuild.
  const failures: string[] = []
  for (const resource of resources) {
    if (resource.state !== 'running') continue
    try {
      await ctx.kinds.get(resource.kind).stop(ctx, resource)
    } catch (err) {
      failures.push(`${resource.name}: ${errorMessage(err)}`)
    }
  }

  ctx.store.setProjectReleased(project.id, new Date())

  if (failures.length > 0) {
    throw new HobbyError(
      'internal',
      `project ${name} is released, but ${failures.length} of its databases did not stop cleanly: ${failures.join('; ')}`,
      'nothing was deleted. Stop the container by hand before starting the compose file, so two postgres processes cannot open the same data directory'
    )
  }

  return { status: 200, body }
}

// The other direction. Nothing to rebuild and nothing to restore: the rows
// never went anywhere, so taking a project back is one column changing.
function adoptRoute(ctx: DaemonContext, name: string): RouteResult {
  const project = getProjectByNameOrThrow(ctx, name)
  if (project.releasedAt == null) {
    throw new HobbyError(
      'conflict',
      `project ${name} was not released`,
      'hobby is already managing it'
    )
  }
  ctx.store.setProjectReleased(project.id, null)
  return { status: 200, body: { project: ctx.store.getProject(project.id) } }
}

// ---------------------------------------------------------------------------
// Snapshot routes (ADR 0016, docs/backups/specs/2026-08-16-project-snapshots-design.md,
// "Daemon API"). Thin on purpose: quiesce, clone, manifest, resume and both
// restore shapes live in packages/cli/src/daemon/snapshots.ts and are tested
// there. What lives here is the policy a request has to clear before any of
// that runs, which is the part a caller can get wrong.
// ---------------------------------------------------------------------------

function readOptionalBoolean(fields: Record<string, unknown>, key: string, route: string): boolean {
  const value = fields[key]
  if (value === undefined) return false
  if (typeof value === 'boolean') return value
  throw new HobbyError('usage', `${key} must be true or false`, `${route} expects { "${key}": boolean }`)
}

// A pinned project (sleepAfterSeconds null: the hibernator skips it before
// anything else, hibernator.ts, and resourcesToStopOnShutdown in server.ts
// leaves it running across a daemon restart) is one whose operator said it
// must stay awake. A snapshot of it, or an in-place restore over it, stops
// whatever is running for the length of the copy. That is a real outage on
// exactly the project someone asked never to have one, so it is refused
// unless the request says, in so many words, that the pause is fine.
//
// Only resources that are running and would actually be stopped count. A
// pinned project whose resources are all asleep loses nothing, and neither
// does a queue: it holds no process, is `running` from creation, and its
// stop is a no-op (queueKindHandler, packages/queue/src/kind.ts), the same
// exemption the hibernator makes by kind. Counting it would demand the flag
// of every pinned project that happens to hold a queue.
//
// `online` is set only by the snapshot route, and only for a project that
// onlineSnapshotRefusal (snapshots.ts) accepts: then the refusal also names
// --online, the way to take the snapshot with no pause at all, which on a
// pinned production database is the answer rather than a flag that accepts
// an outage. An in-place restore has no online form, so it never says so.
function refusePausingPinned(
  ctx: DaemonContext,
  project: Project,
  allowPause: boolean,
  what: string,
  online: 'suggest' | 'never' = 'never'
): void {
  if (project.sleepAfterSeconds !== null || allowPause) {
    return
  }
  const awake = ctx.store
    .listResources(project.id)
    .filter((resource) => resource.state === 'running' && resource.kind !== 'queue')
  if (awake.length === 0) {
    return
  }
  const pause =
    'pass --allow-pause (API: "allowPause": true) to accept a few seconds of downtime, or put it to sleep first with `hobby sleep`'
  const hint =
    online === 'suggest' && onlineSnapshotRefusal(ctx, project) === null
      ? `pass --online (API: "online": true) to snapshot it with no pause at all, or ${pause}`
      : pause
  throw new HobbyError(
    'conflict',
    `project ${project.name} is pinned awake, and ${what} would stop ${awake.map((r) => r.name).join(', ')} while it runs`,
    hint
  )
}

// The same refusal ejectRoute's release and both proxies make: a released
// project's data directory is open in the user's own compose stack, and a
// clone of it taken here would be a hot copy hobby cannot quiesce, filed as
// a good one.
function refuseReleased(project: Project): void {
  if (project.releasedAt != null) {
    throw new HobbyError(
      'conflict',
      `project ${project.name} was released and is no longer managed by hobby`,
      `run \`hobby adopt ${project.name}\` first, after stopping the stack it was released to`
    )
  }
}

async function takeSnapshotRoute(ctx: DaemonContext, req: IncomingMessage, name: string): Promise<RouteResult> {
  const project = getProjectByNameOrThrow(ctx, name)
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const route = 'POST /v1/projects/:name/snapshots'
  const allowPause = readOptionalBoolean(fields, 'allowPause', route)
  const online = readOptionalBoolean(fields, 'online', route)
  // Contradictory rather than redundant: allowPause accepts the pause an
  // online snapshot exists to avoid. Refusing the pair says so, where
  // quietly ignoring one would leave a caller believing whichever it meant.
  if (online && allowPause) {
    throw new HobbyError(
      'usage',
      'online and allowPause cannot be combined',
      'online takes the snapshot without pausing anything, so there is no pause to allow'
    )
  }
  refuseReleased(project)
  // No pinned check for online: nothing is stopped, so pinning has nothing
  // to protect (takeOnlineSnapshot, snapshots.ts).
  if (!online) {
    refusePausingPinned(ctx, project, allowPause, 'a snapshot', 'suggest')
  }

  const snapshot = online ? await takeOnlineSnapshot(ctx, project.name) : await takeSnapshot(ctx, project.name)
  // Returned alongside the manifest so a caller can see that what was
  // running is running again, from the store rather than from a claim: a
  // resource that failed to restart is `failed` here (resume, snapshots.ts),
  // and the snapshot on disk is still good.
  const resources = await toWireResources(ctx, ctx.store.listResources(project.id))
  return {
    status: 201,
    body: {
      snapshot: toWireSnapshotManifest(snapshot),
      dir: snapshotDir(ctx.paths, project.name, snapshot.snapshotId),
      resources,
    },
  }
}

// Deliberately not a 404 for a project that no longer exists. Snapshots live
// under snapshots/<name>/, outside the project's own directory, precisely so
// they outlive it, and "I deleted the project, what can I get back" is the
// question this route is most needed for. validateName still runs, because
// the name is joined into a path.
async function listSnapshotsRoute(ctx: DaemonContext, req: IncomingMessage, name: string): Promise<RouteResult> {
  validateName(name)
  const access = accessOfRequest(req)
  // Snapshots are filed by name, so this directory can hold ones taken of an
  // earlier project that had this name. Someone with every project sees
  // them all, as before. Someone with a list sees the ones that are theirs.
  const snapshots = (await listSnapshots(ctx, name)).filter((manifest) => can(access, 'project.read', projectOfSnapshot(ctx, manifest)))
  return { status: 200, body: { snapshots: snapshots.map(toWireSnapshotManifest) } }
}

// Two shapes, one route, and the destructive one is never what a bare
// request gets (the same rule ejectRoute's ?release follows):
//
// - Default: into a NEW project, `as` or `<project>-restored`. Non-destructive,
//   the original is untouched and may keep running, so there is nothing to
//   pause and no pinned check.
// - `inPlace: true`: over the project the snapshot was taken of, replacing
//   its data (restoreInPlace, snapshots.ts, has the order and the reasons).
//   It stops that project for the swap, so a pinned one needs allowPause.
//
// The spec's first draft of --in-place (docs/backups/specs/, "Restore")
// refused a project that was not already fully stopped. This quiesces it
// instead, with the same guard a snapshot uses, because "stop everything by
// hand, then restore" is a manual quiesce with no activity guard and no
// resume, which is strictly worse than the one the daemon already has.
async function restoreSnapshotRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const route = 'POST /v1/snapshots/:id/restore'
  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const inPlace = readOptionalBoolean(fields, 'inPlace', route)
  const allowPause = readOptionalBoolean(fields, 'allowPause', route)
  const as = fields['as']
  if (as !== undefined && typeof as !== 'string') {
    throw new HobbyError('usage', 'as must be a project name', `${route} expects { "as": string }`)
  }
  if (inPlace && as !== undefined) {
    throw new HobbyError(
      'usage',
      'as and inPlace cannot be combined',
      'inPlace restores over the project the snapshot was taken of; as names a new project to restore into'
    )
  }

  const found = await findSnapshot(ctx, id)
  if (found === null) {
    throw new HobbyError('resource_not_found', `no snapshot ${id}`, 'run `hobby snapshot ls <project>`')
  }
  if (inPlace) {
    // restoreInPlace makes its own, fuller refusal for a project that is gone.
    const project = ctx.store.getProjectByName(found.manifest.project.name)
    if (project !== null) {
      refuseIfDisputed(ctx, project.name)
      refusePausingPinned(ctx, project, allowPause, 'an in-place restore')
    }
  }

  const result = await restoreSnapshot(ctx, id, inPlace ? { inPlace: true } : { as, remove: undoCreate })
  return {
    status: inPlace ? 200 : 201,
    body: {
      project: ctx.store.getProject(result.project.id),
      resources: await toWireResources(ctx, result.resources),
      restartFailures: result.restartFailures,
      preRestoreDir: result.preRestoreDir,
    },
  }
}

async function deleteSnapshotRoute(ctx: DaemonContext, id: string): Promise<RouteResult> {
  await deleteSnapshot(ctx, id)
  return { status: 200, body: { deleted: true } }
}

// ---------------------------------------------------------------------------
// Queue routes. This file is the only one that ever opens a queue's sqlite
// database (root CLAUDE.md: the daemon API is the only control surface, and
// keeping every open() call in one file is what stops the CLI and MCP from
// ever diverging on what a queue looks like). Every handler below reads or
// writes through @hobby.sh/queue's broker functions and nothing else.
// ---------------------------------------------------------------------------

const DEFAULT_PEEK_LIMIT = 10

// A queue whose sqlite file does not exist yet reads as empty rather than
// throwing. In normal operation createResourceRoute's queue branch above
// always creates the file at row-creation time, so this only matters for a
// row that reached the store some other way (a test fixture, or a future
// path that skips that step); a listing or a peek must never 500 because one
// queue's file is not there.
function withQueueDbReadOnly<T>(path: string, fallback: T, fn: (db: SqliteDatabase) => T): T {
  if (!existsSync(path)) {
    return fallback
  }
  const db = openDatabaseReadOnly(path)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

interface QueueStats {
  depth: number
  oldestTimestampMs: number | null
}

function readQueueStats(path: string): QueueStats {
  return withQueueDbReadOnly<QueueStats>(path, { depth: 0, oldestTimestampMs: null }, (db) => {
    const n = queueDepth(db)
    if (n === 0) {
      return { depth: 0, oldestTimestampMs: null }
    }
    // peek() orders by id, which sorts by creation (packages/queue/src/ids.ts),
    // so the first row of an unfiltered peek(db, 1) is the oldest message
    // this queue currently holds, delayed or leased ones included. That is
    // deliberately a different question from "the oldest ready message":
    // this is a listing, not a delivery decision.
    const [oldest] = peek(db, 1)
    return { depth: n, oldestTimestampMs: oldest === undefined ? null : oldest.timestampMs }
  })
}

interface QueueListEntry {
  resource: WireResource
  depth: number
  oldestMessageAgeSeconds: number | null
  consumer: WireResource | null
}

// GET /v1/projects/:name/queues. Every queue in the project, each enriched
// with what its own sqlite file and its consumer resource know: depth and
// oldest-message age come from the queue's own database, `consumer` is the
// full WireResource of whatever resource.config.consumerResourceId points
// at (or null), so the caller can read its state and, for a worker, its
// manifest, exactly the same way `hobby ls` already does for any other
// resource. That is what lets an undeployed consumer be rendered
// consistently: this route does not decide the wording, it hands back the
// fact (`config.manifest === null`) and lets the CLI's existing "(no code
// yet)" phrasing (packages/cli/src/cli/output.ts) speak for both places at
// once.
async function listQueuesRoute(ctx: DaemonContext, projectName: string): Promise<RouteResult> {
  const project = getProjectByNameOrThrow(ctx, projectName)
  const resources = ctx.store.listResources(project.id).filter((r): r is QueueResource => r.kind === 'queue')
  const nowMs = Date.now()

  const entries: QueueListEntry[] = []
  for (const resource of resources) {
    const stats = readQueueStats(queueDbPath(ctx.paths, project.name, resource.name))
    const consumerResource =
      resource.config.consumerResourceId === null ? null : ctx.store.getResource(resource.config.consumerResourceId)
    entries.push({
      resource: await toWireResource(ctx, resource),
      depth: stats.depth,
      oldestMessageAgeSeconds:
        stats.oldestTimestampMs === null ? null : Math.max(0, Math.round((nowMs - stats.oldestTimestampMs) / 1000)),
      consumer: consumerResource === null ? null : await toWireResource(ctx, consumerResource),
    })
  }

  return { status: 200, body: { queues: entries } }
}

interface QueueMessageWire {
  id: string
  timestampMs: number
  attempts: number
  contentType: ContentType
  body: unknown
  // What the message is doing right now and when it becomes visible (issue
  // #170), plus the dead letter provenance insertDeadLetter records (issue
  // #168). Both nulls for a message that was sent normally.
  state: PeekedState
  visibleAtMs: number
  deadLetteredAtMs: number | null
  failedAttempts: number | null
}

// Decodes a codec-encoded body back into the value the sender actually gave
// (every real sender, the runner shim in packages/worker/src/runtime-image.ts
// and this file's own enqueueRoute below, always writes contentType 'json'
// through encodeBody). Wrapped rather than left to throw: a body written by
// something else, or corrupted on disk, must not turn an otherwise-successful
// peek into a 500, it should just show up as the raw stored text.
function decodeMessageBody(message: LeasedMessage): unknown {
  if (message.contentType !== 'json') {
    return message.body
  }
  try {
    return decodeBody(message.body)
  } catch {
    return message.body
  }
}

function toWireMessage(message: PeekedMessage): QueueMessageWire {
  return {
    id: message.id,
    timestampMs: message.timestampMs,
    attempts: message.attempts,
    contentType: message.contentType,
    body: decodeMessageBody(message),
    state: message.state,
    visibleAtMs: message.visibleAtMs,
    deadLetteredAtMs: message.deadLetteredAtMs,
    failedAttempts: message.failedAttempts,
  }
}

// GET /v1/resources/:id/queue/messages?limit=. Non-destructive: peek() never
// touches lease_id, so a message read here is still exactly as deliverable
// afterward as it was before, unlike leaseBatch which is a real claim.
async function peekQueueRoute(ctx: DaemonContext, id: string, url: URL): Promise<RouteResult> {
  const resource = expectQueue(getResourceOrThrow(ctx, id), 'peeking messages')
  const project = getOwningProjectOrThrow(ctx, resource)

  const limitParam = url.searchParams.get('limit')
  const parsedLimit = limitParam === null ? Number.NaN : Number(limitParam)
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.floor(parsedLimit) : DEFAULT_PEEK_LIMIT

  const path = queueDbPath(ctx.paths, project.name, resource.name)
  const messages = withQueueDbReadOnly<PeekedMessage[]>(path, [], (db) => peek(db, limit, Date.now()))
  return { status: 200, body: { messages: messages.map(toWireMessage) } }
}

// POST /v1/resources/:id/queue/messages. Body: { "body": <any JSON value>,
// "delaySeconds"?: number }. `body` is the value itself, not a pre-encoded
// string: encodeBody runs here, once, so neither the CLI nor MCP ever needs
// to know this queue's wire format, the same reason peek's response above is
// already decoded rather than handing back an opaque codec string.
async function enqueueRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const resource = expectQueue(getResourceOrThrow(ctx, id), 'sending a message')
  const project = getOwningProjectOrThrow(ctx, resource)

  const parsed = await readJsonBody(req, ENQUEUE_BODY_BYTES)
  const fields = isRecord(parsed) ? parsed : {}
  if (!('body' in fields)) {
    throw new HobbyError(
      'usage',
      'body is required',
      'POST /v1/resources/:id/queue/messages expects { "body": <json value>, "delaySeconds"?: number }'
    )
  }
  const rawDelay = fields['delaySeconds']
  const delaySeconds = typeof rawDelay === 'number' ? rawDelay : undefined

  const path = queueDbPath(ctx.paths, project.name, resource.name)
  const db = openQueueDb(path)
  try {
    // enqueue() itself throws HobbyError('usage', ...) for every one of
    // Cloudflare's own limits (message size, batch size, delaySeconds
    // range), which propagates straight through dispatch's catch: this
    // route adds no second copy of those checks.
    const ids = enqueue(db, [{ body: encodeBody(fields['body']), contentType: 'json', delaySeconds }], Date.now())
    return { status: 201, body: { id: ids[0] } }
  } finally {
    db.close()
  }
}

// DELETE /v1/resources/:id/queue/messages. Returns the count purged so the
// caller can report what was actually lost, per broker.ts's own purge()
// comment: a queue that cannot say how much it dropped is a queue that
// silently lied about it.
async function purgeQueueRoute(ctx: DaemonContext, id: string): Promise<RouteResult> {
  const resource = expectQueue(getResourceOrThrow(ctx, id), 'purging messages')
  const project = getOwningProjectOrThrow(ctx, resource)

  const path = queueDbPath(ctx.paths, project.name, resource.name)
  if (!existsSync(path)) {
    return { status: 200, body: { purged: 0 } }
  }
  const db = openQueueDb(path)
  try {
    const count = purge(db)
    return { status: 200, body: { purged: count } }
  } finally {
    db.close()
  }
}

// POST /v1/resources/:id/queue/retention. Body: { "retentionSeconds": number }.
// Validated against Cloudflare's own bounds (MIN/MAX_RETENTION_SECONDS,
// packages/queue/src/broker.ts) and rejected outright outside them, never
// clamped: a silently clamped value is a value the caller thinks they set
// and did not, which is worse than an error naming the real bounds.
async function setRetentionRoute(ctx: DaemonContext, req: IncomingMessage, id: string): Promise<RouteResult> {
  const resource = expectQueue(getResourceOrThrow(ctx, id), 'setting retention')

  const body = await readJsonBody(req)
  const fields = isRecord(body) ? body : {}
  const raw = fields['retentionSeconds']
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new HobbyError(
      'usage',
      'retentionSeconds is required and must be a whole number of seconds',
      'POST /v1/resources/:id/queue/retention expects { "retentionSeconds": number }'
    )
  }
  if (raw < MIN_RETENTION_SECONDS || raw > MAX_RETENTION_SECONDS) {
    throw new HobbyError(
      'usage',
      `retentionSeconds must be between ${MIN_RETENTION_SECONDS} and ${MAX_RETENTION_SECONDS} (Cloudflare's own bounds: 60 seconds to 14 days), got ${raw}`,
      `pick a value from ${MIN_RETENTION_SECONDS} to ${MAX_RETENTION_SECONDS}`
    )
  }

  const config: QueueConfig = { ...resource.config, retentionSeconds: raw }
  ctx.store.updateResourceConfig(resource.id, config)
  return { status: 200, body: { resource: await toWireResource(ctx, getResourceOrThrow(ctx, id)) } }
}

function requireIdentity(ctx: DaemonContext): Identity {
  if (ctx.identity === undefined) {
    throw new HobbyError('conflict', 'this box has no accounts yet', 'run `hobby auth admin create` on the box first')
  }
  return ctx.identity
}

// People belong to an org. Without one there is nobody to list, add or
// change: in particular nobody can be given CLI access on a box with accounts
// and no org, where it would lie dormant and switch itself on the day the
// org is made.
async function requireOrgIdentity(ctx: DaemonContext): Promise<Identity> {
  const identity = requireIdentity(ctx)
  if ((await getOrg(identity)) === null) {
    throw new HobbyError('conflict', 'this box has no Organization yet', 'run `hobby create org` on the box first')
  }
  return identity
}

// Who is an admin is for admins to decide, signed in as themselves, or for
// someone with a shell on the box. Not for the box password or a token made
// with it, even though those are the box owner everywhere else: a leaked one
// could otherwise make an admin account that goes on working after the token
// is revoked and the password changed (review of Phase C, finding 2).
function requireAdminAccount(req: IncomingMessage, what: string): void {
  const caller = callerOf(req)
  if (caller.kind === 'socket' || (caller.kind === 'account' && caller.role === 'admin')) {
    return
  }
  throw new HobbyError(
    'forbidden',
    `${what} needs an admin signed in with their own account`,
    'the box password and tokens made with it cannot do this. Sign in to Studio as an admin, or use `hobby auth admin` on the box'
  )
}

// --- the record of changes ---------------------------------------------------

// What a person holds right now, in the words the record keeps, and their
// name. Null when there is no such person.
async function snapshotOf(identity: Identity, accountId: string): Promise<{ name: string; access: string } | null> {
  const person = (await listPeople(identity)).find((p) => p.id === accountId)
  if (person === undefined) {
    return null
  }
  // The full form, so a row shows everything that changed, and two states
  // that differ at all read differently.
  const held: Access = person.assignment === null ? { kind: 'everything' } : { kind: 'assigned', assignment: person.assignment }
  return { name: person.name, access: describeAccessInFull(held) }
}

// Writes one row to the record (packages/identity/src/changes.ts). Called
// after a change has happened, never before, so a refused change leaves
// nothing behind.
async function logChange(
  identity: Identity,
  req: IncomingMessage,
  about: { id: string; name: string },
  what: 'added' | 'removed' | 'access' | 'admin' | 'password-reset',
  before: string,
  after: string
): Promise<void> {
  const caller = callerOf(req)
  const who =
    caller.kind === 'account'
      ? { by: caller.account.id, byName: caller.account.name }
      : caller.kind === 'box-owner'
        ? { by: 'box-owner', byName: 'The box password, or a token made with it' }
        : { by: 'box', byName: 'A command run on the box' }
  await recordChange(identity, { ...who, about: about.id, aboutName: about.name, what, before, after })
}

// Runs a change to one person's access and records it: what they held
// before, what they hold after.
async function changeAndLog(
  identity: Identity,
  req: IncomingMessage,
  accountId: string,
  what: 'access' | 'admin',
  change: () => Promise<void>
): Promise<void> {
  const before = await snapshotOf(identity, accountId)
  await change()
  const after = await snapshotOf(identity, accountId)
  if (before !== null && after !== null && before.access !== after.access) {
    await logChange(identity, req, { id: accountId, name: after.name }, what, before.access, after.access)
  }
}

// The answer the access routes give, for a person and for oneself.
function renderAccess(role: string | null, held: Access, assignment: Assignment | null): RouteResult['body'] {
  return {
    role,
    assignment,
    description: describeAccess(held),
    permissions: permissionsOf(held).map((name) => {
      const info = permissionInfo(name)
      return { name, covers: info.covers, scope: info.scope, contained: info.contained }
    }),
  }
}

async function accessAnswer(identity: Identity, accountId: string): Promise<RouteResult['body']> {
  const person = (await listPeople(identity)).find((p) => p.id === accountId)
  if (person === undefined) {
    throw new HobbyError('usage', 'there is no such person')
  }
  const held: Access = person.assignment === null ? { kind: 'everything' } : { kind: 'assigned', assignment: person.assignment }
  return renderAccess(person.role, held, person.assignment)
}

// What the caller of this request holds. The unix socket and the box owner
// hold everything.
function accessOfRequest(req: IncomingMessage): Access {
  return accessOfCaller(callerOf(req))
}

// A project as this caller may see it. The address allowlist is a network
// control that needs box.manage to read by its own route, so it is not
// handed to everyone who can read the project.
function projectFor(req: IncomingMessage, project: Project): Project {
  if (can(accessOfRequest(req), 'box.manage', null)) {
    return project
  }
  const { allowlist: _hidden, ...rest } = project as Project & { allowlist?: unknown }
  return rest as Project
}

// The projects in a list that this caller may see. The one place a
// permission reaches into a handler: a route that spans projects lets
// through anyone who can read any, and shows each caller their own.
function visibleProjects(req: IncomingMessage, projects: Project[]): Project[] {
  const access = accessOfRequest(req)
  return projects.filter((project) => canSeeProject(access, project.id))
}

// A project that is gone leaves every person's list. Called wherever a
// project row is deleted, so the expiry sweep and an import that rolls back
// prune too, and so does a delete whose teardown then reports a failure.
async function forgetProjectInLists(ctx: DaemonContext, projectId: string): Promise<void> {
  if (ctx.identity !== undefined) {
    await dropProjectEverywhere(ctx.identity, projectId)
  }
}

// A project someone just made is theirs to see. Without this a developer
// limited to a list would create a project, or a branch, and lose sight of
// it at once.
async function joinCallerToProject(ctx: DaemonContext, req: IncomingMessage, projectId: string | undefined): Promise<void> {
  const caller = callerOf(req)
  if (projectId === undefined || caller.kind !== 'account' || ctx.identity === undefined) {
    return
  }
  await addProjectToAssignment(ctx.identity, caller.account.id, projectId)
}

// A second permission a handler needs, beyond the one its route names, once
// it has read enough of the request to know. Refused with 403.
function requirePermission(req: IncomingMessage, permission: Permission, projectId: string | null, what: string): void {
  if (!can(accessOfRequest(req), permission, projectId)) {
    throw new HobbyError('forbidden', `${what} needs a permission you do not have: ${permissionInfo(permission).covers.toLowerCase()}`, 'an admin of this box decides who may do what')
  }
}

// Pinning a project awake spends the box's memory for everyone, which is why
// changing a project's sleep policy needs box.manage. Creating a project
// takes the same field, so it needs it there too.
function refuseSleepPolicyForDeveloper(req: IncomingMessage, given: boolean): void {
  if (given) {
    requirePermission(req, 'box.manage', null, 'Choosing how long a project stays awake')
  }
}

// A developer may not have the daemon build from a path on this machine
// (design 17.1). They can deploy code, which is already code execution here,
// but naming a server path is the easy way to more: build with HOBBY_HOME as
// the context and every database password is in the image. The box owner
// and admins may, as before, and so may the unix socket.
//
// Uploading code from another machine is not built (Phase F of the plan).
// Until it is, a developer can deploy an app from an image reference and
// nothing that has to be built here. The message says what they can do,
// not what is missing.
function refuseServerPathForDeveloper(req: IncomingMessage, hasSource: boolean): void {
  const caller = callerOf(req)
  if (hasSource && caller.kind === 'account' && caller.role !== 'admin') {
    throw new HobbyError(
      'forbidden',
      'a deploy from a folder on the server needs an admin',
      'deploy an app from an image, or ask an admin to run this deploy'
    )
  }
}

// --- who may call what -------------------------------------------------------

function guard(permission: Permission, project?: ProjectFinder): RouteAccess {
  return project === undefined ? { class: 'guarded', permission } : { class: 'guarded', permission, project }
}

// The three ways a route names its project. Each returns the error its own
// handlers raise for a thing that does not exist (see ProjectFinder).
const byName: ProjectFinder = (ctx, params) => ({
  id: ctx.store.getProjectByName(params['name'] as string)?.id ?? null,
  missing: new HobbyError('project_not_found', `no project named ${params['name']}`),
})

// The snapshot routes under a project raise the same error with a hint.
const byNameForSnapshots: ProjectFinder = (ctx, params) => ({
  id: ctx.store.getProjectByName(params['name'] as string)?.id ?? null,
  missing: new HobbyError('project_not_found', `no project named ${params['name']}`, 'run `hobby ls` to see what exists'),
})

const byResource: ProjectFinder = (ctx, params) => ({
  id: ctx.store.getResource(params['id'] as string)?.projectId ?? null,
  missing: new HobbyError('resource_not_found', `no resource with id ${params['id']}`),
})

// A snapshot is filed under its project's name and outlives the project,
// and a name can be reused. So whose it is comes from the project id written
// into it when it was taken, never from the name: otherwise whoever next
// holds that name would hold a deleted project's data. If that project is
// gone, or the snapshot predates the id being recorded, it is in nobody's
// list and only someone with every project may touch it.
function projectOfSnapshot(ctx: DaemonContext, manifest: SnapshotManifest): string | null {
  const id = manifest.project.id
  return typeof id === 'string' && ctx.store.getProject(id) !== null ? id : null
}

const bySnapshot: ProjectFinder = async (ctx, params) => {
  const found = await findSnapshot(ctx, params['id'] as string)
  return {
    id: found === null ? null : projectOfSnapshot(ctx, found.manifest),
    missing: new HobbyError('resource_not_found', `no snapshot ${params['id']}`, 'run `hobby snapshot ls <project>`'),
  }
}

// Every route the control plane serves, in one list (route-table.ts explains
// why it is a list). The order is the order the old if-chain tried them in,
// and it does not matter: route-table.test.ts and
// route-classification.test.ts require that no two entries can match the same
// request.
//
// `access` says who may call a route over the network: the permission it
// needs and how to find the project it is about. It is read by the gate on
// the network listener (studio/authorize.ts) and by nothing here: the unix
// socket serves every entry to whoever can open it.
export const ROUTES: readonly RouteDef[] = [
  {
    method: 'GET',
    pattern: 'v1/health',
    access: { class: 'open' },
    // With the proxy as its own process, its supervisor's state too
    // (proxy-supervisor.ts): `failed` after a crash loop it gave up on, when
    // every database is unreachable, which makes the daemon `degraded`. Only
    // the state word, no pid or reason: this route is unauthenticated on the
    // studio listener. The detail is in GET /v1/preflight (`hobby init`).
    handler: (ctx) => {
      const proxy = ctx.proxyHealth?.().state
      // A fleet node whose data folder is another box's (ADR 0024 F4, "The
      // fleet stamp"). Absent otherwise, and on every box in no fleet.
      const stamp = ctx.fleetIndex?.state().stamp ?? 'ok'
      // A fleet file this box cannot read (fleet/status.ts fleetFault): the
      // fleet part is off and the projects are served. The word only, as
      // above; `hobby fleet status` names the file.
      const fault = fleetFault(ctx.paths) !== null
      return {
        status: 200,
        body: {
          status: proxy === 'failed' || stamp !== 'ok' || fault ? 'degraded' : 'ok',
          ...(proxy === undefined ? {} : { proxy }),
          ...(fault ? { fleet: 'fault' } : stamp === 'ok' ? {} : { fleet: 'stamp-mismatch' }),
        },
      }
    },
  },
  {
    // Its own route, not a field on /v1/health, because health is the one
    // path the studio listener answers without a session (studio/routes.ts)
    // and that listener faces the network (ADR 0008). A version string is
    // small, but telling an unauthenticated caller exactly which build is
    // listening is the kind of disclosure the gate exists to prevent. Here
    // it sits behind the gate like every other route, and `hobby version`
    // reads it over the unix socket or an authenticated remote (ADR 0018).
    method: 'GET',
    pattern: 'v1/version',
    access: guard('box.read'),
    handler: () => ({ status: 200, body: { version: CLI_VERSION } }),
  },
  {
    // POST /v1/identity/admins: create an admin account (ADR 0026). The first
    // call on a box also creates identity.db and its secret.
    //
    // Socket-only. The network listener answers 404 for this path to every
    // caller, the box owner included: whoever can make an admin owns the box,
    // so it takes a shell on the box, which is the root of trust (ADR 0008).
    // The password arrives in the body and nothing here logs or echoes it.
    method: 'POST',
    pattern: 'v1/identity/admins',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const name = isRecord(body) ? body['name'] : undefined
      const email = isRecord(body) ? body['email'] : undefined
      const password = isRecord(body) ? body['password'] : undefined
      if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
        throw new HobbyError('usage', 'name, email and password are required', 'POST /v1/identity/admins expects { "name": string, "email": string, "password": string }')
      }
      // Checked before the database is created, so a refused first admin does
      // not leave an empty identity.db behind.
      assertAdminInput({ name, email, password })
      const identity = await ensureIdentity(ctx)
      const admin = await createAdmin(identity, { name, email, password })
      await logChange(identity, req, admin, 'added', 'No account', 'Everything')
      return { status: 201, body: { admin: { id: admin.id, name: admin.name, email: admin.email } } }
    },
  },
  {
    // POST /v1/identity/admins/password: set an admin's password, by email.
    // For the admin who has lost theirs. Socket-only for the same reason
    // creating one is.
    method: 'POST',
    pattern: 'v1/identity/admins/password',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const email = isRecord(body) ? body['email'] : undefined
      const password = isRecord(body) ? body['password'] : undefined
      if (typeof email !== 'string' || typeof password !== 'string') {
        throw new HobbyError('usage', 'email and password are required')
      }
      const admin = await setAdminPassword(requireIdentity(ctx), email, password)
      return { status: 200, body: { admin: { id: admin.id, name: admin.name, email: admin.email } } }
    },
  },

  {
    // POST /v1/identity/admins/role: make someone an admin, or unmake one, by
    // email, from the box. The same thing an admin does in Studio
    // (POST /v1/people/:id/admin), for when there is no admin who can: the
    // only admin has left, or nobody can sign in. Socket-only.
    method: 'POST',
    pattern: 'v1/identity/admins/role',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const email = isRecord(body) ? body['email'] : undefined
      const admin = isRecord(body) ? body['admin'] : undefined
      if (typeof email !== 'string' || typeof admin !== 'boolean') {
        throw new HobbyError('usage', 'email and admin are required', 'expects { "email": string, "admin": true } or { ..., "admin": false }')
      }
      const identity = requireIdentity(ctx)
      const account = await setAdminByEmail(identity, email, admin)
      const after = await snapshotOf(identity, account.id)
      await logChange(identity, req, account, 'admin', admin ? 'Not an admin' : 'Everything', after?.access ?? (admin ? 'Everything' : 'No longer an admin'))
      return { status: 200, body: { account: { id: account.id, name: account.name, email: account.email, isAdmin: account.isAdmin } } }
    },
  },

  // --- the org, and its people ------------------------------------------------

  {
    // Whether this box has an org, and how many admins. The CLI asks this
    // before `hobby create org`, over the socket.
    method: 'GET',
    pattern: 'v1/org',
    access: guard('people.read'),
    handler: async (ctx) => {
      if (ctx.identity === undefined) {
        return { status: 200, body: { org: null, admins: 0 } }
      }
      return { status: 200, body: { org: await getOrg(ctx.identity), admins: await countAdmins(ctx.identity) } }
    },
  },
  {
    // POST /v1/org: make this box's one Organization (ADR 0025). Socket-only:
    // it changes what kind of box this is, once, and there is no way back in
    // this build.
    method: 'POST',
    pattern: 'v1/org',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const name = isRecord(body) ? body['name'] : undefined
      if (typeof name !== 'string') {
        throw new HobbyError('usage', 'name is required', 'POST /v1/org expects { "name": string }')
      }
      // A fleet's identity node changes only by a box with an org joining an
      // org-less fleet (ADR 0024 F2 step 8; identity Phase G, G4).
      if (isFleetMember(ctx.paths)) {
        throw new HobbyError('conflict', 'this box is a node of a fleet, and an Organization is never started on a fleet node', 'a fleet gets an Organization when a box that already has one joins it with an --identity invite')
      }
      return { status: 201, body: { org: await createOrg(requireIdentity(ctx), { name }) } }
    },
  },

  // --- the fleet (ADR 0024) ------------------------------------------------------

  {
    // POST /v1/fleet/init: make this box the authority of a new fleet
    // (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1).
    // Socket-only: it mints the keys every node of the fleet will trust, and
    // the spec's Surface table keeps it off the network and off MCP. Every F1
    // step is built. It takes the recovery key's public half only: the CLI
    // makes the key pair and keeps the private half.
    method: 'POST',
    pattern: 'v1/fleet/init',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const name = isRecord(body) ? body['name'] : undefined
      const host = isRecord(body) ? body['host'] : undefined
      const tlsCert = isRecord(body) ? body['tlsCert'] : undefined
      const tlsKey = isRecord(body) ? body['tlsKey'] : undefined
      const recoveryRecipient = isRecord(body) ? body['recoveryRecipient'] : undefined
      const recoveryKeyShown = isRecord(body) ? body['recoveryKeyShown'] : undefined
      if (
        typeof name !== 'string' ||
        typeof host !== 'string' ||
        (tlsCert !== undefined && typeof tlsCert !== 'string') ||
        (tlsKey !== undefined && typeof tlsKey !== 'string') ||
        (recoveryRecipient !== undefined && typeof recoveryRecipient !== 'string') ||
        (recoveryKeyShown !== undefined && typeof recoveryKeyShown !== 'boolean')
      ) {
        throw new HobbyError(
          'usage',
          'name and host are required',
          'POST /v1/fleet/init expects { "name": string, "host": string, "tlsCert"?: string, "tlsKey"?: string, "recoveryRecipient"?: string, "recoveryKeyShown"?: boolean }'
        )
      }
      return {
        status: 201,
        body: await initFleet(ctx, {
          name,
          host,
          ...(tlsCert !== undefined ? { tlsCert } : {}),
          ...(tlsKey !== undefined ? { tlsKey } : {}),
          ...(recoveryRecipient !== undefined ? { recoveryRecipient } : {}),
          ...(recoveryKeyShown === true ? { recoveryKeyShown: true } : {}),
        }),
      }
    },
  },
  {
    // POST /v1/fleet/authority/recovery-key: a new recovery key's public
    // half, which every export from now on is encrypted to
    // (fleet/authority.ts replaceRecoveryRecipient; the spec's amendment of
    // 2026-12-24). Socket-only and off MCP, like the export: whoever may
    // call it decides who can open the CA keys' only copy.
    method: 'POST',
    pattern: 'v1/fleet/authority/recovery-key',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const recoveryRecipient = isRecord(body) ? body['recoveryRecipient'] : undefined
      if (typeof recoveryRecipient !== 'string') {
        throw new HobbyError('usage', 'recoveryRecipient is required', 'POST /v1/fleet/authority/recovery-key expects { "recoveryRecipient": string }, an age X25519 recipient')
      }
      return { status: 200, body: replaceRecoveryRecipient(ctx.paths, recoveryRecipient) }
    },
  },
  {
    // POST /v1/fleet/authority/export: the authority's state, encrypted to
    // the recovery key, written to `out` on this box (F7, fleet/export.ts).
    // Socket-only, and off MCP, by the spec's Surface table: it copies the
    // CA keys, even if only in a form no box can read.
    method: 'POST',
    pattern: 'v1/fleet/authority/export',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const out = isRecord(body) ? body['out'] : undefined
      if (typeof out !== 'string') {
        throw new HobbyError('usage', 'out is required', 'POST /v1/fleet/authority/export expects { "out": string }, an absolute path for a new file')
      }
      return { status: 201, body: await exportAuthority(ctx, { out }) }
    },
  },
  {
    // POST /v1/fleet/invites: an invite to the fleet, on its authority (F2
    // "Inviting", fleet/invites.ts). Socket-only, by the box owner: the
    // answer carries the join token, a secret. An admin inviting from
    // another node needs ADR 0026 Phase E and is not built.
    method: 'POST',
    pattern: 'v1/fleet/invites',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const expires = isRecord(body) ? body['expires'] : undefined
      const noVote = isRecord(body) ? body['noVote'] : undefined
      const identity = isRecord(body) ? body['identity'] : undefined
      if (
        (body !== undefined && body !== null && !isRecord(body)) ||
        (expires !== undefined && typeof expires !== 'string') ||
        (noVote !== undefined && typeof noVote !== 'boolean') ||
        (identity !== undefined && typeof identity !== 'boolean')
      ) {
        throw new HobbyError('usage', 'the invite request is malformed', 'POST /v1/fleet/invites expects { "expires"?: string, "noVote"?: boolean, "identity"?: boolean }')
      }
      return {
        status: 201,
        body: await createInvite(ctx, {
          ...(expires !== undefined ? { expires } : {}),
          ...(noVote !== undefined ? { noVote } : {}),
          ...(identity !== undefined ? { identity } : {}),
        }),
      }
    },
  },
  {
    // POST /v1/fleet/join: join this box to a fleet with a token, or carry
    // on with a join that stopped (F2 "Joining", fleet/join.ts).
    // Socket-only: it puts the box on another network and gives it a fleet's
    // keys.
    method: 'POST',
    pattern: 'v1/fleet/join',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const token = isRecord(body) ? body['token'] : undefined
      const label = isRecord(body) ? body['label'] : undefined
      const resume = isRecord(body) ? body['resume'] : undefined
      const replaceTailnet = isRecord(body) ? body['replaceTailnet'] : undefined
      if (
        !isRecord(body) ||
        (token !== undefined && typeof token !== 'string') ||
        (label !== undefined && typeof label !== 'string') ||
        (resume !== undefined && typeof resume !== 'boolean') ||
        (replaceTailnet !== undefined && typeof replaceTailnet !== 'boolean') ||
        (token === undefined) === (resume !== true)
      ) {
        throw new HobbyError(
          'usage',
          'give a token, or resume: true',
          'POST /v1/fleet/join expects { "token": string, "label"?: string, "replaceTailnet"?: boolean } or { "resume": true }'
        )
      }
      return {
        status: 201,
        body: await joinFleet(ctx, {
          ...(token !== undefined ? { token } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(resume === true ? { resume } : {}),
          ...(replaceTailnet !== undefined ? { replaceTailnet } : {}),
        }),
      }
    },
  },
  {
    // GET /v1/fleet: `hobby fleet status` (Surface; F3 gives it the voters).
    // Socket-only until ADR 0026 Phase E: it lists every member's mesh
    // address. MCP reaches it over the socket (hobby_fleet_status).
    method: 'GET',
    pattern: 'v1/fleet',
    access: { class: 'socket-only' },
    handler: async (ctx) => ({ status: 200, body: await fleetStatus(ctx) }),
  },
  {
    // POST /v1/fleet/reconcile: this node's minute pass over the project
    // index, now (F4 "Reconcile", fleet/index-loop.ts). `apply` also removes
    // the records the mass-removal guard held back. Socket-only.
    method: 'POST',
    pattern: 'v1/fleet/reconcile',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const apply = isRecord(body) ? body['apply'] : undefined
      if (apply !== undefined && typeof apply !== 'boolean') throw new HobbyError('usage', 'apply must be a boolean', 'POST /v1/fleet/reconcile expects { "apply"?: boolean }')
      const result = await reconcileIndex(ctx, { apply: apply === true })
      ctx.fleetIndex?.passed(result)
      return { status: 200, body: result }
    },
  },
  {
    // POST /v1/fleet/names/repair: rebuild every name from the project
    // records (F4 "Repairing names", fleet/names-repair.ts). Socket-only on
    // the authority. Without `changes` it changes nothing and answers with
    // what it would do; with the list the operator confirmed, it does that.
    method: 'POST',
    pattern: 'v1/fleet/names/repair',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const changes = isRecord(body) ? body['changes'] : undefined
      if (changes !== undefined && !(Array.isArray(changes) && changes.every(isRecord))) {
        throw new HobbyError('usage', 'changes must be the list an earlier answer gave', 'POST /v1/fleet/names/repair expects { "changes"?: [...] }')
      }
      const confirmed = (changes as Array<Record<string, unknown>> | undefined)?.map(
        ({ name, from, to, modRevision, lastSeenOn }) => ({ name, from, to, modRevision, lastSeenOn }) as NameChange
      )
      return { status: 200, body: await repairNames(ctx, confirmed) }
    },
  },
  {
    // POST /v1/fleet/voters/promote: a pass of voter promotion now, rather
    // than at the authority's next minute (F3 "Voter count",
    // fleet/voters.ts). Socket-only on the authority: it changes who votes.
    method: 'POST',
    pattern: 'v1/fleet/voters/promote',
    access: { class: 'socket-only' },
    handler: async (ctx) => ({ status: 200, body: await promoteVoters(ctx) }),
  },
  {
    // POST /v1/fleet/voters/:node/demote: F3 "Demoting a voter", and the
    // node held out of voting until allowed again.
    method: 'POST',
    pattern: 'v1/fleet/voters/:node/demote',
    access: { class: 'socket-only' },
    handler: async (ctx, _req, { node }) => ({ status: 200, body: await demoteVoter(ctx, node as string) }),
  },
  {
    // POST /v1/fleet/voters/:node/allow: the next pass may promote it.
    method: 'POST',
    pattern: 'v1/fleet/voters/:node/allow',
    access: { class: 'socket-only' },
    handler: async (ctx, _req, { node }) => ({ status: 200, body: await allowVoter(ctx, node as string) }),
  },
  {
    // POST /v1/fleet/leave: take this box out of its fleet (F6 "hobby fleet
    // leave", fleet/leave.ts). `force` does the local part only, for a box
    // that cannot reach its fleet. Socket-only: it ends this box's
    // membership and deletes its fleet keys.
    method: 'POST',
    pattern: 'v1/fleet/leave',
    access: { class: 'socket-only' },
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const input = isRecord(body) ? body : {}
      for (const flag of ['force', 'dropIdentity'] as const) {
        if (input[flag] !== undefined && typeof input[flag] !== 'boolean') throw new HobbyError('usage', `${flag} must be a boolean`, 'POST /v1/fleet/leave expects { "force"?: boolean, "dropIdentity"?: boolean }')
      }
      return { status: 200, body: await leaveFleet(ctx, { force: input['force'] === true, dropIdentity: input['dropIdentity'] === true }) }
    },
  },
  {
    // DELETE /v1/fleet/members/:node: take a node out of the fleet, on the
    // authority (F6 "hobby fleet remove", fleet/removal.ts): off the mesh
    // first, then out of etcd, then out of the document. Socket-only.
    method: 'DELETE',
    pattern: 'v1/fleet/members/:node',
    access: { class: 'socket-only' },
    handler: async (ctx, _req, { node }) => ({ status: 200, body: await removeNode(ctx, node as string) }),
  },
  {
    // POST /v1/fleet/members/:node/forget-projects: delete the project
    // records and names a removed node left in the index (F6). Without
    // `confirm` it deletes nothing and answers with what it would; with the
    // answer the operator saw, it deletes that. Socket-only on the authority.
    method: 'POST',
    pattern: 'v1/fleet/members/:node/forget-projects',
    access: { class: 'socket-only' },
    handler: async (ctx, req, { node }) => {
      const body = await readJsonBody(req)
      const confirm = isRecord(body) ? body['confirm'] : undefined
      if (confirm !== undefined && !isRecord(confirm)) {
        throw new HobbyError('usage', 'confirm must be the answer an earlier call gave', 'POST /v1/fleet/members/:node/forget-projects expects { "confirm"?: {...} }')
      }
      return { status: 200, body: await forgetProjects(ctx, node as string, confirm) }
    },
  },
  {
    method: 'GET',
    pattern: 'v1/people',
    access: guard('people.read'),
    handler: async (ctx) => ({ status: 200, body: { people: await listPeople(await requireOrgIdentity(ctx)) } }),
  },
  {
    // The record of changes to who can do what, newest first. Nothing can
    // be edited or removed through any route.
    method: 'GET',
    pattern: 'v1/people/changes',
    access: guard('people.read'),
    handler: async (ctx, _req, _params, url) => {
      const limit = Number(url.searchParams.get('limit') ?? '')
      return {
        status: 200,
        body: { changes: await listChanges(await requireOrgIdentity(ctx), Number.isInteger(limit) && limit > 0 ? limit : undefined) },
      }
    },
  },
  {
    // Adds a person and answers with the one-time link that lets them set a
    // password. The link is in this response and nowhere else, ever.
    method: 'POST',
    pattern: 'v1/people',
    access: guard('people.manage'),
    handler: async (ctx, req) => {
      const body = await readJsonBody(req)
      const name = isRecord(body) ? body['name'] : undefined
      const email = isRecord(body) ? body['email'] : undefined
      if (typeof name !== 'string' || typeof email !== 'string') {
        throw new HobbyError('usage', 'name and email are required', 'POST /v1/people expects { "name": string, "email": string }')
      }
      const identity = await requireOrgIdentity(ctx)
      const { account, link } = await addPerson(identity, { name, email })
      await logChange(identity, req, account, 'added', 'Not in the Organization', 'No Studio access')
      return { status: 201, body: { person: { ...account, role: 'member', hasPassword: false }, link } }
    },
  },
  {
    // Makes or unmakes an admin. An admin's own account, and nobody else
    // over the network: see requireAdminAccount.
    method: 'POST',
    pattern: 'v1/people/:id/admin',
    access: guard('admins.manage'),
    handler: async (ctx, req, { id }) => {
      requireAdminAccount(req, 'Making or unmaking an admin')
      const body = await readJsonBody(req)
      const admin = isRecord(body) ? body['admin'] : undefined
      if (typeof admin !== 'boolean') {
        throw new HobbyError('usage', 'admin is required', 'expects { "admin": true } or { "admin": false }')
      }
      const identity = await requireOrgIdentity(ctx)
      await changeAndLog(identity, req, id as string, 'admin', () => setAdmin(identity, id as string, admin))
      return { status: 200, body: { ok: true } }
    },
  },
  {
    // CLI access: whether this person may use the CLI and Studio. That is
    // code execution on this machine, and the screen that calls this says so.
    method: 'POST',
    pattern: 'v1/people/:id/cli-access',
    access: guard('people.manage'),
    handler: async (ctx, req, { id }) => {
      const body = await readJsonBody(req)
      const enabled = isRecord(body) ? body['enabled'] : undefined
      if (typeof enabled !== 'boolean') {
        throw new HobbyError('usage', 'enabled is required', 'expects { "enabled": true } or { "enabled": false }')
      }
      const identity = await requireOrgIdentity(ctx)
      await changeAndLog(identity, req, id as string, 'access', () => setCliAccess(identity, id as string, enabled))
      return { status: 200, body: { ok: true } }
    },
  },
  {
    // What a person holds: their role, what narrows it, the few words for
    // it, and every permission that follows, each with whether it can be
    // contained.
    method: 'GET',
    pattern: 'v1/people/:id/access',
    access: guard('people.read'),
    handler: async (ctx, _req, { id }) => ({ status: 200, body: await accessAnswer(await requireOrgIdentity(ctx), id as string) }),
  },
  {
    // Sets what a person holds. The body is an assignment (access.ts).
    method: 'POST',
    pattern: 'v1/people/:id/access',
    access: guard('people.manage'),
    handler: async (ctx, req, { id }) => {
      const identity = await requireOrgIdentity(ctx)
      const assignment = assertAssignment(await readJsonBody(req))
      // A list may only name projects that exist: a typo must not become a
      // grant on whatever project is one day given that id.
      if (assignment.projects !== 'all') {
        for (const projectId of assignment.projects) {
          if (ctx.store.getProject(projectId) === null) {
            throw new HobbyError('usage', `there is no project with the id ${projectId}`, 'projects are listed by id, as GET /v1/projects gives them')
          }
        }
      }
      await changeAndLog(identity, req, id as string, 'access', () => setAssignment(identity, id as string, assignment))
      return { status: 200, body: await accessAnswer(identity, id as string) }
    },
  },
  {
    // What an assignment would give, without setting it on anyone. Studio
    // asks this while an admin is choosing, so the dialog can list every
    // permission the choice gives before it is saved, from the one catalogue
    // there is.
    method: 'POST',
    pattern: 'v1/people/access/preview',
    access: guard('people.read'),
    handler: async (_ctx, req) => {
      const assignment = assertAssignment(await readJsonBody(req))
      return { status: 200, body: renderAccess(assignment.role, { kind: 'assigned', assignment }, assignment) }
    },
  },
  {
    // The caller's own access. Anyone signed in may read what they hold.
    method: 'GET',
    pattern: 'v1/access',
    access: { class: 'signed-in' },
    handler: (_ctx, req) => {
      const caller = callerOf(req)
      const held = accessOfCaller(caller)
      // The box password and tokens are not an account and have no role.
      const role = caller.kind === 'account' ? caller.role : null
      const assignment = held.kind === 'assigned' ? held.assignment : null
      return { status: 200, body: renderAccess(role, held, assignment) }
    },
  },
  {
    method: 'POST',
    pattern: 'v1/people/:id/reset-password',
    access: guard('people.manage'),
    handler: async (ctx, req, { id }) => {
      const caller = callerOf(req)
      const identity = await requireOrgIdentity(ctx)
      const link = await resetPassword(identity, caller.kind === 'account' ? caller.account : null, id as string)
      const person = await snapshotOf(identity, id as string)
      if (person !== null) {
        await logChange(identity, req, { id: id as string, name: person.name }, 'password-reset', 'Password in use', 'Password taken away, a new link made')
      }
      return { status: 200, body: { link } }
    },
  },
  {
    method: 'DELETE',
    pattern: 'v1/people/:id',
    access: guard('people.manage'),
    handler: async (ctx, req, { id }) => {
      const identity = await requireOrgIdentity(ctx)
      // Removing an admin is unmaking one by another name.
      if ((await roleOf(identity, id as string)) === 'admin') {
        requireAdminAccount(req, 'Removing an admin')
      }
      const before = await snapshotOf(identity, id as string)
      await removePerson(identity, id as string)
      if (before !== null) {
        await logChange(identity, req, { id: id as string, name: before.name }, 'removed', before.access, 'Removed')
      }
      return { status: 200, body: { deleted: true } }
    },
  },

  {
    // POST /v1/import: copy an existing Postgres into a hobby resource
    // (import.ts). The body carries the source connection string, which is a
    // credential: no route echoes a request body, and runImport redacts
    // everything it surfaces.
    //
    // Admin, not developer: it reaches services on the host's loopback
    // (design 17.1).
    method: 'POST',
    pattern: 'v1/import',
    access: guard('box.manage'),
    handler: async (ctx, req) => {
      const request = readImportRequest(await readJsonBody(req))
      return { status: 200, body: { import: await runImport(ctx, request, { deleteProject: undoCreate }) } }
    },
  },
  {
    method: 'GET',
    pattern: 'v1/preflight',
    access: guard('box.read'),
    handler: async (ctx) => ({ status: 200, body: await runPreflight(ctx) }),
  },

  // --- projects -------------------------------------------------------------

  {
    // defaultSleepAfterSeconds is the daemon's own default, so a client
    // can say which projects differ from it (issue #111: `hobby ls`
    // marks a pinned project and a non-default threshold) without
    // guessing from its own config, which may not match (issue #110).
    method: 'GET',
    pattern: 'v1/projects',
    //
    // `?fleet=true` adds every project in the fleet with its node, read from
    // the index (ADR 0024 F5 "Before Phase E"). Asked for rather than always
    // there, so a plain listing never waits on etcd. Refused to a signed-in
    // person: which of the fleet's projects they may see is ADR 0026's to
    // say, and cannot be asked yet.
    access: { class: 'guarded', permission: 'project.read', acrossProjects: true },
    handler: async (ctx, req, _params, url) => {
      const wide = url.searchParams.get('fleet') === 'true'
      if (wide && callerOf(req).kind === 'account') {
        throw new HobbyError('forbidden', 'only the box owner can list projects across the fleet', 'leave out ?fleet=true for the projects on this node')
      }
      return {
        status: 200,
        body: {
          projects: visibleProjects(req, ctx.store.listProjects()).map((project) => projectFor(req, project)),
          defaultSleepAfterSeconds: ctx.config.sleepAfterSeconds,
          ...(wide ? { fleet: await listFleet(ctx) } : {}),
        },
      }
    },
  },
  {
    method: 'POST',
    pattern: 'v1/projects',
    access: guard('project.create'),
    handler: async (ctx, req) => {
      const project = await createProjectRoute(ctx, req)
      await joinCallerToProject(ctx, req, project.id)
      return { status: 201, body: { project } }
    },
  },
  {
    method: 'GET',
    pattern: 'v1/projects/:name',
    access: guard('project.read', byName),
    handler: (ctx, req, { name }) => getProjectRoute(ctx, req, name as string),
  },
  {
    method: 'DELETE',
    pattern: 'v1/projects/:name',
    access: guard('project.delete', byName),
    handler: (ctx, _req, { name }) => deleteProjectRoute(ctx, name as string),
  },
  {
    // Creating an app or a worker builds and runs it in the same call.
    method: 'POST',
    pattern: 'v1/projects/:name/resources',
    access: guard('resource.manage', byName),
    handler: async (ctx, req, { name }) => {
      const created = await createResourceRoute(ctx, req, name as string)
      const url = publicUrl(ctx, created.resource)
      return {
        status: 201,
        body: {
          resource: await toWireResource(ctx, created.resource),
          ignored: created.ignored,
          logs: created.logs,
          ...(url === undefined ? {} : { url }),
        },
      }
    },
  },
  {
    // GET /v1/projects/:name/crons: every worker schedule in the project,
    // with its next and last firing (issue #75). Read-only; the scheduler
    // itself is not driven through the API.
    method: 'GET',
    pattern: 'v1/projects/:name/crons',
    access: guard('project.read', byName),
    handler: (ctx, _req, { name }) => {
      getProjectByNameOrThrow(ctx, name as string)
      return { status: 200, body: { crons: listCrons(ctx, name as string) } }
    },
  },
  {
    // The allowlist decides which addresses may reach a project's databases
    // through the proxy. Admin: it is a network control, not project work.
    method: 'GET',
    pattern: 'v1/projects/:name/allowlist',
    access: guard('box.manage'),
    handler: (ctx, _req, { name }) => ({ status: 200, body: { project: getProjectByNameOrThrow(ctx, name as string) } }),
  },
  {
    method: 'POST',
    pattern: 'v1/projects/:name/allowlist',
    access: guard('box.manage'),
    handler: (ctx, req, { name }) => setAllowlistRoute(ctx, req, name as string),
  },
  {
    method: 'DELETE',
    pattern: 'v1/projects/:name/allowlist',
    access: guard('box.manage'),
    handler: (ctx, _req, { name }) => {
      const project = getProjectByNameOrThrow(ctx, name as string)
      ctx.store.setProjectAllowlist(project.id, null)
      return { status: 200, body: { project: ctx.store.getProject(project.id) } }
    },
  },
  {
    // Admin: pinning a project awake spends the box's memory for everyone.
    method: 'POST',
    pattern: 'v1/projects/:name/sleep-policy',
    access: guard('box.manage'),
    handler: (ctx, req, { name }) => setSleepPolicyRoute(ctx, req, name as string),
  },
  {
    method: 'POST',
    pattern: 'v1/projects/:name/branch',
    access: guard('data.branch', byName),
    handler: async (ctx, req, { name }) => {
      const result = await branchProjectRoute(ctx, req, name as string)
      await joinCallerToProject(ctx, req, (result.body as { project?: { id?: string } }).project?.id)
      return result
    },
  },
  {
    method: 'POST',
    pattern: 'v1/projects/:name/reset',
    access: guard('data.branch', byName),
    handler: (ctx, req, { name }) => resetBranchRoute(ctx, req, name as string),
  },
  {
    method: 'POST',
    pattern: 'v1/projects/:name/expiry',
    access: guard('data.branch', byName),
    handler: (ctx, req, { name }) => setExpiryRoute(ctx, req, name as string),
  },
  {
    method: 'POST',
    pattern: 'v1/projects/:name/diff',
    access: guard('data.branch', byName),
    handler: (ctx, req, { name }) => diffSchemasRoute(ctx, req, name as string),
  },
  {
    // Eject hands back a compose file with every credential in it. With
    // release=true it also stops managing the project, which is an admin's
    // call. Opt-in by an explicit query parameter: the destructive reading
    // of a verb is never the one a bare request gets.
    method: 'POST',
    pattern: 'v1/projects/:name/eject',
    access: guard('secrets.read', byName),
    accessFor: (url) => (url.searchParams.get('release') === 'true' ? guard('box.manage') : null),
    handler: (ctx, _req, { name }, url) => ejectRoute(ctx, name as string, url.searchParams.get('release') === 'true'),
  },
  {
    method: 'POST',
    pattern: 'v1/projects/:name/adopt',
    access: guard('box.manage'),
    handler: (ctx, _req, { name }) => adoptRoute(ctx, name as string),
  },
  {
    method: 'GET',
    pattern: 'v1/projects/:name/queues',
    access: guard('project.read', byName),
    handler: (ctx, _req, { name }) => listQueuesRoute(ctx, name as string),
  },
  {
    method: 'POST',
    pattern: 'v1/projects/:name/snapshots',
    access: guard('data.branch', byNameForSnapshots),
    handler: (ctx, req, { name }) => takeSnapshotRoute(ctx, req, name as string),
  },
  {
    method: 'GET',
    pattern: 'v1/projects/:name/snapshots',
    access: guard('project.read', byNameForSnapshots),
    handler: (ctx, req, { name }) => listSnapshotsRoute(ctx, req, name as string),
  },

  // --- snapshots ------------------------------------------------------------
  //
  // /v1/snapshots/:id, addressed by id alone: ids are unique across the
  // install (snapshotId, snapshots.ts), and a snapshot must stay reachable
  // after the project it was taken of has been deleted.

  {
    method: 'DELETE',
    pattern: 'v1/snapshots/:id',
    access: guard('data.branch', bySnapshot),
    handler: (ctx, _req, { id }) => deleteSnapshotRoute(ctx, id as string),
  },
  {
    method: 'POST',
    pattern: 'v1/snapshots/:id/restore',
    access: guard('data.branch', bySnapshot),
    handler: async (ctx, req, { id }) => {
      const result = await restoreSnapshotRoute(ctx, req, id as string)
      const restored = (result.body as { project?: Project | null }).project
      // A snapshot of a pinned project restores as a pinned project. Pinning
      // needs box.manage everywhere else, so here too: without it the
      // restored project gets the box's usual sleep time.
      if (restored !== null && restored !== undefined && restored.sleepAfterSeconds === null && !can(accessOfRequest(req), 'box.manage', null)) {
        ctx.store.setProjectSleepAfterSeconds(restored.id, ctx.config.sleepAfterSeconds)
        ;(result.body as { project?: Project | null }).project = ctx.store.getProject(restored.id)
      }
      await joinCallerToProject(ctx, req, restored?.id)
      return result
    },
  },

  // --- resources ------------------------------------------------------------

  {
    method: 'GET',
    pattern: 'v1/resources/:id',
    access: guard('project.read', byResource),
    handler: async (ctx, _req, { id }) => ({
      status: 200,
      body: { resource: await toWireResource(ctx, getResourceOrThrow(ctx, id as string)) },
    }),
  },
  {
    method: 'DELETE',
    pattern: 'v1/resources/:id',
    access: guard('resource.manage', byResource),
    handler: (ctx, _req, { id }) => destroyResourceRoute(ctx, id as string),
  },
  {
    method: 'POST',
    pattern: 'v1/resources/:id/start',
    access: guard('resource.manage', byResource),
    handler: (ctx, _req, { id }) => startResourceRoute(ctx, id as string),
  },
  {
    method: 'POST',
    pattern: 'v1/resources/:id/stop',
    access: guard('resource.manage', byResource),
    handler: (ctx, req, { id }) => stopResourceRoute(ctx, req, id as string),
  },
  {
    // A connection string, password included.
    method: 'GET',
    pattern: 'v1/resources/:id/connection',
    access: guard('secrets.read', byResource),
    handler: (ctx, _req, { id }) => connectionRoute(ctx, id as string),
  },
  {
    // Logs print whatever the program printed, which is often a secret.
    method: 'GET',
    pattern: 'v1/resources/:id/logs',
    access: guard('secrets.read', byResource),
    handler: (ctx, _req, { id }, url) => logsRoute(ctx, id as string, url),
  },
  {
    // SQL, as a Postgres superuser.
    method: 'POST',
    pattern: 'v1/resources/:id/query',
    access: guard('database.query', byResource),
    handler: (ctx, req, { id }) => queryRoute(ctx, req, id as string),
  },
  {
    // Reading extensions wakes the database to ask it, so it is not a
    // read that changes nothing, and is not a viewer's.
    method: 'GET',
    pattern: 'v1/resources/:id/extensions',
    access: guard('resource.manage', byResource),
    handler: (ctx, _req, { id }) => getExtensionsRoute(ctx, id as string),
  },
  {
    method: 'POST',
    pattern: 'v1/resources/:id/extensions',
    access: guard('resource.manage', byResource),
    handler: (ctx, req, { id }) => setExtensionsRoute(ctx, req, id as string),
  },
  {
    method: 'GET',
    pattern: 'v1/resources/:id/settings',
    access: guard('project.read', byResource),
    handler: (ctx, _req, { id }) => getSettingsRoute(ctx, id as string),
  },
  {
    method: 'POST',
    pattern: 'v1/resources/:id/settings',
    access: guard('resource.manage', byResource),
    handler: (ctx, req, { id }) => setSettingsRoute(ctx, req, id as string),
  },
  {
    // Builds and runs the caller's code on this machine.
    method: 'POST',
    pattern: 'v1/resources/:id/deploy',
    access: guard('app.deploy', byResource),
    handler: (ctx, req, { id }) => deployResourceRoute(ctx, req, id as string),
  },
  {
    // Sets env values and restarts what runs with them. It reads no secret
    // (it answers with names only) and changes what a program runs with,
    // which is the nearest thing to deploying without deploying.
    method: 'POST',
    pattern: 'v1/resources/:id/env',
    access: guard('app.deploy', byResource),
    handler: (ctx, req, { id }) => envRoute(ctx, req, id as string),
  },

  // /v1/resources/:id/queue/messages and /v1/resources/:id/queue/retention.
  // A resource id, not a project+name pair, addresses a queue the same way
  // it already addresses every other resource-scoped route above; the CLI
  // and MCP resolve a `project`/`project/name` target to an id first (see
  // resolveQueueTarget, packages/cli/src/cli/commands.ts), exactly as they
  // already do for sleep/wake/logs.
  {
    // Peeking returns message bodies in full. They are the project's data,
    // and often carry tokens.
    method: 'GET',
    pattern: 'v1/resources/:id/queue/messages',
    access: guard('secrets.read', byResource),
    handler: (ctx, _req, { id }, url) => peekQueueRoute(ctx, id as string, url),
  },
  {
    method: 'POST',
    pattern: 'v1/resources/:id/queue/messages',
    access: guard('queue.write', byResource),
    handler: (ctx, req, { id }) => enqueueRoute(ctx, req, id as string),
  },
  {
    method: 'DELETE',
    pattern: 'v1/resources/:id/queue/messages',
    access: guard('queue.write', byResource),
    handler: (ctx, _req, { id }) => purgeQueueRoute(ctx, id as string),
  },
  {
    method: 'POST',
    pattern: 'v1/resources/:id/queue/retention',
    access: guard('resource.manage', byResource),
    handler: (ctx, req, { id }) => setRetentionRoute(ctx, req, id as string),
  },
]

async function dispatch(ctx: DaemonContext, req: IncomingMessage): Promise<RouteResult> {
  const method = req.method ?? 'GET'
  const url = new URL(req.url ?? '/', 'http://localhost')
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0)

  // `not_found` (404), not `usage` (400): a route that does not exist is
  // not a malformed request to one that does (issue #117).
  if (segments[0] !== 'v1') {
    throw new HobbyError('not_found', `unknown route: ${method} ${url.pathname}`)
  }

  const found = matchRoute(ROUTES, method, segments)
  if (found === null) {
    throw new HobbyError('not_found', `unknown route: ${method} ${url.pathname}`, 'see docs/api/openapi.yaml for the route list')
  }

  // Authority mode (ADR 0024 decision 2): the authority holds no projects,
  // so every change to a project, a resource, a snapshot or an import is
  // refused in one place. Reads answer as usual, with nothing in them.
  if (ctx.config.fleetRole === 'authority' && method !== 'GET' && /^v1\/(projects|resources|snapshots|import)(\/|$)/.test(found.route.pattern)) {
    throw new HobbyError('conflict', "this box is a fleet's authority, and an authority holds no projects", 'make projects on a data node of the fleet')
  }

  // Decoded here, once, for every route, as the old chain did per branch.
  const params: Record<string, string> = {}
  for (const [key, value] of Object.entries(found.params)) {
    params[key] = decodeURIComponent(value)
  }
  if (method !== 'GET' && found.route.pattern !== 'v1/projects/:name') refuseChangeInConflict(ctx, found.route.pattern, params)
  try {
    return await found.route.handler(ctx, req, params, url)
  } catch (err) {
    // The box owner asking about a project this node does not have may mean
    // one on another node (ADR 0024 F5 "The box owner"). Asked only once the
    // answer here is "no such project", and never for a signed-in person,
    // who is told nothing about projects they may not see.
    const name = params['name']
    if (
      err instanceof HobbyError &&
      err.code === 'project_not_found' &&
      name !== undefined &&
      found.route.pattern.startsWith('v1/projects/:name') &&
      callerOf(req).kind !== 'account' &&
      ctx.store.getProjectByName(name) === null
    ) {
      // The route threw before reading the request's body. Under Bun, a request
      // answered after a wait with its body unread is never counted as done,
      // and server.close(), so the daemon's shutdown, waits for it forever.
      req.resume()
      throw (await refusalElsewhere(ctx, name)) ?? err
    }
    throw err
  }
}

const SERVING = /\/(start|stop|query|diff|eject|snapshots|queue\/messages)$/

// F4 "Finding a project's owner": changes to a project whose ownership is in
// conflict wait for `hobby fleet names repair`. From the last reconcile
// pass, so no change to a running project waits on etcd. Using the project
// (start, stop, a query, a queue message) goes on throughout, and so do a
// snapshot and an eject, since you can always leave. A delete is checked
// against the index itself (requireDeletable).
function refuseChangeInConflict(ctx: DaemonContext, pattern: string, params: Record<string, string>): void {
  if ((ctx.fleetIndex?.state().last?.conflicts ?? []).length === 0 || SERVING.test(pattern)) return
  const resource = pattern.startsWith('v1/resources/:id') ? ctx.store.getResource(params['id'] ?? '') : null
  const name = pattern.startsWith('v1/projects/:name') ? params['name'] : resource === null ? undefined : ctx.store.getProject(resource.projectId)?.name
  if (name !== undefined) refuseIfDisputed(ctx, name)
}

function refuseIfDisputed(ctx: DaemonContext, name: string): void {
  if (ctx.fleetIndex?.state().last?.conflicts.some((c) => c.name === name) === true) throw conflictRefusal(name)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(payload)
}

// The single place an unknown throw is turned into `internal` and logged
// with its stack. Every route above either returns a value or throws a
// HobbyError; anything else reaching here is, by definition, a bug, not an
// expected failure the caller can act on, so its detail is logged for
// whoever runs the daemon and never repeated back to the client.
function toHobbyError(err: unknown): HobbyError {
  if (err instanceof HobbyError) {
    return err
  }
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
  console.error(`daemon: unexpected error: ${detail}`)
  return new HobbyError('internal', 'internal error')
}

export async function handleRequest(ctx: DaemonContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const result = await dispatch(ctx, req)
    sendJson(res, result.status, result.body)
  } catch (err) {
    const hobbyErr = toHobbyError(err)
    sendJson(res, hobbyErr.httpStatus, hobbyErr.toWire())
  }
}
