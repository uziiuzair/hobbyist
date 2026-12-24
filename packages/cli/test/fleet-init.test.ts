// `hobby fleet init` and POST /v1/fleet/init (ADR 0024, F1 "Creating a
// fleet"). Every step: the DNS check, the CAs, Headscale, the mesh join, the
// authority's certificates, etcd as the only voter with its users, the first
// fleet document and the recovery key. Every system service is a fake
// (fleet-fakes.ts), so these run with no root and no binaries.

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
import { caFiles, loadAuthorityCa, peerRevocationListPath, readPeerRevocationList } from '../src/daemon/fleet/ca-store.js'
import { fleetLayout, parseEtcdEnv } from '../src/daemon/fleet/etcd-config.js'
import { INIT_STEPS, NOT_BUILT_STEPS, certPaths } from '../src/daemon/fleet/init.js'
import { certificateFingerprint, verifyFleetDocument } from '../src/daemon/fleet/document.js'
import { readRecoveryKeyFile } from '../src/daemon/fleet/recovery.js'
import { identityToRecipient } from 'age-encryption'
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

// --json needs somewhere to put the recovery key: a new file each time.
function jsonFlags(): string[] {
  return ['--json', '--recovery-key-out', join(mkdtempSync(join(tmpdir(), 'hobby-fleet-key-')), 'recovery.key')]
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []))
}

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

test('on a fresh box it runs every step in order and shows the recovery key once', async () => {
  await withFleet(async (env, ctx, fake) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 0, res.err.join('\n'))
    const out = res.out.join('\n')
    assert.match(out, /I made the two certificate authorities for the fleet acme/)
    assert.match(out, /Headscale answers at https:\/\/auth\.acme\.test, with a certificate from its built-in ACME/)
    assert.match(out, new RegExp(`on the mesh as authority, at ${MESH_IP.replace(/\./g, '\\.')}`))
    assert.match(out, /etcd 3\.6\.17 is running as the only voter at https:\/\/100\.64\.0\.1:2379, with authentication on/)
    assert.match(out, /auth\.acme\.test points at this box \(203\.0\.113\.7\)/)
    assert.match(out, /The fleet document is at epoch 1, signed by the fleet CA, with this box its only member/)
    assert.match(out, /The fleet listener is not running: this daemon is not in authority mode/)
    assert.match(out, /This is the fleet's recovery key\. I show it once and keep it nowhere/)
    const shown = /^ {2}(AGE-SECRET-KEY-1[0-9A-Z]+)$/m.exec(out)?.[1]
    assert.ok(shown !== undefined, out)
    assert.deepEqual(res.err, [])
    // Only the public half reached the daemon, and only it is on disk.
    const rec = record(ctx) as { recoveryRecipient?: string }
    assert.equal(rec.recoveryRecipient, await identityToRecipient(shown))
    for (const file of walk(ctx.paths.home)) assert.doesNotMatch(readFileSync(file, 'latin1'), /AGE-SECRET-KEY/, file)

    assert.deepEqual(actions(fake.events), FRESH_ACTIONS)
    const up = fake.events.find((e) => e.startsWith('tailscale.up.args:'))
    assert.equal(
      up,
      'tailscale.up.args:--login-server https://auth.acme.test --hostname authority --accept-dns=false --accept-routes=false --timeout 60s'
    )
    // The mesh step reads the state before `tailscale up`, and etcd is
    // checked before its users are made.
    assert.ok(fake.events.indexOf('tailscale.status') < fake.events.indexOf('tailscale.up'))
    assert.ok(fake.events.indexOf('index.status') < fake.events.indexOf('index.ensureAuthorityUsers'))

    assert.deepEqual(record(ctx).done, [...INIT_STEPS])
    assert.equal(record(ctx).meshIp, MESH_IP)
    assert.equal(statSync(fleetLayout(ctx.paths.fleetDir).authorityRecord).mode & 0o777, 0o600)
    for (const kind of ['fleet', 'peer'] as const) {
      assert.equal(statSync(caFiles(ctx.paths.fleetCaDir, kind).key).mode & 0o777, 0o600)
      assert.match((await loadAuthorityCa(ctx.paths, kind)).certificate.subject, /O=acme/)
    }
    assert.deepEqual(readPeerRevocationList(ctx.paths).entries, [])
    assert.deepEqual(readdirSync(ctx.paths.home).filter((name) => name.startsWith('fleet.')), [])
  })
})

test('--json prints the whole result, and the recovery key goes only to --recovery-key-out', async () => {
  await withFleet(async (env, ctx) => {
    const flags = jsonFlags()
    const keyFile = flags[2] as string
    const res = await hobby([...INIT, ...flags], env)
    assert.equal(res.code, 0, res.err.join('\n'))
    const text = res.out.join('')
    assert.doesNotMatch(text, /AGE-SECRET-KEY/)
    const body = JSON.parse(text)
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
    assert.equal(body.dns.verdict, 'here')
    assert.deepEqual(body.dns.confirmedBy, { address: '203.0.113.7', how: 'bound' })
    assert.equal(body.fleetDocument.key, '/hobby/v1/fleet')
    assert.equal(body.fleetDocument.epoch, 1)
    assert.deepEqual(body.fleetDocument.members, ['authority'])
    assert.equal(body.fleetDocument.fleetId, (record(ctx) as { fleetId?: string }).fleetId)
    assert.equal(body.recoveryKey.made, true)
    assert.equal(body.recoveryKey.file, keyFile)
    assert.match(body.recoveryKey.recipient, /^age1[0-9a-z]{58}$/)
    assert.deepEqual(body.notBuilt, [...NOT_BUILT_STEPS])
    assert.deepEqual(body.notBuilt, [])
    // The file is 0600 in age-keygen's format, and its key is the one the
    // daemon encrypts to.
    assert.equal(statSync(keyFile).mode & 0o777, 0o600)
    const identity = readRecoveryKeyFile(readFileSync(keyFile, 'utf8'))
    assert.equal(await identityToRecipient(identity), body.recoveryKey.recipient)
    assert.match(readFileSync(keyFile, 'utf8'), new RegExp(`^# public key: ${body.recoveryKey.recipient}$`, 'm'))
  })
})

test('--json without --recovery-key-out is refused before anything runs, and so is a key file that exists', async () => {
  await withFleet(async (env, ctx, fake) => {
    const res = await hobby([...INIT, '--json'], env)
    assert.equal(res.code, 2)
    assert.match(res.err.join('\n'), /with --json, give --recovery-key-out <file>/)
    const existing = join(mkdtempSync(join(tmpdir(), 'hobby-fleet-key-')), 'taken')
    writeFileSync(existing, 'mine')
    const taken = await hobby([...INIT, '--recovery-key-out', existing], env)
    assert.equal(taken.code, 2)
    assert.match(taken.err.join('\n'), /already exists, and I will not write a recovery key over it/)
    assert.equal(readFileSync(existing, 'utf8'), 'mine')
    assert.equal(existsSync(ctx.paths.fleetDir), false)
    assert.deepEqual(fake.events, [])
  })
})

test('a failed run removes the empty key file, and a run after the key was made writes none', async () => {
  await withFleet(async (env, ctx, fake) => {
    fake.failAt.add('services.restart:etcd')
    const flags = jsonFlags()
    const failed = await hobby([...INIT, ...flags], env)
    assert.equal(failed.code, 1)
    assert.equal(existsSync(flags[2] as string), false)
    fake.failAt.clear()
    assert.equal((await hobby(INIT, env)).code, 0)
    const recipient = (record(ctx) as { recoveryRecipient?: string }).recoveryRecipient
    // Everything is done now; take the last step back to see a resumed run
    // that only has the recovery key left.
    const layout = fleetLayout(ctx.paths.fleetDir)
    const rec = JSON.parse(readFileSync(layout.authorityRecord, 'utf8'))
    rec.done = rec.done.filter((s: string) => s !== 'fleet-document')
    writeFileSync(layout.authorityRecord, JSON.stringify(rec))
    const again = jsonFlags()
    const res = await hobby([...INIT, ...again], env)
    assert.equal(res.code, 0, res.err.join('\n'))
    const body = JSON.parse(res.out.join(''))
    assert.equal(body.recoveryKey.made, false)
    assert.equal(body.recoveryKey.recipient, recipient)
    assert.equal(body.recoveryKey.file, null)
    assert.equal(existsSync(again[2] as string), false)
    // The kept document was written again, not signed a second time.
    assert.equal(body.fleetDocument.epoch, 1)
  })
})

test('the DNS check only warns: a name that does not resolve, or resolves elsewhere, still makes the fleet', async () => {
  const fake = fakeFleet()
  fake.state.dns.resolved = []
  await withFleet(async (env) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.match(res.err.join('\n'), /warning: auth\.acme\.test does not resolve/)
  }, fake)
  const elsewhere = fakeFleet()
  elsewhere.state.dns.resolved = ['198.51.100.9']
  await withFleet(async (env) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.match(res.err.join('\n'), /resolves to 198\.51\.100\.9, which I could not confirm is this box/)
    assert.ok(elsewhere.events.includes('dns.reachesThisBox:198.51.100.9'))
  }, elsewhere)
})

test('the fleet document: in etcd and on disk, signed by the fleet CA, the authority its only member', async () => {
  await withFleet(async (env, ctx, fake) => {
    await hobby(INIT, env)
    const layout = fleetLayout(ctx.paths.fleetDir)
    const jwt = fake.state.etcd.kv.get('/hobby/v1/fleet')
    assert.ok(jwt !== undefined)
    assert.equal(JSON.parse(readFileSync(layout.document, 'utf8')).jwt, jwt)
    const fleetId = (record(ctx) as { fleetId?: string }).fleetId as string
    const verdict = await verifyFleetDocument(jwt, { fleetCa: readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate, 'utf8'), fleetId })
    assert.ok(verdict.accepted, JSON.stringify(verdict))
    const doc = verdict.verified.document
    assert.equal(doc.epoch, 1)
    assert.equal(doc.authorityGeneration, 1)
    assert.equal(doc.name, 'acme')
    assert.equal(doc.authorityHost, 'auth.acme.test')
    assert.equal(doc.etcdClusterId, '7')
    assert.equal(doc.protocol, 1)
    assert.deepEqual(doc.revoked, [])
    assert.equal(doc.identity, null)
    assert.equal(doc.members.length, 1)
    const member = doc.members[0]
    assert.equal(member?.id, 'authority')
    assert.equal(member?.role, 'authority')
    assert.equal(member?.meshAddress, MESH_IP)
    assert.deepEqual(member?.certFingerprints, [certificateFingerprint(readFileSync(certPaths(layout, 'node-client').cert, 'utf8'))])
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
    const res = await hobby([...INIT, '--tls-cert', 'auth.acme.test.crt', '--tls-key', 'auth.acme.test.key', ...jsonFlags()], env, cwd)
    assert.equal(res.code, 0, res.err.join('\n'))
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
      'etcd-server': { cn: 'authority', san: `IP Address:${MESH_IP}, DNS:authority, DNS:hobby-etcd`, issuer: /CN=hobby-fleet-ca/ },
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

test('etcd.env: the mesh address only, mutual TLS on both ports, the peer list, the spec timeouts, one member', async () => {
  await withFleet(async (env, ctx) => {
    await hobby(INIT, env)
    const layout = fleetLayout(ctx.paths.fleetDir)
    const text = readFileSync(layout.etcdEnv, 'utf8')
    const vars = parseEtcdEnv(text)
    assert.equal(statSync(layout.etcdEnv).mode & 0o777, 0o600)
    assert.equal(statSync(layout.etcdData).mode & 0o777, 0o700)
    assert.ok(!existsSync(layout.legacyEtcdConfig))
    assert.deepEqual(
      {
        ETCD_NAME: vars.ETCD_NAME,
        ETCD_DATA_DIR: vars.ETCD_DATA_DIR,
        ETCD_LISTEN_CLIENT_URLS: vars.ETCD_LISTEN_CLIENT_URLS,
        ETCD_LISTEN_PEER_URLS: vars.ETCD_LISTEN_PEER_URLS,
        ETCD_INITIAL_CLUSTER: vars.ETCD_INITIAL_CLUSTER,
        ETCD_INITIAL_CLUSTER_STATE: vars.ETCD_INITIAL_CLUSTER_STATE,
        ETCD_INITIAL_CLUSTER_TOKEN: vars.ETCD_INITIAL_CLUSTER_TOKEN,
        ETCD_HEARTBEAT_INTERVAL: vars.ETCD_HEARTBEAT_INTERVAL,
        ETCD_ELECTION_TIMEOUT: vars.ETCD_ELECTION_TIMEOUT,
        ETCD_MAX_LEARNERS: vars.ETCD_MAX_LEARNERS,
        ETCD_TRUSTED_CA_FILE: vars.ETCD_TRUSTED_CA_FILE,
        ETCD_PEER_TRUSTED_CA_FILE: vars.ETCD_PEER_TRUSTED_CA_FILE,
        ETCD_CLIENT_CERT_AUTH: vars.ETCD_CLIENT_CERT_AUTH,
        ETCD_PEER_CLIENT_CERT_AUTH: vars.ETCD_PEER_CLIENT_CERT_AUTH,
        ETCD_PEER_CERT_ALLOWED_CN: vars.ETCD_PEER_CERT_ALLOWED_CN,
        ETCD_PEER_CRL_FILE: vars.ETCD_PEER_CRL_FILE,
      },
      {
        ETCD_NAME: 'authority',
        ETCD_DATA_DIR: layout.etcdData,
        ETCD_LISTEN_CLIENT_URLS: 'https://100.64.0.1:2379',
        ETCD_LISTEN_PEER_URLS: 'https://100.64.0.1:2380',
        ETCD_INITIAL_CLUSTER: 'authority=https://100.64.0.1:2380',
        ETCD_INITIAL_CLUSTER_STATE: 'new',
        ETCD_INITIAL_CLUSTER_TOKEN: 'hobby-acme',
        ETCD_HEARTBEAT_INTERVAL: '500',
        ETCD_ELECTION_TIMEOUT: '5000',
        ETCD_MAX_LEARNERS: '2',
        ETCD_TRUSTED_CA_FILE: caFiles(ctx.paths.fleetCaDir, 'fleet').certificate,
        ETCD_PEER_TRUSTED_CA_FILE: caFiles(ctx.paths.fleetCaDir, 'peer').certificate,
        ETCD_CLIENT_CERT_AUTH: 'true',
        ETCD_PEER_CLIENT_CERT_AUTH: 'true',
        ETCD_PEER_CERT_ALLOWED_CN: 'hobby-voter',
        ETCD_PEER_CRL_FILE: layout.etcdPeerCrl,
      }
    )
    // The list etcd reads is the CA's, in DER.
    assert.deepEqual(readFileSync(layout.etcdPeerCrl), readFileSync(peerRevocationListPath(ctx.paths.fleetCaDir)))
    assert.doesNotMatch(text, /127\.0\.0\.1|0\.0\.0\.0/)
  })
})

test('etcd is set up as root, and then read as the authority user', async (t) => {
  await withFleet(async (env, _ctx, fake) => {
    await hobby(INIT, env)
    const users = fake.state.connections.map((c) => c.cn)
    // Waiting for health, making the users, checking auth, the authority's
    // own read, the cluster id for the fleet document, the document written
    // as the authority, then the final health check.
    // The last `root` is the second call, which tells the daemon the
    // recovery key was shown and reads etcd's status for its answer (S6).
    assert.deepEqual(users, ['root', 'root', 'root', 'authority', 'root', 'authority', 'root', 'root'])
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
    assert.equal(res.code, 0, res.err.join('\n'))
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
  { at: 'index.putKey:/hobby/v1/fleet', step: 'fleet-document', done: ['ca', 'headscale', 'mesh', 'certificates', 'etcd', 'etcd-users'], firstActions: FRESH_ACTIONS },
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
      const second = await hobby([...INIT, ...jsonFlags()], env)
      assert.equal(second.code, 0, second.err.join('\n'))
      const body = JSON.parse(second.out.join(''))
      assert.equal(body.resumed, true)
      assert.equal(body.recoveryKey.made, true)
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
    assert.equal(second.code, 0, second.err.join('\n'))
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
    assert.equal((await hobby(INIT, env)).code, 0)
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
    assert.equal(res.code, 0, res.err.join('\n'))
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
    assert.equal(res.code, 0, res.err.join('\n'))
  })
})

test('usage: name and host are required, and must be a valid name and a DNS name', async () => {
  await withFleet(async (env, ctx) => {
    for (const argv of [
      ['fleet'],
      ['fleet', 'recover'],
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
    assert.match(res.err.join('\n'), /is run on that box itself/)
    assert.equal(existsSync(ctx.paths.fleetDir), false)
  })
})

test('hobby --help lists fleet init and the export as built', async () => {
  const res = await hobby(['--help'], {})
  const text = res.out.join('\n')
  const built = text.slice(0, text.indexOf('planned, not built:'))
  assert.match(built, /hobby fleet init --name <fleet> --host <dns name> \[--tls-cert <f> --tls-key <f>\]/)
  assert.match(built, /hobby fleet authority export --out <file>/)
})

// Review S1: the same for the authority's own ten minute key.
test('the authority\'s pre-auth key is never an argument of tailscale up, and never in the error a failed mesh step gives', async () => {
  const fake = fakeFleet()
  const seen: string[] = []
  fake.system.tailscale.up = async (...given: unknown[]) => {
    seen.push(...(given[0] as string[]))
    throw new Error(`Command failed: tailscale up ${given.flat().join(' ')}`)
  }
  await withFleet(async (env) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 1)
    assert.match(res.err.join('\n'), /fleet init stopped at mesh: this box did not come onto the mesh/)
    const key = fake.state.keys[0]?.key as string
    assert.ok(key.length > 0)
    assert.equal(seen.some((arg) => arg.includes(key)), false, 'the key was an argument')
    assert.equal(res.err.join('\n').includes(key), false, 'the key is in the error')
  }, fake)
})
