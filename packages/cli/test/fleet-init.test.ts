// `hobby fleet init` and POST /v1/fleet/init (ADR 0024, F1 "Creating a
// fleet"). Built: the CAs, Headscale, the mesh join, the authority's
// certificates and etcd as the only voter with its users. Every system
// service is a fake (fleet-fakes.ts), so these run with no root and no
// binaries. The command still exits 7 for the DNS check, the fleet document
// and the recovery key.

// @peculiar/x509 needs the metadata polyfill loaded first, as in ca.ts.
import 'reflect-metadata'
import assert from 'node:assert/strict'
import { X509Certificate, webcrypto } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAdmin, createOrg } from '@hobby.sh/identity'
import * as x509 from '@peculiar/x509'
import { run, type Io, type ReadLineOptions } from '../src/cli/main.js'
import { saveRemote } from '../src/cli/remote.js'
import type { DaemonContext } from '../src/daemon/context.js'
import { ensureIdentity } from '../src/daemon/identity.js'
import { caFiles, loadAuthorityCa, readPeerRevocationList } from '../src/daemon/fleet/ca-store.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import { INIT_STEPS, NOT_BUILT_STEPS, certPaths } from '../src/daemon/fleet/init.js'
import { actions, fakeFleet, MESH_IP, type FakeFleet } from './fleet-fakes.js'
import { ADA, withSocketDaemon } from './identity-helpers.js'

interface Captured {
  code: number
  out: string[]
  err: string[]
}

async function hobby(argv: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<Captured> {
  const out: string[] = []
  const err: string[] = []
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env,
    cwd: cwd ?? mkdtempSync(join(tmpdir(), 'hobby-fleet-init-cwd-')),
    isTTY: false,
    readLine: async (_opts?: ReadLineOptions) => '',
  }
  const code = await run(argv, io)
  return { code, out, err }
}

const INIT = ['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test']

async function withFleet(fn: (env: NodeJS.ProcessEnv, ctx: DaemonContext, fake: FakeFleet) => Promise<void>, fake: FakeFleet = fakeFleet()): Promise<void> {
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    await fn(env, ctx, fake)
  })
}

function record(ctx: DaemonContext): { done: string[]; meshIp?: string; name: string; host: string } {
  return JSON.parse(readFileSync(fleetLayout(ctx.paths.fleetDir).authorityRecord, 'utf8'))
}

// Every step that changes something, in the order a fresh init runs them.
const FRESH_ACTIONS = [
  'services.restart:headscale',
  'headscale.createUser:fleet',
  'headscale.createPreAuthKey:1:10m',
  'services.start:tailscaled',
  'tailscale.up',
  'services.restart:etcd',
  'index.ensureAuthorityUsers',
]

test('on a fresh box it runs every built step in order, then says the rest is not built (exit 7)', async () => {
  await withFleet(async (env, ctx, fake) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 7, res.err.join('\n'))
    const out = res.out.join('\n')
    assert.match(out, /I made the two certificate authorities for the fleet acme/)
    assert.match(out, /Headscale answers at https:\/\/auth\.acme\.test, with a certificate from its built-in ACME/)
    assert.match(out, new RegExp(`on the mesh as authority, at ${MESH_IP.replace(/\./g, '\\.')}`))
    assert.match(out, /etcd 3\.6\.17 is running as the only voter at https:\/\/100\.64\.0\.1:2379, with authentication on/)
    assert.match(res.err.join('\n'), /hobby fleet init is not built yet/)
    assert.match(res.err.join('\n'), /write the first fleet document and make the recovery key/)

    assert.deepEqual(actions(fake.events), FRESH_ACTIONS)
    const up = fake.events.find((e) => e.startsWith('tailscale.up.args:'))
    assert.equal(
      up,
      'tailscale.up.args:--login-server https://auth.acme.test --authkey hskey-1 --hostname authority --accept-dns=false --accept-routes=false --timeout 60s'
    )
    // The mesh step reads the state before `tailscale up`, and etcd is
    // checked before its users are made.
    assert.ok(fake.events.indexOf('tailscale.status') < fake.events.indexOf('tailscale.up'))
    assert.ok(fake.events.indexOf('index.status') < fake.events.indexOf('index.ensureAuthorityUsers'))

    const rec = record(ctx)
    assert.deepEqual(rec.done, [...INIT_STEPS])
    assert.equal(rec.meshIp, MESH_IP)
    assert.equal(statSync(fleetLayout(ctx.paths.fleetDir).authorityRecord).mode & 0o777, 0o600)
    for (const kind of ['fleet', 'peer'] as const) {
      assert.equal(statSync(caFiles(ctx.paths.fleetCaDir, kind).key).mode & 0o777, 0o600)
      assert.match((await loadAuthorityCa(ctx.paths, kind)).certificate.subject, /O=acme/)
    }
    assert.deepEqual(readPeerRevocationList(ctx.paths).entries, [])
    assert.deepEqual(readdirSync(ctx.paths.home).filter((name) => name.startsWith('fleet.')), [])
  })
})

test('--json prints the whole result on stdout and a not_built envelope on stderr', async () => {
  await withFleet(async (env) => {
    const res = await hobby([...INIT, '--json'], env)
    assert.equal(res.code, 7)
    const body = JSON.parse(res.out.join(''))
    assert.equal(body.fleet.name, 'acme')
    assert.equal(body.resumed, false)
    assert.match(body.ca.fleet.sha256, /^[0-9a-f]{64}$/)
    assert.notEqual(body.ca.fleet.sha256, body.ca.peer.sha256)
    assert.deepEqual(body.ca.peerRevocationList, { number: 1, revoked: 0 })
    assert.deepEqual(body.headscale, { serverUrl: 'https://auth.acme.test', tls: 'acme', user: 'fleet' })
    assert.deepEqual(body.mesh, { ip: MESH_IP, hostname: 'authority', headscaleNodeId: '1' })
    assert.equal(body.etcd.endpoint, 'https://100.64.0.1:2379')
    assert.equal(body.etcd.authEnabled, true)
    assert.deepEqual(body.etcd.made, ['role authority', 'user root', 'user authority', 'authentication'])
    assert.deepEqual(body.notBuilt, [...NOT_BUILT_STEPS])
    assert.equal(JSON.parse(res.err.join('')).error.code, 'not_built')
  })
})

test('Headscale config: server_url from --host, 443, embedded relay, no public relays, ACME by TLS-ALPN-01', async () => {
  await withFleet(async (env, _ctx, fake) => {
    await hobby(INIT, env)
    const config = readFileSync(fake.system.headscaleConfigPath, 'utf8')
    assert.match(config, /^server_url: "https:\/\/auth\.acme\.test"$/m)
    assert.match(config, /^listen_addr: 0\.0\.0\.0:443$/m)
    assert.match(config, /^ {4}enabled: true$/m)
    assert.match(config, /^ {2}urls: \[\]$/m)
    assert.match(config, /^tls_letsencrypt_hostname: "auth\.acme\.test"$/m)
    assert.match(config, /^tls_letsencrypt_challenge_type: TLS-ALPN-01$/m)
    assert.match(config, /^tls_cert_path: ""$/m)
    assert.match(config, /^ {4}path: "\/var\/lib\/headscale\/db\.sqlite"$/m)
    assert.equal(statSync(fake.system.headscaleConfigPath).mode & 0o777, 0o644)
  })
})

// A self-signed certificate for `host`, made with @peculiar/x509 so the test
// needs no openssl.
async function writeSelfSigned(dir: string, host: string): Promise<{ cert: string; key: string }> {
  const files = { cert: join(dir, `${host}.crt`), key: join(dir, `${host}.key`) }
  const keys = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    name: `CN=${host}`,
    keys,
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 86_400_000),
    extensions: [new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: host }])],
  })
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64')
  writeFileSync(files.cert, cert.toString('pem'))
  writeFileSync(files.key, `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)?.join('\n')}\n-----END PRIVATE KEY-----\n`)
  return files
}

test('--tls-cert and --tls-key: copied beside the config, the key readable by the headscale group only, paths relative to the caller', async () => {
  await withFleet(async (env, _ctx, fake) => {
    const cwd = mkdtempSync(join(tmpdir(), 'hobby-fleet-tls-'))
    await writeSelfSigned(cwd, 'auth.acme.test')
    const res = await hobby([...INIT, '--tls-cert', 'auth.acme.test.crt', '--tls-key', 'auth.acme.test.key', '--json'], env, cwd)
    assert.equal(res.code, 7, res.err.join('\n'))
    assert.equal(JSON.parse(res.out.join('')).headscale.tls, 'files')
    const config = readFileSync(fake.system.headscaleConfigPath, 'utf8')
    const certPath = join(fake.system.headscaleTlsDir, 'server.crt')
    const keyPath = join(fake.system.headscaleTlsDir, 'server.key')
    assert.match(config, new RegExp(`^tls_cert_path: ${JSON.stringify(certPath).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'm'))
    assert.match(config, /^tls_letsencrypt_hostname: ""$/m)
    assert.doesNotMatch(config, /acme_url/)
    assert.equal(readFileSync(certPath, 'utf8'), readFileSync(join(cwd, 'auth.acme.test.crt'), 'utf8'))
    assert.equal(statSync(keyPath).mode & 0o777, 0o640)
    assert.equal(statSync(fake.system.headscaleTlsDir).mode & 0o777, 0o750)
  })
})

test('TLS files are checked before anything is written', async () => {
  await withFleet(async (env, ctx, fake) => {
    const cwd = mkdtempSync(join(tmpdir(), 'hobby-fleet-tls-'))
    const other = await writeSelfSigned(cwd, 'other.acme.test')
    const mine = await writeSelfSigned(cwd, 'auth.acme.test')
    const cases: Array<[string[], RegExp]> = [
      [['--tls-cert', mine.cert], /--tls-cert and --tls-key go together/],
      [['--tls-cert', other.cert, '--tls-key', other.key], /does not name auth\.acme\.test/],
      [['--tls-cert', mine.cert, '--tls-key', other.key], /does not belong to the certificate/],
      [['--tls-cert', join(cwd, 'missing.crt'), '--tls-key', mine.key], /could not read the TLS files/],
      [['--tls-cert', mine.key, '--tls-key', mine.key], /is not a PEM certificate/],
    ]
    for (const [flags, message] of cases) {
      const res = await hobby([...INIT, ...flags], env, cwd)
      assert.equal(res.code, 2, flags.join(' '))
      assert.match(res.err.join('\n'), message)
    }
    assert.equal(existsSync(ctx.paths.fleetDir), false)
    assert.deepEqual(fake.events, [])
  })
})

test('the authority certificates: five, for the mesh IP, keys 0600, each from the right CA', async () => {
  await withFleet(async (env, ctx) => {
    await hobby(INIT, env)
    const layout = fleetLayout(ctx.paths.fleetDir)
    assert.equal(statSync(layout.certsDir).mode & 0o777, 0o700)
    const expect: Record<string, { cn: string; san: string | undefined; issuer: RegExp }> = {
      'node-client': { cn: 'authority', san: undefined, issuer: /CN=hobby-fleet-ca/ },
      listener: { cn: 'authority', san: `IP Address:${MESH_IP}`, issuer: /CN=hobby-fleet-ca/ },
      'etcd-server': { cn: 'authority', san: `IP Address:${MESH_IP}, DNS:authority`, issuer: /CN=hobby-fleet-ca/ },
      'etcd-peer': { cn: 'hobby-voter', san: `IP Address:${MESH_IP}`, issuer: /CN=hobby-peer-ca/ },
      root: { cn: 'root', san: undefined, issuer: /CN=hobby-fleet-ca/ },
    }
    for (const [file, want] of Object.entries(expect)) {
      const paths = certPaths(layout, file)
      assert.equal(statSync(paths.key).mode & 0o777, 0o600, file)
      const cert = new X509Certificate(readFileSync(paths.cert))
      assert.equal(cert.subject, `CN=${want.cn}`, file)
      assert.equal(cert.subjectAltName, want.san, file)
      assert.match(cert.issuer, want.issuer, file)
      assert.equal(cert.publicKey.asymmetricKeyDetails?.namedCurve, 'prime256v1', file)
    }
  })
})

test('etcd config: the mesh address only, mutual TLS on both ports, the spec timeouts, one member', async () => {
  await withFleet(async (env, ctx) => {
    await hobby(INIT, env)
    const layout = fleetLayout(ctx.paths.fleetDir)
    const config = readFileSync(layout.etcdConfig, 'utf8')
    assert.equal(statSync(layout.etcdConfig).mode & 0o777, 0o600)
    assert.equal(statSync(layout.etcdData).mode & 0o777, 0o700)
    for (const line of [
      'name: "authority"',
      `data-dir: ${JSON.stringify(layout.etcdData)}`,
      'listen-client-urls: "https://100.64.0.1:2379"',
      'listen-peer-urls: "https://100.64.0.1:2380"',
      'initial-cluster: "authority=https://100.64.0.1:2380"',
      'initial-cluster-state: "new"',
      'initial-cluster-token: "hobby-acme"',
      'heartbeat-interval: 500',
      'election-timeout: 5000',
      'max-learners: 2',
      `  trusted-ca-file: ${JSON.stringify(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate)}`,
      `  trusted-ca-file: ${JSON.stringify(caFiles(ctx.paths.fleetCaDir, 'peer').certificate)}`,
      '  allowed-cn: ["hobby-voter"]',
    ]) {
      assert.ok(config.split('\n').includes(line), `missing: ${line}\n${config}`)
    }
    assert.equal(config.split('\n').filter((l) => l === '  client-cert-auth: true').length, 2)
    assert.doesNotMatch(config, /127\.0\.0\.1|0\.0\.0\.0/)
  })
})

test('etcd is set up as root, and then read as the authority user', async (t) => {
  await withFleet(async (env, _ctx, fake) => {
    await hobby(INIT, env)
    const users = fake.state.connections.map((c) => c.cn)
    // Waiting for health, making the users, checking auth, then the
    // authority's own read, then the final health check.
    assert.deepEqual(users, ['root', 'root', 'root', 'authority', 'root'])
    assert.ok(fake.state.connections.every((c) => c.endpoints.length === 1 && c.endpoints[0] === 'https://100.64.0.1:2379'))
    assert.ok(fake.events.includes('index.countKeys:/hobby/v1/'))
    // Every connection is closed.
    assert.equal(fake.events.filter((e) => e === 'index.open').length, fake.events.filter((e) => e === 'index.close').length)
    t.diagnostic(`etcd users: ${fake.state.etcd.users.join(', ')}`)
  })
})

test('a stale error from tailscale up does not fail the join: the backend state decides', async () => {
  const fake = fakeFleet()
  fake.state.upExitsNonZero = true
  await withFleet(async (env, ctx) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 7, res.err.join('\n'))
    assert.deepEqual(record(ctx).done, [...INIT_STEPS])
  }, fake)
})

test('a join that never reaches Running fails the mesh step with the error tailscale up gave', async () => {
  const fake = fakeFleet()
  fake.state.upExitsNonZero = true
  // Spend the key before `tailscale up`, so the fake never reaches Running.
  const create = fake.system.headscale.createPreAuthKey
  fake.system.headscale.createPreAuthKey = async (userId, expiration) => {
    const key = await create(userId, expiration)
    for (const k of fake.state.keys) k.used = true
    return key
  }
  await withFleet(async (env, ctx) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 1)
    assert.match(res.err.join('\n'), /fleet init stopped at mesh: this box did not come onto the mesh: backend error: authkey expired/)
    assert.deepEqual(record(ctx).done, ['ca', 'headscale'])
  }, fake)
})

// Each step fails once. What is left behind is the state up to the step
// before, recorded in fleet.json; running again carries on from the failed
// step, without redoing the ones before it.
const FAILURES: Array<{ at: string; step: string; done: string[]; firstActions: string[] }> = [
  { at: 'services.restart:headscale', step: 'headscale', done: ['ca'], firstActions: ['services.restart:headscale'] },
  { at: 'headscale.ping', step: 'headscale', done: ['ca'], firstActions: ['services.restart:headscale'] },
  { at: 'headscale.createUser:fleet', step: 'mesh', done: ['ca', 'headscale'], firstActions: FRESH_ACTIONS.slice(0, 2) },
  { at: 'tailscale.status', step: 'mesh', done: ['ca', 'headscale'], firstActions: FRESH_ACTIONS.slice(0, 5) },
  { at: 'services.restart:etcd', step: 'etcd', done: ['ca', 'headscale', 'mesh', 'certificates'], firstActions: FRESH_ACTIONS.slice(0, 6) },
  { at: 'index.status', step: 'etcd', done: ['ca', 'headscale', 'mesh', 'certificates'], firstActions: FRESH_ACTIONS.slice(0, 6) },
  { at: 'index.ensureAuthorityUsers', step: 'etcd-users', done: ['ca', 'headscale', 'mesh', 'certificates', 'etcd'], firstActions: FRESH_ACTIONS },
  { at: 'index.countKeys:/hobby/v1/', step: 'etcd-users', done: ['ca', 'headscale', 'mesh', 'certificates', 'etcd'], firstActions: FRESH_ACTIONS },
]

for (const failure of FAILURES) {
  test(`a failure at ${failure.at} stops at ${failure.step}, keeps what was done, and a second run carries on`, async () => {
    await withFleet(async (env, ctx, fake) => {
      fake.failAt.add(failure.at)
      const first = await hobby(INIT, env)
      assert.equal(first.code, 1, first.err.join('\n'))
      const err = first.err.join('\n')
      assert.match(err, new RegExp(`fleet init stopped at ${failure.step}: `))
      assert.match(err, /run `hobby fleet init --name acme --host auth\.acme\.test` again to carry on from this step/)
      assert.deepEqual(record(ctx).done, failure.done)
      assert.deepEqual(actions(fake.events), failure.firstActions)

      fake.failAt.clear()
      fake.events.length = 0
      const second = await hobby([...INIT, '--json'], env)
      assert.equal(second.code, 7, second.err.join('\n'))
      assert.equal(JSON.parse(second.out.join('')).resumed, true)
      assert.deepEqual(record(ctx).done, [...INIT_STEPS])
      // Nothing before the failed step is done again, and nothing is made
      // twice in Headscale or used twice from it.
      const again = actions(fake.events)
      assert.equal(again.includes('services.restart:headscale'), failure.step === 'headscale')
      assert.equal(fake.state.users.length, 1)
      assert.equal(fake.state.keys.filter((k) => k.used).length, 1)
      assert.ok(again.filter((e) => e === 'tailscale.up').length <= 1)
    })
  })
}

test('a mesh step that stopped after tailscale up is not run again: the box is already on the fleet mesh', async () => {
  await withFleet(async (env, ctx, fake) => {
    // Status fails throughout, so `tailscale up` runs and the wait for
    // Running gives up afterwards.
    fake.failAt.add('tailscale.status')
    const first = await hobby(INIT, env)
    assert.equal(first.code, 1)
    assert.deepEqual(record(ctx).done, ['ca', 'headscale'])
    assert.equal(fake.state.backend, 'Running')
    fake.failAt.clear()
    fake.events.length = 0
    const second = await hobby(INIT, env)
    assert.equal(second.code, 7, second.err.join('\n'))
    assert.equal(actions(fake.events).includes('tailscale.up'), false)
    assert.equal(fake.state.keys.length, 1)
  })
})

test('a box already on another tailnet is refused at the mesh step', async () => {
  const fake = fakeFleet()
  fake.state.backend = 'Running'
  fake.state.running.add('tailscaled')
  await withFleet(async (env, ctx) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 4)
    assert.match(res.err.join('\n'), /fleet init stopped at mesh: tailscaled on this box is already logged in to a tailnet/)
    assert.match(res.err.join('\n'), /tailscale logout/)
    assert.deepEqual(record(ctx).done, ['ca', 'headscale'])
    assert.equal(fake.state.keys.length, 0)
  }, fake)
})

test('a finished fleet, or another name or host on a started one, is refused and left alone', async () => {
  await withFleet(async (env, ctx, fake) => {
    fake.failAt.add('services.restart:etcd')
    await hobby(INIT, env)
    const before = readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').key)
    fake.failAt.clear()
    for (const argv of [
      ['fleet', 'init', '--name', 'other', '--host', 'auth.acme.test'],
      ['fleet', 'init', '--name', 'acme', '--host', 'other.acme.test'],
    ]) {
      const res = await hobby(argv, env)
      assert.equal(res.code, 4)
      assert.match(res.err.join('\n'), /already part of a fleet/)
      assert.match(res.err.join('\n'), /authority of acme \(auth\.acme\.test\)/)
    }
    assert.equal((await hobby(INIT, env)).code, 7)
    const done = await hobby(INIT, env)
    assert.equal(done.code, 4)
    assert.match(done.err.join('\n'), /already the authority of acme, and every step of making it is done/)
    assert.deepEqual(readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').key), before)
  })
})

test('a fleet left by F1a (a record with no steps) carries on from Headscale', async () => {
  await withFleet(async (env, ctx, fake) => {
    fake.failAt.add('services.restart:headscale')
    await hobby(INIT, env)
    // Rewrite the record as F1a wrote it.
    const layout = fleetLayout(ctx.paths.fleetDir)
    const rec = JSON.parse(readFileSync(layout.authorityRecord, 'utf8'))
    writeFileSync(layout.authorityRecord, JSON.stringify({ version: 1, name: rec.name, host: rec.host, createdAt: rec.createdAt }))
    fake.failAt.clear()
    const res = await hobby(INIT, env)
    assert.equal(res.code, 7, res.err.join('\n'))
    assert.deepEqual(record(ctx).done, [...INIT_STEPS])
  })
})

test('services that install.sh did not install are refused before anything is written', async () => {
  const fake = fakeFleet()
  fake.state.installed.delete('etcd')
  fake.state.installed.delete('headscale')
  await withFleet(async (env, ctx) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 2)
    assert.match(res.err.join('\n'), /headscale, etcd are not installed on this box/)
    assert.match(res.err.join('\n'), /install\.sh --fleet-authority/)
    assert.equal(existsSync(ctx.paths.fleetDir), false)
    assert.deepEqual(actions(fake.events), [])
  }, fake)
})

test('a box that is not Linux is refused before anything is written', async () => {
  await withFleet(
    async (env, ctx, fake) => {
      const res = await hobby(INIT, env)
      assert.equal(res.code, 2)
      assert.match(res.err.join('\n'), /runs on Linux, and this box is darwin/)
      assert.equal(existsSync(ctx.paths.fleetDir), false)
      assert.deepEqual(fake.events, [])
    },
    fakeFleet({ platform: 'darwin' })
  )
})

test('a box with a project is refused, and no fleet state is written', async () => {
  await withFleet(async (env, ctx, fake) => {
    ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300 })
    const res = await hobby(INIT, env)
    assert.equal(res.code, 4)
    assert.match(res.err.join('\n'), /has a project, and a fleet's authority holds none/)
    assert.equal(existsSync(ctx.paths.fleetDir), false)
    assert.deepEqual(fake.events, [])
  })
})

test('a box with an Organization is refused', async () => {
  await withFleet(async (env, ctx) => {
    const identity = await ensureIdentity(ctx)
    await createAdmin(identity, ADA)
    await createOrg(identity, { name: 'Acme' })
    const res = await hobby(INIT, env)
    assert.equal(res.code, 4)
    assert.match(res.err.join('\n'), /has an Organization, Acme/)
    assert.equal(existsSync(ctx.paths.fleetDir), false)
  })
})

test('accounts without an Organization do not stop it', async () => {
  await withFleet(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    const res = await hobby(INIT, env)
    assert.equal(res.code, 7, res.err.join('\n'))
  })
})

test('usage: name and host are required, and must be a valid name and a DNS name', async () => {
  await withFleet(async (env, ctx) => {
    for (const argv of [
      ['fleet'],
      ['fleet', 'status'],
      ['fleet', 'init'],
      ['fleet', 'init', '--name', 'acme'],
      ['fleet', 'init', '--host', 'auth.acme.test'],
      ['fleet', 'init', 'acme', '--name', 'acme', '--host', 'auth.acme.test'],
    ]) {
      const res = await hobby(argv, env)
      assert.equal(res.code, 2, argv.join(' '))
      assert.match(res.err.join('\n'), /usage: hobby fleet init --name <fleet> --host <dns name>/)
    }
    assert.equal((await hobby(['fleet', 'init', '--name', 'Acme!', '--host', 'auth.acme.test'], env)).code, 2)
    const ip = await hobby(['fleet', 'init', '--name', 'acme', '--host', '203.0.113.5'], env)
    assert.equal(ip.code, 2)
    assert.match(ip.err.join('\n'), /IP address, not a name/)
    assert.equal(existsSync(ctx.paths.fleetDir), false)
  })
})

test('it refuses to run against another box this machine is logged in to', async () => {
  await withFleet(async (env, ctx) => {
    saveRemote(ctx.paths, { url: 'https://box.example.test', token: 'hob_x', name: 'laptop', addedAt: '2026-12-02T00:00:00.000Z' })
    const res = await hobby(INIT, env)
    assert.equal(res.code, 2)
    assert.match(res.err.join('\n'), /on its authority box itself/)
    assert.equal(existsSync(ctx.paths.fleetDir), false)
  })
})

test('hobby --help lists fleet init under planned, not built', async () => {
  const res = await hobby(['--help'], {})
  const text = res.out.join('\n')
  const planned = text.slice(text.indexOf('planned, not built:'))
  assert.match(planned, /hobby fleet init --name <fleet> --host <dns name> \[--tls-cert <f> --tls-key <f>\]/)
})
