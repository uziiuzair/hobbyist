// What the review of F1 to F4 found (2026-12-24), each as the test that
// failed before its fix. The spec's amendment "After the F1 to F4 review,
// 2026-12-24" lists them by the same letters.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { HobbyError, openDatabase } from '@hobby.sh/core'
import type { DaemonContext } from '../src/daemon/context.js'
import { startDaemon } from '../src/daemon/server.js'
import { certificateToPem, createCa, createRevocationList, readRevocationList } from '../src/daemon/fleet/ca.js'
import { installPeerCrl, migrateAuthorityEtcd, migrateVoterEtcd } from '../src/daemon/fleet/etcd-member.js'
import { certPaths, writeFleetDocumentToIndex } from '../src/daemon/fleet/authority.js'
import { tendIndexSpace } from '../src/daemon/fleet/index-space.js'
import { createInvite } from '../src/daemon/fleet/invites.js'
import { fleetStatus } from '../src/daemon/fleet/status.js'
import { promoteVoters } from '../src/daemon/fleet/voters.js'
import { nodeMeshPaths } from '../src/daemon/fleet/voter-node.js'
import { joinFleet } from '../src/daemon/fleet/join.js'
import { decodeJoinToken } from '../src/daemon/fleet/token.js'
import { decryptWithIdentity, generateRecoveryKey, readRecoveryKeyFile } from '../src/daemon/fleet/recovery.js'
import { identityToRecipient } from 'age-encryption'
import { startFleetListenerManager } from '../src/daemon/fleet/listener.js'
import { fakeFleet, type FakeFleet } from './fleet-fakes.js'
import { authorityDocument, hobby, join_, wireNode, withFleet, type Fleet } from './fleet-harness.js'
import { writeFileAtomic } from '../src/daemon/fleet/ca-store.js'
import { fleetLayout, parseEtcdEnv, renderEtcdEnv } from '../src/daemon/fleet/etcd-config.js'
import { buildContext, withSocketDaemon } from './identity-helpers.js'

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

// --- S4: a fleet fault never stops the daemon, and writes are durable ----------------

test('S4: writeFileAtomic syncs the file before the rename and the directory after it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-atomic-'))
  const target = join(dir, 'sub', 'join.json')
  const calls: string[] = []
  const paths = new Map<number, string>()
  const real = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync }
  fs.openSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    const fd = (real.openSync as (...a: unknown[]) => number)(path, ...rest)
    paths.set(fd, String(path))
    return fd
  }) as typeof fs.openSync
  fs.fsyncSync = ((fd: number) => {
    calls.push(`fsync ${paths.get(fd) ?? '?'}`)
    return real.fsyncSync(fd)
  }) as typeof fs.fsyncSync
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    calls.push(`rename ${String(to)}`)
    return real.renameSync(from, to)
  }) as typeof fs.renameSync
  syncBuiltinESMExports()
  try {
    writeFileAtomic(target, 'x', 0o600)
  } finally {
    Object.assign(fs, real)
    syncBuiltinESMExports()
  }
  assert.deepEqual(calls, [`fsync ${target}.tmp`, `rename ${target}`, `fsync ${dirname(target)}`])
  assert.equal(readFileSync(target, 'utf8'), 'x')
  assert.equal(fs.statSync(target).mode & 0o777, 0o600)
})

async function daemonWith(file: 'join.json' | 'authority/fleet.json', text: string, authority: boolean, fn: (socketPath: string, ctx: ReturnType<typeof buildContext>) => Promise<void>): Promise<void> {
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-')))
  ctx.config = { ...ctx.config, proxyPort: 0, httpPort: 0, fleetPort: 0, ...(authority ? { fleetRole: 'authority' as const } : {}) }
  const path = join(ctx.paths.fleetDir, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  const daemon = await startDaemon(ctx, { socketPath: ctx.paths.socketPath, apiPort: null })
  try {
    await fn(ctx.paths.socketPath, ctx)
  } finally {
    await daemon.close()
  }
}

test('S4: a data node whose join.json was cut short still starts, serves, and reports the fault in fleet status and /v1/health', async () => {
  for (const text of ['', '{\n  "version": 1,\n  "done": ["keys", "me', '{"version":1}', '[]']) {
    await daemonWith('join.json', text, false, async (socketPath, ctx) => {
      assert.equal(ctx.fleetListener?.state().running, false)
      assert.match(ctx.fleetListener?.state().reason ?? '', /join\.json/)
      const health = await socketCall(socketPath, 'GET', '/v1/health')
      assert.equal(health.status, 200)
      assert.equal(health.body.status, 'degraded')
      assert.equal(health.body.fleet, 'fault')
      const status = await socketCall(socketPath, 'GET', '/v1/fleet')
      assert.equal(status.status, 200, JSON.stringify(status.body))
      assert.match(status.body.fault, /join\.json/)
      // The box's own projects are still listed. A new one is refused, as it
      // is whenever the index cannot be written, and the refusal names the file.
      assert.equal((await socketCall(socketPath, 'GET', '/v1/projects')).status, 200)
      const created = await socketCall(socketPath, 'POST', '/v1/projects', { name: 'shop' })
      assert.equal(created.status, 409, JSON.stringify(created.body))
      assert.match(created.body.error.message, /join\.json cannot be used/)
      assert.match(created.body.error.hint, /own projects keep running/)
    })
  }
})

test('S4: an authority whose fleet.json is not JSON still starts its daemon and reports the fault', async () => {
  await daemonWith('authority/fleet.json', '{"version":1,"name":"acme","host":"auth.ac', true, async (socketPath, ctx) => {
    assert.equal(ctx.fleetListener?.state().running, false)
    assert.match(ctx.fleetListener?.state().reason ?? '', /fleet\.json/)
    const health = await socketCall(socketPath, 'GET', '/v1/health')
    assert.equal(health.body.fleet, 'fault')
    const status = await socketCall(socketPath, 'GET', '/v1/fleet')
    assert.equal(status.status, 200, JSON.stringify(status.body))
    assert.match(status.body.fault, /fleet\.json/)
    void fleetLayout
  })
})

// --- S5: a fleet document kept locally reaches etcd in the end -------------------------

const DOCUMENT_KEY = '/hobby/v1/fleet'

// A join whose new fleet document the authority signed and kept, and etcd
// refused. Returns the node, stopped at its claim step.
async function joinWithDocumentWriteLost(f: Fleet, ip: string): Promise<{ ctx: DaemonContext; fake: FakeFleet }> {
  const { token } = await createInvite(f.ctx, {})
  const fake = fakeFleet({ meshIp: ip, meshOf: f.fake, clusterOf: f.fake })
  fake.state.installed.delete('headscale')
  wireNode(f, fake)
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-s5-')))
  ctx.fleetSystem = fake.system
  f.fake.state.etcd.before = (op) => {
    if (op === `putKey:${DOCUMENT_KEY}`) throw new HobbyError('runtime_unavailable', 'etcd refused a write: 14 UNAVAILABLE (fake)')
  }
  await assert.rejects(joinFleet(ctx, { token, label: 'box-b' }), /fleet join stopped at claim/)
  f.fake.state.etcd.before = null
  return { ctx, fake }
}

test('S5: a join resumed after etcd refused the new fleet document writes that document to etcd', async () => {
  await withFleet(async (f) => {
    const node = await joinWithDocumentWriteLost(f, '100.64.0.2')
    const local = await authorityDocument(f.ctx)
    assert.equal(local.document.epoch, 2, 'the authority kept the document it signed')
    assert.notEqual(f.fake.state.etcd.kv.get(DOCUMENT_KEY), local.jwt, 'and etcd does not have it')

    const joined = await joinFleet(node.ctx, { resume: true })
    assert.equal(joined.fleetDocument.epoch, 2)
    assert.equal(f.fake.state.etcd.kv.get(DOCUMENT_KEY), (await authorityDocument(f.ctx)).jwt, 'etcd has the document every other node reads')
  })
})

test('S5: the authority\'s sweep writes a document etcd is behind on, with no resume and no other change', async () => {
  const fake = fakeFleet()
  fake.state.meshIp = '127.0.0.1'
  fake.state.dns.local = ['127.0.0.1']
  fake.state.dns.resolved = ['127.0.0.1']
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    const manager = startFleetListenerManager(ctx, { port: 0, sweepEveryMs: 25, voterPass: false })
    ctx.fleetListener = manager
    try {
      const init = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', join(mkdtempSync(join(tmpdir(), 'hobby-s5-key-')), 'k'), '--json'], env)
      assert.equal(init.code, 0, init.err.join('\n'))
      const f: Fleet = { env, ctx, fake, boxes: new Map(), calls: [] }
      await joinWithDocumentWriteLost(f, '100.64.0.2')
      const local = await authorityDocument(ctx)
      assert.equal(local.document.epoch, 2)
      for (let i = 0; i < 200 && fake.state.etcd.kv.get(DOCUMENT_KEY) !== local.jwt; i++) await new Promise((r) => setTimeout(r, 10))
      assert.equal(fake.state.etcd.kv.get(DOCUMENT_KEY), local.jwt, 'the sweep published it')
    } finally {
      await manager.close()
    }
  })
})

// --- S6: the recovery key cannot be lost by an interrupted init --------------------------

async function withFakeAuthorityBox(fn: (env: NodeJS.ProcessEnv, ctx: DaemonContext, fake: FakeFleet) => Promise<void>): Promise<void> {
  const fake = fakeFleet()
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    await fn(env, ctx, fake)
  })
}

function authorityRecordOf(ctx: DaemonContext): { done: string[]; recoveryRecipient?: string } {
  return JSON.parse(readFileSync(fleetLayout(ctx.paths.fleetDir).authorityRecord, 'utf8'))
}

test('S6: an init whose CLI stopped before it showed the recovery key is run again, and the key it then shows is the one exports go to', async () => {
  await withFakeAuthorityBox(async (env, ctx) => {
    // What the CLI sends, and then the CLI is gone (an SSH drop, Ctrl-C)
    // before it prints the private half it made.
    const lost = await generateRecoveryKey()
    const first = await socketCall(ctx.paths.socketPath, 'POST', '/v1/fleet/init', { name: 'acme', host: 'auth.acme.test', recoveryRecipient: lost.recipient })
    assert.equal(first.status, 201, JSON.stringify(first.body))

    const again = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test'], env)
    assert.equal(again.code, 0, again.err.join('\n'))
    const shown = /^ {2}(AGE-SECRET-KEY-1[0-9A-Z]+)$/m.exec(again.out.join('\n'))?.[1]
    assert.ok(shown !== undefined, again.out.join('\n'))
    const record = authorityRecordOf(ctx)
    assert.equal(record.recoveryRecipient, await identityToRecipient(shown), 'exports go to the key that was shown')
    assert.notEqual(record.recoveryRecipient, lost.recipient)
    assert.ok(record.done.includes('recovery-key'))
  })
})

test('S6: hobby fleet authority recovery-key makes a new recovery key, and the next export opens with it and not the old one', async () => {
  await withFakeAuthorityBox(async (env, ctx, fake) => {
    const dir = mkdtempSync(join(tmpdir(), 'hobby-s6-'))
    const init = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', join(dir, 'first.key'), '--json'], env)
    assert.equal(init.code, 0, init.err.join('\n'))
    const before = authorityRecordOf(ctx).recoveryRecipient

    const res = await hobby(['fleet', 'authority', 'recovery-key', '--out', join(dir, 'second.key')], env)
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.equal(fs.statSync(join(dir, 'second.key')).mode & 0o777, 0o600)
    const identity = readRecoveryKeyFile(readFileSync(join(dir, 'second.key'), 'utf8'))
    const after = authorityRecordOf(ctx).recoveryRecipient
    assert.equal(after, await identityToRecipient(identity))
    assert.notEqual(after, before)
    assert.doesNotMatch(res.out.join('\n'), /AGE-SECRET-KEY/)

    // What an export copies from Headscale and tailscaled.
    mkdirSync(dirname(fake.system.headscaleDbPath), { recursive: true })
    const db = openDatabase(fake.system.headscaleDbPath)
    db.exec('CREATE TABLE nodes (id INTEGER PRIMARY KEY)')
    db.close()
    for (const file of fake.system.headscaleKeyFiles) writeFileSync(file, 'privkey\n')
    mkdirSync(dirname(fake.system.tailscaleStatePath), { recursive: true })
    writeFileSync(fake.system.tailscaleStatePath, '{}')
    const out = join(dir, 'export.tar.age')
    const exported = await hobby(['fleet', 'authority', 'export', '--out', out], env)
    assert.equal(exported.code, 0, exported.err.join('\n'))
    const sealed = new Uint8Array(readFileSync(out))
    assert.ok((await decryptWithIdentity(identity, sealed)).length > 0)
    await assert.rejects(decryptWithIdentity(readRecoveryKeyFile(readFileSync(join(dir, 'first.key'), 'utf8')), sealed))

    // Shown once when no file is asked for, and never in JSON.
    const printed = await hobby(['fleet', 'authority', 'recovery-key'], env)
    assert.equal(printed.code, 0, printed.err.join('\n'))
    const shown = /^ {2}(AGE-SECRET-KEY-1[0-9A-Z]+)$/m.exec(printed.out.join('\n'))?.[1]
    assert.ok(shown !== undefined)
    assert.equal(authorityRecordOf(ctx).recoveryRecipient, await identityToRecipient(shown))
    const json = await hobby(['fleet', 'authority', 'recovery-key', '--json'], env)
    assert.equal(json.code, 2)
    assert.match(json.err.join('\n'), /with --json, give --out <file>/)
  })
})

test('S6: the recovery key file is whole before the daemon is asked to use it', async () => {
  await withFakeAuthorityBox(async (env, ctx, fake) => {
    const file = join(mkdtempSync(join(tmpdir(), 'hobby-s6-')), 'recovery.key')
    let atLastStep = ''
    // The fleet document is the step before the recovery key: by then the
    // CLI must already have written the key it will be asked to keep.
    const put = fake.system.openIndex
    fake.system.openIndex = (conn) => {
      if (fs.existsSync(file)) atLastStep = readFileSync(file, 'utf8')
      return put(conn)
    }
    const res = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', file, '--json'], env)
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.equal(authorityRecordOf(ctx).recoveryRecipient, await identityToRecipient(readRecoveryKeyFile(atLastStep)))
  })
})

// --- S7: etcd's history is compacted, and a full index is cleared ------------------------

test('S7: every etcd.env turns on etcd\'s own auto-compaction, by revision', () => {
  const env = parseEtcdEnv(
    renderEtcdEnv({
      name: 'authority',
      meshIp: '100.64.0.1',
      dataDir: '/d',
      clusterState: 'new',
      initialCluster: [{ name: 'authority', meshIp: '100.64.0.1' }],
      clusterToken: 't',
      serverCert: '/s.crt',
      serverKey: '/s.key',
      peerCert: '/p.crt',
      peerKey: '/p.key',
      fleetCa: '/ca.crt',
      peerCa: '/pca.crt',
      peerCrl: '/p.crl',
    })
  )
  assert.equal(env['ETCD_AUTO_COMPACTION_MODE'], 'revision')
  assert.equal(env['ETCD_AUTO_COMPACTION_RETENTION'], '1000')
  assert.equal(env['ETCD_QUOTA_BACKEND_BYTES'], String(256 * 1024 * 1024))
})

const MIB = 1024 * 1024

// A member's put loop took the index to its quota: etcd raised NOSPACE.
function fillIndex(f: Fleet, live = 20 * 1024): void {
  f.fake.state.etcd.space = { size: 256 * MIB, inUse: 255 * MIB, live }
  f.fake.state.etcd.alarms = [{ memberId: f.fake.state.cluster.members[0]?.id ?? '100', alarm: 'NOSPACE' }]
}

test('S7: with NOSPACE raised the authority compacts, defragments each member in turn and disarms, and the index takes writes again', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    fillIndex(f)
    const before = await fleetStatus(f.ctx)
    assert.deepEqual(before.etcd.alarms, ['NOSPACE on authority'])
    const said = await hobby(['fleet', 'status'], f.env)
    assert.match(said.err.join('\n'), /etcd has raised NOSPACE on authority: the index is full and takes no writes/)
    // A write is refused, as etcd refuses it.
    const jwt = (await authorityDocument(f.ctx)).jwt
    await assert.rejects(writeFleetDocumentToIndex(f.fake.system, f.ctx.paths, '100.64.0.1', jwt), /database space exceeded/)

    f.fake.events.length = 0
    const result = await tendIndexSpace(f.ctx)
    assert.deepEqual(result.alarms, ['NOSPACE on authority'])
    assert.equal(result.compacted, true)
    assert.deepEqual(result.defragmented.sort(), ['100.64.0.1', '100.64.0.2', '100.64.0.3'])
    assert.deepEqual(result.disarmed, ['NOSPACE on authority'])
    assert.equal(result.held, null)
    // Compaction first, each member by itself on its own connection, the
    // alarm last.
    const did = f.fake.events.filter((e) => /^index\.(compactNow|defragment|disarm)/.test(e))
    assert.equal(did[0], 'index.compactNow')
    assert.deepEqual(did.slice(1, 4).sort(), ['index.defragment:https://100.64.0.1:2379', 'index.defragment:https://100.64.0.2:2379', 'index.defragment:https://100.64.0.3:2379'])
    assert.match(did[4] ?? '', /^index\.disarm:NOSPACE:/)
    assert.deepEqual((await fleetStatus(f.ctx)).etcd.alarms, [])
    await writeFleetDocumentToIndex(f.fake.system, f.ctx.paths, '100.64.0.1', jwt)

    // Nothing to do, nothing done.
    f.fake.events.length = 0
    const quiet = await tendIndexSpace(f.ctx)
    assert.equal(quiet.compacted, false)
    assert.deepEqual(f.fake.events.filter((e) => /^index\.(compactNow|defragment|disarm)/.test(e)), [])
  })
})

test('S7: a file past half the quota is compacted and defragmented before etcd refuses anything', async () => {
  await withFleet(async (f) => {
    f.fake.state.etcd.space = { size: 130 * MIB, inUse: 129 * MIB, live: 20 * 1024 }
    const result = await tendIndexSpace(f.ctx)
    assert.equal(result.compacted, true)
    assert.deepEqual(result.defragmented, ['100.64.0.1'])
    assert.deepEqual(result.disarmed, [])
    assert.equal(f.fake.state.etcd.space.size, 20 * 1024)
  })
})

test('S7: nothing is defragmented during a voter change or while a member is silent, and an index full of live keys keeps its alarm', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const touched = (): string[] => f.fake.events.filter((e) => /^index\.(compactNow|defragment|disarm)/.test(e))

    fillIndex(f)
    const votersFile = fleetLayout(f.ctx.paths.fleetDir).voters
    const state = JSON.parse(readFileSync(votersFile, 'utf8'))
    writeFileSync(votersFile, JSON.stringify({ ...state, change: { kind: 'add', nodes: ['node-x'], stage: 'learners', startedAt: new Date().toISOString() } }))
    f.fake.events.length = 0
    assert.match((await tendIndexSpace(f.ctx)).held ?? '', /a voter change is under way/)
    assert.deepEqual(touched(), [])
    writeFileSync(votersFile, JSON.stringify(state))

    // One voter's etcd is down.
    const down = f.fake.state.cluster.members.find((m) => m.peerUrl.includes('100.64.0.3'))
    assert.ok(down)
    down.started = false
    assert.match((await tendIndexSpace(f.ctx)).held ?? '', /not every member answers \(100\.64\.0\.3\)/)
    assert.deepEqual(touched(), [])
    down.started = true

    // Full of live keys: compacting and defragmenting frees nothing.
    fillIndex(f, 250 * MIB)
    const full = await tendIndexSpace(f.ctx)
    assert.equal(full.compacted, true)
    assert.deepEqual(full.disarmed, [])
    assert.match(full.held ?? '', /full of live keys, not history/)
    assert.equal(f.fake.state.etcd.alarms.length, 1)
  })
})

test('S7: an etcd.env from before auto-compaction is moved over at daemon start, on the authority and on a voter, and etcd restarted', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    for (const [ctx, fake, migrate] of [
      [f.ctx, f.fake, migrateAuthorityEtcd],
      [a.ctx, a.fake, migrateVoterEtcd],
    ] as const) {
      const file = fleetLayout(ctx.paths.fleetDir).etcdEnv
      // As F3 and F4 wrote it.
      const old = readFileSync(file, 'utf8').split('\n').filter((line) => !line.startsWith('ETCD_AUTO_COMPACTION_')).join('\n')
      writeFileSync(file, old)
      fake.events.length = 0
      const moved = await migrate(ctx.paths, fake.system)
      assert.deepEqual(moved.changed, ['etcd.env (auto-compaction)', 'etcd restarted'])
      assert.ok(fake.events.includes('services.restart:etcd'))
      const now = parseEtcdEnv(readFileSync(file, 'utf8'))
      assert.equal(now['ETCD_AUTO_COMPACTION_MODE'], 'revision')
      assert.equal(now['ETCD_AUTO_COMPACTION_RETENTION'], '1000')
      // Every other setting is as it was, and the file is still 0600.
      assert.deepEqual({ ...now, ETCD_AUTO_COMPACTION_MODE: undefined, ETCD_AUTO_COMPACTION_RETENTION: undefined }, { ...parseEtcdEnv(old), ETCD_AUTO_COMPACTION_MODE: undefined, ETCD_AUTO_COMPACTION_RETENTION: undefined })
      assert.equal(fs.statSync(file).mode & 0o777, 0o600)
      // A second start changes nothing and restarts nothing.
      fake.events.length = 0
      assert.deepEqual((await migrate(ctx.paths, fake.system)).changed, [])
      assert.equal(fake.events.includes('services.restart:etcd'), false)
    }
  })
})

// --- S8: only a typed "invite refused" answer undoes a join ------------------------------

// A node about to join, with its calls to the authority passing through
// `answer` first: a result from it is what the authority "said".
async function joiningNode(f: Fleet, ip: string, answer: (path: string) => { status: number; body: unknown } | null): Promise<{ ctx: DaemonContext; fake: FakeFleet; token: string }> {
  const { token } = await createInvite(f.ctx, {})
  const fake = fakeFleet({ meshIp: ip, meshOf: f.fake, clusterOf: f.fake })
  fake.state.installed.delete('headscale')
  wireNode(f, fake)
  const real = fake.system.fleetHttp
  fake.system.fleetHttp = async (req) => answer(req.path) ?? real(req)
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-s8-')))
  ctx.fleetSystem = fake.system
  return { ctx, fake, token }
}

for (const [what, said] of [
  ['a 400 from a request the authority could not read', { status: 400, body: { error: { code: 'usage', message: 'the join request has no label' } } }],
  ['a 403 from the listener before the join endpoint ran', { status: 403, body: { error: { code: 'forbidden', message: 'this certificate is not a member\'s' } } }],
  ['a 409 from an authority whose own fleet file is damaged', { status: 409, body: { error: { code: 'conflict', message: 'the fleet file invites.json on this box is damaged' } } }],
  ['a 404 from a daemon older than the join endpoint', { status: 404, body: { error: { code: 'not_found', message: 'no such fleet route' } } }],
  ['a 409 with no body from something in between', { status: 409, body: null }],
] as const) {
  test(`S8: ${what} leaves the join for --resume, and the resume finishes it`, async () => {
    await withFleet(async (f) => {
      let broken = true
      const node = await joiningNode(f, '100.64.0.2', (path) => (broken && path === '/v1/fleet/join' ? said : null))
      const err = (await joinFleet(node.ctx, { token: node.token, label: 'box-b' }).then(
        () => null,
        (e: unknown) => e
      )) as HobbyError | null
      assert.ok(err instanceof HobbyError)
      assert.match(err.message, /fleet join stopped at claim/)
      assert.match(err.hint ?? '', /hobby fleet join --resume/)
      assert.equal(node.fake.events.includes('tailscale.logout'), false, 'the box stays on the mesh')
      const layout = fleetLayout(node.ctx.paths.fleetDir)
      assert.ok(fs.existsSync(layout.join), 'the join record is kept')
      assert.ok(fs.existsSync(certPaths(layout, 'node-client').key), 'and the keys it made')
      broken = false
      const joined = await joinFleet(node.ctx, { resume: true })
      assert.equal(joined.fleetDocument.epoch, 2)
    })
  })
}

test('S8: the authority marks each of its invite refusals, and only those; the marked one undoes the join', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-b', '100.64.0.2')
    // A label a member has: refused by the join endpoint itself.
    const node = await joiningNode(f, '100.64.0.3', () => null)
    let seen: unknown = null
    const real = node.fake.system.fleetHttp
    node.fake.system.fleetHttp = async (req) => {
      const res = await real(req)
      if (req.path === '/v1/fleet/join') seen = res.body
      return res
    }
    await assert.rejects(joinFleet(node.ctx, { token: node.token, label: 'box-b' }), /fleet join refused: the authority refused this join: the label box-b is used by a member already/)
    assert.equal((seen as { error: { refused?: string } }).error.refused, 'invite')
    assert.ok(node.fake.events.includes('tailscale.logout'))
    assert.equal(fs.existsSync(node.ctx.paths.fleetDir), false)

  })
})

// --- minors -------------------------------------------------------------------------------

test('M6: a peer revocation list older than the one installed is refused, and the same or a newer one is taken', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-m6-'))
  const layout = fleetLayout(dir)
  mkdirSync(dirname(layout.etcdPeerCrl), { recursive: true })
  const peerCa = await createCa('peer', 'acme')
  const pem = certificateToPem(peerCa.certificate)
  const revoked = [{ serialNumber: '0a', revokedAt: new Date() }]
  const two = await createRevocationList(peerCa, 2, revoked)
  const one = await createRevocationList(peerCa, 1, [])
  await installPeerCrl(layout, two, pem)
  // The list from before the revocation, replayed.
  await assert.rejects(installPeerCrl(layout, one, pem), /older \(number 1\) than the one this box holds \(number 2\)/)
  assert.deepEqual(new Uint8Array(readFileSync(layout.etcdPeerCrl)), two)
  await installPeerCrl(layout, two, pem)
  await installPeerCrl(layout, await createRevocationList(peerCa, 3, revoked), pem)
  assert.equal(readRevocationList(new Uint8Array(readFileSync(layout.etcdPeerCrl))).number, 3)
})

test('M5: the mesh-paths route pings mesh addresses only, and refuses anything else before a ping is made', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    a.fake.events.length = 0
    for (const peers of [['--tun=userspace-networking'], ['100.64.0.1', 'box-b.example'], ['100.64.0.1; reboot'], Array.from({ length: 65 }, (_, i) => `100.64.1.${i}`)]) {
      await assert.rejects(nodeMeshPaths(a.ctx.paths, a.fake.system, { peers }), /mesh IP/)
    }
    assert.deepEqual(a.fake.events.filter((e) => e.startsWith('tailscale.ping')), [])
    const ok = await nodeMeshPaths(a.ctx.paths, a.fake.system, { peers: ['100.64.0.1', 'fd7a:115c:a1e0::1'] })
    assert.equal(ok.status, 200)
    assert.equal(a.fake.events.filter((e) => e.startsWith('tailscale.ping')).length, 2)
  })
})

test('M4: a voter that named its etcd with a comma and an equals sign cannot add a member to the next voter\'s initial cluster', async () => {
  // The setting itself refuses such a name, and says whose it is.
  const env = (name: string): string =>
    renderEtcdEnv({
      name: 'node-x',
      meshIp: '100.64.0.9',
      dataDir: '/d',
      clusterState: 'existing',
      initialCluster: [{ name, meshIp: '100.64.0.2' }, { name: 'node-x', meshIp: '100.64.0.9' }],
      clusterToken: 't',
      serverCert: '/s.crt',
      serverKey: '/s.key',
      peerCert: '/p.crt',
      peerKey: '/p.key',
      fleetCa: '/ca.crt',
      peerCa: '/pca.crt',
      peerCrl: '/p.crl',
    })
  assert.throws(() => env('a,evil=https://203.0.113.9:2380'), /the etcd member name "a,evil=https:\/\/203\.0\.113\.9:2380" \(at 100\.64\.0\.2\) is not one I put in a cluster list/)
  assert.match(env('node-27306eeb-23c7-492b-a072-32fbe5dd9b9b'), /ETCD_INITIAL_CLUSTER='node-27306eeb/)

  // And a promotion goes on past one: the member is listed under the id the
  // fleet document gives its address.
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const hostile = f.fake.state.cluster.members.find((m) => m.peerUrl.includes('100.64.0.2'))
    assert.ok(hostile)
    hostile.name = 'a,evil=https://203.0.113.9:2380'
    const c = await join_(f, 'box-c', '100.64.0.4')
    await join_(f, 'box-d', '100.64.0.5')
    const pass = await promoteVoters(f.ctx)
    assert.equal(pass.promoted.length, 2, JSON.stringify(pass))
    const cluster = parseEtcdEnv(readFileSync(fleetLayout(c.ctx.paths.fleetDir).etcdEnv, 'utf8'))['ETCD_INITIAL_CLUSTER'] ?? ''
    assert.equal(cluster.includes('evil'), false, cluster)
    assert.ok(cluster.includes(`${a.id}=https://100.64.0.2:2380`), cluster)
  })
})

test('M9: once the box is on the mesh, the spent pre-auth key is no longer in join.json, and the join still resumes', async () => {
  await withFleet(async (f) => {
    let broken = true
    const node = await joiningNode(f, '100.64.0.2', (path) => (broken && path === '/v1/fleet/join' ? { status: 503, body: { error: { code: 'runtime_unavailable', message: 'etcd is away' } } } : null))
    await assert.rejects(joinFleet(node.ctx, { token: node.token, label: 'box-b' }), /fleet join stopped at claim/)
    const { authKey, secret } = decodeJoinToken(node.token)
    const kept = readFileSync(fleetLayout(node.ctx.paths.fleetDir).join, 'utf8')
    assert.equal(kept.includes(authKey), false, 'the pre-auth key is gone')
    assert.ok(kept.includes(secret), 'the secret stays: a resumed claim proves itself with it')
    broken = false
    await joinFleet(node.ctx, { resume: true })
    assert.equal(readFileSync(fleetLayout(node.ctx.paths.fleetDir).join, 'utf8').includes(secret), false)
  })
})
