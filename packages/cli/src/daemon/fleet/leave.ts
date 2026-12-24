// `hobby fleet leave`, on a data node
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F6 "Leaving
// and removing"). In order:
//
//   stop     step 1: fleet/leave.json is written, and while it is there this
//            node's index loop registers nothing, keeps no liveness key, and
//            no project is made or deleted through the index (index-loop.ts,
//            index-node.ts). Nothing is changed before the index and the
//            authority have both answered.
//   release  step 2: every key under this node's prefix, and every name that
//            points at it, deleted as this node, each only if unchanged
//            since it was read.
//   removed  step 3: the authority is asked to take this node out
//            (removal.ts leaveMember). Its answer is the fleet document
//            without this node, which is kept.
//   local    step 4: this node's fleet listener stopped, etcd stopped and its
//            data deleted, `tailscale logout`, the fleet stamp and the
//            remembered owners cleared from the store, and fleet/ removed.
//
// `--force` does step 4 only, for a box that cannot reach its fleet. Run
// again after any stop, `hobby fleet leave` carries on from the first step
// not done. Every local project keeps running throughout: nothing here
// touches one.
//
// The authority cannot leave. A fleet is ended by every data node leaving
// and the authority box being switched off.

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { HobbyError, type Paths } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import { certPaths, readAuthorityRecord } from './authority.js'
import { isJsonObject, readFleetJson, writeFileAtomic } from './ca-store.js'
import { keepFleetDocument, readLocalFleetDocument } from './document.js'
import { fleetLayout, type FleetLayout } from './etcd-config.js'
import type { FleetHttpResponse } from './fleet-client.js'
import { INDEX_PREFIX } from './index-client.js'
import { fleetSelf, readIndex, withIndex, type FleetSelf } from './index-node.js'
import { isJoined, noteStuckTailnet, readJoinRecord, tailnetLogin, type JoinRecord } from './join.js'
import { deleteEntries, keysOf, type LeaveAnswer } from './removal.js'
import { defaultFleetSystem, type FleetSystem } from './system.js'

export const LEAVE_STEPS = ['release', 'removed'] as const
export type LeaveStep = (typeof LEAVE_STEPS)[number]

// fleet/leave.json.
export interface LeaveRecord {
  version: 1
  startedAt: string
  nodeId: string
  label: string
  dropIdentity: boolean
  done: LeaveStep[]
  // The project names released at step 2.
  released: string[]
}

export function readLeaveRecord(layout: FleetLayout): LeaveRecord | null {
  return readFleetJson<LeaveRecord>(layout.leave, (value) => isJsonObject(value) ?? (Array.isArray((value as Partial<LeaveRecord>).done) ? null : 'it has no list of finished steps'))
}

// Whether a leave is under way on this box. One look for a file, and never
// a throw: a leave.json that cannot be read still means "do not register".
export function isLeaving(paths: Paths): boolean {
  return existsSync(fleetLayout(paths.fleetDir).leave)
}

function saveLeaveRecord(layout: FleetLayout, record: LeaveRecord): void {
  writeFileAtomic(layout.leave, `${JSON.stringify(record, null, 2)}\n`, 0o600)
}

export interface FleetLeaveInput {
  force?: boolean
  dropIdentity?: boolean
}

export interface FleetLeaveResult {
  left: true
  forced: boolean
  node: { id: string; label: string } | null
  fleet: string | null
  // The names this node took out of the index.
  released: string[]
  // Whether the authority took this node out. False after `--force` on a
  // box it may still list.
  authorityKnows: boolean
  // The command to run on the authority when it may still list this box.
  removeCommand: string | null
  replacedBy: string | null
  alsoDemoted: string[]
  notes: string[]
  // The projects on this box, which keep running.
  projects: number
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorMessage(response: FleetHttpResponse): string {
  const body = response.body as { error?: { message?: unknown } } | null
  return typeof body?.error?.message === 'string' ? body.error.message : `status ${response.status}`
}

// What the authority's listener said of this box's certificate when it
// refused it, or null when the refusal was about something else.
function certificateRefusal(response: FleetHttpResponse): 'revoked' | 'unlisted' | null {
  const said = (response.body as { error?: { certificate?: unknown } } | null)?.error?.certificate
  return said === 'revoked' || said === 'unlisted' ? said : null
}

const AUTHORITY_CANNOT = "this box is a fleet's authority, and the authority cannot leave its own fleet"
const AUTHORITY_HINT = 'a fleet is ended by every data node leaving and the authority box being switched off'

let running = false

export async function leaveFleet(ctx: DaemonContext, input: FleetLeaveInput = {}): Promise<FleetLeaveResult> {
  if (running) throw new HobbyError('conflict', 'hobby fleet leave is already running on this box', 'wait for it to finish')
  running = true
  try {
    return await runLeave(ctx, ctx.fleetSystem ?? defaultFleetSystem(), input)
  } finally {
    running = false
  }
}

async function runLeave(ctx: DaemonContext, system: FleetSystem, input: FleetLeaveInput): Promise<FleetLeaveResult> {
  const paths = ctx.paths
  const layout = fleetLayout(paths.fleetDir)
  if (ctx.config.fleetRole === 'authority' || (existsSync(layout.authorityRecord) && readAuthorityRecord(layout) !== null)) {
    throw new HobbyError('conflict', AUTHORITY_CANNOT, AUTHORITY_HINT)
  }
  if (input.force === true) return forceLeave(ctx, system)

  const join = readJoinRecord(layout)
  if (join === null) throw new HobbyError('conflict', 'this box is not in a fleet, so there is nothing to leave')
  if (!isJoined(join)) {
    throw new HobbyError('conflict', `this box started joining the fleet ${join.fleet.name} and did not finish`, 'run `hobby fleet join --resume` to finish it, or `hobby fleet leave --force` to drop it')
  }
  const self = await fleetSelf(ctx)
  if (self === null) throw new HobbyError('conflict', 'this box is not in a fleet, so there is nothing to leave')
  let record = readLeaveRecord(layout)
  const projects = ctx.store.listProjects().length
  const result: FleetLeaveResult = {
    left: true,
    forced: false,
    node: { id: self.nodeId, label: self.label },
    fleet: join.fleet.name,
    released: record?.released ?? [],
    authorityKnows: true,
    removeCommand: null,
    replacedBy: null,
    alsoDemoted: [],
    notes: [],
    projects,
  }

  // The document this box holds no longer lists it: the authority took it
  // out, by an earlier run of this leave or by `hobby fleet remove`.
  if (self.removed) {
    if (record === null) {
      throw new HobbyError('conflict', `this box was removed from the fleet ${join.fleet.name}, and the authority no longer lists it`, 'run `hobby fleet leave --force` to make it a single box again. Its projects keep running')
    }
    result.notes.push(...(await localCleanup(ctx, system)))
    return result
  }
  if (self.stamp !== 'ok') {
    throw new HobbyError(
      'conflict',
      "this box's data folder does not belong to the fleet node it is set up as, so I will not delete that node's records from the index",
      `run \`hobby fleet leave --force\` here, then \`hobby fleet remove ${self.label}\` on the authority`
    )
  }
  const dropIdentity = input.dropIdentity === true || record?.dropIdentity === true
  if (self.document.identity !== null && self.document.identity.node === self.nodeId && !dropIdentity) {
    throw new HobbyError(
      'conflict',
      "this box is the fleet's identity node: every person's sign-in is checked by it",
      'run `hobby fleet leave --drop-identity` to leave anyway, which ends sign-in for the fleet until another box with an Organization joins'
    )
  }

  const askAuthority = (method: 'GET' | 'POST', path: string, body?: unknown): Promise<FleetHttpResponse> => {
    const client = certPaths(layout, 'node-client')
    return system.fleetHttp({
      host: join.fleet.authorityMeshIp,
      port: join.fleet.authorityPort,
      method,
      path,
      caPem: self.fleetCa,
      expect: 'authority',
      client: { certPem: readFileSync(client.cert, 'utf8'), keyPem: readFileSync(client.key, 'utf8') },
      ...(body === undefined ? {} : { body }),
      timeoutMs: method === 'GET' ? 15_000 : 300_000,
    })
  }
  const unreachable = (what: string, err: unknown): HobbyError =>
    new HobbyError(
      'runtime_unavailable',
      `I could not reach ${what}, so this box has not left: ${reason(err)}`,
      'run `hobby fleet leave` again once it answers. For a box that will never reach its fleet again, `hobby fleet leave --force` leaves on this box alone'
    )

  if (record === null) {
    // "With the index and the authority reachable": both asked before
    // anything is changed, so a leave that cannot finish does not begin.
    try {
      await withIndex(ctx, self, (admin) => readIndex(ctx, self, admin))
    } catch (err) {
      throw unreachable("the fleet's index", err)
    }
    let verdict: FleetHttpResponse
    try {
      const health = await askAuthority('GET', '/v1/fleet/health')
      if (health.status !== 200) throw new Error(errorMessage(health))
      // And whether it will take this leave, from its own document, which
      // may be newer than the one here: step 2 cannot be taken back, so a
      // leave the authority would refuse does not begin. An authority
      // older than the question answers 404 and is asked at step 3.
      verdict = await askAuthority('POST', '/v1/fleet/leave/check', { dropIdentity })
    } catch (err) {
      throw unreachable('the authority', err)
    }
    if (verdict.status !== 200 && verdict.status !== 404) {
      const hint = (verdict.body as { error?: { hint?: unknown } } | null)?.error?.hint
      throw new HobbyError(
        verdict.status >= 500 ? 'runtime_unavailable' : 'conflict',
        `the authority will not take this box out: ${errorMessage(verdict)}`,
        `${typeof hint === 'string' ? `${hint}. ` : ''}nothing on this box or in the index was changed`
      )
    }
    // Step 1.
    record = { version: 1, startedAt: new Date().toISOString(), nodeId: self.nodeId, label: self.label, dropIdentity, done: [], released: [] }
    saveLeaveRecord(layout, record)
  }
  const current = record
  // The index loop sees leave.json at its next look; this makes it now, and
  // waits for a pass in flight.
  await ctx.fleetIndex?.refresh()

  // Step 2.
  if (!current.done.includes('release')) {
    try {
      current.released = [...new Set([...current.released, ...(await releaseOwnKeys(ctx, self))])].sort()
    } catch (err) {
      throw new HobbyError('runtime_unavailable', `I could not take this box's projects out of the fleet's index: ${reason(err)}`, 'nothing else was changed. Run `hobby fleet leave` again once `hobby fleet status` can reach etcd')
    }
    current.done = [...current.done, 'release']
    saveLeaveRecord(layout, current)
  }
  result.released = current.released

  // Step 3.
  if (!current.done.includes('removed')) {
    let response: FleetHttpResponse
    try {
      response = await askAuthority('POST', '/v1/fleet/leave', { dropIdentity })
    } catch (err) {
      throw new HobbyError(
        'runtime_unavailable',
        `this box's projects are out of the fleet's index, and I could not ask the authority to take the box out: ${reason(err)}`,
        'run `hobby fleet leave` again once the authority answers. If it has taken this box out already, `hobby fleet leave --force` finishes here'
      )
    }
    if (response.status === 200) {
      const answer = response.body as Partial<LeaveAnswer> | null
      if (typeof answer?.document !== 'string') throw new HobbyError('runtime_unavailable', "the authority's answer carried no fleet document", 'run `hobby fleet leave` again')
      await keepFleetDocument(layout.document, answer.document, { fleetCa: self.fleetCa, fleetId: self.fleetId })
      const held = await readLocalFleetDocument(layout.document, { fleetCa: self.fleetCa, fleetId: self.fleetId })
      if (held === null || held.document.members.some((m) => m.id === self.nodeId)) {
        throw new HobbyError('runtime_unavailable', 'the authority answered, and the fleet document it sent still lists this box', 'run `hobby fleet leave` again')
      }
      result.replacedBy = typeof answer.replacedBy === 'string' ? answer.replacedBy : null
      result.alsoDemoted = Array.isArray(answer.alsoDemoted) ? answer.alsoDemoted.filter((x): x is string => typeof x === 'string') : []
      if (Array.isArray(answer.notes)) result.notes.push(...answer.notes.filter((x): x is string => typeof x === 'string'))
    } else if (response.status === 403 && certificateRefusal(response) !== null) {
      // The authority itself, checked against the pinned CA, no longer knows
      // this box's certificate: an earlier run got this far and lost the
      // answer. Read from the field its listener sets for exactly that
      // (listener.ts identifyCaller), not from the words of a message.
      result.notes.push('the authority had taken this box out already')
    } else {
      throw new HobbyError(
        response.status >= 500 ? 'runtime_unavailable' : 'conflict',
        `the authority did not take this box out: ${errorMessage(response)}`,
        'this box is still a member, with no projects in the index. Run `hobby fleet leave` again once the cause is fixed'
      )
    }
    current.done = [...current.done, 'removed']
    saveLeaveRecord(layout, current)
  }

  // Step 4.
  result.notes.push(...(await localCleanup(ctx, system)))
  return result
}

// Step 2: everything this node has in the index, as this node. Returns the
// project names released.
async function releaseOwnKeys(ctx: DaemonContext, self: FleetSelf): Promise<string[]> {
  return withIndex(ctx, self, async (admin) => {
    const names = new Set<string>()
    for (let attempt = 0; attempt < 5; attempt++) {
      const keys = keysOf((await admin.readPrefix(INDEX_PREFIX)).entries, self.nodeId)
      const doomed = [...keys.records, ...keys.names, ...keys.other, ...(keys.live === null ? [] : [keys.live])]
      if (doomed.length === 0) return [...names]
      for (const name of keys.names) names.add(name.key.slice(`${INDEX_PREFIX}names/`.length))
      await deleteEntries(admin, doomed)
    }
    throw new HobbyError('conflict', "this box's index entries kept changing")
  })
}

// `--force`: step 4 alone.
async function forceLeave(ctx: DaemonContext, system: FleetSystem): Promise<FleetLeaveResult> {
  const paths = ctx.paths
  const layout = fleetLayout(paths.fleetDir)
  if (!existsSync(paths.fleetDir)) throw new HobbyError('conflict', 'this box is not in a fleet, so there is nothing to leave')
  // Read as far as the files allow: a damaged one must not keep a box in.
  let join: JoinRecord | null = null
  let leave: LeaveRecord | null = null
  let listed: boolean | null = null
  try {
    join = readJoinRecord(layout)
    leave = readLeaveRecord(layout)
    if (join !== null && join.fleetId !== undefined && join.nodeId !== undefined && existsSync(layout.nodeFleetCa)) {
      const held = await readLocalFleetDocument(layout.document, { fleetCa: readFileSync(layout.nodeFleetCa, 'utf8'), fleetId: join.fleetId })
      if (held !== null) listed = held.document.members.some((m) => m.id === join?.nodeId)
    }
  } catch {
    // Unknown, so the operator is told to check.
  }
  const joined = join !== null && isJoined(join)
  const authorityKnows = leave?.done.includes('removed') === true || listed === false
  const label = join?.label ?? null
  const result: FleetLeaveResult = {
    left: true,
    forced: true,
    node: join?.nodeId !== undefined && label !== null ? { id: join.nodeId, label } : null,
    fleet: join?.fleet.name ?? null,
    released: leave?.released ?? [],
    authorityKnows,
    // A box whose join never finished is swept off the mesh by the authority
    // within a minute; a member it still lists is not.
    removeCommand: joined && !authorityKnows && label !== null ? `hobby fleet remove ${label}` : null,
    replacedBy: null,
    alsoDemoted: [],
    notes: [],
    projects: ctx.store.listProjects().length,
  }
  result.notes.push(...(await localCleanup(ctx, system)))
  return result
}

// Step 4. Each part is safe to run again, and fleet/ goes last, since it
// holds the record of how far the leave got. What could not be done is said
// and does not stop the rest: a box that is leaving must end up out.
async function localCleanup(ctx: DaemonContext, system: FleetSystem): Promise<string[]> {
  const notes: string[] = []
  const paths = ctx.paths
  const layout = fleetLayout(paths.fleetDir)
  // Off the mesh first: after a leave the authority deletes this node from
  // Headscale a while after it answers, and a logout that gets there before
  // that is a clean one. Only out of the fleet's own login: a box cut off
  // by `hobby fleet remove` may have been logged in to the operator's own
  // tailnet since, to reach it, and that login is not this command's.
  let join: JoinRecord | null = null
  try {
    join = readJoinRecord(layout)
  } catch {
    // Damaged: the login cannot be shown to be the fleet's, so it is left.
  }
  const login = await tailnetLogin(system, join)
  if (login === 'fleet') {
    try {
      await system.tailscale.logout()
    } catch (err) {
      // The authority deleted this node from Headscale first, and tailscaled
      // cannot log out of a server that no longer knows it. It is off the
      // mesh all the same, and a later `hobby fleet join` is told that the
      // login it finds is this one (join.ts noteStuckTailnet).
      const stuck = await noteStuckTailnet(system, paths)
      notes.push(`tailscale logout said: ${reason(err)}.${stuck ? ' This box is off the mesh all the same, and `hobby fleet join` will take over that login' : ''}`)
    }
  } else if (login === 'other') {
    notes.push("tailscaled is logged in to a tailnet that is not this fleet's, so I left it as it is. If that is wrong, `tailscale logout` takes this box off it")
  } else if (login === 'unknown') {
    notes.push("tailscaled did not answer, so I could not tell whether it is still on the fleet's mesh. `tailscale status` says, and `tailscale logout` takes it off")
  }
  await ctx.fleetListener?.stop().catch((err: unknown) => notes.push(`this box's fleet listener was not stopped: ${reason(err)}`))
  // A voter's etcd, and its data. Stopping an etcd that never ran is fine.
  if (await system.services.installed('etcd').catch(() => false)) {
    await system.services.stop('etcd').catch((err: unknown) => notes.push(`etcd was not stopped: ${reason(err)}. Stop it by hand: its data here is deleted`))
  }
  rmSync(layout.etcdDir, { recursive: true, force: true })
  ctx.store.clearFleetStamp()
  ctx.store.pruneFleetOwners([])
  rmSync(paths.fleetDir, { recursive: true, force: true })
  // The index loop finds no fleet now, and drops what it held.
  await ctx.fleetIndex?.refresh()
  return notes
}

// Why this box, set up as a member, is no member any more, or null: what
// `hobby fleet status` reports as "removed from fleet" (F6). Two signs, in
// order of how sure they are: the newest fleet document this box holds does
// not list it, or the fleet's mesh has logged it out, which is what the
// authority deleting it from Headscale does.
export async function removedFromFleet(system: FleetSystem, self: Pick<FleetSelf, 'removed'>): Promise<string | null> {
  if (self.removed) return 'the fleet document no longer lists this box'
  try {
    const state = (JSON.parse(await system.tailscale.status()) as { BackendState?: unknown }).BackendState
    if (state === 'NeedsLogin') return "the fleet's mesh no longer knows this box, as after `hobby fleet remove` on the authority"
  } catch {
    // tailscaled is not answering: not known either way.
  }
  return null
}
