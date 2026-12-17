// The HTTP half of the wake router. This file is to port 443 what proxy.ts
// is to port 5432, and it exists for one reason stated in ADR 0009: Caddy
// terminates TLS and routes, but nothing in Caddy knows how to start a
// stopped container. So the wake trigger stays here, and every request to an
// app or a worker passes through this file on its way to an upstream.
//
// Same seam as the Postgres proxy, and for the same reason: this file never
// imports Docker, never touches a store, never starts a container. It
// resolves a hostname to an address, calls wake(resourceId) and waits, then
// splices. Everything about the world arrives through the injected
// HttpProxyDeps, which is what makes the whole wake path testable against a
// fake with no Docker in the loop.

import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import type { ActivityTracker, ConnectionHandle } from './activity.js'

export interface HttpTarget {
  resourceId: string
  host: string
  port: number
  // The resource's recorded state, as the store has it. Anything other than
  // 'running' means this request pays for a wake before it is served.
  state: string
}

export interface HttpProxyDeps {
  // Hostname only: no port, already lowercased. Resolving is the daemon's
  // job because only it knows what hostnames exist; null means "no app or
  // worker answers to this name", which is a 404 rather than an error.
  resolve(hostname: string): Promise<HttpTarget | null>
  // Safe to call concurrently. Ten simultaneous requests to a sleeping app
  // each call this and each await it; de-duplicating them into one container
  // start is the daemon's responsibility (see getOrCreateWake in the
  // daemon's context.ts), exactly as it is for the Postgres proxy.
  wake(resourceId: string): Promise<void>
  // Same contract as ProxyDeps.isWakeRefused (packages/proxy/src/proxy.ts):
  // true when a wake of this resource failed recently and will not be retried
  // until its backoff runs out or an explicit start clears it. Optional;
  // absent means nothing is refused here.
  isWakeRefused?(resourceId: string): boolean
  activity: ActivityTracker
  // Caddy's on-demand TLS ask check: "is this hostname one you serve?"
  // Answered before a certificate is issued for a name nobody configured
  // ahead of time. Optional; absent means on-demand TLS is not in use and
  // the endpoint answers 404 for everything.
  //
  // This must NOT wake anything and must not enumerate. It is the one
  // unauthenticated surface in the whole system that a stranger can reach
  // deliberately, so it answers exactly one bit and does no work.
  allowHostname?(hostname: string): Promise<boolean>
}

export interface HttpRouterOptions {
  // How long a request will wait for a sleeping resource before giving up.
  // Distinct from the cold start BUDGET (1s target, 3s ceiling, see
  // docs/compute/specs/2026-08-10-phase-2-compute-design.md): the budget is
  // what we promise, this is the point past which we stop waiting and say
  // so. Deliberately well above the ceiling, because a slow wake that
  // eventually succeeds is a bad experience and a wake cut off at exactly
  // the ceiling is a broken one.
  wakeTimeoutMs?: number
  // How long to wait for the upstream to accept the connection and send its
  // response HEADERS once the resource is running. It caps nothing after
  // that: a response that has started is the app being used, however
  // slowly, and a cap there cut every Server-Sent Events stream with a
  // quiet spell and every long download at the cap (issue #67).
  upstreamTimeoutMs?: number
}

// The one path this router answers itself rather than proxying. Exported so
// the daemon can build the ask URL it hands Caddy from the same constant.
export const TLS_ASK_PATH = '/.hobby/tls-ask'

const DEFAULT_WAKE_TIMEOUT_MS = 30_000
// Two minutes to the first byte of the response, which is the kind of
// figure other gateways settle on (nginx and Cloudflare both wait a
// comparable time for an origin), and long enough for a server-rendered page
// or a proxied model call that genuinely takes a while to answer. The
// previous 10 seconds was measured answering 502 to a valid request that
// took 12 (#67). A container that is running and refuses its port fails
// at once regardless of this; it only bounds how long an accepted request
// may think before answering.
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000
// TCP keepalive on an upgraded pair, so a peer that vanished without a FIN
// (a laptop closing its lid) is noticed by the kernel in minutes rather
// than held open, with its activity handle, forever (#68).
const UPGRADE_KEEPALIVE_MS = 30_000

// Headers that describe a single hop and must not be forwarded to the
// upstream. RFC 9110 section 7.6.1. `upgrade` and `connection` are handled
// separately by the upgrade path below; forwarding them on an ordinary
// request would make Node's own client emit a malformed message.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
])

// The Host header, minus any port, lowercased. Returns null for a request
// with no Host at all, which is malformed for HTTP/1.1 and cannot be routed
// since the hostname IS the routing key here.
export function hostnameFrom(hostHeader: string | undefined): string | null {
  if (hostHeader === undefined || hostHeader.length === 0) {
    return null
  }
  // An IPv6 literal arrives bracketed ("[::1]:8080"), so the last colon is
  // only a port separator when it falls outside the brackets.
  const closingBracket = hostHeader.lastIndexOf(']')
  const colon = hostHeader.lastIndexOf(':')
  const withoutPort = colon > closingBracket ? hostHeader.slice(0, colon) : hostHeader
  const trimmed = withoutPort.trim().toLowerCase()
  return trimmed.length === 0 ? null : trimmed
}

function forwardableHeaders(req: IncomingMessage): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) {
      continue
    }
    out[name] = value
  }
  return withForwardingHeaders(out, req.socket.remoteAddress)
}

function isLoopbackAddress(address: string): boolean {
  return address === '::1' || address.startsWith('127.')
}

// X-Forwarded-For and X-Forwarded-Proto, as every reverse proxy sets them
// (issue #69). With Caddy off nothing else would, and an app could not tell
// its client's address or scheme.
//
// X-Forwarded-For is appended to, never replaced: the chain's last element is
// the hop this router actually received the request from, which is the
// reading `throttleKey` (packages/cli/src/daemon/studio/routes.ts) depends
// on. Behind Caddy that makes it `<client>, 127.0.0.1`; an app wanting the
// client takes the element before its trusted hops, as with any proxy.
//
// X-Forwarded-Proto is kept only from a loopback peer, which is Caddy (the
// router binds loopback, see startHttpRouter) and the only caller that
// terminated TLS. From anything else it is this hop's own scheme, plain
// http, so a client cannot claim it arrived over https.
export function withForwardingHeaders(
  headers: Record<string, string | string[] | undefined>,
  remoteAddress: string | undefined
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) out[name] = value
  }
  const peer = (remoteAddress ?? '').replace(/^::ffff:/, '')
  const prior = out['x-forwarded-for']
  const chain = Array.isArray(prior) ? prior.join(', ') : prior
  if (peer.length > 0) {
    out['x-forwarded-for'] = chain === undefined || chain.trim().length === 0 ? peer : `${chain}, ${peer}`
  }
  const proto = out['x-forwarded-proto']
  const trusted = isLoopbackAddress(peer) && typeof proto === 'string' && proto.length > 0
  if (!trusted) {
    out['x-forwarded-proto'] = 'http'
  }
  return out
}

function sendPlain(res: ServerResponse, status: number, body: string): void {
  if (res.headersSent || res.writableEnded) {
    return
  }
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    // A wake failure is about this moment, not about this URL. Caching it
    // would make one slow start look like a permanently broken app.
    'cache-control': 'no-store',
  })
  res.end(body)
}

// The errors a dial produces when nothing is listening on a port, as
// distinct from a server that accepted and then misbehaved.
function isDialFailure(err: Error): boolean {
  const code = (err as { code?: unknown }).code
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH'
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    )
  })
}

export interface HttpRouter {
  handleRequest(req: IncomingMessage, res: ServerResponse): void
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void
  // Destroys every socket pair an upgrade detached from the HTTP server.
  // Server.closeAllConnections does not know about them: once a socket is
  // handed to 'upgrade' it is no longer the server's, so a shutdown that
  // only called that left the daemon alive on a held WebSocket (#68).
  closeUpgraded(): void
}

export function createHttpRouter(deps: HttpProxyDeps, opts: HttpRouterOptions = {}): HttpRouter {
  const wakeTimeoutMs = opts.wakeTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS
  const upstreamTimeoutMs = opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS
  // Every client socket currently detached by an upgrade, for closeUpgraded.
  const upgraded = new Set<Duplex>()

  // Three outcomes, deliberately distinguished, because they mean different
  // things to whoever is looking at the browser tab:
  //
  //   { kind: 'target' }    ready to serve
  //   { kind: 'missing' }   no app answers to this hostname (404)
  //   { kind: 'refused' }   something answers, but cannot be served, and the
  //                         reason is worth printing (503). A released
  //                         project is the case that exists today: its
  //                         container belongs to the user's own compose stack
  //                         now, so waking it would start a second copy.
  //   { kind: 'timeout' }   the wake did not finish in time (504)
  type Resolution =
    // woke: whether this request already paid for a wake to get here.
    | { kind: 'target'; target: HttpTarget; woke: boolean }
    | { kind: 'missing' }
    | { kind: 'refused'; reason: string }
    | { kind: 'timeout'; reason: string }

  async function resolveAndWake(hostname: string): Promise<Resolution> {
    let target: HttpTarget | null
    try {
      target = await deps.resolve(hostname)
    } catch (err) {
      return { kind: 'refused', reason: err instanceof Error ? err.message : String(err) }
    }
    if (target === null) {
      return { kind: 'missing' }
    }
    if (target.state === 'running') {
      return { kind: 'target', target, woke: false }
    }
    // A resource whose last wake failed, and whose retry time has not come,
    // is refused here, with no wake: the same rule, for the same reason, as the
    // Postgres proxy's handleStartup (packages/proxy/src/proxy.ts), issue
    // #10. Waking it was one fresh container start per request, so a health
    // check or a browser retrying kept a broken app in a crash loop, and a
    // start that failed by timing out made every request wait out the whole
    // wakeTimeoutMs first. Keyed on the daemon's record of a failed wake,
    // never on `target.state === 'failed'`, which reconcile also writes for
    // a container that merely stopped. 503, not 504: nothing timed out, the
    // answer is known now. The daemon's own backoff is the way back, or
    // `hobby wake` for someone who does not want to wait for it.
    if (deps.isWakeRefused?.(target.resourceId) === true) {
      return {
        kind: 'refused',
        reason:
          'Its last wake failed, so it is not woken by a request; the daemon retries it by itself on a backoff (`hobby ls` shows when), `hobby logs` shows why it failed, and `hobby wake` retries it now.',
      }
    }
    // The whole product, in one line: the client is not told the app is
    // asleep, it is made to wait. wake() must not resolve until the upstream
    // is genuinely accepting connections, which is the kind handler's
    // contract (ResourceKindHandler.start waits on probe()).
    try {
      await withTimeout(deps.wake(target.resourceId), wakeTimeoutMs, `wake timed out after ${wakeTimeoutMs}ms`)
    } catch (err) {
      return { kind: 'timeout', reason: err instanceof Error ? err.message : String(err) }
    }
    // Re-read: the resource's address cannot change across a wake today,
    // but reading the post-wake state is what the Postgres proxy does after
    // its own wake and matching it costs one call.
    const woken = await deps.resolve(hostname).catch(() => null)
    return { kind: 'target', target: woken ?? target, woke: true }
  }

  // Caddy asks this before issuing a certificate for a hostname nobody
  // configured. Returns true if the request was handled here and must not be
  // proxied.
  //
  // Gated on the request arriving at the loopback literal rather than on the
  // path alone, so this cannot shadow a path in somebody's deployed app: an
  // app is only ever reached under `<resource>.<project>.<domain>`, which is
  // never `127.0.0.1`.
  function handleInternal(hostname: string, req: IncomingMessage, res: ServerResponse): boolean {
    if (hostname !== '127.0.0.1' && hostname !== '::1') {
      return false
    }
    // The Host header is the client's to choose, and Caddy forwards it as
    // sent: `Host: 127.0.0.1` on port 80 arrived here looking internal, and
    // the answer told anyone which hostnames are deployed on the box. Caddy
    // asking for itself is a direct request with no forwarding header;
    // everything it relays for a client carries X-Forwarded-For, which
    // reverse_proxy always sets.
    if (req.headers['x-forwarded-for'] !== undefined) {
      return false
    }
    const path = (req.url ?? '').split('?')[0]
    if (path !== TLS_ASK_PATH) {
      return false
    }

    const asked = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('domain')
    if (asked === null || deps.allowHostname === undefined) {
      sendPlain(res, 404, 'no\n')
      return true
    }
    void deps.allowHostname(asked.toLowerCase()).then(
      (allowed) => sendPlain(res, allowed ? 200 : 404, allowed ? 'ok\n' : 'no\n'),
      // A store error must read as "no". Answering yes on failure would let
      // a lookup outage become an open certificate-issuance endpoint.
      () => sendPlain(res, 404, 'no\n')
    )
    return true
  }

  function handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const hostname = hostnameFrom(req.headers.host)
    if (hostname === null) {
      sendPlain(res, 400, 'hobby: this request carried no Host header, and the hostname is how a request finds an app.\n')
      return
    }
    if (handleInternal(hostname, req, res)) {
      return
    }

    void (async (): Promise<void> => {
      const resolution = await resolveAndWake(hostname)
      if (resolution.kind === 'missing') {
        sendPlain(res, 404, `hobby: nothing is deployed at ${hostname}.\n`)
        return
      }
      if (resolution.kind === 'refused') {
        sendPlain(res, 503, `hobby: ${hostname} cannot be served right now. ${resolution.reason}\n`)
        return
      }
      if (resolution.kind === 'timeout') {
        sendPlain(res, 504, `hobby: ${hostname} did not wake up in time (${resolution.reason}).\n`)
        return
      }
      let target = resolution.target

      // Activity is opened AFTER the wake, not before. A request that
      // waits three seconds for a container to start has not been using
      // that container for three seconds, and counting it as such would
      // move the idle clock for a stretch when nothing was served.
      const handle = deps.activity.open(target.resourceId)
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        deps.activity.close(handle)
      }

      // A target the store calls `running` whose port refuses the dial is a
      // container that died behind the daemon (issue #54, the HTTP shape):
      // nothing above woke it because it was recorded running, and every
      // request was a 502 in milliseconds until someone ran `hobby wake`.
      // It is woken once, and the request is sent again if it can be: a
      // request with a body has already streamed that body into the dead
      // connection and cannot be replayed, so it gets the 502 after the
      // wake, and the next one is served.
      const bodiless =
        req.headers['content-length'] === undefined && req.headers['transfer-encoding'] === undefined
      let restarted = false
      const canRestart = (): boolean =>
        !restarted &&
        resolution.kind === 'target' &&
        !resolution.woke &&
        target.state === 'running' &&
        deps.isWakeRefused?.(target.resourceId) !== true

      const send = (replay: boolean): void => {
        const upstream = httpRequest(
          {
            host: target.host,
            port: target.port,
            method: req.method,
            path: req.url,
            headers: forwardableHeaders(req),
            timeout: upstreamTimeoutMs,
          },
          (upstreamRes) => {
            // Headers are here, so the upstream has answered: from this point
            // the response takes as long as it takes. The socket timeout set
            // on the request above would otherwise fire on the next quiet
            // stretch of a streaming response and cut it (#67).
            upstreamRes.socket?.setTimeout(0)
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
            upstreamRes.pipe(res)
            // Released when the RESPONSE ends, not when the request is sent.
            // A streaming response (Server-Sent Events, a long download) is
            // the app being used for its whole duration, and releasing early
            // would let hibernation sleep a container mid-stream.
            upstreamRes.on('end', release)
            // An upstream that dies mid-body reports it here, on the
            // response, not on the request above: 'aborted' then an 'error'
            // of its own. pipe() ends nothing on a source error, so without
            // this the client sat on a body that was never going to finish
            // (#67). Destroyed rather than ended, so a truncated body never
            // looks complete.
            upstreamRes.on('error', () => {})
            upstreamRes.on('close', () => {
              release()
              if (!upstreamRes.complete && !res.writableEnded) {
                res.destroy(new Error(`${hostname} closed the connection before the response was complete`))
              }
            })
          }
        )

        upstream.on('timeout', () => {
          upstream.destroy(new Error(`upstream did not respond within ${upstreamTimeoutMs}ms`))
        })

        upstream.on('error', (err: Error) => {
          if (isDialFailure(err) && canRestart() && !res.headersSent) {
            restarted = true
            void (async (): Promise<void> => {
              try {
                await withTimeout(deps.wake(target.resourceId), wakeTimeoutMs, `wake timed out after ${wakeTimeoutMs}ms`)
              } catch (wakeErr) {
                release()
                sendPlain(
                  res,
                  502,
                  `hobby: ${hostname} is recorded running but refused the connection (${err.message}), and could not be restarted (${wakeErr instanceof Error ? wakeErr.message : String(wakeErr)}).\n`
                )
                return
              }
              target = (await deps.resolve(hostname).catch(() => null)) ?? target
              if (!bodiless) {
                release()
                sendPlain(
                  res,
                  502,
                  `hobby: ${hostname} was not running and has been restarted; this request carried a body and could not be sent again, retry it.\n`
                )
                return
              }
              send(true)
            })()
            return
          }
          release()
          if (res.headersSent) {
          // Too late for a status: the client has the headers and is
          // reading the body. Ending the response cleanly would hand it a
          // truncated body that looks complete; destroying the socket is
          // the only honest signal left, and it is what stops the client
          // hanging until its own timeout (#67).
          res.destroy(err)
          return
        }
        sendPlain(res, 502, `hobby: ${hostname} is running but did not answer (${err.message}).\n`)
      })

        // A client that hangs up mid-request must not leave the upstream
        // request open, and must not leave an activity handle behind either:
        // an unreleased handle is a resource that never goes idle and
        // therefore never sleeps again, which is the wedge quietly failing.
        res.on('close', () => {
          release()
          if (!upstream.destroyed) {
            upstream.destroy()
          }
        })

        if (replay) {
          upstream.end()
        } else {
          req.pipe(upstream)
        }
      }

      send(false)
    })()
  }

  // WebSockets and any other Upgrade. Node hands us the raw socket with the
  // request already parsed, so this path reconstructs the request line and
  // headers verbatim and then gets out of the way: after the upgrade there
  // is no HTTP framing left to reason about, only bytes, exactly like the
  // Postgres proxy's splice.
  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const hostname = hostnameFrom(req.headers.host)
    if (hostname === null) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }

    void (async (): Promise<void> => {
      const resolution = await resolveAndWake(hostname)
      if (resolution.kind === 'missing') {
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
        return
      }
      if (resolution.kind === 'refused') {
        socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
        return
      }
      if (resolution.kind === 'timeout') {
        socket.end('HTTP/1.1 504 Gateway Timeout\r\n\r\n')
        return
      }
      const target = resolution.target
      if (socket.destroyed) {
        return
      }

      const handle = deps.activity.open(target.resourceId)
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        deps.activity.close(handle)
      }

      const upstream = net.connect(target.port, target.host)
      upgraded.add(socket)
      upstream.setKeepAlive(true, UPGRADE_KEEPALIVE_MS)
      if (socket instanceof net.Socket) {
        socket.setKeepAlive(true, UPGRADE_KEEPALIVE_MS)
      }

      upstream.on('connect', () => {
        const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`]
        for (const [name, value] of Object.entries(withForwardingHeaders(req.headers, req.socket.remoteAddress))) {
          for (const single of Array.isArray(value) ? value : [value]) {
            lines.push(`${name}: ${single}`)
          }
        }
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (head.length > 0) {
          upstream.write(head)
        }
        socket.pipe(upstream)
        upstream.pipe(socket)
      })

      // A held-open WebSocket is continuous use, so the handle lives as long
      // as the socket pair does. Released on whichever side closes first.
      //
      // 'end' counts as closing, on both sides. pipe() only half-closes:
      // a client that sends its FIN had the upstream's write side ended
      // for it and nothing more, and an upgrade handler that does not end
      // its own side on a peer's close (most do not) left the pair open
      // with the activity handle held, so the app never slept and the
      // daemon hung on SIGTERM waiting for it (#68). An upgraded
      // connection is a conversation, not a stream: once either side has
      // said its last byte the pair is finished, and the other side is
      // finished with it.
      const teardown = (): void => {
        upgraded.delete(socket)
        release()
        if (!upstream.destroyed) upstream.destroy()
        if (!socket.destroyed) socket.destroy()
      }
      upstream.on('error', teardown)
      upstream.on('end', teardown)
      upstream.on('close', teardown)
      socket.on('error', teardown)
      socket.on('end', teardown)
      socket.on('close', teardown)
    })()
  }

  function closeUpgraded(): void {
    for (const socket of upgraded) {
      socket.destroy()
    }
    upgraded.clear()
  }

  return { handleRequest, handleUpgrade, closeUpgraded }
}

export interface HttpRouterHandle {
  port: number
  close(): Promise<void>
}

// Binds the router to a real port. Loopback by default and in production:
// Caddy is the only thing that should ever reach this listener, and Caddy
// runs on the same box. Publishing it on every interface would let anyone
// who can route to the machine reach every app by sending a Host header,
// with TLS termination and any future access control skipped, which is the
// same class of mistake DEFAULT_PORT_BIND exists to prevent for Postgres.
export function startHttpRouter(
  deps: HttpProxyDeps,
  opts: { port: number; host?: string } & HttpRouterOptions
): Promise<HttpRouterHandle & { server: Server }> {
  const router = createHttpRouter(deps, opts)
  const server = createServer(router.handleRequest)
  server.on('upgrade', router.handleUpgrade)

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => {
      server.removeListener('error', reject)
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : opts.port
      resolve({
        port,
        server,
        close(): Promise<void> {
          return new Promise((resolveClose) => {
            // closeAllConnections, not a bare close: close() waits on every
            // keep-alive socket it has accepted, and a browser holding one
            // open would make daemon shutdown hang indefinitely. The same
            // hazard the Postgres proxy's own startup deadline addresses.
            // close() is registered first: under bun, closeAllConnections()
            // stops the listener itself and a later close() errors (see
            // closeServer in packages/cli/src/daemon/queue-endpoint.ts).
            server.close(() => resolveClose())
            server.closeAllConnections?.()
            router.closeUpgraded()
          })
        },
      })
    })
  })
}

export type { ConnectionHandle }
