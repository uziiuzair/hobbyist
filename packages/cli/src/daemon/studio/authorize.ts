// The decision: may this caller call a route of this class (ADR 0026).
//
// One function, one table, no exceptions written anywhere else. The gate in
// studio/routes.ts (handle) works out who is calling and which route they asked for, and
// asks here. Default deny: every cell that is not "allow" is a refusal, and
// a path that matches no route is asked about as an admin route.
//
//                 open    socket-only   admin    developer
//   not signed in  allow   401           401      401
//   box owner      allow   404           allow    allow
//   admin          allow   404           allow    allow
//   developer      allow   404           403      allow
//   member         allow   404           403      403
//   in no org      allow   404           403      403
//
// 401 means sign in. 403 means signing in again will not help. 404 means
// this listener does not have that route, for anyone: socket-only routes
// make somebody who owns the box, and the box password and legacy tokens ARE
// the box owner over the network, so "box owner only" would not keep them on
// the box. Which listener the request arrived on does. To someone who is not
// signed in a socket-only route answers 401, as every other path does, real
// or not, so it cannot be told from a route that does not exist.

import { roleOf, type Account, type Role } from '@hobby.sh/identity'
import type { DaemonContext } from '../context.js'
import type { Caller, RouteClass } from '../route-table.js'
import type { Principal } from './principal.js'

export type { Caller }
export type Decision = 'allow' | 401 | 403 | 404

export function decide(cls: RouteClass, caller: Caller): Decision {
  // The socket has no gate and never comes through this one. If it ever did,
  // that would be a wiring mistake, and a mistake must not open anything.
  if (caller.kind === 'socket') {
    return 404
  }
  if (cls === 'open') {
    return 'allow'
  }
  if (caller.kind === 'anonymous') {
    return 401
  }
  if (cls === 'socket-only') {
    return 404
  }
  if (caller.kind === 'box-owner') {
    return 'allow'
  }
  if (caller.role === 'admin') {
    return 'allow'
  }
  if (cls === 'developer' && caller.role === 'developer') {
    return 'allow'
  }
  return 403
}

// Turns "who signed in" into "what they are right now". The role is read
// from the database here, on every request, and from nowhere else: not the
// session, not a cookie. Removing a person, unmaking an admin or switching
// CLI access off therefore takes effect on that person's next request.
export async function callerFor(ctx: DaemonContext, principal: Principal | null): Promise<Caller> {
  if (principal === null) {
    return { kind: 'anonymous' }
  }
  if (principal.kind === 'box-owner') {
    return { kind: 'box-owner' }
  }
  return { kind: 'account', account: principal.account, role: await currentRole(ctx, principal.account) }
}

async function currentRole(ctx: DaemonContext, account: Account): Promise<Role | null> {
  // An admin is an admin with or without an org: the flag is set only by a
  // command on the box or by another admin. On a box with accounts and no
  // org yet (Phase B's state), admins are the only accounts there are.
  if (account.isAdmin) {
    return 'admin'
  }
  if (ctx.identity === undefined) {
    return null
  }
  return roleOf(ctx.identity, account.id)
}
