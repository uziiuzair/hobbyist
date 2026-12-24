// The wake router itself. This file is the only one in the package that
// touches a net.Socket; startup.ts and activity.ts are pure and this file
// is what wires them to a real TCP connection.
//
// The proxy asks, the engine acts (docs/proxy/CLAUDE.md): this file never
// imports Docker, never touches a store, never starts a container. Every
// piece of world it needs, resolving a routing key to an address and
// waking a sleeping resource, arrives through the injected ProxyDeps. The
// daemon (Task 7) supplies the real implementation; tests supply a fake
// one.

import net from 'node:net'
import { HobbyError, parseRoutingKey } from '@hobby.sh/core'
import type { ActivityTracker, ConnectionHandle } from './activity.js'
import { isLoopbackAddress, startTlsTerminator, type ProxyTlsFiles, type TlsTerminator } from './tls.js'
import {
  clientAllowed,
  defaultSameBox,
  refusalMessage,
  UNKNOWN_CLIENT,
  type AccessRefusal,
  type AllowlistLookup,
  type ClientAddress,
} from './access.js'
import { CancelRegistry, type CancelRoute } from './cancel.js'
import { createServerlessFront, type ClientSocket, type ServerlessFront } from './serverless.js'
import {
  buildCancelRequest,
  buildStartupPacket,
  CANNOT_CONNECT_NOW,
  classifyBackendAnswer,
  errorResponse,
  parseStartup,
  scanBackendStartup,
  type StartupMessage,
} from './startup.js'

export interface ProxyTarget {
  resourceId: string
  // What error messages call this resource (issue #58): `project/name`, the
  // same spelling the refusal path and `hobby ls` use. Optional so a
  // resolver that only knows the id still works; messages fall back to it.
  label?: string
  host: string
  port: number
  state: string
  // The database this resolved resource's primary connection should use.
  // Required so the proxy can fill in `database` for a routing key with no
  // dot (`blog`, not `blog.analytics`): the client never named a specific
  // database in that case, and only `resolve` (backed by the resource's
  // stored config, see packages/pg's PostgresConfig.database) knows what
  // the project's actual default database is called.
  //
  // databaseSegmentIsResource: true when the routing key's dotted segment
  // named this RESOURCE (`blog.analytics` reaching the postgres called
  // analytics), so the segment has been consumed by routing and `database`
  // above is what goes on the wire, not the segment. Absent or false, the
  // segment is a database inside this resource and is substituted as before.
  databaseSegmentIsResource?: boolean
  database: string
}

export interface ProxyDeps {
  // The routing key the client sent, already split (core's parseRoutingKey):
  // the project, and the segment after the first dot or null when there was
  // none. The daemon decides what that segment means. A resource name in
  // the project routes to that resource (issue #66); anything else is a
  // database inside the project's default resource, substituted on the wire
  // as before. The target says which happened, see
  // ProxyTarget.databaseSegmentIsResource.
  resolve(project: string, database: string | null): Promise<ProxyTarget | null>
  // Safe to call concurrently: ten simultaneous connections to a sleeping
  // resource each call wake and each await it. This file does not
  // deduplicate those calls, does not track "a wake is already in flight,"
  // and does not coalesce them into one. Making concurrent wakes for the
  // same resourceId idempotent (so the tenth caller does not issue a
  // tenth container start) is the daemon's responsibility, not the
  // proxy's. See the task report for why that split is deliberate.
  wake(resourceId: string): Promise<void>
  // True when a wake of this resource failed recently and the daemon will
  // not try again until its backoff runs out or an explicit start clears it
  // (issue #10; buildWake in packages/cli/src/daemon/context.ts owns the
  // schedule, and answers false again once the retry time passes, which is
  // what lets the next connection make the retry). Asked before calling
  // wake so a refused client gets its ErrorResponse at once, with no wake
  // and no dial. Optional: absent means nothing is ever refused here, and
  // wake itself stays the authority.
  isWakeRefused?(resourceId: string): boolean
  // The project's IP allowlist (access.ts): null for no restriction, a list
  // of canonical entries otherwise. Asked with the routing key's project
  // before anything is resolved, woken, dialed or counted, so a refused
  // address never wakes a sleeping database and is never activity. Optional:
  // absent means every project is open, as before allowlists existed.
  allowlist?: AllowlistLookup
  // Told about every allowlist refusal; the daemon rate-limits and logs it
  // (RefusalLimiter in access.ts). Must not throw.
  onAccessRefused?(refusal: AccessRefusal): void
  // Only open and close are used here. In the daemon this is its own
  // ActivityTracker; in the separate proxy process (packages/cli/src/proxyd)
  // it is a tracker that also reports each open and close to the daemon.
  activity: ProxyActivity
}

// The part of ActivityTracker the proxy itself calls.
export type ProxyActivity = Pick<ActivityTracker, 'open' | 'close'>

const PROTOCOL_VIOLATION = '08P01'
// What Postgres itself answers when pg_hba.conf rejects a connection, which
// is exactly what a plaintext connection from another machine is here once
// TLS is configured.
const INVALID_AUTHORIZATION = '28000'
const UNKNOWN_DATABASE = '3D000'

// A client that never sends a complete startup packet (connects and goes
// silent, or trickles a partial length prefix) must not hold this
// connection's socket, promise and listeners open forever: that is a
// one-line denial of service against the front door to every database on
// the box, and it is also why server.close() (which waits for open
// connections to end) would hang on daemon shutdown. This deadline only
// ever fires against a stalled or malicious client; a normal connect
// completes in well under it, so it adds no delay to the happy path the
// cold-start budget cares about.
const STARTUP_TIMEOUT_MS = 5000

// After sendErrorAndClose's socket.end(), a well-behaved peer closes
// promptly. An unresponsive or malicious one might never acknowledge the
// FIN, which would otherwise leave the socket half-open indefinitely and,
// same as the startup deadline above, keep server.close() from resolving.
// This is the hard-kill fallback: if the socket has not fully closed on
// its own within this grace window, force it.
const FORCE_CLOSE_GRACE_MS = 1000

// A single dial attempt's timeout, and the bounded retry around it. The
// retry exists for one specific race: deps.wake resolving a moment before
// Postgres is actually accepting connections, which would otherwise hand
// the client a hard ECONNREFUSED, exactly the experience wake-on-connect
// exists to eliminate. Attempts only continue on failure, never on the
// happy path, so a normal, already-listening upstream is dialed once with
// no added delay. Worst case total (3 attempts of 500ms plus 2 gaps of
// 100ms) is 1700ms, comfortably inside the 3 second hard cold-start
// ceiling even stacked on top of whatever the wake itself already took.
const DIAL_ATTEMPT_TIMEOUT_MS = 500
const DIAL_RETRY_INTERVAL_MS = 100
const DIAL_MAX_ATTEMPTS = 3

// The pause between a backend refusing a session with 57P03 ("the database
// system is starting up") and the next attempt at one. See holdUntilServing
// for the whole mechanism. Only ever slept after a refusal, never on the
// happy path, so a backend that is serving answers the first attempt and
// pays nothing for this. 100ms matches DIAL_RETRY_INTERVAL_MS: fine enough
// that a crash recovery finishing mid-wait costs the client at most a tenth
// of a second of the 1 second cold-start target, coarse enough that a client
// held for the whole budget costs Postgres ten short-lived refused backends
// a second rather than a busy loop.
const READY_RETRY_INTERVAL_MS = 100

// The least time a freshly dialed backend is given to say anything at all,
// however little of the connection's budget is left. The budget exists to
// bound how long a client is held through refusals; it must not turn a wake
// that succeeded late in its window into a failure because a healthy backend
// took two milliseconds to send AuthenticationRequest after the deadline
// passed. Same figure as a single dial attempt's timeout.
const FIRST_ANSWER_FLOOR_MS = DIAL_ATTEMPT_TIMEOUT_MS

// libpq's real default order can be two encryption negotiation round trips
// before the actual startup packet: GSSENCRequest first (when gssencmode
// defaults to "prefer" and Kerberos credentials are cached), then
// SSLRequest (sslmode defaults to "prefer" too), each answered with a
// single 'N' before the client retries. Bounded so a client that just
// keeps sending negotiation requests cannot hold this loop open forever.
const MAX_ENCRYPTION_NEGOTIATIONS = 2

function errorMessage(err: unknown): string {
  if (err instanceof HobbyError) {
    return err.hint ? `${err.message} (${err.hint})` : err.message
  }
  return err instanceof Error ? err.message : String(err)
}

// Writes a real ErrorResponse and ends the socket. socket.end(buffer)
// flushes the buffer before sending FIN, so the client's read of the error
// is not racing the close: never a dropped socket, always a readable one.
// The follow-up timer is the hard-kill fallback described above FORCE_CLOSE_GRACE_MS:
// it guarantees this socket cannot linger past a bounded grace window
// regardless of whether the peer cooperates.
function sendErrorAndClose(socket: ClientSocket, severity: string, code: string, message: string): void {
  if (socket.destroyed || !socket.writable) {
    return
  }
  socket.end(errorResponse(severity, code, message))
  const timer = setTimeout(() => {
    if (!socket.destroyed) {
      socket.destroy()
    }
  }, FORCE_CLOSE_GRACE_MS)
  socket.once('close', () => clearTimeout(timer))
}

function remainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now())
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Buffers socket bytes until parseStartup can produce one complete message,
// then resolves with that message. Any bytes read past the message
// boundary are pushed back with socket.unshift so the next reader (a
// second readMessage call after an encryption negotiation request, or the
// eventual splice) sees them. Rejects if `timeoutMs` elapses first, or if
// the socket closes or errors before a complete message arrives.
// What the first bytes of an accepted connection turned out to be, when
// readMessage is asked to sniff (serverless.ts explains why the serverless
// driver's HTTP and WebSocket traffic shares this port). Neither can be the
// start of a valid startup packet: the first byte of a startup packet is the
// high byte of its length, which is 0 for any length parseStartup accepts,
// while an HTTP method starts with an uppercase ASCII letter and a TLS
// record with 0x16.
type SniffedMessage = StartupMessage | { type: 'http' } | { type: 'tls_hello' }

const TLS_HANDSHAKE_RECORD = 0x16

function sniff(first: number): SniffedMessage | null {
  if (first >= 0x41 && first <= 0x5a) return { type: 'http' }
  if (first === TLS_HANDSHAKE_RECORD) return { type: 'tls_hello' }
  return null
}

function readMessage(socket: ClientSocket, timeoutMs: number, sniffFirst = false): Promise<SniffedMessage> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(`no complete startup packet within ${timeoutMs}ms`))
    }, timeoutMs)

    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
      socket.off('error', onError)
    }

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      const sniffed = sniffFirst && buffer.length > 0 ? sniff(buffer[0]!) : null
      if (sniffed !== null) {
        settled = true
        cleanup()
        // Paused before the bytes go back, so nothing that arrives before
        // the next reader attaches is emitted to no listener and lost.
        socket.pause()
        socket.unshift(buffer)
        resolve(sniffed)
        return
      }
      let result: ReturnType<typeof parseStartup>
      try {
        result = parseStartup(buffer)
      } catch (err) {
        settled = true
        cleanup()
        reject(err)
        return
      }
      if (result === null) {
        return
      }
      settled = true
      cleanup()
      const rest = buffer.subarray(result.consumed)
      if (rest.length > 0) {
        socket.unshift(rest)
      }
      resolve(result.message)
    }

    const onClose = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('connection closed before a complete startup packet arrived'))
    }

    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    socket.on('data', onData)
    socket.on('close', onClose)
    socket.on('error', onError)
  })
}

function connectUpstreamOnce(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port })
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(new Error(`connect to ${host}:${port} timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('error', onError)
    }
    const onConnect = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    }
    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

// Bounded retry wrapper around a single dial attempt. See
// DIAL_ATTEMPT_TIMEOUT_MS / DIAL_RETRY_INTERVAL_MS / DIAL_MAX_ATTEMPTS above
// for the budget reasoning. The retry interval is only ever awaited after a
// failed attempt, never unconditionally, so this adds no delay when the
// first attempt succeeds.
async function connectUpstream(host: string, port: number): Promise<net.Socket> {
  let lastErr: unknown
  for (let attempt = 1; attempt <= DIAL_MAX_ATTEMPTS; attempt++) {
    try {
      return await connectUpstreamOnce(host, port, DIAL_ATTEMPT_TIMEOUT_MS)
    } catch (err) {
      lastErr = err
      if (attempt < DIAL_MAX_ATTEMPTS) {
        await sleep(DIAL_RETRY_INTERVAL_MS)
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

// Races a promise against a timer. Used only around deps.wake: a wake that
// never resolves must still produce a 57P03 within wakeTimeoutMs rather
// than holding the client's socket open indefinitely. This does not cancel
// the underlying wake, a resource that eventually does come up after this
// connection gave up on it is still fine, since the daemon owns that
// lifecycle independently of any one client's patience.
function raceTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

// Attaches the activity tracker, registers the connection for cancellation,
// and pipes both directions. activity.close fires exactly once per
// connection: `closed` is the guard. Whichever of client close, upstream
// close, client error or upstream error happens first calls finish(); every
// other event after that is a no-op. Tearing down both sockets in finish()
// (rather than only the one that fired) is what stops the other side from
// being left half-open forever once its peer is gone.
//
// The two directions are not symmetric. Client to backend is a plain pipe
// and always was: nothing a client sends after the startup packet is the
// proxy's business. Backend to client is read one message at a time until
// ReadyForQuery, purely so BackendKeyData can be swapped for a key this
// proxy can route a cancel on, and then becomes a plain pipe too. The cost
// is bounded by the startup phase; query traffic is never parsed.
//
// The activity handle arrives already open rather than being opened here,
// because the connection counts as activity from the moment its first dial
// succeeds, not from the moment the backend agreed to serve it:
// holdUntilServing can keep a client waiting on a starting backend for a
// while, and that client is using this resource the whole time. `initial`
// is what the backend already sent while holdUntilServing was deciding
// whether it was serving at all, and `upstream` arrives paused so nothing it
// sent since is lost before the listeners below exist.
function spliceAndTrackActivity(
  client: ClientSocket,
  upstream: net.Socket,
  activity: ProxyActivity,
  handle: ConnectionHandle,
  cancels: CancelRegistry,
  target: ProxyTarget,
  initial: Buffer,
  project: string
): void {
  // Registered before the backend has said anything, because the address is
  // already known and the key it will send is not. scanBackendStartup fills
  // in backendKey when BackendKeyData arrives; until then lookup refuses to
  // resolve this entry.
  const route: CancelRoute = { host: target.host, port: target.port, backendKey: null, project }
  const minted = cancels.add(route)
  let closed = false

  const finish = (): void => {
    if (closed) return
    closed = true
    // Before activity.close, so that the map is bounded by live connections
    // even if something below throws.
    if (minted !== null) {
      cancels.remove(minted)
    }
    activity.close(handle)
    client.destroy()
    upstream.destroy()
  }

  client.on('close', finish)
  client.on('error', finish)
  upstream.on('close', finish)
  upstream.on('error', finish)

  client.pipe(upstream)

  // No key to hand the client means nothing to look a cancel up by, so
  // there is nothing to gain by reading the backend's startup messages.
  // This connection behaves exactly as every connection did before cancel
  // routing existed.
  if (minted === null) {
    if (initial.length > 0) {
      client.write(initial)
    }
    upstream.pipe(client)
    closeIfAlreadyGone(upstream, finish)
    return
  }

  // Annotated rather than inferred: Buffer.alloc gives Buffer<ArrayBuffer>
  // and subarray gives the wider Buffer<ArrayBufferLike>, so the inferred
  // type would reject the reassignment below.
  let pending: Buffer = Buffer.alloc(0)

  const onBackendData = (chunk: Buffer): void => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])

    const scan = scanBackendStartup(pending, minted)
    if (scan.backendKey !== null) {
      route.backendKey = scan.backendKey
    }
    if (scan.forward.length > 0) {
      // The write return value is deliberately ignored. Honouring
      // backpressure here would mean pausing the backend mid-handshake, and
      // the total volume being written is one authentication exchange and a
      // handful of ParameterStatus messages: kilobytes, once, per
      // connection. The moment that phase ends, pipe() takes over and
      // backpressure is handled properly for everything that matters.
      client.write(scan.forward)
    }
    pending = pending.subarray(scan.consumed)

    if (!scan.done) {
      return
    }

    // Startup is over. Hand the rest of this connection to pipe(), which is
    // what it was doing before and what it does for the whole session after.
    // The listener is removed and pipe attached in the same tick, so no
    // chunk can arrive in between.
    upstream.off('data', onBackendData)
    if (pending.length > 0) {
      client.write(pending)
      pending = Buffer.alloc(0)
    }
    upstream.pipe(client)
  }

  upstream.on('data', onBackendData)
  // After the listener, not before: if the bytes holdUntilServing already
  // read run all the way to ReadyForQuery, onBackendData hands over to
  // pipe() and detaches itself, and that detach has to find it attached.
  if (initial.length > 0) {
    onBackendData(initial)
  }
  upstream.resume()
  closeIfAlreadyGone(upstream, finish)
}

// The backend can fail (a reset, an error) in the gap between
// holdUntilServing letting go of the upstream socket and the listeners above
// being attached, and its 'close' event would then have fired to nobody,
// leaving both sockets and the activity handle open for good. `destroyed` is
// set synchronously by that failure, so checking it once, after the
// listeners exist, covers the gap; finish is idempotent if 'close' also
// arrives.
function closeIfAlreadyGone(upstream: net.Socket, finish: () => void): void {
  if (upstream.destroyed) {
    finish()
  }
}

type BackendAnswerWait =
  | { kind: 'answered'; bytes: Buffer }
  | { kind: 'not_ready'; message: string }
  | { kind: 'closed' }
  | { kind: 'timeout' }
  | { kind: 'client_gone' }

// Reads the backend's first answer to the startup packet, and forwards none
// of it. See classifyBackendAnswer in startup.ts for what counts as an
// answer. Resolves with the upstream socket paused on 'answered', so bytes
// that arrive between this resolving and spliceAndTrackActivity attaching its
// own listener wait in the socket's buffer rather than being emitted to no
// listener and lost.
//
// Also watches the client, because a client that gives up while its backend
// is refusing it must end the hold rather than keep dialing for nobody.
function awaitBackendAnswer(client: ClientSocket, upstream: net.Socket, timeoutMs: number): Promise<BackendAnswerWait> {
  return new Promise((resolve) => {
    let received: Buffer = Buffer.alloc(0)
    let settled = false

    const settle = (result: BackendAnswerWait): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      upstream.off('data', onData)
      upstream.off('close', onUpstreamClose)
      client.off('close', onClientClose)
      if (result.kind === 'answered') {
        upstream.pause()
      }
      resolve(result)
    }

    const onData = (chunk: Buffer): void => {
      received = received.length === 0 ? chunk : Buffer.concat([received, chunk])
      const answer = classifyBackendAnswer(received)
      if (answer.kind === 'incomplete') return
      settle(answer.kind === 'answered' ? { kind: 'answered', bytes: received } : answer)
    }
    const onUpstreamClose = (): void => settle({ kind: 'closed' })
    const onClientClose = (): void => settle({ kind: 'client_gone' })
    const timer = setTimeout(() => settle({ kind: 'timeout' }), timeoutMs)

    upstream.on('data', onData)
    upstream.on('close', onUpstreamClose)
    client.on('close', onClientClose)
    if (client.destroyed) {
      settle({ kind: 'client_gone' })
    }
  })
}

type HoldResult =
  | { kind: 'serving'; upstream: net.Socket; initial: Buffer; handle: ConnectionHandle }
  // dialFailed: the port never accepted at all, as opposed to a backend
  // that accepted and then would not serve. handleStartup treats the first
  // on a target recorded `running` as a container that is not actually
  // running (issue #54).
  | { kind: 'refused'; message: string; dialFailed?: boolean }
  | { kind: 'client_gone' }

// Dials the backend and replays the startup packet, and keeps doing that for
// as long as the backend is not serving yet and the budget allows. Issue #9.
// "Not serving yet" has two shapes on the wire, and both are retried:
//
//   - FATAL 57P03 as the first backend message: Postgres is up, reading
//     startup packets, and refusing sessions (starting up, crash recovery).
//   - The connection closing or resetting before any complete backend
//     message: the TCP dial was accepted by something that is not Postgres.
//     This is the more common of the two in a real deployment, and it was
//     measured, not assumed: against postgres:18-alpine on Docker Desktop,
//     killed with `docker kill` and restarted with `docker start` during a
//     3M-row crash recovery, 8 of 25 back-to-back connections through the
//     proxy got exactly this and none got 57P03. Docker's published port
//     (docker-proxy, the Docker Desktop forwarder, the Linux userland proxy
//     alike) accepts on the host side while nothing inside the container is
//     listening yet, then closes. It is the same lie reconcile.ts's file
//     comment describes for readiness: an accepted TCP connection says
//     nothing about Postgres.
//
// Why this is needed on top of the wake: the wake path already waits for a
// real authenticated connection before it resolves (startPostgres waits on
// pgProbe, packages/pg/src/readiness.ts), but a target whose recorded state
// is `running` skips the wake entirely, and `running` is a record, not an
// observation. A container that crashed and was restarted outside the daemon
// (the recorded state never changed), or one still finishing crash recovery,
// accepts the TCP dial and then refuses the session with FATAL 57P03. Before
// this, that FATAL went straight to the client milliseconds after connect,
// which is precisely the experience wake-on-connect exists to eliminate.
//
// Why a retry is safe: in both shapes the backend has said nothing but a
// refusal, before any authentication exchange (57P03 is Postgres's answer
// to the startup packet itself; an early close is no answer at all).
// Nothing has passed between this client and
// any backend except the startup packet, which this proxy holds a copy of
// (the rebuilt `packet`), and nothing the backend said has been forwarded,
// because awaitBackendAnswer forwards nothing. So the refused connection is
// discarded and a fresh one is dialed with the identical packet, and the
// client, still waiting for its first reply, cannot tell the difference
// between that and a backend that was slow to answer. The moment the answer
// is anything else (an authentication request, a different error), it is
// the backend's real answer and the client gets it untouched. The line is
// the first complete backend message: once one has arrived the connection is
// spliced, and a close after that is the session's business, never retried.
// A refused dial never reaches this loop's retry at all; connectUpstream's
// own bounded retry handles it.
//
// Bounded by `deadline`, the same wakeTimeoutMs budget a sleeping target's
// wake gets, and ending in a real ErrorResponse naming what the backend last
// said, never a dropped socket. A healthy backend is dialed once and its
// first answer spliced the moment it arrives: there is no probe connection
// and no sleep on that path, only the wait for a reply the client was
// waiting for anyway.
//
// Activity is opened on the first successful dial, the moment it always was,
// and held across every retry after it: a client waiting on this resource is
// using it, and a hibernator tick that saw zero connections could otherwise
// stop the very backend being waited on. It is handed to the splice on
// 'serving' and closed here on every other way out, exactly once.
function targetLabel(target: ProxyTarget): string {
  return target.label ?? target.resourceId
}

async function holdUntilServing(
  client: ClientSocket,
  target: ProxyTarget,
  packet: Buffer,
  deadline: number,
  budgetMs: number,
  activity: ProxyActivity
): Promise<HoldResult> {
  let handle: ConnectionHandle | null = null
  const release = <T extends HoldResult>(result: T): T => {
    if (handle !== null) {
      activity.close(handle)
      handle = null
    }
    return result
  }
  let lastRefusal: string | null = null
  for (;;) {
    let upstream: net.Socket
    try {
      upstream = await connectUpstream(target.host, target.port)
    } catch (err) {
      return release({
        kind: 'refused',
        message: `could not connect to ${targetLabel(target)}: ${errorMessage(err)}`,
        dialFailed: true,
      })
    }
    // Same reasoning as the safety net on the client socket in
    // handleConnectionInner: connectUpstreamOnce's own 'error' listener is
    // detached the moment it resolves, and an unhandled 'error' on this
    // socket would otherwise crash the process rather than just this
    // connection.
    upstream.on('error', () => {})

    // The client could have disconnected in the (very short, but non-zero,
    // especially across dial retries) window between deciding to dial and
    // the dial actually completing. If so, there is no one to splice to;
    // tear the fresh upstream connection down rather than leak it, and
    // never call activity.open for a connection that never really existed
    // from the client's side.
    if (client.destroyed) {
      upstream.destroy()
      return release({ kind: 'client_gone' })
    }
    handle ??= activity.open(target.resourceId)

    upstream.write(packet)
    const answer = await awaitBackendAnswer(client, upstream, Math.max(remainingMs(deadline), FIRST_ANSWER_FLOOR_MS))
    if (answer.kind === 'answered') {
      return { kind: 'serving', upstream, initial: answer.bytes, handle }
    }
    upstream.destroy()

    if (answer.kind === 'client_gone') {
      return release({ kind: 'client_gone' })
    }
    if (answer.kind === 'timeout') {
      const said = lastRefusal === null ? '' : ` (it last said: ${lastRefusal})`
      return release({ kind: 'refused', message: `${targetLabel(target)} accepted the connection but did not answer${said}` })
    }

    // A close or reset before the first backend message (awaitBackendAnswer
    // reports both as 'closed': a reset emits 'error' and then 'close') is
    // retried exactly like a 57P03. See the comment above for the measured
    // reason; before this it reached the client as "closed the connection
    // without answering", and before the hold existed, as a dropped socket.
    lastRefusal =
      answer.kind === 'closed'
        ? 'the port accepted the connection but closed it before Postgres answered'
        : answer.message
    if (remainingMs(deadline) < READY_RETRY_INTERVAL_MS) {
      return release({
        kind: 'refused',
        message: `${targetLabel(target)} was still not accepting connections after ${budgetMs}ms: ${lastRefusal}`,
      })
    }
    await sleep(READY_RETRY_INTERVAL_MS)
    if (client.destroyed) {
      return release({ kind: 'client_gone' })
    }
  }
}

// A CancelRequest is a second connection carrying nothing but the key pair,
// so this key is the entire routing decision: no database name to resolve,
// no user, nothing to wake. An unknown key closes silently, which is both
// what a real Postgres does with a key it does not recognise and what this
// proxy did with every cancel before routing existed.
async function handleCancel(
  socket: ClientSocket,
  deps: ProxyDeps,
  cancels: CancelRegistry,
  client: ClientAddress,
  message: Extract<StartupMessage, { type: 'cancel_request' }>
): Promise<void> {
  const route = cancels.lookup({ processId: message.processId, secretKey: message.secretKey })
  if (route === null) {
    socket.end()
    return
  }

  // A cancel carries no project, but the key it presents was minted for a
  // session of one, and that session's project allowlist applies to it: an
  // address the project refuses cannot interrupt its queries either. Closed
  // silently like an unknown key, since the protocol has no reply to a
  // cancel; the daemon log says why.
  if (route.project !== undefined && !(await allowedOrRefuse(deps, route.project, client, 'cancel'))) {
    socket.end()
    return
  }

  let upstream: net.Socket
  try {
    // One attempt, no retry. The dial in handleStartup retries because it
    // may be racing a container that is still coming up; this one cannot
    // be, since an entry in the registry means a connection is spliced to
    // this address right now.
    upstream = await connectUpstreamOnce(route.host, route.port, DIAL_ATTEMPT_TIMEOUT_MS)
  } catch {
    // Nothing useful to tell the client: the protocol has no reply to a
    // cancel, successful or otherwise.
    socket.end()
    return
  }
  upstream.on('error', () => {})

  // The backend's own key, not the one the client presented. Postgres reads
  // the request and closes without replying, so this connection exists only
  // to carry these 16 bytes.
  upstream.end(buildCancelRequest(route.backendKey))
  socket.end()
}

// The allowlist check, and the report of a refusal. A lookup that throws (the
// store unreadable) refuses: an allowlist that cannot be read is not one that
// can be assumed open.
// Why a wake failed, as told to a client that has not authenticated yet. The
// reason is the container runtime's own error text (container names, docker's
// stderr), which is the operator's to read, not a stranger's: this is sent
// before any password is checked. A client on the box itself gets all of it,
// since that is the operator at a psql prompt; anyone else is pointed at the
// two commands that show it. The daemon logs the full reason either way.
function wakeFailureDetail(client: ClientAddress, err: unknown): string {
  return client.sameBox ? errorMessage(err) : 'the reason is on the box, in `hobby ls` and `hobby logs`'
}

async function allowedOrRefuse(deps: ProxyDeps, project: string, client: ClientAddress, via: AccessRefusal['via']): Promise<boolean> {
  let allowed: boolean
  try {
    allowed = await clientAllowed(deps.allowlist, project, client)
  } catch {
    allowed = false
  }
  if (!allowed) {
    try {
      deps.onAccessRefused?.({ project, address: client.address, via })
    } catch {
      // Logging is never a reason to change the answer.
    }
  }
  return allowed
}

async function handleStartup(
  socket: ClientSocket,
  deps: ProxyDeps,
  cancels: CancelRegistry,
  wakeTimeoutMs: number,
  client: ClientAddress,
  message: Extract<StartupMessage, { type: 'startup' }>
): Promise<void> {
  const database = message.params['database']
  if (typeof database !== 'string' || database.length === 0) {
    sendErrorAndClose(socket, 'FATAL', UNKNOWN_DATABASE, 'no database specified in startup packet')
    return
  }

  const routingKey = parseRoutingKey(database)

  // The project's IP allowlist, first of all: before resolve, so a refused
  // address learns nothing about what the project holds, and well before
  // wake and activity.open, so it can neither start a sleeping database nor
  // keep one awake. 28000 is what Postgres itself answers when pg_hba.conf
  // has no line for the client's address.
  if (!(await allowedOrRefuse(deps, routingKey.project, client, 'startup'))) {
    sendErrorAndClose(socket, 'FATAL', INVALID_AUTHORIZATION, refusalMessage(routingKey.project, client))
    return
  }

  let target: ProxyTarget | null
  try {
    target = await deps.resolve(routingKey.project, routingKey.database)
  } catch (err) {
    sendErrorAndClose(socket, 'FATAL', UNKNOWN_DATABASE, `failed to resolve ${database}: ${errorMessage(err)}`)
    return
  }

  if (target === null) {
    sendErrorAndClose(socket, 'FATAL', UNKNOWN_DATABASE, `unknown database: ${database}`)
    return
  }

  // One budget for the whole connection attempt, a wake included, so that
  // holdUntilServing below cannot stack a second full wakeTimeoutMs on top of
  // a wake that already spent most of one.
  const deadline = Date.now() + wakeTimeoutMs

  // Whether this connection has already paid for a wake. A target that was
  // recorded running, and then refused the dial, gets exactly one (see the
  // dialFailed branch below), never a loop.
  let woken = false

  if (target.state !== 'running') {
    // The client may already be gone by the time we would even start a
    // multi-second wake; no point pinning a resource awake for nobody.
    if (socket.destroyed) {
      return
    }

    // A resource whose last wake failed, and whose retry time has not come,
    // is answered immediately and not woken: docs/proxy/CLAUDE.md's `failed? ->
    // send a real Postgres ErrorResponse`, which the code did not implement
    // before issue #10. Waking it here was one fresh container start per
    // incoming connection, so anything that retries (an uptime check, an ORM
    // pool) drove a broken resource through an endless crash loop, and a
    // start that failed by timing out made every one of those clients wait
    // out the whole wakeTimeoutMs again to learn what the first one already
    // had.
    //
    // Keyed on the daemon's record of a failed wake, not on
    // `target.state === 'failed'`: reconcile writes `failed` for every
    // container found stopped after an unclean reboot, and those wake fine,
    // so a `failed` target that is not refused is woken exactly as before.
    // Only a running target skips this, because being served needs no wake.
    // The daemon refuses the same ids again inside wake itself (buildWake in
    // packages/cli/src/daemon/context.ts); this check is what keeps the
    // client off the wake path and off the dial entirely.
    if (deps.isWakeRefused?.(target.resourceId) === true) {
      sendErrorAndClose(
        socket,
        'FATAL',
        CANNOT_CONNECT_NOW,
        `${database} is not woken by a connection because its last wake failed; the daemon retries it by itself on a backoff (\`hobby ls\` shows when), \`hobby logs\` shows why it failed, and \`hobby wake\` retries it now`
      )
      return
    }

    try {
      await raceTimeout(deps.wake(target.resourceId), wakeTimeoutMs, () => new Error(`wake timed out after ${wakeTimeoutMs}ms`))
    } catch (err) {
      sendErrorAndClose(socket, 'FATAL', CANNOT_CONNECT_NOW, `could not wake ${targetLabel(target)}: ${wakeFailureDetail(client, err)}`)
      return
    }
    woken = true

    // The resource was asleep, so the host and port read before the wake
    // are exactly the thing that may have just changed (a new container,
    // a new port allocation). Re-resolve rather than trust them.
    try {
      target = await deps.resolve(routingKey.project, routingKey.database)
    } catch (err) {
      sendErrorAndClose(socket, 'FATAL', CANNOT_CONNECT_NOW, `failed to resolve ${database} after wake: ${errorMessage(err)}`)
      return
    }
    if (target === null) {
      sendErrorAndClose(socket, 'FATAL', UNKNOWN_DATABASE, `unknown database: ${database}`)
      return
    }
    if (target.state !== 'running') {
      sendErrorAndClose(socket, 'FATAL', CANNOT_CONNECT_NOW, `${targetLabel(target)} did not become ready after wake`)
      return
    }
  }

  // The client may have disconnected during the wake, which can run for
  // seconds. Dialing upstream and opening activity tracking for a socket
  // that is already gone would pin the resource awake and leak an upstream
  // connection for no one; check again, immediately before the dial.
  if (socket.destroyed) {
    return
  }

  // Auth passes through: every parameter and its order is carried over
  // unchanged from the parsed startup packet. The one deliberate edit is
  // the `database` value, substituted for the actual database name this
  // resolved resource should see: the routing key's project segment
  // (`blog` in `blog.analytics`) is never a real Postgres database, and a
  // bare project with no dot needs the project's own default database
  // filled in, which only `resolve` knows. Nothing else is touched, so
  // SCRAM still negotiates directly between the client and Postgres and
  // this proxy never sees a password.
  const finalDatabase =
    target.databaseSegmentIsResource === true ? target.database : (routingKey.database ?? target.database)
  const packet = buildStartupPacket({ ...message.params, database: finalDatabase }, message.version)

  let held = await holdUntilServing(socket, target, packet, deadline, wakeTimeoutMs, deps.activity)

  // A target the store calls `running` whose port refuses the dial outright
  // is a container that died behind the daemon: an OOM kill, a crash,
  // `docker kill` (issue #54). The store still says running, so nothing
  // above woke it, the hibernator will not touch it, and every connection
  // failed in a few milliseconds with ECONNREFUSED until a human ran
  // `hobby wake`. A refused dial to a running target is treated as what it
  // is, not running, and goes through wake() exactly once, which is the
  // same `docker start` plus readiness wait a sleeping target gets. The
  // daemon's wake refusal is honoured here as it is above, and `woken`
  // keeps a target that is refused again after its one wake from looping.
  //
  // The 2026-09-19 amendment in docs/proxy covers the other shape of the
  // same death, a port that accepts and then closes (Docker Desktop), inside
  // holdUntilServing's retry; this is the shape where the port refuses
  // (OrbStack, a Linux bridge), which never reached that retry.
  if (
    held.kind === 'refused' &&
    held.dialFailed === true &&
    !woken &&
    !socket.destroyed &&
    deps.isWakeRefused?.(target.resourceId) !== true
  ) {
    try {
      await raceTimeout(
        deps.wake(target.resourceId),
        Math.max(remainingMs(deadline), FIRST_ANSWER_FLOOR_MS),
        () => new Error(`wake timed out after ${wakeTimeoutMs}ms`)
      )
    } catch (err) {
      sendErrorAndClose(socket, 'FATAL', CANNOT_CONNECT_NOW, `${held.message}; could not restart it: ${wakeFailureDetail(client, err)}`)
      return
    }
    woken = true
    try {
      target = await deps.resolve(routingKey.project, routingKey.database)
    } catch (err) {
      sendErrorAndClose(socket, 'FATAL', CANNOT_CONNECT_NOW, `failed to resolve ${database} after restart: ${errorMessage(err)}`)
      return
    }
    if (target === null) {
      sendErrorAndClose(socket, 'FATAL', UNKNOWN_DATABASE, `unknown database: ${database}`)
      return
    }
    if (socket.destroyed) {
      return
    }
    held = await holdUntilServing(socket, target, packet, deadline, wakeTimeoutMs, deps.activity)
  }

  if (held.kind === 'refused') {
    sendErrorAndClose(socket, 'FATAL', CANNOT_CONNECT_NOW, held.message)
    return
  }
  if (held.kind === 'client_gone') {
    return
  }
  spliceAndTrackActivity(socket, held.upstream, deps.activity, held.handle, cancels, target, held.initial, routingKey.project)
}

// How a connection arrived, for the encryption negotiation below. `tls` is
// the terminator when the proxy has a certificate, null when it does not.
// `encrypted` is true for a connection handed back by that terminator, which
// is already inside TLS and must never be asked to negotiate it again.
interface ConnectionMode {
  tls: TlsTerminator<ClientAddress> | null
  encrypted: boolean
  // Whether a peer may send its startup in plaintext while TLS is on.
  // isLoopbackAddress in production; a parameter so a test can play a
  // remote client without a second machine.
  plaintextAllowed: (address: string | undefined) => boolean
  // Where HTTP and WebSocket traffic for the serverless driver goes when the
  // first bytes say that is what this is. Null for a connection the
  // serverless front itself made (a WebSocket session or a /sql request),
  // which is only ever Postgres.
  serverless: ServerlessFront | null
  // Who the client is, read from the socket the outer server accepted and
  // carried through the TLS relay and the serverless front (access.ts).
  client: ClientAddress
}

async function handleConnectionInner(
  socket: ClientSocket,
  deps: ProxyDeps,
  cancels: CancelRegistry,
  wakeTimeoutMs: number,
  mode: ConnectionMode
): Promise<void> {
  // A permanent safety net for the life of this function. readMessage
  // attaches and detaches its own 'error' listener around each read, and
  // there is a real gap between that detach and spliceAndTrackActivity
  // attaching its own: the whole resolve/wake/connect sequence, which can
  // run for up to wakeTimeoutMs. A socket 'error' event with zero
  // listeners throws and takes the entire process down, not just this
  // connection, so this listener must be attached before anything else
  // touches the socket. Once splice takes over, its own 'error' listener
  // is simply an additional one; both fire, only one runs finish().
  socket.on('error', () => {})

  const deadline = Date.now() + STARTUP_TIMEOUT_MS

  let first: SniffedMessage
  try {
    first = await readMessage(socket, remainingMs(deadline), mode.serverless !== null)
  } catch (err) {
    sendErrorAndClose(socket, 'FATAL', PROTOCOL_VIOLATION, `malformed startup packet: ${errorMessage(err)}`)
    return
  }

  // The serverless driver (issue #155, serverless.ts). An HTTP request or a
  // WebSocket upgrade goes to the serverless front, with what it needs to
  // enforce TLS for other machines. A TLS ClientHello with no SSLRequest
  // before it is an https:// or wss:// client, and goes to the same
  // terminator an SSLRequest would, whose decrypted connection comes back to
  // this function and is sniffed again.
  if (first.type === 'http' && mode.serverless !== null) {
    mode.serverless.accept(socket, {
      encrypted: mode.encrypted,
      tlsConfigured: mode.tls !== null || mode.encrypted,
      plaintextAllowed: mode.plaintextAllowed,
      client: mode.client,
    })
    return
  }
  if (first.type === 'tls_hello') {
    if (mode.tls !== null && !mode.encrypted) {
      mode.tls.relay(socket, mode.client)
      return
    }
    sendErrorAndClose(
      socket,
      'FATAL',
      PROTOCOL_VIOLATION,
      mode.tls === null
        ? 'this proxy has no TLS certificate configured (proxyTls), so it cannot accept a TLS connection'
        : 'unexpected TLS handshake inside an encrypted connection'
    )
    return
  }
  if (first.type === 'http') {
    sendErrorAndClose(socket, 'FATAL', PROTOCOL_VIOLATION, 'this connection expected the Postgres protocol')
    return
  }
  let read: StartupMessage = first

  // Encryption negotiation. GSSENCRequest is always answered 'N': there is
  // no Kerberos here. SSLRequest is answered 'S' when a certificate is
  // configured and this connection is not already inside TLS, and the socket
  // is then handed to the terminator (tls.ts), which returns the decrypted
  // connection to this same function with `encrypted` set. Otherwise 'N',
  // and a well-behaved client retries on the same connection. Looping
  // (bounded) rather than handling only one is what makes a real libpq
  // default (gssencmode and sslmode both "prefer": GSSENCRequest, then
  // SSLRequest, then the real startup packet) work end to end.
  for (let i = 0; i < MAX_ENCRYPTION_NEGOTIATIONS && (read.type === 'ssl_request' || read.type === 'gss_enc_request'); i++) {
    if (!socket.writable) return
    if (read.type === 'ssl_request' && mode.tls !== null && !mode.encrypted) {
      socket.write(Buffer.from('S', 'ascii'))
      mode.tls.relay(socket, mode.client)
      return
    }
    socket.write(Buffer.from('N', 'ascii'))
    try {
      // Not sniffed, so always a StartupMessage.
      read = (await readMessage(socket, remainingMs(deadline))) as StartupMessage
    } catch (err) {
      sendErrorAndClose(socket, 'FATAL', PROTOCOL_VIOLATION, `malformed startup packet: ${errorMessage(err)}`)
      return
    }
  }

  if (read.type === 'ssl_request' || read.type === 'gss_enc_request') {
    sendErrorAndClose(socket, 'FATAL', PROTOCOL_VIOLATION, 'too many encryption negotiation requests')
    return
  }

  if (read.type === 'cancel_request') {
    // Routed, never treated as a wake: handleCancel neither resolves a
    // routing key nor calls deps.wake. The registry it reads only holds
    // connections that are spliced right now, so a cancel can never be the
    // thing that starts a container.
    await handleCancel(socket, deps, cancels, mode.client, read)
    return
  }

  // With a certificate configured, a password never crosses the network in
  // the clear: a plaintext startup from another machine is refused before
  // anything is resolved or woken. Checked here, after cancel routing, on
  // purpose: a CancelRequest carries no credentials, and libpq before 17
  // sends it in plaintext even on a connection that used sslmode=require, so
  // refusing it would break query cancellation for exactly the clients
  // doing the right thing. Loopback stays plaintext, see isLoopbackAddress.
  if (mode.tls !== null && !mode.encrypted && !mode.plaintextAllowed(socket.remoteAddress)) {
    sendErrorAndClose(
      socket,
      'FATAL',
      INVALID_AUTHORIZATION,
      'this server requires TLS for connections from other machines; add sslmode=require to the connection string'
    )
    return
  }

  await handleStartup(socket, deps, cancels, wakeTimeoutMs, mode.client, read)
}

export async function startPgProxy(opts: {
  port: number
  host?: string
  deps: ProxyDeps
  wakeTimeoutMs: number
  // Certificate and key files. When set, SSLRequest is answered 'S' and
  // plaintext startups from other machines are refused. ADR 0019.
  tls?: ProxyTlsFiles
  // Tests only. Defaults to isLoopbackAddress, see ConnectionMode.
  plaintextAllowed?: (address: string | undefined) => boolean
  // Whether a connection comes from this machine, and so is exempt from
  // every project's IP allowlist (access.ts). Given the address the client
  // dialed (the socket's local address) and its peer. Defaults to
  // defaultSameBox: either one loopback. The daemon adds the docker network
  // gateways its own apps and workers dial; a test plays a remote client
  // with () => false.
  sameBox?: (local: string | undefined, peer: string | undefined) => boolean
  // Tests only: smaller /sql request and response caps than Neon's 10 MiB.
  serverlessLimits?: { maxRequestBytes?: number; maxResponseBytes?: number }
}): Promise<{
  close(): Promise<void>
  port: number
}> {
  // One registry per server, holding one entry per spliced connection. It
  // is deliberately not part of ProxyDeps: the daemon supplies the world
  // this proxy cannot see for itself, and this is the opposite, state that
  // only exists because connections pass through here.
  const cancels = new CancelRegistry()

  const plaintextAllowed = opts.plaintextAllowed ?? isLoopbackAddress
  // The serverless driver's endpoints (serverless.ts). What they hand back
  // is an in-memory connection carrying only Postgres, given to the same
  // handler with no TLS and no front of its own: TLS for it, if any, was
  // the outer connection's, and the front already enforced the rule.
  const front = createServerlessFront({
    connectToProxy: (stream, client) => handle(stream, { tls: null, encrypted: false, serverless: null, client }),
    ...opts.serverlessLimits,
  })
  const handle = (socket: ClientSocket, mode: Omit<ConnectionMode, 'plaintextAllowed'>): void => {
    handleConnectionInner(socket, opts.deps, cancels, opts.wakeTimeoutMs, { ...mode, plaintextAllowed }).catch((err) => {
      // Belt and suspenders: everything above already converts failures
      // into a real ErrorResponse. If something still throws past that
      // (a bug, not an expected failure mode), the socket must still not
      // be dropped silently.
      sendErrorAndClose(socket, 'FATAL', CANNOT_CONNECT_NOW, `internal proxy error: ${errorMessage(err)}`)
    })
  }

  // Started first so a certificate that cannot be loaded fails startup
  // before the port is bound, instead of a proxy that is listening and
  // cannot do what it was configured to do.
  const terminator =
    opts.tls === undefined
      ? null
      : await startTlsTerminator<ClientAddress>(opts.tls, (socket, client) =>
          handle(socket, { tls: null, encrypted: true, serverless: front, client: client ?? UNKNOWN_CLIENT })
        )
  const sameBox = opts.sameBox ?? defaultSameBox

  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) =>
      handle(socket, {
        tls: terminator,
        encrypted: false,
        serverless: front,
        client: { address: socket.remoteAddress, sameBox: sameBox(socket.localAddress, socket.remoteAddress) },
      })
    )

    const onStartError = (err: Error): void => {
      void terminator?.close()
      void front.close()
      reject(err)
    }
    server.once('error', onStartError)

    server.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      server.off('error', onStartError)
      // A listener must stay attached for the life of the server: an
      // unhandled 'error' event on an EventEmitter throws and takes the
      // whole process down. Accept-level errors after startup (EMFILE, a
      // transient network hiccup) are not this connection's fault and must
      // not crash every other connection the proxy is holding open.
      server.on('error', () => {})
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : opts.port

      resolve({
        port,
        close: async () => {
          await Promise.all([
            new Promise<void>((res, rej) => {
              server.close((err) => (err ? rej(err) : res()))
            }),
            terminator?.close(),
            // Ends WebSocket sessions and in-flight HTTP requests, which are
            // accepted sockets the server.close above would otherwise wait on.
            front.close(),
          ])
        },
      })
    })
  })
}
