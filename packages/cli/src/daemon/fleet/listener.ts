// The fleet listener (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F5 "The fleet listener"): HTTPS on the mesh address only, port fleetPort
// (7438, HOBBY_FLEET_PORT), between daemons. apiPort stays on 127.0.0.1.
//
// Mutual TLS, checked after the handshake. The TLS layer asks every client
// for a certificate and never fails the handshake for want of one; then
// every request is identified here (identifyCaller): the certificate must
// chain to the fleet CA as a client certificate (clientAuth, unexpired), its
// SHA-256 must be listed for a member of the current fleet document and not
// revoked, and its common name must be that member's id. So a certificate
// from another CA, the `root` certificate, a listener or etcd server
// certificate, or a removed node's certificate is refused with a 401 or 403,
// over TLS, and the caller is told why.
//
// The plumbing is the Postgres proxy's, for the same Bun reasons
// (packages/proxy/src/tls.ts, serverless.ts): Bun's node:https drops the
// peer certificate, `server.setSecureContext()` is a no-op under Bun, and an
// accepted socket handed to a node:http server with emit('connection')
// hangs. So: a plain TCP listener on the mesh address relays each connection
// to the proxy's TLS terminator (startTlsTerminator, with client
// certificates asked for), which rebuilds its inner server when the
// certificate files change, so a renewed certificate serves new connections
// with no restart and old ones finish on the old one. Each decrypted
// connection is piped to an internal node:http server on loopback, with
// what the handshake said about the client recorded against the relay's
// local port, which is the remote port that server sees.
//
// Routes are a table matched by the control plane's matchRoute
// (route-table.ts). Built: health and the member list, and on the authority
// the join endpoint and its confirmation (F2, invites.ts). The join
// endpoint is the one `open` route: it takes no client certificate and is
// authenticated by the invite secret and the caller's mesh address, which
// the outer TCP connection gives and is passed through the terminator as
// its context. Not built: certificate renewal for other nodes (`POST
// /v1/fleet/certificates/renew`, F1), a data node's own listener (F5), and
// everything later in F5 and F7.

import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import type tls from 'node:tls'
import { HobbyError } from '@hobby.sh/core'
import { startTlsTerminator, type TlsTerminator } from '@hobby.sh/proxy'
import type { DaemonContext } from '../context.js'
import { matchRoute, type RouteResult } from '../route-table.js'
import { DEFAULT_FLEET_PORT, certPaths, convergeFleetDocument, readAuthorityRecord, isFinished, type FleetListenerControl, type FleetListenerState } from './authority.js'
import { caFiles, fileStamp } from './ca-store.js'
import { AUTHORITY_NODE_ID } from './ca.js'
import { readLocalFleetDocument, type FleetDocument, type FleetMember, type MemberRole, type VerifiedFleetDocument } from './document.js'
import { fleetLayout } from './etcd-config.js'
import { SWEEP_EVERY_MS, claimJoin, confirmJoin, sweepMeshNodes } from './invites.js'
import { renewAuthorityCertificates, RENEW_CHECK_EVERY_MS } from './renewal.js'
import { defaultFleetSystem } from './system.js'
import { migrateAuthorityEtcd, migrateVoterEtcd } from './etcd-member.js'
import { tendIndexSpace } from './index-space.js'
import { isJoined, readJoinRecord } from './join.js'
import { acceptPushedDocument, nodeMeshPaths, prepareVoter, rollbackNodePeerCrl, setNodePeerCrl, startVoter, stopVoter } from './voter-node.js'
import { finishRemovals, leaveCheck, leaveMember } from './removal.js'
import { promoteVoters } from './voters.js'

export { DEFAULT_FLEET_PORT }

// What the handshake said about the client.
export interface PeerCertificate {
  // The client certificate's DER, or null when it sent none.
  der: Uint8Array | null
  // Whether it chains to the fleet CA, is in date, and may be used as a
  // client certificate (OpenSSL's purpose check).
  authorized: boolean
  // OpenSSL's reason when not, e.g. CERT_HAS_EXPIRED, INVALID_PURPOSE.
  error: string | null
}

export interface FleetCaller {
  node: string
  role: MemberRole
  fingerprint: string
}

// `certificate` says, for a caller to act on, that the certificate chains to
// this fleet's CA and the document no longer knows it: revoked, or listed
// for no member. A node that asked to leave reads its own being out from
// that (leave.ts), not from the words of `message`.
export type CallerCheck = { ok: true; caller: FleetCaller } | { ok: false; status: 401 | 403; message: string; certificate?: 'revoked' | 'unlisted' }

const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2'

// Who is calling, from the certificate and the current fleet document (F5).
export function identifyCaller(peer: PeerCertificate, document: FleetDocument): CallerCheck {
  if (peer.der === null || peer.der.length === 0) {
    return { ok: false, status: 401, message: 'the fleet listener takes requests with a fleet client certificate only' }
  }
  if (!peer.authorized) {
    return { ok: false, status: 403, message: `that certificate is not a client certificate from this fleet's CA (${peer.error ?? 'not verified'})` }
  }
  const fingerprint = createHash('sha256').update(peer.der).digest('hex')
  if (document.revoked.some((r) => r.fingerprint === fingerprint)) {
    return { ok: false, status: 403, message: 'that certificate has been revoked', certificate: 'revoked' }
  }
  const member: FleetMember | undefined = document.members.find((m) => m.certFingerprints.includes(fingerprint))
  if (member === undefined) {
    return { ok: false, status: 403, message: 'that certificate is not listed for any member of the fleet', certificate: 'unlisted' }
  }
  let certificate: x509.X509Certificate
  try {
    certificate = new x509.X509Certificate(peer.der)
  } catch {
    return { ok: false, status: 403, message: 'that certificate could not be read' }
  }
  const eku = certificate.getExtension(x509.ExtendedKeyUsageExtension)
  if (eku === null || !eku.usages.map(String).includes(CLIENT_AUTH)) {
    return { ok: false, status: 403, message: 'that certificate is not a client certificate' }
  }
  const commonName = certificate.subjectName.getField('CN')[0]
  if (commonName !== member.id) {
    return { ok: false, status: 403, message: `that certificate names ${String(commonName)}, and the fleet document lists it for ${member.id}` }
  }
  return { ok: true, caller: { node: member.id, role: member.role, fingerprint } }
}

// --- routes ------------------------------------------------------------------

export interface OpenFleetRequest {
  document: VerifiedFleetDocument
  // This node, as the fleet document lists it.
  self: FleetMember
  // Where the connection came from: the caller's mesh IP.
  remoteAddress: string | null
}

export interface FleetRequest extends OpenFleetRequest {
  caller: FleetCaller
}

type Handler<R> = (fleet: R, body: unknown, params: Record<string, string>) => Promise<RouteResult> | RouteResult

export type FleetRouteDef =
  //   member     any member's client certificate (F5: health, the member list)
  //   authority  the authority's certificate only (F5: exports, fleet
  //              documents and voter material pushed to nodes; none built)
  | { method: 'GET' | 'POST'; pattern: string; access: 'member' | 'authority'; handler: Handler<FleetRequest> }
  //   open       no client certificate: the join endpoint alone (F5), which
  //              authenticates the request itself (invites.ts claimJoin)
  | { method: 'GET' | 'POST'; pattern: string; access: 'open'; handler: Handler<OpenFleetRequest> }

export const FLEET_ROUTES: readonly FleetRouteDef[] = [
  {
    method: 'GET',
    pattern: 'v1/fleet/health',
    access: 'member',
    handler: (fleet) => ({
      status: 200,
      body: {
        ok: true,
        node: fleet.self.id,
        role: fleet.self.role,
        fleetId: fleet.document.document.fleetId,
        epoch: fleet.document.document.epoch,
        caller: fleet.caller.node,
      },
    }),
  },
  {
    // The member list, with the signed document it comes from, so a node can
    // verify it rather than trust this answer.
    method: 'GET',
    pattern: 'v1/fleet/members',
    access: 'member',
    handler: (fleet) => ({
      status: 200,
      body: {
        epoch: fleet.document.document.epoch,
        authorityGeneration: fleet.document.document.authorityGeneration,
        members: fleet.document.document.members.map((m) => ({ id: m.id, label: m.label, meshAddress: m.meshAddress, role: m.role })),
        document: fleet.document.jwt,
      },
    }),
  },
]

// The authority's routes for F2 (invites.ts): the join endpoint, open, and
// its confirmation, by the new member's client certificate.
export function authorityRoutes(ctx: DaemonContext): FleetRouteDef[] {
  return [
    {
      method: 'POST',
      pattern: 'v1/fleet/join',
      access: 'open',
      handler: (fleet, body) => claimJoin(ctx, fleet.remoteAddress, body),
    },
    {
      method: 'POST',
      pattern: 'v1/fleet/join/confirm',
      access: 'member',
      handler: (fleet) => confirmJoin(ctx, fleet.caller.node),
    },
    {
      // F6: a node asking to be taken out, by its own client certificate
      // (removal.ts leaveMember, leave.ts). Only ever the caller itself.
      method: 'POST',
      pattern: 'v1/fleet/leave',
      access: 'member',
      handler: (fleet, body) => leaveMember(ctx, fleet.caller.node, body),
    },
    {
      // Whether that request would be taken, changing nothing: asked before
      // the node releases its names, which cannot be taken back.
      method: 'POST',
      pattern: 'v1/fleet/leave/check',
      access: 'member',
      handler: (fleet, body) => leaveCheck(ctx, fleet.caller.node, body),
    },
  ]
}

// A data node's routes (F3, voter-node.ts): what the authority asks of a
// node that becomes, or stops being, a voter, and the document it pushes.
export function nodeRoutes(ctx: DaemonContext): FleetRouteDef[] {
  const system = (): ReturnType<typeof defaultFleetSystem> => ctx.fleetSystem ?? defaultFleetSystem()
  return [
    { method: 'POST', pattern: 'v1/fleet/document', access: 'open', handler: (_fleet, body) => acceptPushedDocument(ctx.paths, body) },
    { method: 'POST', pattern: 'v1/fleet/mesh/paths', access: 'authority', handler: (_fleet, body) => nodeMeshPaths(ctx.paths, system(), body) },
    { method: 'POST', pattern: 'v1/fleet/voter/prepare', access: 'authority', handler: () => prepareVoter(ctx.paths) },
    { method: 'POST', pattern: 'v1/fleet/voter/start', access: 'authority', handler: (_fleet, body) => startVoter(ctx.paths, system(), body) },
    { method: 'POST', pattern: 'v1/fleet/voter/stop', access: 'authority', handler: () => stopVoter(ctx.paths, system()) },
    { method: 'POST', pattern: 'v1/fleet/voter/peer-crl', access: 'authority', handler: (_fleet, body) => setNodePeerCrl(ctx.paths, body) },
    { method: 'POST', pattern: 'v1/fleet/voter/peer-crl/rollback', access: 'authority', handler: () => rollbackNodePeerCrl(ctx.paths) },
  ]
}

export interface FleetCall {
  method: string
  path: string
  peer: PeerCertificate
  remoteAddress: string | null
  body: unknown
}

function errorResult(status: number, code: string, message: string, hint?: string): RouteResult {
  return { status, body: { error: { code, message, ...(hint !== undefined ? { hint } : {}) } } }
}

// One request, from the route table to its answer: the route first, then,
// for every route but an open one, the caller's certificate against the
// current document. Exported so a test can put a request through the same
// checks with no sockets.
export async function dispatchFleetCall(
  routes: readonly FleetRouteDef[],
  call: FleetCall,
  document: VerifiedFleetDocument,
  selfId: string
): Promise<RouteResult> {
  const url = new URL(call.path, 'https://fleet')
  const segments = url.pathname.split('/').filter((s) => s.length > 0)
  const found = matchRoute(routes, call.method, segments)
  const self = document.document.members.find((m) => m.id === selfId)
  if (self === undefined) return errorResult(409, 'conflict', `this node, ${selfId}, is not in the fleet document`)
  const params: Record<string, string> = {}
  try {
    if (found !== null) for (const [key, value] of Object.entries(found.params)) params[key] = decodeURIComponent(value)
    if (found !== null && found.route.access === 'open') {
      return await found.route.handler({ document, self, remoteAddress: call.remoteAddress }, call.body, params)
    }
    const who = identifyCaller(call.peer, document.document)
    if (!who.ok) {
      const refused = errorResult(who.status, who.status === 401 ? 'unauthenticated' : 'forbidden', who.message)
      if (who.certificate !== undefined) (refused.body as { error: { certificate?: string } }).error.certificate = who.certificate
      return refused
    }
    if (found === null) return errorResult(404, 'not_found', `unknown route: ${call.method} ${url.pathname}`)
    if (found.route.access === 'authority' && who.caller.node !== AUTHORITY_NODE_ID) {
      return errorResult(403, 'forbidden', 'only the authority may call this')
    }
    const route = found.route as Extract<FleetRouteDef, { access: 'member' | 'authority' }>
    return await route.handler({ caller: who.caller, document, self, remoteAddress: call.remoteAddress }, call.body, params)
  } catch (err) {
    if (err instanceof HobbyError) return errorResult(err.httpStatus, err.code, err.message, err.hint)
    console.error(`fleet listener: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
    return errorResult(500, 'internal', 'internal error')
  }
}

const MAX_BODY_BYTES = 256 * 1024

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new HobbyError('usage', `a request to the fleet listener is at most ${MAX_BODY_BYTES} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.length === 0) return resolve(undefined)
      try {
        resolve(JSON.parse(text) as unknown)
      } catch {
        reject(new HobbyError('usage', 'the request body is not JSON'))
      }
    })
    req.on('error', reject)
  })
}

// Always with a Content-Length: the fleet client reads that framing only
// (fleet-client.ts).
function send(res: ServerResponse, status: number, body: unknown): void {
  const text = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(text.length) })
  res.end(text)
}

function refuse(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { error: { code, message } })
}

// --- the listener --------------------------------------------------------------

export interface FleetListenerOptions {
  host: string
  port: number
  certFile: string
  keyFile: string
  // The fleet CA's certificate, which client certificates must chain to.
  caFile: string
  // The current fleet document and this node's id in it. Read per request,
  // so a new document applies at once.
  document: () => Promise<VerifiedFleetDocument>
  selfId: string
  routes?: readonly FleetRouteDef[]
  // How long a connection may say nothing, and how many are held at once
  // (the review of 2026-12-24, M3). Defaults: IDLE_MS, MAX_CONNECTIONS.
  idleMs?: number
  maxConnections?: number
}

// Anything on the mesh can open a connection to this port, a container on a
// member's box included, and before these two limits could hold as many as
// it liked for as long as it liked, each costing the daemon three
// descriptors. Idle: longer than the longest wait a caller of this listener
// allows (60 seconds, voters.ts callNode). At once: a fleet has a handful of
// members, each making one call at a time.
export const IDLE_MS = 120_000
export const MAX_CONNECTIONS = 256

// What the outer TCP connection knows and the inner TLS server cannot: the
// caller's address on the mesh.
interface Outer {
  remoteAddress: string | null
}

export interface FleetListener {
  port: number
  close(): Promise<void>
}

// The header the relay puts on each request it passes to the inner server,
// and the only way that server learns who is calling.
export const CONNECTION_HEADER = 'x-hobby-fleet-connection'
// node:http's own limit for a request's head.
const MAX_HEAD_BYTES = 16 * 1024

// A relayed request's head with the relay's own lines put in: the token of
// the connection it came over, and `connection: close`, since only the first
// request of a connection is given the token (fleet-client.ts sends one per
// connection). A header of either name from the client is dropped. Null for
// a head with a folded line, which no client of ours sends and which could
// hide a header from this check.
export function rewriteRequestHead(head: Buffer, token: string): Buffer | null {
  const [requestLine, ...headers] = head.toString('latin1').split('\r\n')
  if (requestLine === undefined || headers.some((line) => line.startsWith(' ') || line.startsWith('\t'))) return null
  const kept = headers.filter((line) => {
    const colon = line.indexOf(':')
    const name = (colon < 0 ? line : line.slice(0, colon)).trim().toLowerCase()
    return name !== CONNECTION_HEADER && name !== 'connection'
  })
  return Buffer.from(`${[requestLine, `${CONNECTION_HEADER}: ${token}`, 'connection: close', ...kept].join('\r\n')}\r\n\r\n`, 'latin1')
}

export async function startFleetListener(opts: FleetListenerOptions): Promise<FleetListener> {
  const routes = opts.routes ?? FLEET_ROUTES
  // What each relayed connection's handshake said, and where it came from,
  // by a token made for that connection: 32 random bytes that only this
  // process holds, sent to the inner server inside the relayed request. It
  // was the relay's port number until the review of 2026-12-24 (S3), which
  // any local process could present from another loopback address; a
  // connection that does not come through the relay has no token, and one
  // cannot be guessed.
  const connections = new Map<string, { peer: PeerCertificate; remoteAddress: string | null }>()

  const app = http.createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      if (err instanceof HobbyError) refuse(res, err.httpStatus, err.code, err.message)
      else {
        console.error(`fleet listener: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
        refuse(res, 500, 'internal', 'internal error')
      }
    })
  })
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const token = req.headers[CONNECTION_HEADER]
    const seen = typeof token === 'string' ? connections.get(token) : undefined
    // Once: a second request on the connection is not rewritten by the
    // relay, and gets no identity.
    if (typeof token === 'string') connections.delete(token)
    const peer = seen?.peer ?? { der: null, authorized: false, error: 'no TLS connection' }
    const body = await readBody(req)
    const document = await opts.document()
    const result = await dispatchFleetCall(routes, { method: req.method ?? 'GET', path: req.url ?? '/', peer, remoteAddress: seen?.remoteAddress ?? null, body }, document, opts.selfId)
    send(res, result.status, result.body)
  }
  await new Promise<void>((resolve, reject) => {
    app.once('error', reject)
    app.listen(0, '127.0.0.1', () => {
      app.off('error', reject)
      resolve()
    })
  })
  const appPort = (app.address() as net.AddressInfo).port

  // A decrypted connection, piped to the internal HTTP server.
  // Every connection, so close() can end them: a client that keeps its
  // connection open would otherwise hold close() up (Bun's https client
  // keeps one even with no agent).
  const open = new Set<net.Socket>()
  const track = (socket: net.Socket): void => {
    open.add(socket)
    socket.once('close', () => open.delete(socket))
  }
  const onTls = (socket: tls.TLSSocket, context: Outer | undefined): void => {
    track(socket)
    const raw = socket.getPeerCertificate(true) as { raw?: Buffer } | null
    const peer: PeerCertificate = {
      der: raw?.raw !== undefined && raw.raw.length > 0 ? new Uint8Array(raw.raw) : null,
      authorized: socket.authorized === true,
      error: socket.authorizationError === undefined || socket.authorizationError === null ? null : String(socket.authorizationError),
    }
    const token = randomBytes(32).toString('base64url')
    connections.set(token, { peer, remoteAddress: context?.remoteAddress ?? null })
    const upstream = net.createConnection({ host: '127.0.0.1', port: appPort })
    const finish = (): void => {
      connections.delete(token)
      socket.destroy()
      upstream.destroy()
    }
    // What the client has sent so far, kept until the request's head is
    // whole and the inner connection is up (a 'data' listener, not pause():
    // packages/proxy/src/tls.ts holdUntilPiped says why). Then the head goes
    // on with the token in it, and the rest is piped as it is.
    const held: Buffer[] = []
    let connected = false
    let passed = false
    const pass = (): void => {
      if (passed || !connected) return
      const sofar = Buffer.concat(held)
      const end = sofar.indexOf('\r\n\r\n')
      if (end < 0) {
        if (sofar.length > MAX_HEAD_BYTES) finish()
        return
      }
      const head = end > MAX_HEAD_BYTES ? null : rewriteRequestHead(sofar.subarray(0, end), token)
      if (head === null) {
        finish()
        return
      }
      passed = true
      socket.off('data', hold)
      upstream.write(head)
      const rest = sofar.subarray(end + 4)
      if (rest.length > 0) upstream.write(rest)
      socket.pipe(upstream)
      upstream.pipe(socket)
    }
    const hold = (chunk: Buffer): void => {
      held.push(chunk)
      pass()
    }
    socket.on('data', hold)
    socket.on('error', finish)
    upstream.on('error', finish)
    socket.on('close', () => {
      connections.delete(token)
      upstream.destroy()
    })
    upstream.on('close', () => {
      connections.delete(token)
      socket.end()
    })
    upstream.once('connect', () => {
      connected = true
      pass()
    })
  }

  let terminator: TlsTerminator<Outer>
  try {
    terminator = await startTlsTerminator<Outer>({ certFile: opts.certFile, keyFile: opts.keyFile }, onTls, { caFile: opts.caFile })
  } catch (err) {
    app.close()
    throw err
  }
  const outer = net.createServer((socket) => {
    socket.on('error', () => {})
    track(socket)
    // Nothing sent or received for the idle time, the handshake included:
    // dropped, and the inner connections with it.
    socket.setTimeout(opts.idleMs ?? IDLE_MS, () => socket.destroy())
    terminator.relay(socket, { remoteAddress: socket.remoteAddress ?? null })
  })
  // node:net closes a connection past this at once.
  outer.maxConnections = opts.maxConnections ?? MAX_CONNECTIONS
  try {
    await new Promise<void>((resolve, reject) => {
      outer.once('error', reject)
      outer.listen(opts.port, opts.host, () => {
        outer.off('error', reject)
        outer.on('error', () => {})
        resolve()
      })
    })
  } catch (err) {
    await terminator.close()
    app.close()
    throw err
  }
  const port = (outer.address() as net.AddressInfo).port
  return {
    port,
    async close() {
      const closing = new Promise<void>((resolve) => outer.close(() => resolve()))
      for (const socket of open) socket.destroy()
      await closing
      await terminator.close()
      app.closeAllConnections?.()
      await new Promise<void>((resolve) => app.close(() => resolve()))
    },
  }
}

// --- authority mode ----------------------------------------------------------------

export interface FleetListenerManager extends FleetListenerControl {
  close(): Promise<void>
}

function urlOf(host: string, port: number): string {
  return host.includes(':') ? `https://[${host}]:${port}` : `https://${host}:${port}`
}

// The listener in authority mode (HOBBY_FLEET_ROLE=authority): started as
// soon as this box is a finished authority, at daemon start or when `hobby
// fleet init` finishes, the authority's own certificate renewal checked
// at start and every hour (renewal.ts), and the mesh swept of joins that
// came to nothing every minute (invites.ts). A failure to start is kept as the
// state's reason and tried again at the next refresh.
export function startFleetListenerManager(ctx: DaemonContext, opts: { port?: number; renewEveryMs?: number; sweepEveryMs?: number; voterPass?: boolean } = {}): FleetListenerManager {
  const port = opts.port ?? ctx.config.fleetPort ?? DEFAULT_FLEET_PORT
  const layout = fleetLayout(ctx.paths.fleetDir)
  let listener: FleetListener | null = null
  let state: FleetListenerState = { running: false, url: null, reason: 'this box is not the authority of a fleet yet' }
  let starting: Promise<FleetListenerState> | null = null
  let closed = false
  let timer: NodeJS.Timeout | null = null
  let sweepTimer: NodeJS.Timeout | null = null

  // F2: every minute, take off the mesh what an abandoned, refused or
  // stolen join left there (invites.ts sweepMeshNodes). Then the fleet
  // document, written to etcd again if etcd is behind (authority.ts
  // convergeFleetDocument). F3: then a pass of
  // voter promotion (voters.ts promoteVoters), which also finishes or
  // undoes a change a stopped daemon left, and resends the peer list to a
  // voter that was down.
  const sweep = async (): Promise<void> => {
    try {
      const deleted = await sweepMeshNodes(ctx)
      if (deleted.length > 0) console.error(`fleet: took ${deleted.length === 1 ? 'a node' : `${deleted.length} nodes`} that joined no fleet off the mesh (Headscale ${deleted.join(', ')})`)
    } catch (err) {
      console.error(`fleet: the mesh sweep failed, and runs again in a minute: ${err instanceof Error ? err.message : String(err)}`)
    }
    // S5: a fleet document this authority signed and etcd never got.
    try {
      const converged = await convergeFleetDocument(ctx.fleetSystem ?? defaultFleetSystem(), ctx.paths)
      if (converged === 'written') console.error("fleet: wrote the fleet document to the index, which was behind this authority's own copy")
      // Never written over: only this authority signs documents, so a newer
      // one in the index means this box's fleet folder was put back from an
      // older copy.
      if (converged === 'index-newer') console.error("fleet: the index holds a newer fleet document than this authority's own copy, and I leave it as it is. Was this box's fleet folder restored from an older backup?")
    } catch (err) {
      console.error(`fleet: the index does not have the newest fleet document yet, and I try again in a minute: ${err instanceof Error ? err.message : String(err)}`)
    }
    // S7: etcd's space, before anything is added to it.
    try {
      const space = await tendIndexSpace(ctx)
      if (space.defragmented.length > 0) console.error(`fleet: compacted the index and defragmented ${space.defragmented.join(', ')}${space.disarmed.length > 0 ? `, and disarmed ${space.disarmed.join(', ')}` : ''}`)
      if (space.held !== null) console.error(`fleet: the index needs its space tended (${space.alarms.join(', ') || 'a member is past half its quota'}) and I have not finished: ${space.held}`)
    } catch (err) {
      console.error(`fleet: I could not look at the index's space, and try again in a minute: ${err instanceof Error ? err.message : String(err)}`)
    }
    // F6: a leave or a removal an earlier run left part way.
    try {
      for (const line of await finishRemovals(ctx)) console.error(`fleet: ${line}`)
    } catch (err) {
      console.error(`fleet: a removal is unfinished, and I try again in a minute: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (opts.voterPass === false) return
    try {
      const pass = await promoteVoters(ctx)
      if (pass.resumed !== null) console.error(`fleet: ${pass.resumed}`)
      if (pass.promoted.length > 0) console.error(`fleet: promoted ${pass.promoted.join(' and ')} to voters${pass.windowMs !== null ? `; the fleet had two voters for ${pass.windowMs} ms` : ''}`)
    } catch (err) {
      console.error(`fleet: the voter pass failed, and runs again in a minute: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // The document, read and verified again whenever the file changes.
  let cached: { stamp: string; document: VerifiedFleetDocument } | null = null
  const currentDocument = async (fleetId: string): Promise<VerifiedFleetDocument> => {
    const stamp = fileStamp(layout.document)
    if (cached !== null && cached.stamp === stamp) return cached.document
    const document = await readLocalFleetDocument(layout.document, { fleetCa: readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate, 'utf8'), fleetId })
    if (document === null) throw new HobbyError('conflict', 'this authority holds no fleet document')
    cached = { stamp, document }
    return document
  }

  const renew = async (): Promise<void> => {
    try {
      const result = await renewAuthorityCertificates(ctx, ctx.fleetSystem ?? defaultFleetSystem())
      if (result.renewed.length > 0) console.error(`fleet: renewed this authority's ${result.renewed.join(', ')} certificates`)
      if (result.deferred.length > 0) console.error(`fleet: renewing ${result.deferred.join(', ')} waits for the index: ${result.reason ?? ''}`)
    } catch (err) {
      console.error(`fleet: the certificate renewal check failed, and runs again in an hour: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const start = async (): Promise<FleetListenerState> => {
    const record = readAuthorityRecord(layout)
    if (record === null || !isFinished(record) || record.meshIp === undefined || record.fleetId === undefined) {
      return { running: false, url: null, reason: 'this box is not a finished fleet authority yet' }
    }
    const files = certPaths(layout, 'listener')
    if (!existsSync(files.cert) || !existsSync(files.key) || !existsSync(layout.document)) {
      return { running: false, url: null, reason: 'the listener certificate or the fleet document is missing' }
    }
    // An authority made before F3: its etcd onto etcd.env and its server
    // certificate onto the shared name, before anything dials etcd with it.
    try {
      const moved = await migrateAuthorityEtcd(ctx.paths, ctx.fleetSystem ?? defaultFleetSystem())
      if (moved.changed.length > 0) console.error(`fleet: moved this authority's etcd to F3's settings: ${moved.changed.join(', ')}`)
    } catch (err) {
      console.error(`fleet: ${err instanceof Error ? err.message : String(err)}${err instanceof HobbyError && err.hint !== undefined ? ` (${err.hint})` : ''}`)
    }
    // Renewal first, so a listener started on an expiring certificate
    // starts on the renewed one.
    await renew()
    const fleetId = record.fleetId
    try {
      listener = await startFleetListener({
        host: record.meshIp,
        port,
        certFile: files.cert,
        keyFile: files.key,
        caFile: caFiles(ctx.paths.fleetCaDir, 'fleet').certificate,
        document: () => currentDocument(fleetId),
        selfId: AUTHORITY_NODE_ID,
        routes: [...FLEET_ROUTES, ...authorityRoutes(ctx)],
      })
    } catch (err) {
      return { running: false, url: null, reason: `it could not listen on ${urlOf(record.meshIp, port)}: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (closed) {
      await listener.close()
      listener = null
      return { running: false, url: null, reason: 'the daemon is stopping' }
    }
    timer = setInterval(() => void renew(), opts.renewEveryMs ?? RENEW_CHECK_EVERY_MS)
    timer.unref()
    sweepTimer = setInterval(() => void sweep(), opts.sweepEveryMs ?? SWEEP_EVERY_MS)
    sweepTimer.unref()
    return { running: true, url: urlOf(record.meshIp, listener.port), reason: null }
  }

  return {
    state: () => state,
    async refresh() {
      if (listener !== null || closed) return state
      if (starting === null) {
        starting = start()
          // Never a rejection: a fleet file that cannot be read, or anything
          // else wrong with the fleet part, is this state's reason, and the
          // daemon goes on serving the box's own projects (S4).
          .catch((err: unknown): FleetListenerState => ({ running: false, url: null, reason: `the fleet part of this box is off: ${err instanceof Error ? err.message : String(err)}` }))
          .then((next) => {
            state = next
            return next
          })
          .finally(() => {
            starting = null
          })
      }
      return starting
    },
    async stop() {
      if (timer !== null) clearInterval(timer)
      if (sweepTimer !== null) clearInterval(sweepTimer)
      timer = null
      sweepTimer = null
      if (starting !== null) await starting.catch(() => {})
      if (listener !== null) await listener.close()
      listener = null
      state = { running: false, url: null, reason: 'this box is not the authority of a fleet yet' }
    },
    async close() {
      closed = true
      if (timer !== null) clearInterval(timer)
      if (sweepTimer !== null) clearInterval(sweepTimer)
      if (starting !== null) await starting.catch(() => {})
      if (listener !== null) await listener.close()
      listener = null
      state = { running: false, url: null, reason: 'the daemon stopped' }
    },
  }
}

// --- a data node ---------------------------------------------------------------

// A data node's fleet listener (F5, as far as F3 needs it): started once
// the box's join has finished, on its mesh IP, with the listener
// certificate the authority signed at the join, answering the member
// routes and nodeRoutes. Everything else in F5 (forwarded changes,
// assertions, the node's own certificate renewal) is not built.
export function startNodeListenerManager(ctx: DaemonContext, opts: { port?: number } = {}): FleetListenerManager {
  const port = opts.port ?? ctx.config.fleetPort ?? DEFAULT_FLEET_PORT
  const layout = fleetLayout(ctx.paths.fleetDir)
  let listener: FleetListener | null = null
  let state: FleetListenerState = { running: false, url: null, reason: 'this box has not joined a fleet' }
  let starting: Promise<FleetListenerState> | null = null
  let closed = false

  const start = async (): Promise<FleetListenerState> => {
    if (readAuthorityRecord(layout) !== null) {
      return { running: false, url: null, reason: 'this daemon is not in authority mode (HOBBY_FLEET_ROLE=authority)' }
    }
    const record = readJoinRecord(layout)
    if (!isJoined(record) || record?.nodeId === undefined || record.meshIp === undefined || record.fleetId === undefined) {
      return { running: false, url: null, reason: 'this box has not joined a fleet' }
    }
    const { nodeId, meshIp, fleetId } = record
    const files = certPaths(layout, 'listener')
    if (!existsSync(files.cert) || !existsSync(files.key) || !existsSync(layout.document) || !existsSync(layout.nodeFleetCa)) {
      return { running: false, url: null, reason: 'the listener certificate, the fleet CA or the fleet document is missing' }
    }
    // A voter whose etcd.env is from before auto-compaction (S7).
    try {
      const moved = await migrateVoterEtcd(ctx.paths, ctx.fleetSystem ?? defaultFleetSystem())
      if (moved.changed.length > 0) console.error(`fleet: turned on auto-compaction for this voter's etcd: ${moved.changed.join(', ')}`)
    } catch (err) {
      console.error(`fleet: ${err instanceof Error ? err.message : String(err)}`)
    }
    let cached: { stamp: string; document: VerifiedFleetDocument } | null = null
    const document = async (): Promise<VerifiedFleetDocument> => {
      const stamp = fileStamp(layout.document)
      if (cached !== null && cached.stamp === stamp) return cached.document
      const doc = await readLocalFleetDocument(layout.document, { fleetCa: readFileSync(layout.nodeFleetCa, 'utf8'), fleetId })
      if (doc === null) throw new HobbyError('conflict', 'this node holds no fleet document')
      cached = { stamp, document: doc }
      return doc
    }
    try {
      listener = await startFleetListener({
        host: meshIp,
        port,
        certFile: files.cert,
        keyFile: files.key,
        caFile: layout.nodeFleetCa,
        document,
        selfId: nodeId,
        routes: [...FLEET_ROUTES, ...nodeRoutes(ctx)],
      })
    } catch (err) {
      return { running: false, url: null, reason: `it could not listen on ${urlOf(meshIp, port)}: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (closed) {
      await listener.close()
      listener = null
      return { running: false, url: null, reason: 'the daemon is stopping' }
    }
    return { running: true, url: urlOf(meshIp, listener.port), reason: null }
  }

  return {
    state: () => state,
    async refresh() {
      if (listener !== null || closed) return state
      if (starting === null) {
        starting = start()
          // Never a rejection: a fleet file that cannot be read, or anything
          // else wrong with the fleet part, is this state's reason, and the
          // daemon goes on serving the box's own projects (S4).
          .catch((err: unknown): FleetListenerState => ({ running: false, url: null, reason: `the fleet part of this box is off: ${err instanceof Error ? err.message : String(err)}` }))
          .then((next) => {
            state = next
            return next
          })
          .finally(() => {
            starting = null
          })
      }
      return starting
    },
    async stop() {
      if (starting !== null) await starting.catch(() => {})
      if (listener !== null) await listener.close()
      listener = null
      state = { running: false, url: null, reason: 'this box has not joined a fleet' }
    },
    async close() {
      closed = true
      if (starting !== null) await starting.catch(() => {})
      if (listener !== null) await listener.close()
      listener = null
      state = { running: false, url: null, reason: 'the daemon stopped' }
    },
  }
}
