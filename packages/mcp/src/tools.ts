// The tool surface itself: one function per CLI verb, each a thin wrapper
// over the same daemon Api the CLI uses (packages/cli/src/cli/client.ts).
// Deliberately free of any MCP SDK import. server.ts is the only file that
// knows about the protocol; this file knows about the daemon API and
// nothing else, which is what makes it testable with a fake Api and no
// stdio, no transport, no Docker, no network.
//
// The rule that defines this package (see CLAUDE.md and the task brief):
// this surface wraps the CLI and the daemon API, it never extends them.
// Every handler below either calls an existing Api method or resolveTarget,
// both already exercised by packages/cli/src/cli/commands.ts. No handler
// invents a new route or a new capability.

import { HobbyError, parseTarget } from '@hobby.sh/core'
import { DaemonUnreachableError, parseDuration, resolveImportSource, resolveQueueTarget, resolveTarget, type Api } from '@hobby.sh/cli'

// The MCP SDK's CallToolResult shape, reproduced by hand rather than
// imported, so this file has zero dependency on @modelcontextprotocol/sdk.
// server.ts's registered callbacks return exactly this shape already, no
// adapting needed.
export interface ToolTextContent {
  type: 'text'
  text: string
}

export interface ToolResult {
  [key: string]: unknown
  content: ToolTextContent[]
  isError?: boolean
}

function textResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

// The single place a thrown error becomes agent-readable text. HobbyError's
// code and message (and hint, when present) are always included verbatim:
// an agent that gets back an opaque "something went wrong" will retry the
// same call forever, per the task brief. DaemonUnreachableError is not a
// HobbyError (see client.ts's own comment on why), so it is handled
// separately with its own recognizable prefix.
function formatError(err: unknown): string {
  if (err instanceof HobbyError) {
    return err.hint === undefined ? `${err.code}: ${err.message}` : `${err.code}: ${err.message} (hint: ${err.hint})`
  }
  if (err instanceof DaemonUnreachableError) {
    return `daemon_unreachable: ${err.message}`
  }
  return err instanceof Error ? err.message : String(err)
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return textResult(await fn())
  } catch (err) {
    return { content: [{ type: 'text', text: formatError(err) }], isError: true }
  }
}

export interface ListArgs {
  [key: string]: never
}

export interface NewArgs {
  name: string
  extensions?: string[]
  settings?: Record<string, string>
  on?: string
}

export interface PgConfigSetArgs {
  target: string
  settings: Record<string, string>
  allowPause?: boolean
}

export interface PgConfigUnsetArgs {
  target: string
  names: string[]
  allowPause?: boolean
}

export interface PgExtArgs {
  target: string
  extensions: string[]
}

export interface BranchArgs {
  source: string
  name: string
  allowPause?: boolean
  expires?: string
}

export interface ResetArgs {
  branch: string
  allowPause?: boolean
  confirm: boolean
}

export interface ExpireArgs {
  branch: string
  // A duration such as "7d", or null to clear the expiry.
  expires: string | null
}

export interface DiffArgs {
  project: string
  against?: string
}

export interface TargetArgs {
  target: string
}

export interface LogsArgs {
  target: string
  tail?: number
}

export interface RmArgs {
  target: string
  confirm: boolean
}

export interface EnvSetArgs {
  target: string
  set: Record<string, string>
}

export interface EnvUnsetArgs {
  target: string
  keys: string[]
}

export interface QueueLsArgs {
  project?: string
}

export interface QueueCreateArgs {
  project: string
  name: string
}

export interface QueuePeekArgs {
  target: string
  limit?: number
}

export interface QueueSendArgs {
  target: string
  body: unknown
  delaySeconds?: number
}

export interface QueuePurgeArgs {
  target: string
  confirm: boolean
}

export interface QueueRmArgs {
  target: string
  confirm: boolean
}

export interface ImportArgs {
  project: string
  resource?: string
  sourceEnv?: string
  sourceFile?: string
  schemas?: string[]
  excludeSchemas?: string[]
  strict?: boolean
}

export interface QueueSetRetentionArgs {
  target: string
  retentionSeconds: number
}

// Mirrors `hobby ls`: every project, with every resource's current state.
// getProject is called once per project because, same as cmdLs, no single
// route already returns "everything, with sleep state" in one call.
//
// No redaction happens in this file: every resource the daemon Api hands
// back is already the wire shape (WireResource, see
// packages/cli/src/daemon/wire.ts), which never carries a password field at
// all. This package used to blank it out a second time on its own; that is
// gone now that the daemon itself never sends it, per the task report on
// keeping the two redaction points consistent rather than one contradicting
// the other (a placeholder string would have re-added a `password` key the
// wire response no longer has).
export async function listTool(api: Api): Promise<ToolResult> {
  return run(async () => {
    // On a fleet node every project gains its node, and the ones on other
    // nodes are listed by name and node only: their state is read there
    // (ADR 0024 F5).
    const { projects, fleet } = await api.listProjects({ fleet: true })
    const details = await Promise.all(projects.map((project) => api.getProject(project.name)))
    if (fleet === undefined || fleet === null) {
      return { projects: details.map(({ project, resources }) => ({ project, resources })) }
    }
    return {
      projects: details.map(({ project, resources }) => ({ project, resources, node: fleet.node })),
      elsewhere: fleet.projects.filter((p) => p.node.id !== fleet.node.id),
      conflicts: fleet.conflicts,
      // Projects of nodes that were removed: the data is on that box's
      // disk, and nothing can be asked of them here (ADR 0024 F6).
      ...(fleet.ownerGone.length === 0 ? {} : { ownerGone: fleet.ownerGone }),
      ...(fleet.error === null ? {} : { fleetIndexError: fleet.error }),
    }
  })
}

// Mirrors `hobby new <name>`: create the project, create its `postgres`
// resource named `primary`, exactly like cmdNew (packages/cli/src/cli/commands.ts).
// Unlike cmdNew, this does not also fetch and return the connection string.
// That is a deliberate narrowing for this surface, not a semantic drift:
// the task's password decision says the password must be returned only
// from the dedicated connection endpoint (hobby_connection_string), so an
// agent using hobby_new gets the created project and resource (already
// password-free, see listTool's comment above) and a hint pointing at the
// tool that actually carries the credential.
export async function newTool(api: Api, args: NewArgs): Promise<ToolResult> {
  return run(async () => {
    const { project } = await (args.on === undefined ? api.createProject(args.name) : api.createProject(args.name, undefined, args.on))
    const { resource } = await api.createResource(project.name, {
      kind: 'postgres',
      name: 'primary',
      ...(args.extensions !== undefined && args.extensions.length > 0 ? { extensions: args.extensions } : {}),
      ...(args.settings !== undefined && Object.keys(args.settings).length > 0 ? { settings: args.settings } : {}),
    })
    return {
      project,
      resource,
      hint: `call hobby_connection_string with target "${project.name}" to get the connection string`,
    }
  })
}

// Mirrors `hobby branch <source> <name> [--allow-pause]`: one call, the same
// route the CLI uses (POST /v1/projects/:name/branch), so the pinned-project
// guard and every refusal in packages/cli/src/daemon/branch.ts apply to an
// agent exactly as they do to a person. allowPause is passed through only
// when the agent set it, never defaulted to true: pausing a project someone
// pinned awake is not a choice this layer gets to make for them.
//
// `expires` is parsed with the CLI's own parseDuration (packages/cli/src/cli/
// output.ts), so "7d" means the same thing to an agent as to `hobby branch
// --expires 7d`, and is sent only when the agent set it.
export async function branchTool(api: Api, args: BranchArgs): Promise<ToolResult> {
  return run(async () => {
    const expiresInSeconds = args.expires === undefined ? undefined : durationOrThrow(args.expires)
    return await api.branchProject(args.source, args.name, {
      allowPause: args.allowPause === true,
      ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
    })
  })
}

function durationOrThrow(text: string): number {
  const seconds = parseDuration(text)
  if (seconds === null) {
    throw new HobbyError('usage', `not a duration: ${text}`, 'use a whole number with a unit, for example "7d", "36h", "1d12h" or "90m"')
  }
  return seconds
}

// Mirrors `hobby reset <branch>`: the branch's data is replaced by a fresh
// copy of its parent's, which destroys the branch's own changes. Gated on
// confirm: true exactly as hobby_rm is, with no request made otherwise, and
// allowPause passed through only when the agent set it.
export async function resetTool(api: Api, args: ResetArgs): Promise<ToolResult> {
  return run(async () => {
    if (args.confirm !== true) {
      throw new HobbyError(
        'usage',
        `hobby_reset refused: confirm must be true to reset "${args.branch}"`,
        'this replaces the branch\'s data with a copy of its parent\'s, and everything written to the branch is lost; ' +
          'call hobby_reset again with confirm: true only once that is actually intended'
      )
    }
    return await api.resetBranch(args.branch, { allowPause: args.allowPause === true })
  })
}

// Mirrors `hobby expire <branch> <duration>` and `hobby expire <branch>
// --never` (expires: null).
export async function expireTool(api: Api, args: ExpireArgs): Promise<ToolResult> {
  return run(async () => await api.setExpiry(args.branch, args.expires === null ? null : durationOrThrow(args.expires)))
}

// Mirrors `hobby diff`: `project` is the side whose additions are `+`, and
// `against` the other side, defaulting to project's parent. The same route,
// so it wakes the same databases.
export async function diffTool(api: Api, args: DiffArgs): Promise<ToolResult> {
  return run(async () => await api.diffSchemas(args.project, args.against))
}

// Mirrors `hobby connect <target>`'s data path (not its psql exec: an
// agent has no terminal to hand psql's stdio to). This is the only tool in
// the package that returns a real, working password, by design: see the
// task's connection-string decision. resolveTarget is the same ambiguity
// rule cmdConnect/cmdSleep/cmdWake/cmdLogs already use, reused rather than
// reimplemented.
export async function connectionStringTool(api: Api, args: TargetArgs): Promise<ToolResult> {
  return run(async () => {
    try {
      const { resource } = await resolveTarget(api, args.target)
      return await api.getConnection(resource.id)
    } catch (err) {
      // On another node of the fleet: where, and never a password, as
      // `hobby connect` answers (ADR 0024 F5).
      if (!(err instanceof HobbyError) || err.code !== 'conflict') throw err
      const name = args.target.split('/')[0]
      const { fleet } = await api.listProjects({ fleet: true })
      const there = fleet?.projects.find((p) => p.name === name && p.node.id !== fleet.node.id)
      if (there === undefined) throw err
      return { connectionString: null, node: there.node, hint: err.message }
    }
  })
}

// Mirrors `hobby fleet status`, read only. The fleet's other verbs are left
// out on purpose (docs/mcp/CLAUDE.md, the 2026-12-23 amendment).
export async function fleetStatusTool(api: Api): Promise<ToolResult> {
  return run(async () => await api.fleetStatus())
}

// Mirrors `hobby sleep <target>`: resolve to one resource, POST stop. The
// CLI's own comment on cmdSleepWake explains the sleep/wake vs start/stop
// naming split; this tool keeps the CLI's domain verb, the same as the CLI.
export async function sleepTool(api: Api, args: TargetArgs): Promise<ToolResult> {
  return run(async () => {
    const { resource } = await resolveTarget(api, args.target)
    const result = await api.stopResource(resource.id)
    return { resource: result.resource }
  })
}

// Mirrors `hobby wake <target>`: resolve to one resource, POST start.
export async function wakeTool(api: Api, args: TargetArgs): Promise<ToolResult> {
  return run(async () => {
    const { resource } = await resolveTarget(api, args.target)
    const result = await api.startResource(resource.id)
    return { resource: result.resource }
  })
}

// Mirrors `hobby logs <target> [--tail N]`. Logs are plain container
// output, not a Resource, so there is nothing to redact here; a superuser
// password could in principle appear in Postgres's own log lines (a bad
// query, a connection error), but that is a property of what Postgres
// chooses to log, not something this tool introduces or can filter, so no
// attempt is made to scrub it.
export async function logsTool(api: Api, args: LogsArgs): Promise<ToolResult> {
  return run(async () => {
    const { resource } = await resolveTarget(api, args.target)
    return await api.getLogs(resource.id, args.tail)
  })
}

// Mirrors `hobby rm <target> [--yes]`, with the interactive "type the name
// to confirm" prompt (cmdRm) replaced by a required `confirm: true`
// argument, since an MCP tool call has no terminal to read a line from.
// Without confirm === true this throws before making any Api call at all,
// which is what "issues no request at all" (task brief) means in practice:
// the check happens before resolveTarget, before parseTarget, before
// anything that would touch the daemon.
//
// Same project-vs-resource split as cmdRm: a bare project name deletes the
// whole project (every resource in it, best-effort, per routes.ts); a
// `project/resource` target deletes only that resource.
// The env tools mirror `hobby env set|ls|unset` (issue #74) over the same
// route. None returns a value: `ls` reads key names off the wire config,
// which the daemon redacts, and set/unset echo the keys they touched. An
// agent that needs a value has no path to it here, on purpose: the secret
// goes in, and what comes back is the fact that it is there.
async function envResource(api: Api, target: string): Promise<{ id: string; kind: string; config: Record<string, unknown> }> {
  const { resource } = await resolveTarget(api, target)
  if (resource.kind !== 'app' && resource.kind !== 'worker') {
    throw new HobbyError(
      'usage',
      `${target} is a ${resource.kind}, and only an app or a worker has environment variables to set`
    )
  }
  return { id: resource.id, kind: resource.kind, config: resource.config as unknown as Record<string, unknown> }
}

export async function envSetTool(api: Api, args: EnvSetArgs): Promise<ToolResult> {
  return run(async () => {
    const { id } = await envResource(api, args.target)
    const result = await api.setEnv(id, { set: args.set })
    return { set: Object.keys(args.set).sort(), keys: result.keys, stopped: result.stopped }
  })
}

export async function envUnsetTool(api: Api, args: EnvUnsetArgs): Promise<ToolResult> {
  return run(async () => {
    const { id } = await envResource(api, args.target)
    const result = await api.setEnv(id, { unset: args.keys })
    return { unset: args.keys, keys: result.keys, stopped: result.stopped }
  })
}

export async function envListTool(api: Api, args: TargetArgs): Promise<ToolResult> {
  return run(async () => {
    const { kind, config } = await envResource(api, args.target)
    const env = (config['env'] as Record<string, string> | undefined) ?? {}
    const manifest = config['manifest'] as { vars?: Record<string, string> } | null | undefined
    return {
      keys: Object.keys(env).sort(),
      ...(kind === 'worker' ? { vars: Object.keys(manifest?.vars ?? {}).sort() } : {}),
    }
  })
}

// The extension tools mirror `hobby pg ext ls|add|rm` over
// GET/POST /v1/resources/:id/extensions. ls and add wake a sleeping
// database (only a running Postgres can say what it has installed); rm
// only undeclares and never drops anything.
async function pgResourceId(api: Api, target: string, what: string = 'extensions'): Promise<string> {
  const { resource } = await resolveTarget(api, target)
  if (resource.kind !== 'postgres') {
    throw new HobbyError('usage', `${target} is a ${resource.kind}, and only a postgres resource has ${what}`)
  }
  return resource.id
}

export async function pgExtListTool(api: Api, args: TargetArgs): Promise<ToolResult> {
  return run(async () => await api.getExtensions(await pgResourceId(api, args.target)))
}

export async function pgExtAddTool(api: Api, args: PgExtArgs): Promise<ToolResult> {
  return run(async () => await api.setExtensions(await pgResourceId(api, args.target), { add: args.extensions }))
}

export async function pgExtRmTool(api: Api, args: PgExtArgs): Promise<ToolResult> {
  return run(async () => await api.setExtensions(await pgResourceId(api, args.target), { remove: args.extensions }))
}

// The allowlist tools mirror `hobby allow ls|add|rm|off` over
// GET/POST/DELETE /v1/projects/:name/allowlist. Each returns the project,
// whose `allowlist` is null (open to any address), [] (this box only) or the
// canonical entries.
export interface ProjectArgs {
  project: string
}

export interface AllowArgs {
  project: string
  entries: string[]
}

export async function allowListTool(api: Api, args: ProjectArgs): Promise<ToolResult> {
  return run(async () => await api.getAllowlist(args.project))
}

export async function allowAddTool(api: Api, args: AllowArgs): Promise<ToolResult> {
  return run(async () => await api.setAllowlist(args.project, { add: args.entries }))
}

export async function allowRmTool(api: Api, args: AllowArgs): Promise<ToolResult> {
  return run(async () => await api.setAllowlist(args.project, { remove: args.entries }))
}

export async function allowOffTool(api: Api, args: ProjectArgs): Promise<ToolResult> {
  return run(async () => await api.clearAllowlist(args.project))
}

// The settings tools mirror `hobby pg config ls|set|unset` over
// GET/POST /v1/resources/:id/settings. ls never wakes anything. set and
// unset restart an awake database (a pause; a pinned project needs
// allowPause) and apply to a sleeping one on its next wake.
export async function pgConfigListTool(api: Api, args: TargetArgs): Promise<ToolResult> {
  return run(async () => await api.getSettings(await pgResourceId(api, args.target, 'settings')))
}

export async function pgConfigSetTool(api: Api, args: PgConfigSetArgs): Promise<ToolResult> {
  return run(
    async () =>
      await api.setSettings(await pgResourceId(api, args.target, 'settings'), {
        set: args.settings,
        allowPause: args.allowPause === true,
      })
  )
}

export async function pgConfigUnsetTool(api: Api, args: PgConfigUnsetArgs): Promise<ToolResult> {
  return run(
    async () =>
      await api.setSettings(await pgResourceId(api, args.target, 'settings'), {
        unset: args.names,
        allowPause: args.allowPause === true,
      })
  )
}

export async function rmTool(api: Api, args: RmArgs): Promise<ToolResult> {
  return run(async () => {
    if (args.confirm !== true) {
      throw new HobbyError(
        'usage',
        `hobby_rm refused: confirm must be true to delete "${args.target}"`,
        'this permanently destroys the project or resource, and its data, and cannot be undone; ' +
          'call hobby_rm again with confirm: true only once that is actually intended'
      )
    }

    const { project: projectName, resource: resourceName } = parseTarget(args.target)
    if (resourceName === null) {
      return await api.deleteProject(projectName)
    }
    const { resource } = await resolveTarget(api, args.target)
    return await api.deleteResource(resource.id)
  })
}

// ---------------------------------------------------------------------------
// Queue tools. Every one of these wraps the exact same daemon routes
// packages/cli/src/cli/commands.ts's `hobby queue` verbs already call,
// through the same resolveQueueTarget this package imports from @hobby.sh/cli
// rather than reimplementing: an agent and a human resolving "blog/jobs"
// must always land on the same resource.
// ---------------------------------------------------------------------------

// Mirrors `hobby queue ls [project]`: with a project, one call; without one,
// every project that has at least one queue. See cmdQueueLs's own comment
// (packages/cli/src/cli/commands.ts) for why an empty project is left out of
// the unscoped listing.
export async function queueListTool(api: Api, args: QueueLsArgs): Promise<ToolResult> {
  return run(async () => {
    const projectNames =
      args.project !== undefined ? [args.project] : (await api.listProjects()).projects.map((p) => p.name)
    const results: Array<{ project: string; queues: unknown }> = []
    for (const name of projectNames) {
      const { queues } = await api.listQueues(name)
      if (args.project === undefined && queues.length === 0) {
        continue
      }
      results.push({ project: name, queues })
    }
    return { projects: results }
  })
}

// Mirrors `hobby queue create <name> --project <p>`.
export async function queueCreateTool(api: Api, args: QueueCreateArgs): Promise<ToolResult> {
  return run(async () => {
    const { resource } = await api.createQueue(args.project, args.name)
    return { resource }
  })
}

// Mirrors `hobby queue peek <target> [--limit n]`: read-only, never leases.
export async function queuePeekTool(api: Api, args: QueuePeekArgs): Promise<ToolResult> {
  return run(async () => {
    const { resource } = await resolveQueueTarget(api, args.target)
    return await api.peekQueue(resource.id, args.limit)
  })
}

// Mirrors `hobby queue send <target> <json>`. `args.body` is already a
// parsed value (the MCP SDK hands tool arguments through as JSON, never as a
// string an agent would need to JSON.parse itself), so there is no
// client-side parse step to fail the way the CLI's own positional does.
export async function queueSendTool(api: Api, args: QueueSendArgs): Promise<ToolResult> {
  return run(async () => {
    const { resource } = await resolveQueueTarget(api, args.target)
    return await api.sendMessage(resource.id, { body: args.body, delaySeconds: args.delaySeconds })
  })
}

// Mirrors `hobby queue purge <target>`, with the same confirm: true
// requirement as hobby_rm and for the same reason: irreversible, and an
// agent has no terminal to type a queue name back into. Refuses, and makes
// no request to the daemon at all, without confirm === true.
export async function queuePurgeTool(api: Api, args: QueuePurgeArgs): Promise<ToolResult> {
  return run(async () => {
    if (args.confirm !== true) {
      throw new HobbyError(
        'usage',
        `hobby_queue_purge refused: confirm must be true to purge "${args.target}"`,
        'this permanently deletes every message currently in the queue and cannot be undone; ' +
          'call hobby_queue_purge again with confirm: true only once that is actually intended'
      )
    }
    const { resource } = await resolveQueueTarget(api, args.target)
    return await api.purgeQueue(resource.id)
  })
}

// Mirrors `hobby queue rm <target>`. Same confirm: true gate as hobby_rm and
// hobby_queue_purge; the underlying route (routes.ts's destroyResourceRoute)
// is what actually refuses a queue a worker still binds, so this tool adds
// nothing but resolution and the confirmation gate.
export async function queueRmTool(api: Api, args: QueueRmArgs): Promise<ToolResult> {
  return run(async () => {
    if (args.confirm !== true) {
      throw new HobbyError(
        'usage',
        `hobby_queue_rm refused: confirm must be true to delete "${args.target}"`,
        'this permanently destroys the queue and every message in it, and cannot be undone; ' +
          'call hobby_queue_rm again with confirm: true only once that is actually intended'
      )
    }
    const { resource } = await resolveQueueTarget(api, args.target)
    return await api.deleteResource(resource.id)
  })
}

// Mirrors `hobby queue set <target> --retention <seconds>`. Bounds are
// enforced by the daemon (routes.ts's setRetentionRoute), which returns a
// HobbyError naming them; formatError above already renders that verbatim,
// so an agent that guesses outside the range sees exactly why.
export async function queueSetRetentionTool(api: Api, args: QueueSetRetentionArgs): Promise<ToolResult> {
  return run(async () => {
    const { resource } = await resolveQueueTarget(api, args.target)
    return await api.setRetention(resource.id, args.retentionSeconds)
  })
}

// Mirrors `hobby import <project> --from-env NAME` and `--from-file PATH`.
// There is deliberately no argument that takes the connection string
// itself, and no stdin form: anything a model passes as a tool argument is
// in the conversation, the client's transcript on disk and the provider's
// context, and a model asked to "import my Neon database" would otherwise
// be invited to ask for the password and paste it in. Instead the person
// puts the string where this server process can read it (an environment
// variable in the MCP server's configuration, or a chmod 600 file) and the
// model names the reference. This process resolves it with the CLI's own
// resolveImportSource, so the two surfaces accept the same references and
// say the same things when one is wrong, and sends it to the daemon over
// the unix socket. The value never comes back: the daemon's report holds
// the source's host and database name only, and every error from the
// daemon is redacted (packages/cli/src/daemon/import.ts).
//
// The reference cannot widen what a model could already do: a variable or
// file that is not a Postgres connection string is refused without its
// content being quoted, and the import only reads from the source.
export async function importTool(api: Api, args: ImportArgs): Promise<ToolResult> {
  return run(async () => {
    if ((args.sourceEnv === undefined) === (args.sourceFile === undefined)) {
      throw new HobbyError(
        'usage',
        'hobby_import needs exactly one of sourceEnv or sourceFile',
        'the connection string is never a tool argument: ask the person to set it in an environment variable of this MCP server, ' +
          'or write it to a file only they can read (chmod 600), and pass the variable name or the path'
      )
    }
    const source = await resolveImportSource(
      {
        ...(args.sourceEnv === undefined ? {} : { fromEnv: args.sourceEnv }),
        ...(args.sourceFile === undefined ? {} : { fromFile: args.sourceFile }),
      },
      process.env,
      null
    )
    return await api.importDatabase({
      project: args.project,
      source,
      ...(args.resource === undefined ? {} : { resource: args.resource }),
      ...(args.schemas !== undefined && args.schemas.length > 0 ? { schemas: args.schemas } : {}),
      ...(args.excludeSchemas !== undefined && args.excludeSchemas.length > 0 ? { excludeSchemas: args.excludeSchemas } : {}),
      ...(args.strict === true ? { strict: true } : {}),
    })
  })
}
