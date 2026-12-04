// The decision: may this caller call this route (ADR 0026, and the design in
// docs/superpowers/specs/2026-12-04-permissions-roles-and-scope-design.md).
//
// One function, no exceptions written anywhere else. The gate in
// studio/routes.ts (handle) works out who is calling, which route they asked
// for and which project it is about, and asks here. Default deny: everything
// that is not "allow" is a refusal, and a path that matches no route is asked
// about as needing a permission only an admin holds.
//
// By the route's access:
//
//   open         allow, for everyone.
//   socket-only  401 not signed in, 404 for everyone signed in. These routes
//                make somebody who owns the box. The box password and tokens
//                made with it ARE the box owner over the network, so "box
//                owner only" would not keep them on the box. Which listener
//                the request arrived on does.
//   signed-in    401 not signed in, allow otherwise.
//   guarded      401 not signed in. The box owner and admins hold every
//                permission. Anyone else needs the permission, and for a
//                permission about a project, that project in their list.
//
// 401 means sign in. 403 means signing in again will not help. 404, on a
// guarded route, means the project is not the caller's: the gate answers it
// exactly as it would for a project that does not exist, so a name cannot be
// probed.

import { can, getAssignment, permissionInfo, permissionsOf, roleOf, type Access, type Account, type Role } from '@hobby.sh/identity'
import type { DaemonContext } from '../context.js'
import type { Caller, RouteAccess } from '../route-table.js'
import type { Principal } from './principal.js'

export type { Caller }
export type Decision = 'allow' | 401 | 403 | 404

// What a caller holds, for the question `can` answers.
export function accessOfCaller(caller: Caller): Access {
  if (caller.kind === 'socket' || caller.kind === 'box-owner') {
    return { kind: 'everything' }
  }
  if (caller.kind === 'account') {
    return caller.access
  }
  return { kind: 'none' }
}

// `projectId` is the project the request is about, or null when it is about
// none, or about one that cannot be found.
export function decide(access: RouteAccess, caller: Caller, projectId: string | null): Decision {
  // The socket has no gate and never comes through this one. If it ever did,
  // that would be a wiring mistake, and a mistake must not open anything.
  if (caller.kind === 'socket') {
    return 404
  }
  if (access.class === 'open') {
    return 'allow'
  }
  if (caller.kind === 'anonymous') {
    return 401
  }
  if (access.class === 'socket-only') {
    return 404
  }
  if (access.class === 'signed-in') {
    return 'allow'
  }

  const held = accessOfCaller(caller)
  if (held.kind === 'everything') {
    return 'allow'
  }
  const holdsIt = permissionsOf(held).includes(access.permission)
  if (!holdsIt) {
    return 403
  }
  if (permissionInfo(access.permission).scope !== 'project' || access.acrossProjects === true) {
    return 'allow'
  }
  // They hold the permission, on some projects. Whether this is one of them.
  return can(held, access.permission, projectId) ? 'allow' : 404
}

// Turns "who signed in" into "what they are and hold right now". Read from
// the database here, on every request, and from nowhere else: not the
// session, not a cookie. Removing a person, unmaking an admin or changing
// their access therefore takes effect on that person's next request.
export async function callerFor(ctx: DaemonContext, principal: Principal | null): Promise<Caller> {
  if (principal === null) {
    return { kind: 'anonymous' }
  }
  if (principal.kind === 'box-owner') {
    return { kind: 'box-owner' }
  }
  const { role, access } = await currentAccess(ctx, principal.account)
  return { kind: 'account', account: principal.account, role, access }
}

async function currentAccess(ctx: DaemonContext, account: Account): Promise<{ role: Role | null; access: Access }> {
  // An admin is an admin with or without an org: the flag is set only by a
  // command on the box or by another admin. On a box with accounts and no
  // org yet, admins are the only accounts there are.
  if (account.isAdmin) {
    return { role: 'admin', access: { kind: 'everything' } }
  }
  if (ctx.identity === undefined) {
    return { role: null, access: { kind: 'none' } }
  }
  const role = await roleOf(ctx.identity, account.id)
  if (role === null) {
    // In no org. Whatever is stored for them stays asleep until they are.
    return { role: null, access: { kind: 'none' } }
  }
  return { role, access: { kind: 'assigned', assignment: await getAssignment(ctx.identity, account.id) } }
}
