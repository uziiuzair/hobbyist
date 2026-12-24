// Studio's own HTTP surface: login, logout, and a session check, plus the
// gate that gives those meaning. This deliberately does NOT re-implement or
// wrap the control-plane routes from ../routes.ts (projects, resources,
// eject and so on): those already exist, are already fully tested, and
// stay exactly as Task 4 built them. What this file adds is a second,
// narrower request handler, createStudioApp, meant to sit in front of that
// existing app on the loopback TCP listener only (the one Caddy is the sole
// caller of, see ADR 0008): it always allows login and health, and requires
// a valid session cookie for everything else before ever calling through.
// The unix socket listener (CLI and MCP) is untouched: filesystem
// permissions are its authentication, and it never sees this file at all.
// See the task report for exactly how server.ts wires this in and why the
// wiring lives in server.ts's startDaemon rather than in createApp itself
// (createApp's existing tests assert its handler has no auth gate at all,
// which must stay true for the unix socket).
//
// Router below is deliberately not a pattern-matching framework, matching
// ../routes.ts's own stated philosophy ("a manual match is more legible
// here than a regex router would be"): Studio's route set is three fixed,
// enumerable paths, so a Map keyed on "METHOD path" is the whole
// implementation.

import { HobbyError } from '@hobby.sh/core'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DaemonContext } from '../context.js'
import { timingSafeEqual } from 'node:crypto'
import { accountCookieCandidates, clearAccountCookie, getOrg, redeemLink, signInWithPassword, signOut, whoIs, type Account } from '@hobby.sh/identity'
import type { Principal } from './principal.js'
import { callerFor, decide } from './authorize.js'
import { accessOf, matchRoute, setCaller, type RouteAccess } from '../route-table.js'
import { ROUTES } from '../routes.js'
import { issueToken, readBearerToken, verifyToken } from './tokens.js'
import { DUMMY_CREDENTIAL_HASH, LoginThrottle, MIN_PASSWORD_LENGTH, ThrottledError, readOperatorCredential, verifyPassword } from './auth.js'
import { readSessionCookie, serializeClearCookie, serializeSessionCookie, SessionStore } from './session.js'
import { resolveStudioDistDir, serveStudioStatic } from './static.js'

interface RouteResult {
  status: number
  body: unknown
}

export type StudioRouteHandler = (
  ctx: DaemonContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
) => Promise<RouteResult>

export interface Router {
  add(method: string, path: string, handler: StudioRouteHandler): void
}

interface DispatchableRouter extends Router {
  // Returns true if the request matched a registered studio route and a
  // response was already sent; false means "not one of mine," so the
  // caller (createStudioApp below) can fall through to the daemon's own
  // control-plane app.
  dispatch(ctx: DaemonContext, req: IncomingMessage, res: ServerResponse): Promise<boolean>
}

const MAX_LOGIN_BODY_BYTES = 8 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      reject(err)
    }

    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_LOGIN_BODY_BYTES) {
        fail(new HobbyError('usage', 'request body too large', `limit is ${MAX_LOGIN_BODY_BYTES} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (settled) return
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

// A throttled failure carries how long to wait (auth.ts's ThrottledError),
// and HTTP has a header for exactly that, so a 429 from here always has
// Retry-After beside the same figure in the body (issue #117).
function retryAfterHeader(err: unknown): Record<string, string> {
  if (err instanceof ThrottledError) {
    return { 'retry-after': String(err.retryAfterSeconds) }
  }
  return {}
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders })
  res.end(payload)
}

function toHobbyError(err: unknown): HobbyError {
  if (err instanceof HobbyError) {
    return err
  }
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
  console.error(`studio: unexpected error: ${detail}`)
  return new HobbyError('internal', 'internal error')
}

export function createRouter(): DispatchableRouter {
  const handlers = new Map<string, StudioRouteHandler>()

  return {
    add(method, path, handler) {
      handlers.set(`${method} ${path}`, handler)
    },

    async dispatch(ctx, req, res): Promise<boolean> {
      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/', 'http://localhost')
      const handler = handlers.get(`${method} ${url.pathname}`)
      if (handler === undefined) {
        return false
      }

      try {
        const result = await handler(ctx, req, res, url)
        sendJson(res, result.status, result.body)
      } catch (err) {
        const hobbyErr = toHobbyError(err)
        sendJson(res, hobbyErr.httpStatus, hobbyErr.toWire(), retryAfterHeader(hobbyErr))
      }
      return true
    },
  }
}

// Per-DaemonContext session store and login throttle, created lazily on
// first use by whichever of mountStudioRoutes or isAuthenticated runs
// first, and shared by both from then on. A WeakMap keyed on the
// DaemonContext object itself, rather than module-level singletons, is what
// keeps every test's own freshly-built DaemonContext isolated from every
// other test's, the same way each test already gets its own fresh
// in-memory Store.
interface StudioState {
  sessions: SessionStore
  throttle: LoginThrottle
  // See FRONT_DOOR_HEADER. Null means nothing was configured, so no request
  // is treated as having come through Caddy.
  frontDoorSecret: string | null
}

const registry = new WeakMap<DaemonContext, StudioState>()

function stateFor(ctx: DaemonContext): StudioState {
  let state = registry.get(ctx)
  if (state === undefined) {
    state = { sessions: new SessionStore(), throttle: new LoginThrottle(), frontDoorSecret: null }
    registry.set(ctx, state)
  }
  return state
}

// Behind Caddy (the only intended caller of the loopback TCP listener, see
// ADR 0008), req.socket.remoteAddress is always Caddy's own loopback
// connection, which would collapse every real client into one throttle key
// and let any one attacker's failures lock the operator out. Caddy's
// reverse_proxy sets X-Forwarded-For, so that header is preferred when
// present, but it is read from the RIGHT, not the left.
//
// That detail is the whole fix, and the naive reading looks correct, so:
// X-Forwarded-For is a chain, and each proxy APPENDS the address of the
// peer it received the request from. A request arriving at Caddy with a
// client-supplied `X-Forwarded-For: 1.2.3.4` leaves Caddy as
// `1.2.3.4, <real client address>`. The first element is therefore a value
// the remote client chose; taking it (as this did) let an attacker pick a
// fresh throttle key on every single request, so the exponential backoff
// never engaged at all, remotely, for anyone. The last element is the one
// written by the hop we actually trust. With no header at all, nothing is
// in front of us and the socket's own remote address is the only honest
// answer.
export function throttleKey(forwardedFor: string | string[] | undefined, socketAddress: string | undefined): string {
  // node collapses repeated headers into one comma-joined string for most
  // headers, but the typings allow an array; joining first means one code
  // path handles both, and the last element is still the last hop.
  const chain = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor
  if (typeof chain === 'string' && chain.length > 0) {
    const hops = chain.split(',')
    const last = (hops[hops.length - 1] ?? '').trim()
    if (last.length > 0) {
      return last
    }
  }
  return socketAddress ?? 'unknown'
}

// The header the managed Caddy sets, on Studio's route only, to a secret the
// daemon generates at start (server.ts). X-Forwarded-For is only meaningful
// when a proxy we run wrote it: without Caddy in front, every hop in it is a
// value the client chose, so a client could pick a fresh throttle key per
// request. The peer address cannot tell Caddy apart from anything else,
// because Caddy uses host networking and, on Docker Desktop and OrbStack,
// every container on the machine reaches host loopback as well. A secret
// only Caddy holds can.
export const FRONT_DOOR_HEADER = 'x-hobby-front-door'

function cameThroughFrontDoor(req: IncomingMessage, secret: string | null): boolean {
  const presented = req.headers[FRONT_DOOR_HEADER]
  if (secret === null || typeof presented !== 'string') {
    return false
  }
  const a = Buffer.from(presented)
  const b = Buffer.from(secret)
  return a.length === b.length && timingSafeEqual(a, b)
}

function remoteKey(req: IncomingMessage, state: StudioState): string {
  const forwardedFor = cameThroughFrontDoor(req, state.frontDoorSecret) ? req.headers['x-forwarded-for'] : undefined
  return throttleKey(forwardedFor, req.socket.remoteAddress)
}

async function loginHandler(ctx: DaemonContext, req: IncomingMessage, res: ServerResponse): Promise<RouteResult> {
  const state = stateFor(ctx)
  const key = remoteKey(req, state)
  state.throttle.check(key)

  const body = await readJsonBody(req)
  const password = isRecord(body) ? body['password'] : undefined
  if (typeof password !== 'string' || password.length === 0) {
    throw new HobbyError('usage', 'password is required', 'POST /studio/login expects { "password": string }')
  }

  // Counted before the verify, not after it. The verify is an await, so a
  // failure recorded only once it resolves is invisible to every request
  // already in flight: twelve parallel guesses all passed check() and all
  // got a real argon2 comparison. Reserving here, with no await since the
  // check, makes the second of those twelve see the first.
  state.throttle.reserve(key)
  const stored = readOperatorCredential(ctx.paths)
  // Always run a real argon2 comparison, against the real stored hash if one
  // exists or against a fixed dummy hash if it does not, and always return
  // the exact same error, message and status either way. ADR 0008 requires
  // that a login failure never reveal whether a credential has been set at
  // all: a distinct "no credential configured, run hobby studio passwd"
  // message would do exactly that, to anyone who can reach this route,
  // which on a network-exposed box is anyone on the internet.
  const ok = await verifyPassword(password, stored ?? DUMMY_CREDENTIAL_HASH)

  if (!ok || stored === null) {
    throw new HobbyError('unauthorized', 'invalid credentials')
  }

  state.throttle.succeed(key)
  const token = state.sessions.issue(stored)
  // If this browser was signed in with an account, that ends here: in the
  // database, and in the browser. One browser holds one kind of session
  // (resolvePrincipal refuses a request with two valid ones). A request that
  // presented no account cookie gets exactly the one cookie it always has.
  const ended = await endAccountSessions(ctx, req)
  res.setHeader('set-cookie', ended ? [serializeSessionCookie(token), clearAccountCookie()] : serializeSessionCookie(token))
  return { status: 200, body: { ok: true } }
}

// POST /identity/sign-in/email: an account signing in with email and
// password (ADR 0026). It is the same door as loginHandler above, for a
// different kind of credential, and is held to the same behaviour: the same
// failure, word for word, whether the password was wrong, the account does not
// exist, or this box has no accounts at all, and a real argon2 comparison on
// every attempt so none of those is faster than another.
//
// Two keys limit it. The source address, exactly as loginHandler uses it, but
// only when the request came through the front door: without the front door
// secret every person on the box shares one address (see
// LoginThrottle.accountDelayMs), and locking that address out locks out the
// org. And the email being tried, always, which delays and never refuses.
async function accountSignInHandler(ctx: DaemonContext, req: IncomingMessage, res: ServerResponse): Promise<RouteResult> {
  const state = stateFor(ctx)
  const bySource = cameThroughFrontDoor(req, state.frontDoorSecret)
  const key = remoteKey(req, state)
  if (bySource) {
    state.throttle.check(key)
  }

  const body = await readJsonBody(req)
  const email = isRecord(body) ? body['email'] : undefined
  const password = isRecord(body) ? body['password'] : undefined
  if (typeof email !== 'string' || email.trim().length === 0 || typeof password !== 'string' || password.length === 0) {
    throw new HobbyError('usage', 'email and password are required', 'POST /identity/sign-in/email expects { "email": string, "password": string }')
  }

  // One attempt per email at a time, and for attempts with no source of
  // their own a cap and a budget (LoginThrottle.accountBegin). Refused ones
  // are answered 429 before anything is hashed.
  const done = state.throttle.accountBegin(email, !bySource)
  let setCookies: string[] | null = null
  try {
    // Counted before the verify, for the reason loginHandler gives.
    if (bySource) {
      state.throttle.reserve(key)
    }
    const delayMs = state.throttle.accountDelayMs(email)
    state.throttle.accountFail(email)
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }

    if (ctx.identity === undefined) {
      // No accounts on this box. Pay for a comparison anyway, and say the same.
      await verifyPassword(password, DUMMY_CREDENTIAL_HASH)
    } else {
      const result = await signInWithPassword(ctx.identity, email, password)
      setCookies = result.ok ? result.setCookies : null
    }
  } finally {
    done()
  }
  if (setCookies === null) {
    throw new HobbyError('unauthorized', 'invalid credentials')
  }

  if (bySource) {
    state.throttle.succeed(key)
  }
  state.throttle.accountSucceed(email)
  // And the other way round from loginHandler: a box password session this
  // browser held ends here, on the server and in the browser.
  const operatorToken = readSessionCookie(req)
  if (operatorToken !== null) {
    state.sessions.revoke(operatorToken)
  }
  res.setHeader('set-cookie', [...setCookies, serializeClearCookie()])
  return { status: 200, body: { ok: true } }
}

// Ends, in the database, every account session the request's cookies name.
// Returns whether the request presented an account cookie at all, which is
// what decides whether the answer clears one: a request that sent none gets
// the same bytes on a box with accounts as on a box without.
async function endAccountSessions(ctx: DaemonContext, req: IncomingMessage): Promise<boolean> {
  const candidates = accountCookieCandidates(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined)
  if (ctx.identity !== undefined) {
    for (const candidate of candidates) {
      await signOut(ctx.identity, candidate)
    }
  }
  return candidates.length > 0
}

// POST /identity/set-password: a person choosing a password with the
// one-time link an admin gave them (packages/identity/src/links.ts). Open to
// anyone, because the person using it has no password yet, so the link's
// token is the whole credential and guessing it is what has to be limited:
// the source address through the front door, and for everyone else the same
// small shared budget account sign-in draws on. One answer for every refusal.
//
// It does not sign anyone in. The person goes to the sign-in page next, so
// a link that leaked gives whoever used it a password and no session, and
// the real person finds out when theirs does not work.
async function setPasswordHandler(ctx: DaemonContext, req: IncomingMessage): Promise<RouteResult> {
  const state = stateFor(ctx)
  const bySource = cameThroughFrontDoor(req, state.frontDoorSecret)
  const key = remoteKey(req, state)
  if (bySource) {
    state.throttle.check(key)
  }

  const body = await readJsonBody(req)
  const token = isRecord(body) ? body['token'] : undefined
  const password = isRecord(body) ? body['password'] : undefined
  if (typeof token !== 'string' || token.length === 0 || typeof password !== 'string' || password.length === 0) {
    throw new HobbyError('usage', 'token and password are required', 'POST /identity/set-password expects { "token": string, "password": string }')
  }

  // Before anything that depends on what kind of box this is, so the same
  // request gets the same answer on a box with accounts and a box without.
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new HobbyError('usage', `a password needs at least ${MIN_PASSWORD_LENGTH} characters`, 'a few words in a row is fine, and easier to remember than symbols')
  }

  const done = state.throttle.accountBegin(`link:${token.slice(0, 64)}`, !bySource)
  try {
    // Counted against the source like a wrong password, and never cleared by
    // a good link: a person with a valid link must not be able to wipe away
    // the backoff their guesses at the box password earned.
    if (bySource) {
      state.throttle.reserve(key)
    }
    if (ctx.identity === undefined) {
      throw new HobbyError('unauthorized', 'this link is not valid. It may have been used already, replaced by a newer one, or expired')
    }
    await redeemLink(ctx.identity, token, password)
  } finally {
    done()
  }
  return { status: 200, body: { ok: true } }
}

// Everything under /identity on this listener: sign-in, and setting a
// password from a one-time link.
// The library behind it has more than fifty (packages/identity/src/
// endpoints.ts), and none of them is reachable from here: the caller answers
// 404 for anything this does not handle, the same with or without accounts on
// the box, so the path says nothing about which kind of box this is.
//
// `rest` is the normalized path after "identity" (see pathSegments), never
// the raw URL.
async function handleIdentity(ctx: DaemonContext, req: IncomingMessage, res: ServerResponse, rest: string[]): Promise<void> {
  const method = req.method ?? 'GET'
  if (method === 'POST' && rest.length === 2 && rest[0] === 'sign-in' && rest[1] === 'email') {
    try {
      const result = await accountSignInHandler(ctx, req, res)
      sendJson(res, result.status, result.body)
    } catch (err) {
      const hobbyErr = toHobbyError(err)
      sendJson(res, hobbyErr.httpStatus, hobbyErr.toWire(), retryAfterHeader(hobbyErr))
    }
    return
  }
  if (method === 'POST' && rest.length === 1 && rest[0] === 'set-password') {
    try {
      const result = await setPasswordHandler(ctx, req)
      sendJson(res, result.status, result.body)
    } catch (err) {
      const hobbyErr = toHobbyError(err)
      sendJson(res, hobbyErr.httpStatus, hobbyErr.toWire(), retryAfterHeader(hobbyErr))
    }
    return
  }
  sendJson(res, 404, { error: { code: 'not_found', message: `unknown route: ${method} /identity/${rest.join('/')}` } })
}

// A session is bound to the credential it logged in with, and dies when the
// stored credential changes. `hobby studio passwd` runs in its own process
// and only rewrites the file, so the file is the signal: reading it on every
// check is one small read, and it means a password rotation, the documented
// recovery from a leaked credential, ends every live session without the
// daemon being told anything.
function currentCredential(ctx: DaemonContext): string {
  return readOperatorCredential(ctx.paths) ?? ''
}

async function logoutHandler(ctx: DaemonContext, req: IncomingMessage, res: ServerResponse): Promise<RouteResult> {
  const state = stateFor(ctx)
  const token = readSessionCookie(req)
  if (token !== null) {
    state.sessions.revoke(token)
  }
  // An account session is ended in the database too, not only in the
  // browser. This route is open to anyone, so its answer must not depend on
  // which kind of box this is: the account cookie is cleared exactly when
  // the request sent one.
  const ended = await endAccountSessions(ctx, req)
  res.setHeader('set-cookie', ended ? [serializeClearCookie(), clearAccountCookie()] : serializeClearCookie())
  return { status: 200, body: { ok: true } }
}

// GET /studio/session. Open to everyone, because it is how the page finds
// out it is not signed in. To a stranger it says `{ authenticated: false }`
// and nothing else, on every box. To someone signed in on a box with
// accounts it also says who they are, so the page can show a name and tell
// the box owner their old credential is still live. On a box with no
// accounts the answer is exactly what it has always been.
//
// Cookies only. A bearer token is never checked here: this route is open,
// and checking one would let anyone spend the daemon's argon2 time for free.
async function sessionHandler(ctx: DaemonContext, req: IncomingMessage): Promise<RouteResult> {
  const { principal } = await resolveCookiePrincipal(ctx, req)
  if (principal === null) {
    return { status: 200, body: { authenticated: false } }
  }
  if (ctx.identity === undefined) {
    return { status: 200, body: { authenticated: true } }
  }
  // The org's name, and for a person their role, so the page can decide
  // what to show: Studio for an admin or a developer, and for a member
  // nothing of the control plane at all. The role is read now, from the
  // database, like every other use of it.
  const org = await getOrg(ctx.identity)
  const caller = await callerFor(ctx, principal)
  const who =
    caller.kind === 'account'
      ? {
          kind: 'account',
          name: caller.account.name,
          email: caller.account.email,
          isAdmin: caller.account.isAdmin,
          role: caller.role,
        }
      : { kind: 'box-owner' }
  return { status: 200, body: { authenticated: true, who, org: org === null ? null : { name: org.name } } }
}

// Registers Studio's three routes on `app`. Session cookies are set by
// writing res.setHeader directly, outside the RouteResult shape dispatch()
// renders (which only ever carries status and body): login and logout are
// the two handlers that need to attach a Set-Cookie header alongside a JSON
// body, so each sets it on `res` itself before returning.
// POST /studio/token, the CLI's half of login (ADR 0018). Same password, same
// throttle, same deliberately indistinguishable failure as the browser login
// above: this route must not become an oracle for whether a credential exists
// just because it returns a different kind of success.
//
// Deliberately not reachable with a token. A token cannot mint another token,
// so a leaked one cannot be used to quietly issue a second credential that
// survives revoking the first.
async function tokenHandler(ctx: DaemonContext, req: IncomingMessage): Promise<RouteResult> {
  const state = stateFor(ctx)
  const key = remoteKey(req, state)
  state.throttle.check(key)

  const body = await readJsonBody(req)
  const password = isRecord(body) ? body['password'] : undefined
  const name = isRecord(body) ? body['name'] : undefined
  if (typeof password !== 'string' || password.length === 0) {
    throw new HobbyError('usage', 'password is required', 'POST /studio/token expects { "password": string, "name": string }')
  }
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new HobbyError('usage', 'name is required', 'a token is named so it can be revoked by name later')
  }

  // Reserved before the verify, for the reason loginHandler gives.
  state.throttle.reserve(key)
  const stored = readOperatorCredential(ctx.paths)
  const ok = await verifyPassword(password, stored ?? DUMMY_CREDENTIAL_HASH)
  if (!ok || stored === null) {
    throw new HobbyError('unauthorized', 'invalid credentials')
  }
  state.throttle.succeed(key)

  const token = await issueToken(ctx.paths, name)
  // The only time the plaintext exists outside the caller's memory.
  return { status: 200, body: { token, name: name.trim() } }
}

export function mountStudioRoutes(app: Router, ctx: DaemonContext): void {
  // Ensures state exists for this ctx immediately, so the very first
  // request (whichever route it hits first) is never the thing that lazily
  // constructs the session store.
  stateFor(ctx)

  app.add('POST', '/studio/login', (routeCtx, req, res) => loginHandler(routeCtx, req, res))

  app.add('POST', '/studio/logout', (routeCtx, req, res) => logoutHandler(routeCtx, req, res))

  app.add('GET', '/studio/session', (routeCtx, req) => sessionHandler(routeCtx, req))

  app.add('POST', '/studio/token', (routeCtx, req) => tokenHandler(routeCtx, req))
}

// Studio's own paths an unauthenticated request may reach on this listener,
// written as the normalized segments pathKey() below produces, never as a raw
// pathname string. Login must be reachable to log in at all. Session is open
// because it is how the page finds out it is not signed in. The control
// plane (/v1/...) is not in this list: who may call each of its routes is in
// the route table (../routes.ts, ROUTES), and the gate in handle() below
// asks studio/authorize.ts.
// What a path that matches no route is asked about: a permission nobody but
// an admin and the box owner holds.
const UNKNOWN_ROUTE: RouteAccess = { class: 'guarded', permission: 'box.manage' }

const UNAUTHENTICATED_PATHS = new Set(['studio/login', 'studio/logout', 'studio/session', 'studio/token'])

// One gate for two credentials (ADR 0018). A browser presents the session
// cookie; a CLI presents an API token as a bearer header. Both end here rather
// than each getting its own check, so there is a single place that can be
// wrong and a single place to read when asking what is protected.
//
// The cookie is tried first because it is the cheap, in-memory path: a token
// costs one argon2 verify (tokens.ts's verifyToken, issue #118), and a
// browser making many requests should not pay that on every one.
//
// Bearer failures count against the same per-source throttle as a wrong
// password (issue #118): a well-formed, wrong `hob_` token used to cost the
// daemon an argon2 verify per stored token with nothing limiting the rate.
// Inside a backoff window this throws auth.ts's ThrottledError (429), which
// the gate in handle() below renders exactly as the login route would; a
// valid token clears the window the way a correct password does.
export async function isAuthenticated(ctx: DaemonContext, req: IncomingMessage): Promise<boolean> {
  return (await resolvePrincipal(ctx, req)) !== null
}

// Who this request is, or null. Three credentials, tried in this order, and
// the first that matches wins:
//
// 1. The Studio session cookie from the box password login: the box owner.
// 2. An account session cookie: that account, read from the database on
//    every request, so a removed person is refused on their next one.
// 3. A bearer token made with the box password (ADR 0018): the box owner.
//
// The two cookies have different names, so a request never has to be guessed.
// A request that carries both is refused outright. Picking one would mean
// deciding, silently, which of two identities a person meant, and the only
// safe pick (the weaker) is still a surprise. Each login clears the other's
// cookie so a browser does not get into that state by itself.
//
// Throws ThrottledError exactly where the bearer check always has.
export async function resolvePrincipal(ctx: DaemonContext, req: IncomingMessage): Promise<Principal | null> {
  const state = stateFor(ctx)
  const fromCookies = await resolveCookiePrincipal(ctx, req)
  if (fromCookies.principal !== null || fromCookies.conflict) {
    return fromCookies.principal
  }

  const bearer = readBearerToken(req.headers.authorization)
  if (bearer === null) {
    return null
  }

  const key = remoteKey(req, state)
  state.throttle.check(key)
  if (!(await verifyToken(ctx.paths, bearer))) {
    state.throttle.fail(key)
    return null
  }
  state.throttle.succeed(key)
  return { kind: 'box-owner', via: 'legacy-token' }
}

// The first two of the three: who the request's cookies say it is. No token,
// no throttle, nothing that costs a hash, so the open session route can use
// it too.
//
// `conflict` is the both-sessions case: a valid box password session and a
// valid account session on one request. Valid, not merely present. A cookie
// that is present and worthless is ignored, because refusing on presence
// alone would let anything able to drop a junk cookie into the jar lock a
// person out until they cleared their cookies by hand.
async function resolveCookiePrincipal(
  ctx: DaemonContext,
  req: IncomingMessage
): Promise<{ principal: Principal | null; conflict: boolean }> {
  const operatorCookie = readSessionCookie(req)
  const operatorValid = operatorCookie !== null && stateFor(ctx).sessions.verify(operatorCookie, currentCredential(ctx))

  let account: Account | null = null
  if (ctx.identity !== undefined) {
    const cookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined
    // Each value sent under the account cookie's name, in turn: see
    // accountCookieCandidates for why not only the first.
    for (const candidate of accountCookieCandidates(cookieHeader)) {
      account = await whoIs(ctx.identity, new Headers({ cookie: candidate }))
      if (account !== null) {
        break
      }
    }
  }

  if (operatorValid && account !== null) {
    return { principal: null, conflict: true }
  }
  if (operatorValid) {
    return { principal: { kind: 'box-owner', via: 'operator-session' }, conflict: false }
  }
  if (account !== null) {
    return { principal: { kind: 'account', account }, conflict: false }
  }
  return { principal: null, conflict: false }
}

// Reduces a request to exactly the identity ../routes.ts's `dispatch` routes
// on: URL pathname, split on '/', empty segments dropped. Returns null only
// when req.url itself cannot be parsed at all, which every caller below
// treats as "cannot be classified as anything," the same default-deny
// outcome an unmapped path already gets.
//
// This is the fix for a real bypass, so it is worth stating precisely. The
// gate used to ask `url.pathname.startsWith('/v1/')`, while dispatch routes
// on `url.pathname.split('/').filter(s => s.length > 0)`. Those two
// disagree: `GET /.//v1/projects` has a pathname of `//v1/projects`, which
// fails startsWith and so was waved through unauthenticated, and then
// dispatch dropped the empty segment and served /v1/projects anyway. That
// reached project deletion, arbitrary SQL as superuser via
// POST /v1/resources/:id/query, and the routes that hand back cleartext
// superuser passwords. Any gate that parses a path differently from the
// thing that routes it is a bypass waiting to be found, so this parses it
// once, the same way, and decides from segments rather than from a prefix.
// static.ts's own path-traversal defense is handed these same segments for
// the same reason: one normalization, trusted by every consumer, rather
// than a second copy that could drift.
//
// Two properties this must keep: it must not depend on Caddy normalizing
// the path first (the daemon's TCP listener has to be correct on its own,
// and the unix socket has no Caddy in front of it at all), and it must be
// default-deny, so a path shape nobody anticipated needs a session rather
// than skipping the check.
function pathSegments(req: IncomingMessage): string[] | null {
  let pathname: string
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  } catch {
    return null
  }
  return pathname.split('/').filter((segment) => segment.length > 0)
}

function pathKey(segments: string[] | null): string {
  return segments === null ? '' : segments.join('/')
}

function requiresAuth(key: string): boolean {
  return !UNAUTHENTICATED_PATHS.has(key)
}

export interface CreateStudioAppOptions {
  // Test seam, same shape and reasoning as DaemonContext.probeFactory
  // (packages/cli/src/daemon/context.ts): production never sets this and
  // gets the real sibling-package resolution (static.ts's
  // resolveStudioDistDir), tests point it at a small fixture directory
  // instead of requiring a real `npm run build -w @hobby.sh/studio` to have
  // run first.
  studioDistDir?: string
  // See FRONT_DOOR_HEADER. Production passes the secret it pushed to Caddy;
  // absent means no request is treated as having come through Caddy.
  frontDoorSecret?: string
}

// The handler actually bound to the loopback TCP listener (see server.ts):
// tries Studio's own three routes first, then classifies everything else by
// its normalized segments (see pathSegments above). A /v1/... or /studio/...
// path requires a valid session before ever reaching `next` (the daemon's
// existing control-plane app, unmodified). Everything else is Studio's own
// built bundle (static.ts's serveStudioStatic), served with no session at
// all: see that file's header for why that is deliberate rather than a gap.
// The unix socket listener keeps using `next` directly and never sees this
// wrapper, or the static bundle, at all, per this file's header comment.
export function createStudioApp(
  ctx: DaemonContext,
  next: (req: IncomingMessage, res: ServerResponse) => void,
  opts: CreateStudioAppOptions = {}
): (req: IncomingMessage, res: ServerResponse) => void {
  const router = createRouter()
  mountStudioRoutes(router, ctx)
  stateFor(ctx).frontDoorSecret = opts.frontDoorSecret ?? null
  const studioDistDir = opts.studioDistDir ?? resolveStudioDistDir()

  return (req, res) => {
    applySecurityHeaders(req, res)
    handle(ctx, router, req, res, next, studioDistDir).catch((err: unknown) => {
      console.error(`studio: request handling failed outside the normal error path: ${errorMessage(err)}`)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: { code: 'internal', message: 'internal error' } }))
      }
    })
  }
}

// Set on every response this listener produces, static bundle included, before
// any handler runs. There was previously no security header anywhere: a stored
// XSS anywhere in Studio's own bundle had nothing standing in its way, and
// nothing stopped another origin framing the page.
//
// The policy is tight because it can be. Studio is a self-contained bundle that
// loads no third-party script, talks only to its own origin, and embeds nothing:
// so script-src and connect-src are 'self' and there is no CDN to allow. The
// one concession is style-src 'unsafe-inline', because the bundler emits inline
// style attributes; script has no such exemption, which is the half that
// matters for XSS.
//
// frame-ancestors 'none' rather than X-Frame-Options: it is the modern
// equivalent, it is what CSP-aware browsers honour, and X-Frame-Options is sent
// alongside only for anything that does not read CSP yet.
const STUDIO_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ')

export function applySecurityHeaders(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('content-security-policy', STUDIO_CSP)
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('x-frame-options', 'DENY')
  res.setHeader('referrer-policy', 'no-referrer')
  // Nothing here needs a camera, a microphone or a location, and saying so
  // costs one header.
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()')

  // HSTS only when the request actually arrived over TLS. Sending it on plain
  // http://127.0.0.1 would be at best ignored and at worst would pin loopback
  // to https for the whole browser profile, which breaks the default local
  // setup for a user who never asked for TLS.
  const proto = req.headers['x-forwarded-proto']
  const overTls = proto === 'https' || (Array.isArray(proto) && proto[0] === 'https')
  if (overTls) {
    res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains')
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// A path belongs to the control plane (and therefore needs the session gate
// below) only if its first normalized segment is exactly "v1" or "studio".
// Everything else, including the bare root and every path an unmapped route
// used to be default-denied on, is Studio's own static bundle now, per this
// file's header on why that is safe: the bundle carries no secret, and
// nothing this branch reaches ever touches ctx.store or ctx.runtime.
function isControlPlanePath(segments: string[] | null): boolean {
  if (segments === null || segments.length === 0) {
    return false
  }
  return segments[0] === 'v1' || segments[0] === 'studio'
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

// The cookie is SameSite=Strict, and that is not enough on its own. SameSite
// is about the site, not the origin: every other port on the same host, and
// every sibling subdomain of the same registrable domain, is same-site, so a
// page served by any of them (including an app this box itself serves behind
// Caddy) gets the cookie attached. With a text/plain body, which a no-cors
// fetch may send with no preflight, that reached project creation and
// POST /v1/resources/:id/query, which is SQL as superuser.
//
// So every state-changing request on this listener must show it came from
// Studio's own origin, by whichever of these the client sends:
//
// - Sec-Fetch-Site, which every current browser sends and a page cannot
//   forge. Only same-origin passes; `none` is a navigation the user typed,
//   which is never a POST in practice but is not cross-site either.
// - Origin, which must name the same host the request was addressed to. Caddy
//   keeps the Host header, so this holds behind it too.
//
// And a body must be application/json, the one type a cross-origin page
// cannot send without a CORS preflight, which this listener never answers.
//
// The CLI sends neither header and always sends JSON, so it is unaffected.
// Login is covered too: a forced login is an attack of its own.
function refuseCrossOrigin(req: IncomingMessage, res: ServerResponse): boolean {
  if (SAFE_METHODS.has(req.method ?? 'GET')) {
    return false
  }

  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    sendJson(res, 403, { error: { code: 'forbidden', message: 'cross-origin request refused' } })
    return true
  }

  const origin = req.headers.origin
  if (typeof origin === 'string' && !sameHost(origin, req.headers.host)) {
    sendJson(res, 403, { error: { code: 'forbidden', message: 'cross-origin request refused' } })
    return true
  }

  if (hasBody(req) && !isJson(req.headers['content-type'])) {
    sendJson(res, 415, {
      error: { code: 'usage', message: 'unsupported content type', hint: 'send the body as application/json' },
    })
    return true
  }

  return false
}

// The names this listener answers to. A DNS rebinding page points its own
// hostname at 127.0.0.1, so its requests arrive here same-origin as far as the
// browser and refuseCrossOrigin below can tell (Origin and Host agree, both
// are the attacker's name), and reached the login route to guess the operator
// password. The one thing such a page cannot do is send a Host it does not
// own: so anything but a name this box is actually reached by is refused,
// before any route runs and before a throttle slot is spent.
//
// Loopback, the published Studio host, this machine's tailnet name (how
// `tailscale serve` reaches it), and whatever the operator added with
// HOBBY_STUDIO_HOSTS for a reverse proxy of their own. A request that came
// through the managed Caddy needs no check: Caddy only routes the Studio host
// here.
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

function hostnameOf(host: string | undefined): string | null {
  if (host === undefined || host.length === 0) {
    return null
  }
  try {
    return new URL(`http://${host}`).hostname.toLowerCase()
  } catch {
    return null
  }
}

async function refuseUnknownHost(ctx: DaemonContext, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (cameThroughFrontDoor(req, stateFor(ctx).frontDoorSecret)) {
    return false
  }
  const hostname = hostnameOf(req.headers.host)
  if (hostname !== null) {
    if (LOOPBACK_HOSTNAMES.has(hostname)) return false
    if (ctx.config.caddyStudioHost !== null && hostname === ctx.config.caddyStudioHost.toLowerCase()) return false
    if (ctx.config.studioHosts?.includes(hostname) === true) return false
    const tailnet = await ctx.detectTailnet?.().catch(() => null)
    if (typeof tailnet === 'string' && hostname === tailnet.toLowerCase()) return false
  }
  sendJson(res, 421, {
    error: {
      code: 'forbidden',
      message: 'studio is not served under this hostname',
      hint: 'reach it by the address `hobby studio` prints, or add this hostname to HOBBY_STUDIO_HOSTS on the box',
    },
  })
  return true
}

function sameHost(origin: string, host: string | undefined): boolean {
  if (host === undefined) {
    return false
  }
  try {
    // `null` (a sandboxed frame, a file: page) does not parse as a URL and
    // is refused like any other foreign origin.
    return new URL(origin).host === host.toLowerCase()
  } catch {
    return false
  }
}

function hasBody(req: IncomingMessage): boolean {
  const length = req.headers['content-length']
  return req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0')
}

function isJson(contentType: string | undefined): boolean {
  return contentType !== undefined && contentType.split(';')[0]?.trim().toLowerCase() === 'application/json'
}

async function handle(
  ctx: DaemonContext,
  router: DispatchableRouter,
  req: IncomingMessage,
  res: ServerResponse,
  next: (req: IncomingMessage, res: ServerResponse) => void,
  studioDistDir: string
): Promise<void> {
  // Before anything else: whatever this request turns out to be, it came in
  // on the network. A request the control plane sees with no caller attached
  // is taken for the unix socket, which may do everything, so nothing on this
  // listener is ever handed on without one. The gate below replaces this with
  // who the caller really is, once it knows.
  setCaller(req, { kind: 'anonymous' })

  if (await refuseUnknownHost(ctx, req, res)) {
    return
  }
  if (refuseCrossOrigin(req, res)) {
    return
  }

  const segments = pathSegments(req)

  // Before the router and before the static bundle, and decided on the
  // normalized segments: a path that normalizes to /identity/... is identity's
  // and nothing else's, however it was written.
  if (segments !== null && segments[0] === 'identity') {
    await handleIdentity(ctx, req, res, segments.slice(1))
    return
  }

  const handled = await router.dispatch(ctx, req, res)
  if (handled) {
    return
  }

  if (!isControlPlanePath(segments)) {
    // segments is never null here (isControlPlanePath already returned
    // false for null), and static serving only understands GET; anything
    // else falls through exactly like an unmapped control-plane path always
    // has, gated and then 400'd by `next` as an unknown route.
    if (segments !== null && serveStudioStatic(req, res, segments, studioDistDir)) {
      return
    }
  }

  // Studio's own paths that reach here (a raw path the router above did not
  // match, but which normalizes to one of its routes) and anything that is
  // not the control plane: unchanged from before roles existed. The control
  // plane answers them with its own 404.
  if (segments === null || segments[0] !== 'v1') {
    if (!requiresAuth(pathKey(segments))) {
      setCaller(req, { kind: 'anonymous' })
      next(req, res)
      return
    }
    let signedIn: boolean
    try {
      signedIn = (await resolvePrincipal(ctx, req)) !== null
    } catch (err) {
      const hobbyErr = toHobbyError(err)
      sendJson(res, hobbyErr.httpStatus, hobbyErr.toWire(), retryAfterHeader(hobbyErr))
      return
    }
    if (!signedIn) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'authentication required' } })
      return
    }
    setCaller(req, { kind: 'anonymous' })
    next(req, res)
    return
  }

  // The control plane. Which route is this, by the same normalized segments
  // the dispatcher will match on, and so the same answer. A path that matches
  // nothing is treated as needing a permission only an admin holds: it will
  // be a 404 for whoever is allowed that far, and says nothing to anyone
  // else.
  const url = new URL(req.url ?? '/', 'http://localhost')
  const found = matchRoute(ROUTES, req.method ?? 'GET', segments)
  const access: RouteAccess = found === null ? UNKNOWN_ROUTE : accessOf(found.route, url)
  // The same words, and the same hint, the control plane gives for a route
  // it does not have, so a socket-only route looks like no route at all.
  const notFound = (): void => {
    sendJson(res, 404, {
      error: {
        code: 'not_found',
        message: `unknown route: ${req.method ?? 'GET'} /${segments.join('/')}`,
        hint: 'see docs/api/openapi.yaml for the route list',
      },
    })
  }

  if (access.class === 'open') {
    next(req, res)
    return
  }

  let principal: Principal | null
  try {
    principal = await resolvePrincipal(ctx, req)
  } catch (err) {
    // Only ever a ThrottledError in practice (resolvePrincipal throws
    // nothing else), rendered through the same path a throttled login
    // takes so the two are indistinguishable: 429, Retry-After, and the
    // wait in the message.
    const hobbyErr = toHobbyError(err)
    sendJson(res, hobbyErr.httpStatus, hobbyErr.toWire(), retryAfterHeader(hobbyErr))
    return
  }
  const caller = await callerFor(ctx, principal)

  // The project this request is about, when its permission is about one.
  // Looked up only for a signed-in caller, so a stranger cannot make the
  // daemon read anything.
  let projectId: string | null = null
  let missing: HobbyError | null = null
  if (found !== null && access.class === 'guarded' && access.project !== undefined && caller.kind !== 'anonymous') {
    try {
      const params: Record<string, string> = {}
      for (const [key, value] of Object.entries(found.params)) {
        params[key] = decodeURIComponent(value)
      }
      const looked = await access.project(ctx, params)
      projectId = looked.id
      missing = looked.missing
    } catch {
      // A parameter that cannot be decoded names nothing.
      projectId = null
    }
  }

  const decision = decide(access, caller, projectId)
  if (decision === 401) {
    sendJson(res, 401, { error: { code: 'unauthorized', message: 'authentication required' } })
    return
  }
  if (decision === 403) {
    sendJson(res, 403, {
      error: {
        code: 'forbidden',
        message: 'you are signed in, but not allowed to do that',
        hint: 'an admin of this box decides who may do what',
      },
    })
    return
  }
  if (decision === 404) {
    // On a guarded route: a project that is not the caller's. Answered as
    // the route's own handler answers for one that does not exist.
    if (access.class === 'guarded' && missing !== null) {
      sendJson(res, missing.httpStatus, missing.toWire())
      return
    }
    notFound()
    return
  }

  setCaller(req, caller)
  next(req, res)
}
