// A daemon calling another node's fleet listener
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F5 "The fleet
// listener"): HTTPS to `https://<mesh IP>:<port>`, trusting the fleet CA
// only, and checking the server is the member it should be before a byte
// of the request is sent. F2 uses it for the join (step 3, no client
// certificate, the invite secret in the body) and the confirmation at the
// end of step 7 (the node's new client certificate).
//
// The check, F1 "Certificates" and F2 step 3: the server's certificate
// chains to the pinned fleet CA (OpenSSL, through `ca` and
// rejectUnauthorized), names the mesh IP that was dialled in its SAN, and
// has as its common name the member expected there (`authority` for the
// join).
//
// Why a TLS socket and a request written by hand rather than node:https or
// fetch, checked under Bun 1.3.5 on 2026-12-15 against a Node HTTPS server
// (the probes are described in the spec's amendment of that date):
//   - Bun's https.request honours `ca` but never calls checkServerIdentity,
//     so a certificate for another member of the fleet would be accepted
//     and the secret sent to it.
//   - Bun's fetch calls checkServerIdentity, but sends the body before it
//     does, and accepted a server whose certificate did not chain to the
//     `tls.ca` it was given.
//   - Bun's node:http ignores `createConnection`, so an HTTP client cannot
//     be handed a socket that was checked first.
// tls.connect works the same in both runtimes: `authorized` is OpenSSL's
// verdict against `ca`, and getPeerCertificate() gives the subject and SAN.
// So the request is written only once those are checked, as one HTTP/1.1
// request with `Connection: close`, and the answer read until its
// Content-Length is in, or the connection ends. The fleet listener always
// answers with a Content-Length (listener.ts `send`), which is the only
// framing read here.

import { X509Certificate } from 'node:crypto'
import tls from 'node:tls'
import { HobbyError } from '@hobby.sh/core'

export interface FleetHttpRequest {
  // The mesh IP dialled. The server's certificate must name it.
  host: string
  port: number
  method: 'GET' | 'POST'
  path: string
  // The fleet CA, PEM: the only certificate the server may chain to.
  caPem: string
  // The common name the server's certificate must carry: `authority`, or a
  // node id.
  expect: string
  // A client certificate and key, PEM. None for the join.
  client?: { certPem: string; keyPem: string }
  body?: unknown
  timeoutMs?: number
}

export interface FleetHttpResponse {
  status: number
  body: unknown
}

export type FleetHttp = (request: FleetHttpRequest) => Promise<FleetHttpResponse>

const MAX_RESPONSE_BYTES = 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000

// What is wrong with the server's certificate, or null when it is the one
// expected. Exported for tests.
export function checkServerCertificate(der: Uint8Array | null, host: string, expect: string): string | null {
  if (der === null || der.length === 0) return 'it sent no certificate'
  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(der)
  } catch {
    return 'its certificate could not be read'
  }
  const commonName = /(?:^|\n)CN=([^\n]*)/.exec(certificate.subject)?.[1]
  if (commonName !== expect) return `its certificate names ${commonName ?? 'nobody'}, not ${expect}`
  if (certificate.checkIP(host) === undefined) return `its certificate does not name ${host}`
  return null
}

function parseResponse(raw: Buffer): FleetHttpResponse {
  const end = raw.indexOf('\r\n\r\n')
  if (end < 0) throw new Error('the answer had no end of headers')
  const head = raw.subarray(0, end).toString('latin1').split('\r\n')
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(head[0] ?? '')
  if (status === null) throw new Error(`the answer did not start with an HTTP status line: ${(head[0] ?? '').slice(0, 80)}`)
  const headers = new Map<string, string>()
  for (const line of head.slice(1)) {
    const colon = line.indexOf(':')
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
  }
  if (headers.has('transfer-encoding')) throw new Error('the answer was chunked, which the fleet listener never sends')
  let body = raw.subarray(end + 4)
  const length = headers.get('content-length')
  if (length !== undefined) {
    const n = Number(length)
    if (!Number.isSafeInteger(n) || n < 0 || n > body.length) throw new Error('the answer was cut short')
    body = body.subarray(0, n)
  }
  const text = body.toString('utf8')
  if (text.length === 0) return { status: Number(status[1]), body: null }
  try {
    return { status: Number(status[1]), body: JSON.parse(text) as unknown }
  } catch {
    throw new Error(`the answer was not JSON: ${text.slice(0, 120)}`)
  }
}

// One request. Rejects with a HobbyError when the server is not the one
// expected (nothing was sent) or cannot be reached; an HTTP error status is
// an answer, not a rejection.
export const fleetRequest: FleetHttp = (request) => {
  const where = `${request.host}:${request.port}`
  return new Promise<FleetHttpResponse>((resolve, reject) => {
    let settled = false
    const chunks: Buffer[] = []
    let size = 0
    const done = (err: Error | null, value?: FleetHttpResponse): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err !== null) reject(err)
      else resolve(value as FleetHttpResponse)
    }
    const socket = tls.connect({
      host: request.host,
      port: request.port,
      ca: request.caPem,
      // OpenSSL's verdict is read below rather than failing the handshake,
      // so the refusal can say why. Nothing is written unless it is good.
      rejectUnauthorized: false,
      // The name is checked below, by checkServerCertificate, in both
      // runtimes; Node would otherwise fold a name mismatch into
      // `authorized`, and Bun never calls this.
      checkServerIdentity: () => undefined,
      // No SNI: the server is dialled by IP, and Bun refuses an IP there.
      ...(request.client !== undefined ? { cert: request.client.certPem, key: request.client.keyPem } : {}),
    })
    const timer = setTimeout(
      () => done(new HobbyError('runtime_unavailable', `the fleet listener at ${where} did not answer within ${(request.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000} seconds`)),
      request.timeoutMs ?? DEFAULT_TIMEOUT_MS
    )
    timer.unref?.()
    socket.once('secureConnect', () => {
      if (!socket.authorized) {
        done(new HobbyError('conflict', `the server at ${where} is not of this fleet: its certificate does not chain to the fleet CA (${String(socket.authorizationError ?? 'not verified')})`, 'check the token, or that the authority is the one that made it'))
        return
      }
      // `true`: Bun answers getPeerCertificate(false) with an empty object
      // (1.3.5 and 1.3.14), and `true` gives the leaf's raw DER in both.
      const peer = socket.getPeerCertificate(true) as { raw?: Buffer } | null
      const wrong = checkServerCertificate(peer?.raw !== undefined ? new Uint8Array(peer.raw) : null, request.host, request.expect)
      if (wrong !== null) {
        done(new HobbyError('conflict', `the server at ${where} is not ${request.expect} of this fleet: ${wrong}`))
        return
      }
      const payload = request.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(request.body))
      const head = [
        `${request.method} ${request.path} HTTP/1.1`,
        `Host: ${request.host.includes(':') ? `[${request.host}]` : request.host}:${request.port}`,
        'Accept: application/json',
        ...(request.body === undefined ? [] : ['Content-Type: application/json']),
        `Content-Length: ${payload.length}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n')
      socket.write(Buffer.concat([Buffer.from(head, 'latin1'), payload]))
    })
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_RESPONSE_BYTES) {
        done(new HobbyError('runtime_unavailable', `the fleet listener at ${where} sent more than ${MAX_RESPONSE_BYTES} bytes`))
        return
      }
      chunks.push(chunk)
      // Done once Content-Length bytes are in: Bun's HTTP server (1.3.14,
      // the fleet listener's internal server) can keep the connection open
      // after its answer even when asked to close it.
      const raw = Buffer.concat(chunks)
      const end = raw.indexOf('\r\n\r\n')
      if (end < 0) return
      const length = /\r\ncontent-length:\s*(\d+)/i.exec(raw.subarray(0, end).toString('latin1'))
      if (length !== null && raw.length - (end + 4) >= Number(length[1])) {
        try {
          done(null, parseResponse(raw))
        } catch (err) {
          done(new HobbyError('runtime_unavailable', `the fleet listener at ${where} answered badly: ${err instanceof Error ? err.message : String(err)}`))
        }
      }
    })
    socket.once('end', () => {
      try {
        done(null, parseResponse(Buffer.concat(chunks)))
      } catch (err) {
        done(new HobbyError('runtime_unavailable', `the fleet listener at ${where} answered badly: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
    socket.once('error', (err) => {
      done(new HobbyError('runtime_unavailable', `I could not reach the fleet listener at ${where}: ${err.message}`, 'is this box on the mesh, and is the authority\'s daemon running?'))
    })
  })
}
