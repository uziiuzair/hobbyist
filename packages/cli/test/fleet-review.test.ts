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
import { createInvite } from '../src/daemon/fleet/invites.js'
import { joinFleet } from '../src/daemon/fleet/join.js'
import { decryptWithIdentity, generateRecoveryKey, readRecoveryKeyFile } from '../src/daemon/fleet/recovery.js'
import { identityToRecipient } from 'age-encryption'
import { startFleetListenerManager } from '../src/daemon/fleet/listener.js'
import { fakeFleet, type FakeFleet } from './fleet-fakes.js'
import { authorityDocument, hobby, wireNode, withFleet, type Fleet } from './fleet-harness.js'
import { writeFileAtomic } from '../src/daemon/fleet/ca-store.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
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
