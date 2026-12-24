// The fleet listener (ADR 0024; F5 "The fleet listener"), authority mode
// (F1, HOBBY_FLEET_ROLE=authority) and the authority's own certificate
// renewal (F1 "Renewal"). The listener is real, on 127.0.0.1 standing in
// for the mesh address, with certificates from the fleet's own CA code;
// everything outside the daemon is a fake (fleet-fakes.ts).

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { request } from 'node:https'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolveConfig } from '@hobby.sh/core'
import { run, type Io } from '../src/cli/main.js'
import type { DaemonContext } from '../src/daemon/context.js'
import { startDaemon } from '../src/daemon/server.js'
import { certPaths } from '../src/daemon/fleet/authority.js'
import { caFiles } from '../src/daemon/fleet/ca-store.js'
import { certificateToPem, createCa, generateLeafKeys, issueCertificate, parseCertificate, privateKeyToPem } from '../src/daemon/fleet/ca.js'
import { certificateFingerprint, readLocalFleetDocument, type FleetDocument } from '../src/daemon/fleet/document.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import { identifyCaller, rewriteRequestHead, startFleetListener, startFleetListenerManager, type FleetListenerManager } from '../src/daemon/fleet/listener.js'
import { isDueForRenewal, renewAuthorityCertificates } from '../src/daemon/fleet/renewal.js'
import { fakeFleet, type FakeFleet } from './fleet-fakes.js'
import { buildContext, withSocketDaemon } from './identity-helpers.js'

async function hobby(argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env, cwd: mkdtempSync(join(tmpdir(), 'hobby-fl-')), isTTY: false, readLine: async () => '' }
  return { code: await run(argv, io), out, err }
}

interface Pem {
  cert: string
  key: string
}

// An authority made by `hobby fleet init` against fakes, on 127.0.0.1, with
// its listener manager started on a free port before init, as startDaemon
// starts it in authority mode.
async function withAuthority(fn: (ctx: DaemonContext, manager: FleetListenerManager, fake: FakeFleet, url: string) => Promise<void>): Promise<void> {
  const fake = fakeFleet()
  fake.state.meshIp = '127.0.0.1'
  fake.state.dns.local = ['127.0.0.1']
  fake.state.dns.resolved = ['127.0.0.1']
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    const manager = startFleetListenerManager(ctx, { port: 0 })
    ctx.fleetListener = manager
    try {
      const keyFile = join(mkdtempSync(join(tmpdir(), 'hobby-fl-key-')), 'k')
      const init = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', keyFile, '--json'], env)
      assert.equal(init.code, 0, init.err.join('\n'))
      const listener = JSON.parse(init.out.join('')).listener
      assert.equal(listener.running, true, JSON.stringify(listener))
      await fn(ctx, manager, fake, listener.url)
    } finally {
      await manager.close()
    }
  })
}

function files(ctx: DaemonContext, name: string): Pem {
  const p = certPaths(fleetLayout(ctx.paths.fleetDir), name)
  return { cert: readFileSync(p.cert, 'utf8'), key: readFileSync(p.key, 'utf8') }
}

function fleetCaPem(ctx: DaemonContext): string {
  return readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate, 'utf8')
}

async function call(ctx: DaemonContext, url: string, client: Pem | null, path = '/v1/fleet/health'): Promise<{ status: number; body: any; serverSerial: string }> {
  const target = new URL(path, url)
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'GET',
        ca: fleetCaPem(ctx),
        agent: false,
        ...(client === null ? {} : { cert: client.cert, key: client.key }),
      },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => {
          const serial = (res.socket as import('node:tls').TLSSocket).getPeerCertificate?.()?.serialNumber ?? ''
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text), serverSerial: String(serial).toLowerCase() })
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

test('the listener answers the authority\'s client certificate, and refuses every other certificate after the handshake', async () => {
  await withAuthority(async (ctx, _manager, _fake, url) => {
    assert.match(url, /^https:\/\/127\.0\.0\.1:\d+$/)
    const ok = await call(ctx, url, files(ctx, 'node-client'))
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.ok, true)
    assert.equal(ok.body.node, 'authority')
    assert.equal(ok.body.caller, 'authority')
    assert.equal(ok.body.epoch, 1)

    const members = await call(ctx, url, files(ctx, 'node-client'), '/v1/fleet/members')
    assert.equal(members.status, 200)
    assert.deepEqual(members.body.members, [{ id: 'authority', label: 'authority', meshAddress: '127.0.0.1', role: 'authority' }])
    assert.equal(members.body.document.split('.').length, 3)

    const none = await call(ctx, url, null)
    assert.equal(none.status, 401)
    assert.equal(none.body.error.code, 'unauthenticated')

    // root: from the fleet CA, client usage, but no member's certificate.
    const root = await call(ctx, url, files(ctx, 'root'))
    assert.equal(root.status, 403)
    assert.match(root.body.error.message, /not listed for any member/)

    // The listener certificate is serverAuth only: refused by its usage.
    const listener = await call(ctx, url, files(ctx, 'listener'))
    assert.equal(listener.status, 403)
    assert.match(listener.body.error.message, /not a client certificate from this fleet's CA/)

    // The etcd server certificate carries clientAuth and the authority's
    // name, but its fingerprint is not in the document.
    const server = await call(ctx, url, files(ctx, 'etcd-server'))
    assert.equal(server.status, 403)

    // A node-client certificate for `authority` from another CA.
    const other = await createCa('fleet', 'acme')
    const keys = await generateLeafKeys()
    const forged = await issueCertificate(other, { profile: 'node-client', nodeId: 'authority' }, keys.publicKey)
    const stranger = await call(ctx, url, { cert: certificateToPem(forged), key: await privateKeyToPem(keys.privateKey) })
    assert.equal(stranger.status, 403)

    // Unknown routes are 404, but only once the caller is known.
    assert.equal((await call(ctx, url, files(ctx, 'node-client'), '/v1/fleet/nope')).status, 404)
    assert.equal((await call(ctx, url, null, '/v1/fleet/nope')).status, 401)
  })
})

test('identifyCaller: revoked, unlisted, wrong name and unverified certificates', async () => {
  const ca = await createCa('fleet', 'acme')
  const keys = await generateLeafKeys()
  const cert = await issueCertificate(ca, { profile: 'node-client', nodeId: 'authority' }, keys.publicKey)
  const der = new Uint8Array(cert.rawData)
  const fp = certificateFingerprint(der)
  const doc: FleetDocument = {
    epoch: 1,
    authorityGeneration: 1,
    fleetId: 'f',
    name: 'acme',
    authorityHost: 'auth.acme.test',
    protocol: 1,
    etcdClusterId: '7',
    members: [{ id: 'authority', label: 'authority', meshAddress: '100.64.0.1', role: 'authority', certFingerprints: [fp], joinedAt: 'x' }],
    revoked: [],
    identity: null,
    removed: [],
  }
  const peer = { der, authorized: true, error: null }
  assert.deepEqual(identifyCaller(peer, doc), { ok: true, caller: { node: 'authority', role: 'authority', fingerprint: fp } })
  assert.equal(identifyCaller({ ...peer, authorized: false, error: 'CERT_HAS_EXPIRED' }, doc).ok, false)
  assert.match(JSON.stringify(identifyCaller({ ...peer, authorized: false, error: 'CERT_HAS_EXPIRED' }, doc)), /CERT_HAS_EXPIRED/)
  assert.match(JSON.stringify(identifyCaller(peer, { ...doc, revoked: [{ fingerprint: fp, notAfter: 'x' }] })), /revoked/)
  const node = 'node-6f1c3c1e-2b8f-4a55-9d1e-0c8a4f1e2b3d'
  const renamed = { ...doc, members: [{ ...doc.members[0]!, role: 'authority' as const, id: node }] }
  assert.match(JSON.stringify(identifyCaller(peer, renamed)), /names authority, and the fleet document lists it for node-/)
  assert.deepEqual(identifyCaller({ der: null, authorized: false, error: null }, doc), {
    ok: false,
    status: 401,
    message: 'the fleet listener takes requests with a fleet client certificate only',
  })
})

test('a renewed listener certificate serves new connections with no restart', async () => {
  await withAuthority(async (ctx, _manager, _fake, url) => {
    const before = await call(ctx, url, files(ctx, 'node-client'))
    const layout = fleetLayout(ctx.paths.fleetDir)
    const oldSerial = parseCertificate(files(ctx, 'listener').cert).serialNumber.toLowerCase()
    assert.equal(before.serverSerial.replace(/^0+/, ''), oldSerial.replace(/^0+/, ''))
    // A year on, the check renews everything, the listener included.
    const result = await renewAuthorityCertificates(ctx, ctx.fleetSystem!, new Date(Date.now() + 320 * 86_400_000))
    assert.deepEqual(result.renewed.sort(), ['etcd-peer', 'etcd-server', 'listener', 'node-client', 'root'])
    const newSerial = parseCertificate(readFileSync(certPaths(layout, 'listener').cert, 'utf8')).serialNumber.toLowerCase()
    assert.notEqual(newSerial, oldSerial)
    // The new client certificate is the member's now, and the old one is not.
    const after = await call(ctx, url, files(ctx, 'node-client'))
    assert.equal(after.status, 200, JSON.stringify(after.body))
    assert.equal(after.serverSerial.replace(/^0+/, ''), newSerial.replace(/^0+/, ''))
  })
})

test('renewal: 60 days before expiry, the client certificate through two fleet documents, and waiting for the index', async () => {
  const now = new Date('2026-12-15T00:00:00Z')
  assert.equal(isDueForRenewal(new Date('2027-02-13T00:00:00Z'), now), true)
  assert.equal(isDueForRenewal(new Date('2027-02-13T00:00:01Z'), now), false)
  await withAuthority(async (ctx, _manager, fake) => {
    const layout = fleetLayout(ctx.paths.fleetDir)
    const opts = { fleetCa: fleetCaPem(ctx), fleetId: JSON.parse(readFileSync(layout.authorityRecord, 'utf8')).fleetId as string }
    // Nothing is due today.
    assert.deepEqual(await renewAuthorityCertificates(ctx, ctx.fleetSystem!), { renewed: [], deferred: [], reason: null })
    const oldClient = certificateFingerprint(files(ctx, 'node-client').cert)
    const later = new Date(Date.now() + 320 * 86_400_000)

    // The index refuses: every certificate but the client one is renewed,
    // and the document is untouched.
    fake.failAt.add('index.putKey:/hobby/v1/fleet')
    const first = await renewAuthorityCertificates(ctx, ctx.fleetSystem!, later)
    assert.deepEqual(first.deferred, ['node-client'])
    assert.deepEqual(first.renewed.sort(), ['etcd-peer', 'etcd-server', 'listener', 'root'])
    assert.equal(certificateFingerprint(files(ctx, 'node-client').cert), oldClient)
    // The document was kept locally before etcd refused it, which is fine:
    // it lists the old certificate beside a new one that was never written.

    fake.failAt.clear()
    const second = await renewAuthorityCertificates(ctx, ctx.fleetSystem!, later)
    // Everything is due again here (the clock issues, `later` decides), and
    // the client certificate goes through this time.
    assert.ok(second.renewed.includes('node-client'), JSON.stringify(second))
    assert.deepEqual(second.deferred, [])
    const newClient = certificateFingerprint(files(ctx, 'node-client').cert)
    assert.notEqual(newClient, oldClient)
    const doc = await readLocalFleetDocument(layout.document, opts)
    assert.deepEqual(doc?.document.members[0]?.certFingerprints, [newClient])
    assert.equal(fake.state.etcd.kv.get('/hobby/v1/fleet'), doc?.jwt)
  })
})

test('authority mode: no data plane, no Docker, no TCP API, and new projects are refused', async () => {
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-')))
  ctx.config = { ...ctx.config, fleetRole: 'authority', fleetPort: 0 }
  const touched: string[] = []
  ctx.runtime = new Proxy(ctx.runtime, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        touched.push(String(prop))
        return (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  })
  const daemon = await startDaemon(ctx, { socketPath: ctx.paths.socketPath, apiPort: 0 })
  try {
    assert.ok(ctx.fleetListener !== undefined)
    assert.equal(ctx.fleetListener?.state().running, false)
    assert.match(ctx.fleetListener?.state().reason ?? '', /not a finished fleet authority yet/)
    const health = await socketCall(ctx.paths.socketPath, 'GET', '/v1/health')
    assert.equal(health.status, 200)
    const created = await socketCall(ctx.paths.socketPath, 'POST', '/v1/projects', { name: 'shop' })
    assert.equal(created.status, 409)
    assert.match(created.body.error.message, /an authority holds no projects/)
    assert.equal((await socketCall(ctx.paths.socketPath, 'GET', '/v1/projects')).status, 200)
    assert.deepEqual(touched, [])
  } finally {
    await daemon.close()
  }
})

test('HOBBY_FLEET_ROLE: authority or unset, and nothing else', () => {
  assert.equal(resolveConfig({ env: { HOBBY_FLEET_ROLE: 'authority' }, cwd: tmpdir() }).fleetRole, 'authority')
  assert.equal(resolveConfig({ env: { HOBBY_FLEET_ROLE: '' }, cwd: tmpdir() }).fleetRole, undefined)
  assert.equal(resolveConfig({ env: {}, cwd: tmpdir() }).fleetRole, undefined)
  assert.throws(() => resolveConfig({ env: { HOBBY_FLEET_ROLE: 'authorty' }, cwd: tmpdir() }), /HOBBY_FLEET_ROLE must be "authority"/)
  assert.equal(resolveConfig({ env: { HOBBY_FLEET_PORT: '7500' }, cwd: tmpdir() }).fleetPort, 7500)
})

function socketCall(socketPath: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, method, path, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = ''
      res.on('data', (c) => (text += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}


// --- review S3: who a relayed request is from --------------------------------------

function canBind(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(0, address, () => server.close(() => resolve(true)))
  })
}

// Every connection the listener's relays open on loopback, in order: what a
// local process reads from /proc/net/tcp or `ss`.
function watchDials(): { dials: Array<{ port: number; socket: net.Socket }>; stop(): void } {
  const dials: Array<{ port: number; socket: net.Socket }> = []
  const real = net.createConnection
  ;(net as { createConnection: unknown }).createConnection = (...args: unknown[]) => {
    const socket = (real as (...a: unknown[]) => net.Socket).apply(net, args)
    const port = (args[0] as { port?: number } | undefined)?.port
    if (typeof port === 'number') dials.push({ port, socket })
    return socket
  }
  return { dials, stop: () => void ((net as { createConnection: unknown }).createConnection = real) }
}

function plainGet(opts: { port: number; path: string; localAddress?: string; localPort?: number; headers?: Record<string, string> }): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', agent: false, method: 'GET', ...opts }, (res) => {
      let text = ''
      res.on('data', (chunk) => (text += chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end()
  })
}

async function until(what: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !what(); i++) await new Promise((r) => setTimeout(r, 10))
  assert.ok(what(), 'timed out waiting')
}

// The decrypted connection goes to an HTTP server on loopback, which used
// to know its caller by the relay's port number alone. On Linux all of
// 127.0.0.0/8 is local, so a process on the box could connect from
// 127.0.0.2 with the port of a relayed connection that was open, and be
// taken for its caller. Needs a second loopback address, so it runs on
// Linux (CI, Docker) and is skipped on a Mac.
test('a local process that connects straight to the inner server from a live caller\'s port number is not that caller', async (t) => {
  if (!(await canBind('127.0.0.2'))) {
    t.skip('needs a second loopback address, 127.0.0.2 (Linux)')
    return
  }
  await withAuthority(async (ctx, _manager, _fake, url) => {
    const watch = watchDials()
    const client = files(ctx, 'node-client')
    // The authority's own client, connected and idle, as during a slow call.
    const victim = tls.connect({ host: '127.0.0.1', port: Number(new URL(url).port), ca: fleetCaPem(ctx), cert: client.cert, key: client.key })
    try {
      await new Promise<void>((resolve, reject) => {
        victim.once('secureConnect', resolve)
        victim.once('error', reject)
      })
      // The second dial is the relay to the inner HTTP server.
      await until(() => watch.dials.length >= 2 && typeof watch.dials[1]?.socket.localPort === 'number')
      const inner = watch.dials[1] as { port: number; socket: net.Socket }
      const stolen = await plainGet({ port: inner.port, path: '/v1/fleet/health', localAddress: '127.0.0.2', localPort: inner.socket.localPort as number })
      assert.equal(stolen.status, 401, `taken for ${String(stolen.body?.caller)}: ${JSON.stringify(stolen.body)}`)
      assert.equal(stolen.body.error.code, 'unauthenticated')
    } finally {
      watch.stop()
      victim.destroy()
    }
  })
})

test('a request straight to the inner server is nobody, and a caller cannot name a connection itself', async () => {
  await withAuthority(async (ctx, _manager, _fake, url) => {
    const watch = watchDials()
    try {
      const ok = await call(ctx, url, files(ctx, 'node-client'))
      assert.equal(ok.status, 200)
      await until(() => watch.dials.length >= 2)
      const innerPort = (watch.dials[1] as { port: number }).port
      const direct = await plainGet({ port: innerPort, path: '/v1/fleet/health' })
      assert.equal(direct.status, 401)
      const guessed = await plainGet({ port: innerPort, path: '/v1/fleet/health', headers: { 'x-hobby-fleet-connection': 'a'.repeat(43) } })
      assert.equal(guessed.status, 401)
    } finally {
      watch.stop()
    }
    // Over TLS with a real certificate, a header of that name from the
    // client is dropped, and the caller is who the handshake says.
    const target = new URL('/v1/fleet/health', url)
    const client = files(ctx, 'node-client')
    const res = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request(
        { host: target.hostname, port: target.port, path: target.pathname, method: 'GET', ca: fleetCaPem(ctx), agent: false, cert: client.cert, key: client.key, headers: { 'X-Hobby-Fleet-Connection': 'made-up' } },
        (r) => {
          let text = ''
          r.on('data', (chunk) => (text += chunk))
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body: JSON.parse(text) }))
        }
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.caller, 'authority')
  })
})

test('rewriteRequestHead: the token and connection: close go in, the client\'s own are dropped, a folded line is refused', () => {
  const head = Buffer.from(['POST /v1/fleet/join HTTP/1.1', 'Host: 100.64.0.1:7438', 'X-Hobby-Fleet-Connection: forged', 'Connection: keep-alive', 'Content-Length: 2'].join('\r\n'), 'latin1')
  const out = rewriteRequestHead(head, 'tok')
  assert.equal(out?.toString('latin1'), 'POST /v1/fleet/join HTTP/1.1\r\nx-hobby-fleet-connection: tok\r\nconnection: close\r\nHost: 100.64.0.1:7438\r\nContent-Length: 2\r\n\r\n')
  assert.equal(rewriteRequestHead(Buffer.from('GET / HTTP/1.1\r\nA: b\r\n x-hobby-fleet-connection: c', 'latin1'), 'tok'), null)
})

// The review of 2026-12-24, M3.
test('the listener drops a connection that says nothing, and takes no more than its limit at once', async () => {
  await withAuthority(async (ctx) => {
    const layout = fleetLayout(ctx.paths.fleetDir)
    const cert = certPaths(layout, 'listener')
    const document = await readLocalFleetDocument(layout.document, { fleetCa: fleetCaPem(ctx), fleetId: JSON.parse(readFileSync(layout.authorityRecord, 'utf8')).fleetId })
    assert.ok(document)
    const listener = await startFleetListener({
      host: '127.0.0.1',
      port: 0,
      certFile: cert.cert,
      keyFile: cert.key,
      caFile: caFiles(ctx.paths.fleetCaDir, 'fleet').certificate,
      document: async () => document,
      selfId: 'authority',
      idleMs: 150,
      maxConnections: 2,
    })
    try {
      const dial = (): Promise<{ socket: net.Socket; closedAfter: Promise<number> }> =>
        new Promise((resolve, reject) => {
          const started = Date.now()
          const socket = net.connect({ host: '127.0.0.1', port: listener.port })
          socket.on('error', () => {})
          const closedAfter = new Promise<number>((done) => socket.once('close', () => done(Date.now() - started)))
          socket.once('connect', () => resolve({ socket, closedAfter }))
          socket.once('error', reject)
        })
      // Two idle connections are held, and a third is turned away at once.
      const a = await dial()
      const b = await dial()
      const c = await dial()
      const first = await Promise.race([c.closedAfter.then(() => 'the third'), a.closedAfter.then(() => 'the first')])
      assert.equal(first, 'the third')
      // The idle ones are dropped when the idle time is up, not held for good.
      const waited = await Promise.race([Promise.all([a.closedAfter, b.closedAfter]), new Promise<null>((r) => setTimeout(() => r(null), 3000))])
      assert.ok(waited !== null, 'the idle connections were closed')
      // And a real caller is still answered.
      const ok = await call(ctx, `https://127.0.0.1:${listener.port}`, files(ctx, 'node-client'))
      assert.equal(ok.status, 200)
    } finally {
      await listener.close()
    }
  })
})
