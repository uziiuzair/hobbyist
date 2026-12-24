// The CLI's only way to talk to the daemon: a plain node:http client bound
// to the unix socket at paths.socketPath. No fetch, no HTTP client
// dependency, since node:http already speaks unix sockets natively via the
// socketPath option and the daemon's whole API is small and JSON-shaped.
//
// Two layers: DaemonClient.request is the raw transport (method, path, body
// in; status and parsed body out, or a DaemonUnreachableError if nothing
// answered). Api is a typed wrapper, one function per route in
// packages/cli/src/daemon/routes.ts, that turns a >=400 response into a
// thrown HobbyError built from the wire error shape. Nothing above this
// file ever touches raw HTTP.

import http from 'node:http'
import { request as httpsRequest } from 'node:https'
import { HobbyError, type ErrorCode, type Project } from '@hobby.sh/core'
import type { WireResource, WireSnapshotManifest } from '../daemon/wire.js'
import type { ImportReport } from '../daemon/import.js'

// Thrown when the socket does not exist, or exists but nothing answers on
// it (a stale file, or the daemon crashed). Deliberately not a HobbyError:
// HobbyError codes are things the daemon itself decided; this is a
// client-side condition the daemon never gets a chance to speak for, which
// is exactly why it maps to exit 5 rather than anything in exit.ts's
// ErrorCode table. main.ts is the only place that catches it.
export class DaemonUnreachableError extends Error {}

export interface RawResponse {
  status: number
  body: unknown
}

export interface DaemonClient {
  request(method: string, path: string, body?: unknown): Promise<RawResponse>
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// A single attempt, no retry. A hung CLI waiting on a dead daemon is worse
// than a clear, immediate error, per the brief's explicit instruction not
// to retry silently.
//
// decision hobbyist.bound-every-outbound-call: checked here, per that
// decision's own instruction, before adding the queue methods below rather
// than after. This function has no request timeout today, and that gap is
// pre-existing and shared by every one of the 20-odd calls this file already
// makes (health, listProjects, deploy, and so on), not something the queue
// routes introduce. The new queue methods (listQueues, peekQueue,
// sendMessage, purgeQueue, setRetention) add no second transport and no
// second gap: they call the exact same request() above, over the same
// unix socket to the same box, so their blast radius if this socket ever
// hangs is identical to `hobby ls` hanging today, not a new failure mode.
// The routes those methods reach (packages/cli/src/daemon/routes.ts) make no
// outbound network call of their own either: enqueue, peek and purge are
// synchronous sqlite operations, the same shape as every other route in that
// file. Giving this transport a timeout is a real gap worth closing, but
// doing it here would silently change the failure mode of every existing
// command in one diff meant to add queue support, which is a different,
// riskier change than this task asked for.
export function createClient(socketPath: string): DaemonClient {
  return {
    request(method: string, path: string, body?: unknown): Promise<RawResponse> {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = http.request(
          {
            socketPath,
            path,
            method,
            headers:
              payload === undefined
                ? {}
                : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8')
              let parsed: unknown = {}
              if (text.length > 0) {
                try {
                  parsed = JSON.parse(text)
                } catch {
                  parsed = { error: { code: 'internal', message: 'the daemon returned a non-JSON body' } }
                }
              }
              resolve({ status: res.statusCode ?? 0, body: parsed })
            })
            res.on('error', (err) => {
              reject(new DaemonUnreachableError(`connection to the daemon dropped: ${errorMessage(err)}`))
            })
          }
        )

        // ENOENT (no socket file at all) and ECONNREFUSED (a stale file
        // nothing is listening on) both land here; neither is worth telling
        // apart for the user, both mean "there is no daemon to talk to
        // right now."
        req.on('error', (err) => {
          // Both mean "nothing is listening"; the runtime's own wording for
          // them (bun: "Was there a typo in the url or port?") is about URLs
          // and misleads for a unix socket (issue #138).
          const code = (err as NodeJS.ErrnoException).code
          const message =
            code === 'ENOENT' || code === 'ECONNREFUSED'
              ? `no daemon is listening at ${socketPath}`
              : `cannot reach the hobby daemon at ${socketPath}: ${errorMessage(err)}`
          reject(new DaemonUnreachableError(message))
        })

        if (payload !== undefined) {
          req.write(payload)
        }
        req.end()
      })
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// The inverse of HobbyError.toWire() in packages/core/src/errors.ts. Any
// error body that does not match that exact shape (should never happen
// against this daemon, but the client must not trust the wire blindly) is
// downgraded to a generic `internal`, the same way routes.ts's own
// toHobbyError downgrades an unexpected throw on the server side.
function toHobbyError(body: unknown): HobbyError {
  if (isRecord(body) && isRecord(body.error)) {
    const { code, message, hint } = body.error
    if (typeof code === 'string' && typeof message === 'string') {
      return new HobbyError(code as ErrorCode, message, typeof hint === 'string' ? hint : undefined)
    }
  }
  return new HobbyError('internal', 'the daemon returned an error response in an unrecognized shape')
}

async function call<T>(client: DaemonClient, method: string, path: string, body?: unknown): Promise<T> {
  const { status, body: responseBody } = await client.request(method, path, body)
  if (status >= 400) {
    throw toHobbyError(responseBody)
  }
  return responseBody as T
}

// Response envelopes, verbatim from the table in task-4-report.md and
// cross-checked against packages/cli/src/daemon/routes.ts. `Project` is
// reused directly from @hobby.sh/core for the shape of a single project;
// note that createdAt/lastActiveAt are typed as Date there but actually
// arrive as ISO strings once they have crossed the wire and been through
// JSON.parse. Nothing in this package calls a Date method on a value that
// came back from the client, specifically to avoid that mismatch ever
// mattering; see output.ts.
//
// A resource, unlike a project, is never core's own `Resource`: every route
// that hands one back sends the daemon's wire shape (see
// packages/cli/src/daemon/wire.ts), which strips config.password and adds
// sizeBytes/connectionCount. WireResource is that shape, typed here to
// match reality rather than the richer internal record the daemon actually
// holds.
export interface HealthResponse {
  // `ok`, or `degraded` when the daemon has given up restarting its proxy
  // process (proxy-supervisor.ts).
  status: string
  // The proxy process's state, when the proxy runs as its own process:
  // `up`, `recovering` or `failed`. Absent with the proxy in-process.
  proxy?: 'up' | 'recovering' | 'failed'
}
// GET /v1/version. A daemon older than the route answers it with a `usage`
// error (unknown route), which `hobby version` reports as "older than this
// CLI" rather than failing.
export interface VersionResponse {
  version: string
}
export interface AdminResponse {
  admin: { id: string; name: string; email: string }
}

export type FleetListing = import('../daemon/fleet/index-node.js').FleetListing
export type FleetNode = import('../daemon/fleet/index-node.js').FleetNode

export interface ProjectsResponse {
  projects: Project[]
  // The daemon's own default idle threshold (null when the box never
  // sleeps anything), so `hobby ls` can mark the projects that differ from
  // it (issue #111). Absent from a daemon older than this field.
  defaultSleepAfterSeconds?: number | null
  // Every project in the fleet with its node, when asked for with `fleet`
  // (ADR 0024 F5). Null on a box in no fleet, absent when not asked for or
  // from a daemon older than this field.
  fleet?: FleetListing | null
}
export interface ProjectResponse {
  project: Project
}
export interface ProjectDetailResponse {
  project: Project
  resources: WireResource[]
}
// One wrangler key the worker kind read and did not act on, with the
// reason it gives (packages/worker/src/manifest.ts, IGNORED_WITH_REASON).
// Carried on the create and deploy responses so every client prints the
// same list the daemon logs; before this it reached the daemon's stderr and
// nobody else (issue #76).
export interface IgnoredKey {
  key: string
  reason: string
}
export interface ResourceResponse {
  resource: WireResource
  ignored?: IgnoredKey[]
  // Where an app or worker is reached, computed by the daemon from whether
  // Caddy is on (issue #94); absent for a postgres and from older daemons.
  url?: string
  // The build output, when a source was built (issue #93).
  logs?: string
}
// POST /v1/resources/:id/stop. `endedConnections` is how many proxied
// sessions the stop cut off, `wasBusy` whether the kind's activity guard
// said it was mid-work; both only ever non-zero or true under --force,
// since the route refuses otherwise (issue #162).
export interface StopResponse extends ResourceResponse {
  endedConnections?: number
  wasBusy?: boolean
}
// GET /v1/projects/:name/crons (packages/cli/src/daemon/crons.ts, listCrons).
export interface CronListEntry {
  worker: string
  resourceId: string
  cron: string
  nextAt: string
  lastAt: string | null
  lastOutcome: { outcome: string; detail?: string } | null
}
export interface CronListResponse {
  crons: CronListEntry[]
}
// GET and POST /v1/resources/:id/extensions. `installed` and `missing` are
// null only when the database was not read (a remove-only change to a
// sleeping one); a GET always wakes it and reads.
export interface ExtensionsResponse {
  extensions: {
    declared: string[]
    installed: Array<{ name: string; version: string }> | null
    missing: string[] | null
    // Declared or installed extensions whose library is not preloaded
    // (packages/pg/src/settings.ts, EXTENSION_PRELOADS).
    needsPreload?: PreloadGap[]
  }
  // POST only: names undeclared by this call. Never dropped from the database.
  removed?: string[]
}

export interface PreloadGap {
  extension: string
  library: string
  allowed: boolean
}

// One allowlisted server setting, as GET /v1/resources/:id/settings
// reports it (settingCatalog, packages/pg/src/settings.ts).
export interface SettingInfo {
  name: string
  type: string
  context: string
  restartRequired: boolean
  default: string
  summary: string
  docs: string
  min?: string
  max?: string
  values?: string[]
  library?: string
}

export interface SettingsResponse {
  settings: Record<string, string>
  needsPreload: PreloadGap[]
  available: SettingInfo[]
}

export interface SetSettingsResponse {
  resource: WireResource
  settings: Record<string, string>
  // unchanged: nothing differed. next-start: it was asleep; its container
  // was replaced and the settings apply on its next wake. restarted: it
  // was awake and was restarted with them.
  applied: 'unchanged' | 'next-start' | 'restarted'
  pausedMs: number | null
  needsPreload: PreloadGap[]
}

export interface EnvResponse {
  resource: WireResource
  keys: string[]
  // True when the resource was running and was stopped so the next wake
  // picks the new values up.
  stopped: boolean
}
// POST /v1/projects/:name/branch. See packages/cli/src/daemon/branch.ts's
// BranchResult for what each field means; this is its wire shape.
export interface BranchResponse {
  project: Project
  resources: WireResource[]
  clone: 'reflink' | 'copy'
  paused: string[]
  pausedMs: number | null
  resumeFailures: string[]
}
// POST /v1/projects/:name/reset. packages/cli/src/daemon/reset.ts's
// ResetResult, with the parent given by name.
export interface ResetResponse {
  project: Project
  parent: string
  resources: WireResource[]
  clone: 'reflink' | 'copy'
  parentPaused: string[]
  parentPausedMs: number | null
  parentResumeFailures: string[]
  paused: string[]
  pausedMs: number | null
  restartFailures: string[]
  preResetDirs: string[]
}
// POST /v1/projects/:name/diff. packages/cli/src/daemon/schema-diff.ts's
// SchemaDiffResult.
export interface SchemaDiffHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: Array<{ op: ' ' | '-' | '+'; text: string }>
}
export interface SchemaDiffResponse {
  old: { project: string }
  new: { project: string }
  resources: Array<{
    name: string
    status: 'same' | 'changed' | 'only-old' | 'only-new'
    diff: string
    hunks: SchemaDiffHunk[]
  }>
  woke: string[]
  identical: boolean
}
export interface DeletedResponse {
  deleted: true
  // Set when the project was released: the directory hobby left untouched,
  // because the compose stack it was handed over to is running on it.
  kept?: string
}
export interface ConnectionResponse {
  connectionString: string
  // Null when the box has no running tailscaled; absent entirely from a
  // daemon older than this field, so callers treat undefined as null.
  tailnetConnectionString?: string | null
  // Null when the proxy has no TLS certificate (ADR 0019); absent from a
  // daemon older than this field, treated the same.
  publicConnectionString?: string | null
  // The node it is on. Absent on a box in no fleet.
  node?: FleetNode
}
export interface LogsResponse {
  logs: string
}
// One entry per queue, from GET /v1/projects/:name/queues. `consumer` is the
// full WireResource of whatever consumerResourceId points at, or null:
// carrying the whole resource (not just a name) is what lets output.ts read
// `consumer.config.manifest === null` and print "(no code yet)" using the
// exact same fact `hobby ls` already renders for an undeployed worker,
// rather than a second, possibly-drifting signal invented for this table.
export interface QueueListEntry {
  resource: WireResource
  depth: number
  oldestMessageAgeSeconds: number | null
  consumer: WireResource | null
}
export interface QueueListResponse {
  queues: QueueListEntry[]
}
// A peeked message, body already decoded (see routes.ts's decodeMessageBody):
// neither the CLI nor MCP ever has to know this queue's on-disk codec.
export interface QueueMessage {
  id: string
  timestampMs: number
  attempts: number
  contentType: string
  body: unknown
  // ready: waiting for the next batch; leased: out with the consumer;
  // delayed: not visible until visibleAtMs (a delayed send or a retry).
  state: 'ready' | 'leased' | 'delayed'
  visibleAtMs: number
  // Set only on a dead letter: when it landed in this queue, and how many
  // deliveries failed in the source queue first.
  deadLetteredAtMs: number | null
  failedAttempts: number | null
}
export interface QueuePeekResponse {
  messages: QueueMessage[]
}
export interface QueueSendResponse {
  id: string
}
export interface QueuePurgeResponse {
  purged: number
}
export interface EjectResponse {
  compose: string
  dataDirs: string[]
  // True when this call also performed the handover: containers removed, the
  // network removed, the project forgotten, data left alone.
  released: boolean
  // A Caddyfile routing each ejected app's hostname to its published port.
  // Empty when the project has no apps. ADR 0009: an ejected app that no
  // longer serves is not an ejected app.
  caddyfile?: string
  // Resources this eject could not render, one message per resource. Two
  // distinct reasons land here: a kind eject has never learned to emit at all
  // ("name (kind)"), and an app or worker with no image because it has never
  // been deployed ("name: never deployed, so there is no image to run", see
  // routes.ts's isDeployed). Reported rather than silently dropped either
  // way, so an incomplete compose file is never mistaken for a complete one.
  notEjectable?: string[]
  // Every queue in the project, backlog included: `jsonl` is the whole
  // handover for that queue, one JSON object per line (id, body, attempts,
  // enqueuedAt), decoded rather than left as @hobby.sh/queue's codec-encoded
  // string (routes.ts's toBacklogLine explains why: this file's reader has
  // no hobbyist installation left to decode it with). Present with `count: 0`
  // and `jsonl: ''` for a queue holding nothing, never omitted, so a missing
  // entry always means "no such queue," never "hobby forgot."
  queues?: Array<{ name: string; jsonl: string; count: number }>
}

// Snapshot routes (ADR 0016). The manifest type is the daemon's own wire
// shape (wire.ts's toWireSnapshotManifest, secrets redacted), imported as a
// type only, the same way WireResource is: one definition of what a snapshot
// records, never a second, drifting copy of it on this side.
export interface SnapshotTakeResponse {
  snapshot: WireSnapshotManifest
  // Where it landed, on the box the daemon runs on (not necessarily this
  // machine, ADR 0018).
  dir: string
  // Every resource in the project after resume, so a caller sees from the
  // store, not from a claim, that what was running is running again.
  resources: WireResource[]
}
export interface SnapshotListResponse {
  snapshots: WireSnapshotManifest[]
}
export interface SnapshotRestoreResponse {
  project: Project
  resources: WireResource[]
  // In-place only: resources that were running before and did not come back.
  restartFailures: string[]
  // In-place only: where the replaced data still sits, or null once removed.
  preRestoreDir: string | null
}

export interface ImportInput {
  project: string
  source: string
  resource?: string
  schemas?: string[]
  excludeSchemas?: string[]
  strict?: boolean
}
export type { ImportReport }

export interface Api {
  health(): Promise<HealthResponse>
  version(): Promise<VersionResponse>
  listProjects(opts?: { fleet?: boolean }): Promise<ProjectsResponse>
  // sleepAfterSeconds: omitted takes the daemon's config default, null pins
  // the project awake, a positive number is its own idle threshold.
  // on: a node of this fleet, by label or id; refused unless it is this one.
  createProject(name: string, sleepAfterSeconds?: number | null, on?: string): Promise<ProjectResponse>
  // `hobby fleet status`, socket only (GET /v1/fleet).
  fleetStatus(): Promise<FleetStatusResponse>
  // The same value, changed after creation. POST /v1/projects/:name/sleep-policy.
  // Undefined sends no field, and the daemon applies its own default
  // (issue #110): the box-wide value, not this process's.
  setSleepPolicy(project: string, sleepAfterSeconds: number | null | undefined): Promise<ProjectResponse>
  // The project's IP allowlist for the wake-on-connect proxy, carried on the
  // returned project as `allowlist` (null: open to any address).
  // GET, POST and DELETE /v1/projects/:name/allowlist.
  getAllowlist(project: string): Promise<ProjectResponse>
  setAllowlist(project: string, change: { add?: string[]; remove?: string[] }): Promise<ProjectResponse>
  clearAllowlist(project: string): Promise<ProjectResponse>
  getProject(name: string): Promise<ProjectDetailResponse>
  // A new project whose postgres resources start from a clone of the
  // source's data. allowPause is the pinned-project guard's override.
  // expiresInSeconds is an opt-in expiry, counted on the daemon's clock.
  branchProject(
    source: string,
    name: string,
    opts?: { allowPause?: boolean; expiresInSeconds?: number }
  ): Promise<BranchResponse>
  // Replace a branch's data with a fresh clone of its parent's.
  resetBranch(name: string, opts?: { allowPause?: boolean }): Promise<ResetResponse>
  // Set a branch's expiry, seconds from now, or clear it with null.
  setExpiry(name: string, expiresInSeconds: number | null): Promise<ProjectResponse>
  // The schema of `name` compared against `against`, or its parent.
  diffSchemas(name: string, against?: string): Promise<SchemaDiffResponse>
  deleteProject(name: string): Promise<DeletedResponse>
  createResource(
    project: string,
    input:
      | { kind: 'postgres'; name: string; extensions?: string[]; settings?: Record<string, string> }
      | {
          kind: 'app'
          name: string
          source?: { path: string; dockerfile?: string; buildArgs?: Record<string, string> }
          image?: string
          port?: number
          env?: Record<string, string>
          databaseResourceId?: string
        }
      | {
          kind: 'worker'
          name: string
          // Absent for a sourceless create (packages/cli/src/daemon/routes.ts's
          // createResourceRoute: readAppSource returns null when the field is
          // missing, and createWorkerResource, packages/worker/src/worker.ts,
          // accepts sourcePath: null and produces an `undeployed` row). Not
          // required the way it once was, now that a project can hold a
          // worker with no code yet.
          source?: { path: string; context?: string }
          databaseResourceId?: string
          env?: Record<string, string>
        }
  ): Promise<ResourceResponse>
  deployResource(
    id: string,
    // `env` omitted keeps the resource's current variables; sent, it
    // replaces them wholesale (deployApp, deployWorker). source.dockerfile
    // and source.buildArgs absent keep what the app was last built with;
    // source.context absent keeps a worker's, null clears it.
    // containerPort and databaseResourceId absent keep the resource's
    // (issue #81); null for the database unbinds it.
    input?: {
      source?: { path: string; dockerfile?: string; buildArgs?: Record<string, string>; context?: string | null }
      env?: Record<string, string>
      containerPort?: number
      databaseResourceId?: string | null
    }
  ): Promise<ResourceResponse & { image: string; logs: string }>
  getResource(id: string): Promise<ResourceResponse>
  // POST /v1/resources/:id/env. Keys come back, values never do.
  setEnv(
    id: string,
    input: { set?: Record<string, string>; unset?: string[]; replace?: Record<string, string> }
  ): Promise<EnvResponse>
  // Declared and installed extensions of a postgres resource. Both wake it.
  getExtensions(id: string): Promise<ExtensionsResponse>
  setExtensions(id: string, input: { add?: string[]; remove?: string[] }): Promise<ExtensionsResponse>
  // Declared server settings and the allowlist. Never wakes anything.
  getSettings(id: string): Promise<SettingsResponse>
  // Restarts the database if it is awake (a pause); a pinned one needs allowPause.
  setSettings(
    id: string,
    input: { set?: Record<string, string>; unset?: string[]; allowPause?: boolean }
  ): Promise<SetSettingsResponse>
  deleteResource(id: string): Promise<DeletedResponse>
  startResource(id: string): Promise<ResourceResponse>
  stopResource(id: string, opts?: { force?: boolean }): Promise<StopResponse>
  getConnection(id: string): Promise<ConnectionResponse>
  getLogs(id: string, tail?: number): Promise<LogsResponse>
  eject(project: string, opts?: { release?: boolean }): Promise<EjectResponse>
  adopt(project: string): Promise<{ project: Project }>
  // Queue routes. `id` is always a resource id, not a name: resolveQueueTarget
  // (packages/cli/src/cli/commands.ts) turns a CLI `project`/`project/name`
  // target into one before any of these are called, the same resolution
  // sleep/wake/logs already go through for every other kind.
  listQueues(project: string): Promise<QueueListResponse>
  listCrons(project: string): Promise<CronListResponse>
  createQueue(project: string, name: string): Promise<ResourceResponse>
  peekQueue(id: string, limit?: number): Promise<QueuePeekResponse>
  sendMessage(id: string, input: { body: unknown; delaySeconds?: number }): Promise<QueueSendResponse>
  purgeQueue(id: string): Promise<QueuePurgeResponse>
  setRetention(id: string, retentionSeconds: number): Promise<ResourceResponse>
  // allowPause is the pinned-project override (routes.ts's
  // refusePausingPinned); it is sent only when true, so a request never
  // carries the override by accident of serialization. online is sent the
  // same way; the daemon refuses the two together.
  takeSnapshot(project: string, opts?: { allowPause?: boolean; online?: boolean }): Promise<SnapshotTakeResponse>
  listSnapshots(project: string): Promise<SnapshotListResponse>
  restoreSnapshot(
    id: string,
    opts?: { as?: string; inPlace?: boolean; allowPause?: boolean }
  ): Promise<SnapshotRestoreResponse>
  deleteSnapshot(id: string): Promise<DeletedResponse>
  // POST /v1/import. `source` is the connection string itself, resolved by
  // the caller from stdin, a file or an environment variable
  // (resolveImportSource, cli/import.ts); the daemon never echoes it.
  importDatabase(input: ImportInput): Promise<{ import: ImportReport }>
}

// Accepts a transport rather than only a socket path (ADR 0018). Every verb
// above this line is unchanged and unaware: the remote CLI works because both
// transports speak the same API, which is the seam the root CLAUDE.md names as
// the reason the CLI and MCP cannot diverge. A string is still accepted so the
// twenty-odd existing call sites and their tests did not have to move.
// The remote transport (ADR 0018). Same DaemonClient shape as the unix socket
// one above, so everything built on it is unchanged.
//
// The token is a bearer credential with no transport security of its own, so
// this refuses a plain-http remote unless it is loopback: sending a credential
// that grants create and destroy on every database over cleartext, to a URL a
// user typed, is not a mistake worth allowing quietly. Loopback is exempt
// because a tunnel terminating locally is the documented setup and never
// crosses a wire.
export function createRemoteClient(baseUrl: string, token: string): DaemonClient {
  const url = new URL(baseUrl)
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1'
  if (url.protocol !== 'https:' && !loopback) {
    throw new HobbyError(
      'usage',
      `refusing to send a token to ${url.origin} over plain http`,
      'Use https, or a tunnel that terminates on loopback. An API token can create and destroy every database on the box.'
    )
  }

  const driver = url.protocol === 'https:' ? httpsRequest : http.request

  return {
    request(method: string, path: string, body?: unknown): Promise<RawResponse> {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = driver(
          {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port,
            method,
            path,
            headers: {
              authorization: `Bearer ${token}`,
              ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
            },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8')
              let parsed: unknown = null
              if (text.length > 0) {
                try {
                  parsed = JSON.parse(text)
                } catch {
                  parsed = text
                }
              }
              resolve({ status: res.statusCode ?? 0, body: parsed })
            })
          }
        )
        req.on('error', (err: unknown) => {
          reject(new DaemonUnreachableError(`cannot reach the hobby daemon at ${url.origin}: ${errorMessage(err)}`))
        })
        if (payload !== undefined) req.write(payload)
        req.end()
      })
    },
  }
}

export function createApi(transport: string | DaemonClient): Api {
  const client = typeof transport === 'string' ? createClient(transport) : transport
  const p = (segment: string): string => encodeURIComponent(segment)

  return {
    health: () => call(client, 'GET', '/v1/health'),
    version: () => call(client, 'GET', '/v1/version'),
    listProjects: (opts) => call(client, 'GET', opts?.fleet === true ? '/v1/projects?fleet=true' : '/v1/projects'),
    fleetStatus: () => call(client, 'GET', '/v1/fleet'),
    createProject: (name, sleepAfterSeconds, on) =>
      call(
        client,
        'POST',
        '/v1/projects',
        // JSON.stringify drops an undefined property, but building the body
        // conditionally keeps "the field was not sent" explicit rather than
        // an artifact of serialization.
        { name, ...(sleepAfterSeconds === undefined ? {} : { sleepAfterSeconds }), ...(on === undefined ? {} : { on }) }
      ),
    setSleepPolicy: (project, sleepAfterSeconds) =>
      call(
        client,
        'POST',
        `/v1/projects/${p(project)}/sleep-policy`,
        sleepAfterSeconds === undefined ? {} : { sleepAfterSeconds }
      ),
    getAllowlist: (project) => call(client, 'GET', `/v1/projects/${p(project)}/allowlist`),
    setAllowlist: (project, change) => call(client, 'POST', `/v1/projects/${p(project)}/allowlist`, change),
    clearAllowlist: (project) => call(client, 'DELETE', `/v1/projects/${p(project)}/allowlist`),
    getProject: (name) => call(client, 'GET', `/v1/projects/${p(name)}`),
    branchProject: (source, name, opts) =>
      call(
        client,
        'POST',
        `/v1/projects/${p(source)}/branch`,
        {
          name,
          ...(opts?.allowPause === true ? { allowPause: true } : {}),
          ...(opts?.expiresInSeconds === undefined ? {} : { expiresInSeconds: opts.expiresInSeconds }),
        }
      ),
    resetBranch: (name, opts) =>
      call(client, 'POST', `/v1/projects/${p(name)}/reset`, opts?.allowPause === true ? { allowPause: true } : {}),
    setExpiry: (name, expiresInSeconds) => call(client, 'POST', `/v1/projects/${p(name)}/expiry`, { expiresInSeconds }),
    diffSchemas: (name, against) =>
      call(client, 'POST', `/v1/projects/${p(name)}/diff`, against === undefined ? {} : { against }),
    deleteProject: (name) => call(client, 'DELETE', `/v1/projects/${p(name)}`),
    createResource: (project, input) => call(client, 'POST', `/v1/projects/${p(project)}/resources`, input),
    deployResource: (id, input) => call(client, 'POST', `/v1/resources/${p(id)}/deploy`, input ?? {}),
    getResource: (id) => call(client, 'GET', `/v1/resources/${p(id)}`),
    setEnv: (id, input) => call(client, 'POST', `/v1/resources/${p(id)}/env`, input),
    getExtensions: (id) => call(client, 'GET', `/v1/resources/${p(id)}/extensions`),
    setExtensions: (id, input) => call(client, 'POST', `/v1/resources/${p(id)}/extensions`, input),
    getSettings: (id) => call(client, 'GET', `/v1/resources/${p(id)}/settings`),
    setSettings: (id, input) => call(client, 'POST', `/v1/resources/${p(id)}/settings`, input),
    deleteResource: (id) => call(client, 'DELETE', `/v1/resources/${p(id)}`),
    startResource: (id) => call(client, 'POST', `/v1/resources/${p(id)}/start`),
    stopResource: (id, opts) => call(client, 'POST', `/v1/resources/${p(id)}/stop`, opts?.force === true ? { force: true } : {}),
    getConnection: (id) => call(client, 'GET', `/v1/resources/${p(id)}/connection`),
    getLogs: (id, tail) =>
      call(client, 'GET', `/v1/resources/${p(id)}/logs${tail === undefined ? '' : `?tail=${tail}`}`),
    eject: (project, opts) =>
      call(client, 'POST', `/v1/projects/${p(project)}/eject${opts?.release === true ? '?release=true' : ''}`),
    adopt: (project) => call(client, 'POST', `/v1/projects/${p(project)}/adopt`),
    listQueues: (project) => call(client, 'GET', `/v1/projects/${p(project)}/queues`),
    listCrons: (project) => call(client, 'GET', `/v1/projects/${p(project)}/crons`),
    createQueue: (project, name) => call(client, 'POST', `/v1/projects/${p(project)}/resources`, { kind: 'queue', name }),
    peekQueue: (id, limit) =>
      call(client, 'GET', `/v1/resources/${p(id)}/queue/messages${limit === undefined ? '' : `?limit=${limit}`}`),
    sendMessage: (id, input) => call(client, 'POST', `/v1/resources/${p(id)}/queue/messages`, input),
    purgeQueue: (id) => call(client, 'DELETE', `/v1/resources/${p(id)}/queue/messages`),
    setRetention: (id, retentionSeconds) =>
      call(client, 'POST', `/v1/resources/${p(id)}/queue/retention`, { retentionSeconds }),
    takeSnapshot: (project, opts) =>
      call(client, 'POST', `/v1/projects/${p(project)}/snapshots`, {
        ...(opts?.allowPause === true ? { allowPause: true } : {}),
        ...(opts?.online === true ? { online: true } : {}),
      }),
    listSnapshots: (project) => call(client, 'GET', `/v1/projects/${p(project)}/snapshots`),
    restoreSnapshot: (id, opts) =>
      call(client, 'POST', `/v1/snapshots/${p(id)}/restore`, {
        ...(opts?.as !== undefined ? { as: opts.as } : {}),
        ...(opts?.inPlace === true ? { inPlace: true } : {}),
        ...(opts?.allowPause === true ? { allowPause: true } : {}),
      }),
    deleteSnapshot: (id) => call(client, 'DELETE', `/v1/snapshots/${p(id)}`),
    importDatabase: (input) => call(client, 'POST', '/v1/import', input),
  }
}

// POST /v1/identity/admins. Deliberately not on Api: Api is the surface every
// transport serves, a remote box included, and this route exists on the unix
// socket alone (the daemon answers 404 to it over the network, whoever asks).
// Taking a socket path, not a transport, keeps it from ever being aimed at
// another machine.
export function createAdminOverSocket(
  socketPath: string,
  input: { name: string; email: string; password: string }
): Promise<AdminResponse> {
  return call(createClient(socketPath), 'POST', '/v1/identity/admins', input)
}

export interface OrgStateResponse {
  org: { id: string; name: string; slug: string } | null
  admins: number
}

// The three below are socket-only for the reason createAdminOverSocket is:
// GET /v1/org is asked over the socket because the commands that ask it are
// local, and the other two are routes the daemon does not serve over the
// network to anyone.
export function orgStateOverSocket(socketPath: string): Promise<OrgStateResponse> {
  return call(createClient(socketPath), 'GET', '/v1/org')
}

export function createOrgOverSocket(socketPath: string, name: string): Promise<{ org: { id: string; name: string; slug: string } }> {
  return call(createClient(socketPath), 'POST', '/v1/org', { name })
}

export function setAdminPasswordOverSocket(socketPath: string, input: { email: string; password: string }): Promise<AdminResponse> {
  return call(createClient(socketPath), 'POST', '/v1/identity/admins/password', input)
}

export function setAdminRoleOverSocket(
  socketPath: string,
  input: { email: string; admin: boolean }
): Promise<{ account: { id: string; name: string; email: string; isAdmin: boolean } }> {
  return call(createClient(socketPath), 'POST', '/v1/identity/admins/role', input)
}

// POST /v1/fleet/init. Socket-only for the reason createOrgOverSocket is: the
// daemon does not serve it over the network to anyone (F1 of
// docs/fleet/specs/2026-11-23-mesh-and-membership-design.md).
export interface FleetInitResponse {
  fleet: { name: string; host: string; createdAt: string }
  resumed: boolean
  ca: {
    dir: string
    fleet: { subject: string; sha256: string; notAfter: string }
    peer: { subject: string; sha256: string; notAfter: string }
    peerRevocationList: { number: number; revoked: number }
  }
  headscale: { serverUrl: string; tls: 'acme' | 'files'; user: string }
  mesh: { ip: string; hostname: string; headscaleNodeId: string | null }
  etcd: { endpoint: string; version: string; memberId: string; authEnabled: boolean; made: string[] }
  dns: {
    host: string
    resolved: string[]
    verdict: 'here' | 'not-confirmed' | 'unresolved'
    confirmedBy: { address: string; how: 'bound' | 'reached-back' } | null
    warning: string | null
  }
  fleetDocument: { key: string; fleetId: string; epoch: number; authorityGeneration: number; members: string[] }
  recoveryKey: { recipient: string; made: boolean; pending: boolean; replacedUnconfirmed: boolean }
  listener: { running: boolean; url: string | null; reason: string | null }
  notBuilt: string[]
}

export function fleetInitOverSocket(
  socketPath: string,
  input: { name: string; host: string; tlsCert?: string; tlsKey?: string; recoveryRecipient: string; recoveryKeyShown?: boolean }
): Promise<FleetInitResponse> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/init', input)
}

// POST /v1/fleet/authority/recovery-key, socket-only: a new recovery key's
// public half (fleet/authority.ts replaceRecoveryRecipient).
export function fleetRecoveryKeyOverSocket(socketPath: string, input: { recoveryRecipient: string }): Promise<{ recipient: string; previous: string }> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/authority/recovery-key', input)
}

// POST /v1/fleet/invites, socket-only (F2 "Inviting"). The answer carries
// the join token, a secret.
export type FleetInviteResponse = import('../daemon/fleet/invites.js').InviteResult

export function fleetInviteOverSocket(socketPath: string, input: { expires?: string; noVote?: boolean; identity?: boolean }): Promise<FleetInviteResponse> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/invites', input)
}

// POST /v1/fleet/join, socket-only (F2 "Joining").
export type FleetJoinResponse = import('../daemon/fleet/join.js').FleetJoinResult

export function fleetJoinOverSocket(
  socketPath: string,
  input: { token: string; label?: string; replaceTailnet?: boolean } | { resume: true; replaceTailnet?: boolean }
): Promise<FleetJoinResponse> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/join', input)
}

// POST /v1/fleet/authority/export, socket-only (F7 "Losing the authority").
export interface FleetExportResponse {
  out: string
  bytes: number
  sha256: string
  recipient: string
  fleet: { name: string; fleetId: string }
  epoch: number
  createdAt: string
  files: string[]
}

export function fleetExportOverSocket(socketPath: string, input: { out: string }): Promise<FleetExportResponse> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/authority/export', input)
}

// GET /v1/fleet, socket-only (`hobby fleet status`, fleet/status.ts).
export type FleetStatusResponse = import('../daemon/fleet/status.js').FleetStatus

export function fleetStatusOverSocket(socketPath: string): Promise<FleetStatusResponse> {
  return call(createClient(socketPath), 'GET', '/v1/fleet')
}

// The authority's voter verbs, socket-only (F3, fleet/voters.ts).
export type FleetVoterPassResponse = import('../daemon/fleet/voters.js').VoterPassResult
export type FleetDemoteResponse = import('../daemon/fleet/voters.js').DemoteResult

export function fleetVotersPromoteOverSocket(socketPath: string): Promise<FleetVoterPassResponse> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/voters/promote', {})
}

export function fleetVoterDemoteOverSocket(socketPath: string, node: string): Promise<FleetDemoteResponse> {
  return call(createClient(socketPath), 'POST', `/v1/fleet/voters/${encodeURIComponent(node)}/demote`, {})
}

export function fleetVoterAllowOverSocket(socketPath: string, node: string): Promise<{ node: string; held: string[] }> {
  return call(createClient(socketPath), 'POST', `/v1/fleet/voters/${encodeURIComponent(node)}/allow`, {})
}

// F6, socket-only: leaving (fleet/leave.ts), and on the authority removing
// a node and forgetting what it left (fleet/removal.ts).
export type FleetLeaveResponse = import('../daemon/fleet/leave.js').FleetLeaveResult
export type FleetRemoveResponse = import('../daemon/fleet/removal.js').RemovalResult
export type FleetForgetResponse = import('../daemon/fleet/removal.js').ForgetResult

export function fleetLeaveOverSocket(socketPath: string, input: { force: boolean; dropIdentity: boolean }): Promise<FleetLeaveResponse> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/leave', input)
}

export function fleetRemoveOverSocket(socketPath: string, node: string): Promise<FleetRemoveResponse> {
  return call(createClient(socketPath), 'DELETE', `/v1/fleet/members/${encodeURIComponent(node)}`)
}

export function fleetForgetProjectsOverSocket(socketPath: string, node: string, input: { confirm?: FleetForgetResponse }): Promise<FleetForgetResponse> {
  return call(createClient(socketPath), 'POST', `/v1/fleet/members/${encodeURIComponent(node)}/forget-projects`, input)
}

// This node's pass over the project index, now, and the authority's names
// repair, socket-only (F4, fleet/index-loop.ts and names-repair.ts).
export type FleetReconcileResponse = import('../daemon/fleet/index-loop.js').ReconcileResult
export type FleetNamesRepairResponse = import('../daemon/fleet/names-repair.js').NamesRepairResult

export function fleetReconcileOverSocket(socketPath: string, input: { apply: boolean }): Promise<FleetReconcileResponse> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/reconcile', input)
}

export function fleetNamesRepairOverSocket(socketPath: string, input: { changes?: FleetNamesRepairResponse['changes'] }): Promise<FleetNamesRepairResponse> {
  return call(createClient(socketPath), 'POST', '/v1/fleet/names/repair', input)
}
