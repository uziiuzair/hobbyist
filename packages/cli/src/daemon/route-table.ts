// The control plane's routes as plain data (ADR 0026, Phase C).
//
// Until now the routes were one chain of `if (method === ... && segments...)`
// in routes.ts. That is fine for routing and useless for asking "who may call
// this": the question had one answer (anyone signed in) so nothing needed to
// read the routes as a list. With accounts and roles it does. So each route
// is an entry here with a class, and the gate on the network listener
// (studio/authorize.ts) decides from the entry.
//
// `class` is a required field. That is the default-deny rule, made
// structural: a route cannot be written without saying who may call it, so
// there is no "forgot to classify" for a test to catch. A path that matches
// no entry is treated by the gate as admin-only and then answers 404.
//
// This file is pure: types and matching, no handlers, nothing imported from
// the daemon. The entries themselves live in routes.ts, beside the functions
// they call.

import type { IncomingMessage } from 'node:http'
import type { DaemonContext } from './context.js'
import type { Account, Role } from '@hobby.sh/identity'

// Who may call a route over the network. The unix socket is never asked: it
// is the box owner, and may call everything.
//
//   open         anyone, signed in or not. Health, and nothing else.
//   socket-only  nobody over the network, the box owner included. Whoever
//                can call these owns the box, so they take a shell on it.
//   admin        the box owner and admins.
//   developer    those, and people an admin gave CLI access to.
export type RouteClass = 'open' | 'socket-only' | 'admin' | 'developer'

// What a route's answer or effect is, for the routes where that matters most.
// Nothing reads these yet. They are here so that when CLI access narrows
// (read-only, no secrets), the gate has something to key on.
//
//   secrets    hands back credentials: connection strings, env values.
//   runs-code  runs what the caller sent: SQL as superuser, a deploy.
export type RouteSensitivity = 'secrets' | 'runs-code'

export interface RouteResult {
  status: number
  body: unknown
}

export interface RouteDef {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  // Normalized segments joined by '/', with ':name' for a parameter:
  // 'v1/projects/:name/resources'. No leading slash.
  pattern: string
  class: RouteClass
  // For the one kind of route whose class depends on how it is called
  // (eject is a developer's, eject with release=true is an admin's). When
  // this returns true the route is treated as admin for that request.
  adminWhen?: (url: URL) => boolean
  sensitive?: RouteSensitivity
  // params are the ':name' segments, already URI-decoded.
  handler: (ctx: DaemonContext, req: IncomingMessage, params: Record<string, string>, url: URL) => Promise<RouteResult> | RouteResult
}

export interface RouteMatch {
  route: RouteDef
  // Still encoded, exactly as they appeared in the path. The dispatcher
  // decodes them once, in one place, before calling the handler.
  params: Record<string, string>
}

function patternSegments(pattern: string): string[] {
  return pattern.split('/').filter((part) => part.length > 0)
}

// Method and the whole path, segment by segment. Never a prefix. `segments`
// must be the normalized ones (URL pathname, split on '/', empties dropped):
// the gate and the dispatcher both call this with segments made that one way,
// which is what keeps them from disagreeing about which route a request is.
export function matchRoute(routes: readonly RouteDef[], method: string, segments: readonly string[]): RouteMatch | null {
  for (const route of routes) {
    if (route.method !== method) {
      continue
    }
    const pattern = patternSegments(route.pattern)
    if (pattern.length !== segments.length) {
      continue
    }
    const params: Record<string, string> = {}
    let matched = true
    for (let index = 0; index < pattern.length; index++) {
      const part = pattern[index] as string
      const segment = segments[index] as string
      if (part.startsWith(':')) {
        params[part.slice(1)] = segment
      } else if (part !== segment) {
        matched = false
        break
      }
    }
    if (matched) {
      return { route, params }
    }
  }
  return null
}

// The class the gate should use for this request.
export function effectiveClass(route: RouteDef, url: URL): RouteClass {
  return route.adminWhen?.(url) === true ? 'admin' : route.class
}

// A concrete path for a pattern, for tests that walk the table.
export function samplePath(pattern: string): string[] {
  return patternSegments(pattern).map((part) => (part.startsWith(':') ? 'x' : part))
}

// Pairs of routes that one request could match. matchRoute takes the first,
// so an overlap would make the order of the table decide who may call a
// route. The table is required to have none.
export function findOverlaps(routes: readonly RouteDef[]): string[] {
  const overlaps: string[] = []
  for (let a = 0; a < routes.length; a++) {
    for (let b = a + 1; b < routes.length; b++) {
      const first = routes[a] as RouteDef
      const second = routes[b] as RouteDef
      if (first.method !== second.method) {
        continue
      }
      const one = patternSegments(first.pattern)
      const two = patternSegments(second.pattern)
      if (one.length !== two.length) {
        continue
      }
      const clash = one.every((part, index) => {
        const other = two[index] as string
        return part.startsWith(':') || other.startsWith(':') || part === other
      })
      if (clash) {
        overlaps.push(`${first.method} ${first.pattern} overlaps ${second.method} ${second.pattern}`)
      }
    }
  }
  return overlaps
}

// --- who is calling ---------------------------------------------------------

// Who a request is, as a route handler may need to know it. The gate on the
// network listener works this out and attaches it to the request before the
// control plane sees it. A request with nothing attached came in on the unix
// socket, which has no gate: reaching it means having a shell on the box.
//
//   socket     the unix socket. The box owner, on the box.
//   anonymous  the network, not signed in. Only an open route gets this far.
//   box-owner  the network, with the box password or a token made with it.
//   account    the network, a person. `role` is null for an account that is
//              in no org and is not an admin, which is allowed nothing.
export type Caller =
  | { kind: 'socket' }
  | { kind: 'anonymous' }
  | { kind: 'box-owner' }
  | { kind: 'account'; account: Account; role: Role | null }

const callers = new WeakMap<IncomingMessage, Caller>()

export function setCaller(req: IncomingMessage, caller: Caller): void {
  callers.set(req, caller)
}

export function callerOf(req: IncomingMessage): Caller {
  return callers.get(req) ?? { kind: 'socket' }
}
