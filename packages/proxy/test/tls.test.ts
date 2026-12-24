// TLS termination at the Postgres proxy, ADR 0019. Real sockets, a real TLS
// handshake, and a fake upstream that records what arrives, same approach as
// proxy.test.ts. These run under node --test; the daemon runs under Bun, and
// the whole reason tls.ts relays to an inner server is a Bun gap, so a Bun
// run against a real daemon is part of verifying this and is not replaced by
// these tests.

import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, utimesSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tls from 'node:tls'
import { test } from 'node:test'
import {
  ActivityTracker,
  buildStartupPacket,
  CANCEL_REQUEST_CODE,
  isLoopbackAddress,
  SSL_REQUEST_CODE,
  startPgProxy,
  type ProxyDeps,
} from '../src/index.js'
import { PairSide } from '../src/socket-pair.js'
import { ALPN_PROTOCOLS, startTlsTerminator } from '../src/tls.js'

// Compiled to dist/test, the fixtures stay in test/fixtures.
const FIXTURES = fileURLToPath(new URL('../../test/fixtures/', import.meta.url))

function fixtureFiles(name: 'first' | 'second'): { certFile: string; keyFile: string } {
  return { certFile: join(FIXTURES, `${name}.crt`), keyFile: join(FIXTURES, `${name}.key`) }
}

function sslRequestBytes(): Buffer {
  const buf = Buffer.alloc(8)
  buf.writeInt32BE(8, 0)
  buf.writeInt32BE(SSL_REQUEST_CODE, 4)
  return buf
}

function extractSqlState(buf: Buffer): string | null {
  const cIndex = buf.indexOf(Buffer.from('C', 'ascii'))
  if (cIndex === -1) return null
  const end = buf.indexOf(0, cIndex + 1)
  return end === -1 ? null : buf.toString('ascii', cIndex + 1, end)
}

function readAll(socket: net.Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('close', () => resolve(Buffer.concat(chunks)))
    socket.on('error', reject)
  })
}

function connectClient(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

// SSLRequest, expect 'S', then a TLS handshake on the same socket. Resolves
// with the TLS socket and the common name of the certificate it was served.
async function negotiateTls(port: number): Promise<{ socket: tls.TLSSocket; commonName: string }> {
  const raw = await connectClient(port)
  raw.write(sslRequestBytes())
  const answer = await new Promise<Buffer>((resolve) => raw.once('data', resolve))
  assert.deepEqual(answer, Buffer.from('S', 'ascii'))
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ socket: raw, rejectUnauthorized: false }, () => {
      resolve({ socket, commonName: String(socket.getPeerCertificate().subject.CN) })
    })
    socket.once('error', reject)
  })
}

// A TLS handshake on an established connection, offering `alpn` (no ALPN
// extension at all when undefined). `direct` is PostgreSQL 17's direct SSL,
// and what an https:// or wss:// client does: the ClientHello is the first
// thing sent. Otherwise an SSLRequest goes first and 'S' is awaited.
async function handshakeOffering(port: number, alpn: string[] | undefined, direct: boolean): Promise<tls.TLSSocket> {
  const raw = await connectClient(port)
  if (!direct) {
    raw.write(sslRequestBytes())
    const answer = await new Promise<Buffer>((resolve) => raw.once('data', resolve))
    assert.deepEqual(answer, Buffer.from('S', 'ascii'))
  }
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ socket: raw, rejectUnauthorized: false, ...(alpn === undefined ? {} : { ALPNProtocols: alpn }) }, () =>
      resolve(socket)
    )
    socket.once('error', (err) => {
      raw.destroy()
      reject(err)
    })
  })
}

// A fake upstream that records the first bytes of the first connection.
function startFakeUpstream(): Promise<{ port: number; firstBytes: Promise<Buffer>; dials: () => number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    let dials = 0
    let onFirst: (b: Buffer) => void = () => {}
    const firstBytes = new Promise<Buffer>((res) => {
      onFirst = res
    })
    const server = net.createServer((socket) => {
      dials++
      socket.once('data', onFirst)
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        port: typeof address === 'object' && address !== null ? address.port : 0,
        firstBytes,
        dials: () => dials,
        close: () =>
          new Promise((res) => {
            server.close(() => res())
          }),
      })
    })
  })
}

function depsFor(upstreamPort: number): ProxyDeps {
  return {
    resolve: async () => ({ resourceId: 'r1', host: '127.0.0.1', port: upstreamPort, state: 'running', database: 'blog' }),
    wake: async () => {},
    activity: new ActivityTracker(),
  }
}

test('with a certificate, SSLRequest gets S and the startup packet inside TLS is routed', async () => {
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({ port: 0, deps: depsFor(upstream.port), wakeTimeoutMs: 1000, tls: fixtureFiles('first') })
  try {
    const { socket, commonName } = await negotiateTls(proxy.port)
    assert.equal(commonName, 'first.test')
    socket.write(buildStartupPacket({ user: 'alice', database: 'blog' }))
    const forwarded = await upstream.firstBytes
    assert.ok(forwarded.includes(Buffer.from('alice\0')), 'the upstream received the decrypted startup packet')
    socket.destroy()
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

test('with a certificate, a plaintext startup from another machine is refused with 28000 and nothing is dialed', async () => {
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({
    port: 0,
    deps: depsFor(upstream.port),
    wakeTimeoutMs: 1000,
    tls: fixtureFiles('first'),
    plaintextAllowed: () => false,
  })
  try {
    const client = await connectClient(proxy.port)
    client.write(buildStartupPacket({ user: 'alice', database: 'blog' }))
    const response = await readAll(client)
    assert.equal(response[0], 0x45)
    assert.equal(extractSqlState(response), '28000')
    assert.ok(response.includes(Buffer.from('sslmode=require')), 'the error says how to fix it')
    assert.equal(upstream.dials(), 0)
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

test('with a certificate, a remote client that negotiates TLS is not refused', async () => {
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({
    port: 0,
    deps: depsFor(upstream.port),
    wakeTimeoutMs: 1000,
    tls: fixtureFiles('first'),
    plaintextAllowed: () => false,
  })
  try {
    const { socket } = await negotiateTls(proxy.port)
    socket.write(buildStartupPacket({ user: 'alice', database: 'blog' }))
    await upstream.firstBytes
    assert.equal(upstream.dials(), 1)
    socket.destroy()
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

test('with a certificate, a plaintext startup from loopback is still routed', async () => {
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({ port: 0, deps: depsFor(upstream.port), wakeTimeoutMs: 1000, tls: fixtureFiles('first') })
  try {
    const client = await connectClient(proxy.port)
    client.write(buildStartupPacket({ user: 'alice', database: 'blog' }))
    await upstream.firstBytes
    assert.equal(upstream.dials(), 1)
    client.destroy()
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

test('with a certificate, a plaintext CancelRequest from another machine is not refused with 28000', async () => {
  // libpq before 17 sends cancels in plaintext even for sslmode=require
  // sessions. An unknown key closes silently, as in proxy.test.ts; what
  // matters is that no TLS refusal comes back.
  const proxy = await startPgProxy({
    port: 0,
    deps: depsFor(1),
    wakeTimeoutMs: 1000,
    tls: fixtureFiles('first'),
    plaintextAllowed: () => false,
  })
  try {
    const client = await connectClient(proxy.port)
    const cancel = Buffer.alloc(16)
    cancel.writeInt32BE(16, 0)
    cancel.writeInt32BE(CANCEL_REQUEST_CODE, 4)
    cancel.writeInt32BE(1, 8)
    cancel.writeInt32BE(2, 12)
    client.write(cancel)
    const response = await readAll(client)
    assert.notEqual(extractSqlState(response), '28000')
  } finally {
    await proxy.close()
  }
})

// Issue #238. libpq with sslnegotiation=direct (PostgreSQL 17 and newer)
// sends its ClientHello first and requires the server to select the ALPN
// protocol `postgresql`. With nothing selected it gives up with "direct SSL
// connection was established without ALPN protocol negotiation extension".
test('direct SSL: a client offering ALPN postgresql gets it selected, and its startup packet is routed', async () => {
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({ port: 0, deps: depsFor(upstream.port), wakeTimeoutMs: 1000, tls: fixtureFiles('first') })
  try {
    const socket = await handshakeOffering(proxy.port, ['postgresql'], true)
    assert.equal(socket.alpnProtocol, 'postgresql')
    socket.write(buildStartupPacket({ user: 'alice', database: 'blog' }))
    const forwarded = await upstream.firstBytes
    assert.ok(forwarded.includes(Buffer.from('alice\0')), 'the upstream received the decrypted startup packet')
    socket.destroy()
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

// libpq 17 and newer offer `postgresql` on the classic path too.
test('SSLRequest: a client offering ALPN postgresql gets it selected, and its startup packet is routed', async () => {
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({ port: 0, deps: depsFor(upstream.port), wakeTimeoutMs: 1000, tls: fixtureFiles('first') })
  try {
    const socket = await handshakeOffering(proxy.port, ['postgresql'], false)
    assert.equal(socket.alpnProtocol, 'postgresql')
    socket.write(buildStartupPacket({ user: 'alice', database: 'blog' }))
    const forwarded = await upstream.firstBytes
    assert.ok(forwarded.includes(Buffer.from('alice\0')))
    socket.destroy()
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

// Every client older than PostgreSQL 17, and every driver that never sends
// the extension. Advertising ALPN must not cost them the connection.
for (const direct of [false, true]) {
  test(`${direct ? 'direct SSL' : 'SSLRequest'}: a client offering no ALPN still connects, with no protocol selected`, async () => {
    const upstream = await startFakeUpstream()
    const proxy = await startPgProxy({ port: 0, deps: depsFor(upstream.port), wakeTimeoutMs: 1000, tls: fixtureFiles('first') })
    try {
      const socket = await handshakeOffering(proxy.port, undefined, direct)
      assert.equal(socket.alpnProtocol, false)
      socket.write(buildStartupPacket({ user: 'alice', database: 'blog' }))
      const forwarded = await upstream.firstBytes
      assert.ok(forwarded.includes(Buffer.from('alice\0')))
      socket.destroy()
    } finally {
      await proxy.close()
      await upstream.close()
    }
  })
}

// The serverless driver's https:// and wss:// clients share the terminator
// (serverless.ts). A browser or curl offers h2 and http/1.1, and must be
// given the one the serverless front speaks rather than be refused.
test('direct TLS: an https client offering h2 and http/1.1 gets http/1.1', async () => {
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({ port: 0, deps: depsFor(upstream.port), wakeTimeoutMs: 1000, tls: fixtureFiles('first') })
  try {
    const socket = await handshakeOffering(proxy.port, ['h2', 'http/1.1'], true)
    assert.equal(socket.alpnProtocol, 'http/1.1')
    socket.destroy()
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

test('a client offering both gets postgresql, the server preference', async () => {
  assert.deepEqual(ALPN_PROTOCOLS, ['postgresql', 'http/1.1'])
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({ port: 0, deps: depsFor(upstream.port), wakeTimeoutMs: 1000, tls: fixtureFiles('first') })
  try {
    const socket = await handshakeOffering(proxy.port, ['http/1.1', 'postgresql'], true)
    assert.equal(socket.alpnProtocol, 'postgresql')
    socket.destroy()
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

// The one case where the runtimes differ (tls.ts, ALPN_PROTOCOLS). Under
// Node the handshake fails with the fatal alert RFC 7301 section 3.2
// requires, which is what a PostgreSQL server does too. Under Bun it
// completes with nothing selected. What holds on both, and is the property
// the Postgres protocol's ALPN requirement exists for: the client is never
// told a protocol it did not offer was agreed, and nothing reaches Postgres
// from the failed handshake.
test('a client offering only another protocol is never given a selection', async () => {
  const upstream = await startFakeUpstream()
  const proxy = await startPgProxy({ port: 0, deps: depsFor(upstream.port), wakeTimeoutMs: 1000, tls: fixtureFiles('first') })
  try {
    for (const direct of [true, false]) {
      const outcome = await handshakeOffering(proxy.port, ['h2'], direct).then(
        (socket) => {
          const selected = socket.alpnProtocol
          socket.destroy()
          return { selected }
        },
        (err: NodeJS.ErrnoException) => ({ refused: err.code })
      )
      if (process.versions.bun === undefined) {
        assert.deepEqual(outcome, { refused: 'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL' })
      } else {
        assert.deepEqual(outcome, { selected: false })
      }
    }
    assert.equal(upstream.dials(), 0)
    // A refused handshake leaves the proxy serving.
    const next = await handshakeOffering(proxy.port, ['postgresql'], true)
    assert.equal(next.alpnProtocol, 'postgresql')
    next.destroy()
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

test('a replaced certificate is served to the next connection without a restart', async () => {
  const dir = join(tmpdir(), `hobby-tls-test-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  const files = { certFile: join(dir, 'cert.pem'), keyFile: join(dir, 'key.pem') }
  copyFileSync(fixtureFiles('first').certFile, files.certFile)
  copyFileSync(fixtureFiles('first').keyFile, files.keyFile)

  const proxy = await startPgProxy({ port: 0, deps: depsFor(1), wakeTimeoutMs: 1000, tls: files })
  try {
    const before = await negotiateTls(proxy.port)
    assert.equal(before.commonName, 'first.test')
    before.socket.destroy()

    // What a certbot renewal does to the live path, with the modification
    // time pushed forward explicitly so a fast filesystem cannot land both
    // writes in the same timestamp.
    copyFileSync(fixtureFiles('second').certFile, files.certFile)
    copyFileSync(fixtureFiles('second').keyFile, files.keyFile)
    const later = new Date(Date.now() + 5000)
    utimesSync(files.certFile, later, later)
    utimesSync(files.keyFile, later, later)

    const after = await negotiateTls(proxy.port)
    assert.equal(after.commonName, 'second.test')
    after.socket.destroy()
  } finally {
    await proxy.close()
  }
})

test('a renewal caught halfway keeps serving the old certificate, then swaps once both files are in place', async () => {
  const dir = join(tmpdir(), `hobby-tls-test-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  const files = { certFile: join(dir, 'cert.pem'), keyFile: join(dir, 'key.pem') }
  copyFileSync(fixtureFiles('first').certFile, files.certFile)
  copyFileSync(fixtureFiles('first').keyFile, files.keyFile)

  const proxy = await startPgProxy({ port: 0, deps: depsFor(1), wakeTimeoutMs: 1000, tls: files })
  try {
    // The new certificate is on disk, its key is not yet: a pair that does
    // not match, which tls.createServer refuses.
    copyFileSync(fixtureFiles('second').certFile, files.certFile)
    const later = new Date(Date.now() + 5000)
    utimesSync(files.certFile, later, later)

    const during = await negotiateTls(proxy.port)
    assert.equal(during.commonName, 'first.test')
    during.socket.destroy()

    copyFileSync(fixtureFiles('second').keyFile, files.keyFile)
    const evenLater = new Date(Date.now() + 10000)
    utimesSync(files.certFile, evenLater, evenLater)
    utimesSync(files.keyFile, evenLater, evenLater)

    const after = await negotiateTls(proxy.port)
    assert.equal(after.commonName, 'second.test')
    after.socket.destroy()
  } finally {
    await proxy.close()
  }
})

test('a certificate that cannot be read fails startPgProxy instead of serving plaintext', async () => {
  await assert.rejects(
    startPgProxy({
      port: 0,
      deps: depsFor(1),
      wakeTimeoutMs: 1000,
      tls: { certFile: '/nonexistent/cert.pem', keyFile: '/nonexistent/key.pem' },
    })
  )
})

test('isLoopbackAddress', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('127.8.9.10'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('100.89.160.46'), false)
  assert.equal(isLoopbackAddress('::ffff:147.182.214.35'), false)
  assert.equal(isLoopbackAddress(undefined), false)
})

// Bun (1.3.5 on macOS, 1.3.14 on Linux) does not hold what arrives on a
// paused socket that has never flowed: the bytes are emitted with no 'data'
// listener and lost. Node holds them, so a plain socket under node --test
// cannot show the bug. This side behaves the way Bun's socket does: while
// paused, a chunk is emitted straight away rather than buffered.
class DropsWhilePaused extends PairSide {
  override push(chunk: unknown, encoding?: BufferEncoding): boolean {
    if (chunk !== null && this.isPaused()) {
      this.emit('data', chunk)
      return true
    }
    return super.push(chunk, encoding)
  }
}

test('relay keeps a ClientHello that arrives before the inner connection is up, even on a socket that drops data while paused', async () => {
  const terminator = await startTlsTerminator(fixtureFiles('first'), (socket) => socket.end())
  const client = new PairSide()
  const server = new DropsWhilePaused()
  client.other = server
  server.other = client
  try {
    // Relayed before a byte has arrived, then the ClientHello is written at
    // once: it lands while the relay is still connecting to the inner server.
    terminator.relay(server, undefined)
    const handshake = new Promise<void>((resolve, reject) => {
      const socket = tls.connect({ socket: client as unknown as net.Socket, rejectUnauthorized: false }, () => {
        socket.destroy()
        resolve()
      })
      socket.once('error', reject)
    })
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the TLS handshake never completed: the ClientHello was lost')), 2000)
    })
    await Promise.race([handshake, timeout]).finally(() => clearTimeout(timer))
  } finally {
    client.destroy()
    await terminator.close()
  }
})
