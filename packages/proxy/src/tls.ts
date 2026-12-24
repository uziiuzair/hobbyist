// TLS termination for the Postgres wire proxy. ADR 0019.
//
// Postgres negotiates TLS in-band: the client sends an SSLRequest in the
// clear, the server answers one byte, 'S', and only then does the TLS
// handshake start, on the same TCP connection. The obvious implementation is
// to wrap the accepted socket in place with `new tls.TLSSocket(socket,
// { isServer: true })`. That works under Node and hangs under Bun (measured,
// Bun 1.3.14: the client's ClientHello is never answered), and the daemon
// runs on Bun (ADR 0006).
//
// So the handshake happens somewhere Bun does support: a real
// `tls.createServer` listening on an ephemeral loopback port. After the 'S',
// the proxy pipes the raw client socket into that server, and the server
// hands each decrypted connection back to the proxy's ordinary connection
// handler, which reads the startup packet as if TLS had never happened. The
// extra hop is a loopback copy per byte, which is nothing next to a network.
//
// Certificate renewal. certbot replaces the files behind a stable path.
// `server.setSecureContext()` is the documented way to pick that up, and it
// is also a no-op under Bun (measured, same version: the old certificate is
// still served after the call). So a changed certificate gets a new inner
// server instead, started beside the old one, which stops accepting and
// drains. The files are checked on each new TLS connection, by modification
// time, which costs two stat calls and nothing more.

import { statSync, readFileSync } from 'node:fs'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'

// Matches proxy.ts's grace for the same purpose.
const FORCE_CLOSE_GRACE_MS = 1000

export interface ProxyTlsFiles {
  certFile: string
  keyFile: string
}

// Asking every client for a certificate, for the fleet listener
// (packages/cli/src/daemon/fleet/listener.ts). The handshake never fails for
// want of one: `rejectUnauthorized` is off, and the caller reads
// `authorized`, `authorizationError` and `getPeerCertificate()` on the
// socket and decides after the handshake, as the fleet spec asks. The
// Postgres proxy never sets this.
export interface ClientCertificateOptions {
  // PEM of the CA client certificates are checked against.
  caFile: string
}

interface Inner {
  server: tls.Server
  port: number
  // The pair of modification times this server was built from, so a check
  // can tell whether the files on disk are still the ones being served.
  stamp: string
}

function stampOf(files: ProxyTlsFiles, clients?: ClientCertificateOptions): string {
  const stamp = `${statSync(files.certFile).mtimeMs}:${statSync(files.keyFile).mtimeMs}`
  return clients === undefined ? stamp : `${stamp}:${statSync(clients.caFile).mtimeMs}`
}

// Async so every failure is a rejection. The stat, the reads and
// tls.createServer all throw synchronously (a key that does not match its
// certificate throws from createServer), and a synchronous throw here would
// escape refresh's .catch and reach the client as an internal error instead
// of leaving the old certificate in service.
async function startInner(files: ProxyTlsFiles, onConnection: (socket: tls.TLSSocket) => void, clients?: ClientCertificateOptions): Promise<Inner> {
  // Stamp before reading, so a renewal landing between the two reads makes
  // the stamp look stale and the next check rebuilds, rather than the
  // reverse, which would serve an old certificate under a new stamp forever.
  const stamp = stampOf(files, clients)
  // Read synchronously and let a bad file throw here: a certificate that
  // cannot be loaded at startup is a configuration error the operator has
  // to see, not a proxy that quietly serves plaintext instead.
  const server = tls.createServer(
    {
      cert: readFileSync(files.certFile),
      key: readFileSync(files.keyFile),
      minVersion: 'TLSv1.2',
      ...(clients === undefined ? {} : { ca: readFileSync(clients.caFile), requestCert: true, rejectUnauthorized: false }),
    },
    onConnection
  )
  return await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      // Same reasoning as the outer server in proxy.ts: a listener must stay
      // attached, or an accept-level error takes the whole process down.
      server.on('error', () => {})
      // A failed handshake (a scanner, a client that rejects the
      // certificate) arrives here, not on any socket the proxy holds.
      server.on('tlsClientError', () => {})
      const address = server.address()
      resolve({ server, port: typeof address === 'object' && address !== null ? address.port : 0, stamp })
    })
  })
}

// Holds what a socket sends until it is piped somewhere. pause() alone is
// not enough: under Bun (1.3.5 on macOS, 1.3.14 on Linux) a paused socket
// still drops what arrives before pipe(), so a ClientHello sent while the
// upstream connection was being made was lost and the handshake hung. A
// 'data' listener keeps every chunk on both runtimes, and the returned
// function writes them out and pipes the rest.
export function holdUntilPiped(client: Duplex): (upstream: Duplex) => void {
  const held: Buffer[] = []
  const hold = (chunk: Buffer): void => {
    held.push(chunk)
  }
  client.on('data', hold)
  return (upstream) => {
    client.off('data', hold)
    for (const chunk of held.splice(0)) upstream.write(chunk)
    client.pipe(upstream)
  }
}

// One end of a loopback connection as a map key, the same text from the
// side that dialled (local) and the side that accepted (remote).
function endKey(address: string | undefined, port: number | undefined): string | null {
  if (address === undefined || port === undefined) return null
  return `${address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address}:${port}`
}

export interface TlsTerminator<C = unknown> {
  // Called after the proxy has written 'S'. Takes over the socket: pipes it
  // to the inner TLS server, whose decrypted connection arrives at the
  // onConnection handler given to startTlsTerminator, with `context`.
  relay(client: Duplex, context: C): void
  close(): Promise<void>
}

// `context` is what the caller knows about the outer connection and the
// inner one cannot: the inner server sees every connection as coming from
// the relay on 127.0.0.1, so the real client address (the IP allowlist,
// access.ts) would be lost here. Recorded against the relay's local address
// and port, which is the inner server's view of the remote end, before a
// byte of the handshake is sent; the same pattern serverless.ts uses for
// its own relay. The address is part of the key because on Linux every
// 127.x.y.z is local: a process that connected from 127.0.0.2 with the port
// number of a relay still in its handshake would otherwise be handed that
// relay's context (the fleet review of 2026-12-24, S3). The same address
// and port cannot be held by two connections to one server at once.
// A connection whose record is missing gets undefined, which the proxy
// treats as an unknown client.
export async function startTlsTerminator<C = unknown>(
  files: ProxyTlsFiles,
  onConnection: (socket: tls.TLSSocket, context: C | undefined) => void,
  clients?: ClientCertificateOptions
): Promise<TlsTerminator<C>> {
  const contexts = new Map<string, C>()
  const deliver = (socket: tls.TLSSocket): void => {
    const key = endKey(socket.remoteAddress, socket.remotePort)
    const context = key === null ? undefined : contexts.get(key)
    if (key !== null) contexts.delete(key)
    onConnection(socket, context)
  }
  let current = await startInner(files, deliver, clients)
  let rebuilding: Promise<void> | null = null
  let closed = false

  // Rebuilds when the files changed since `current` was built. Failures keep
  // the old server: a renewal caught halfway (one file replaced, the other
  // not yet) is a pair that does not match, and the next connection will
  // try again once both are in place.
  const refresh = (): Promise<void> => {
    if (rebuilding !== null) return rebuilding
    let stamp: string
    try {
      stamp = stampOf(files, clients)
    } catch {
      return Promise.resolve()
    }
    if (stamp === current.stamp) return Promise.resolve()
    rebuilding = startInner(files, deliver, clients)
      .then((next) => {
        if (closed) {
          next.server.close()
          return
        }
        const old = current
        current = next
        old.server.close()
      })
      .catch(() => {})
      .finally(() => {
        rebuilding = null
      })
    return rebuilding
  }

  return {
    relay(client: Duplex, context: C): void {
      // Held before anything asynchronous: the client sends its
      // ClientHello the moment it reads the 'S' (holdUntilPiped says why
      // pause() is not enough).
      const pipeTo = holdUntilPiped(client)
      refresh().then(() => {
        const upstream = net.createConnection({ host: '127.0.0.1', port: current.port })
        let key: string | null = null
        const forget = (): void => {
          if (key !== null) contexts.delete(key)
        }
        const finish = (): void => {
          forget()
          client.destroy()
          upstream.destroy()
        }
        client.on('error', finish)
        upstream.on('error', finish)
        client.on('close', () => upstream.destroy())
        // end() then a forced destroy, for the same reason proxy.ts's
        // sendErrorAndClose has one: a peer that never acknowledges the FIN
        // would hold this socket half-open and keep server.close() from
        // resolving.
        upstream.on('close', () => {
          client.end()
          setTimeout(() => client.destroy(), FORCE_CLOSE_GRACE_MS).unref()
        })
        upstream.once('connect', () => {
          key = endKey(upstream.localAddress, upstream.localPort)
          if (key !== null) contexts.set(key, context)
          pipeTo(upstream)
          upstream.pipe(client)
        })
        upstream.once('close', forget)
      })
    },
    async close(): Promise<void> {
      closed = true
      await new Promise<void>((resolve) => current.server.close(() => resolve()))
    },
  }
}

// Loopback peers are the one place plaintext stays allowed once TLS is on:
// a password that never leaves the machine has nothing to be sniffed from,
// and `hobby connect` and apps on the same box should not need certificates
// for a hostname that resolves elsewhere.
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  return address.startsWith('127.') || address === '::1' || address.startsWith('::ffff:127.')
}
