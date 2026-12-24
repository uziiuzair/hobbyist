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
import { startDaemon } from '../src/daemon/server.js'
import { writeFileAtomic } from '../src/daemon/fleet/ca-store.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import { buildContext } from './identity-helpers.js'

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
