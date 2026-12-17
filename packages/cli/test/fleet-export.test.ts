// `hobby fleet authority export` (ADR 0024; F7 "Losing the authority"):
// the authority's state as a tar encrypted to the recovery key. Against the
// fakes of fleet-fakes.ts, with a real SQLite database standing in for
// Headscale's, so VACUUM INTO is the real thing, and the system's tar.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openDatabase, openDatabaseReadOnly } from '@hobby.sh/core'
import { run, type Io } from '../src/cli/main.js'
import type { DaemonContext } from '../src/daemon/context.js'
import { decryptWithIdentity, readRecoveryKeyFile } from '../src/daemon/fleet/recovery.js'
import { fakeFleet, type FakeFleet } from './fleet-fakes.js'
import { withSocketDaemon } from './identity-helpers.js'

async function hobby(argv: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env,
    cwd: cwd ?? mkdtempSync(join(tmpdir(), 'hobby-fleet-export-cwd-')),
    isTTY: false,
    readLine: async () => '',
  }
  return { code: await run(argv, io), out, err }
}

// A Headscale database in WAL mode whose newest row is still in the WAL,
// held open so it is not checkpointed: a copy of the main file alone would
// miss it.
function headscaleDatabase(fake: FakeFleet): { close(): void } {
  mkdirSync(join(fake.system.headscaleDbPath, '..'), { recursive: true })
  const db = openDatabase(fake.system.headscaleDbPath)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE nodes (id INTEGER PRIMARY KEY, given_name TEXT)')
  db.exec("INSERT INTO nodes (given_name) VALUES ('authority')")
  for (const key of fake.system.headscaleKeyFiles) writeFileSync(key, `privkey:${key.split('/').pop()}\n`)
  mkdirSync(join(fake.system.tailscaleStatePath, '..'), { recursive: true })
  writeFileSync(fake.system.tailscaleStatePath, '{"_machinekey":"x"}')
  return db
}

async function withAuthority(fn: (env: NodeJS.ProcessEnv, ctx: DaemonContext, fake: FakeFleet, identity: string) => Promise<void>): Promise<void> {
  const fake = fakeFleet()
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    const keyFile = join(mkdtempSync(join(tmpdir(), 'hobby-fleet-key-')), 'recovery.key')
    const init = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', keyFile], env)
    assert.equal(init.code, 0, init.err.join('\n'))
    await fn(env, ctx, fake, readRecoveryKeyFile(readFileSync(keyFile, 'utf8')))
  })
}

function untar(archive: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-fleet-export-out-'))
  const file = join(dir, 'export.tar')
  writeFileSync(file, archive)
  mkdirSync(join(dir, 'x'))
  execFileSync('tar', ['-x', '-f', file, '-C', join(dir, 'x')])
  return join(dir, 'x')
}

function walk(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name), base) : [join(dir, e.name).slice(base.length + 1)]))
    .sort()
}

test('the export opens with the recovery key only, and holds the CAs, the document, a consistent Headscale copy and the snapshot', async () => {
  await withAuthority(async (env, ctx, fake, identity) => {
    const db = headscaleDatabase(fake)
    try {
      const cwd = mkdtempSync(join(tmpdir(), 'hobby-fleet-export-'))
      const res = await hobby(['fleet', 'authority', 'export', '--out', 'acme.tar.age', '--json'], env, cwd)
      assert.equal(res.code, 0, res.err.join('\n'))
      const body = JSON.parse(res.out.join(''))
      const out = join(cwd, 'acme.tar.age')
      assert.equal(body.out, out)
      assert.equal(statSync(out).mode & 0o777, 0o600)
      const encrypted = readFileSync(out)
      assert.equal(body.bytes, encrypted.length)
      assert.equal(body.sha256, createHash('sha256').update(encrypted).digest('hex'))
      assert.match(encrypted.subarray(0, 40).toString('latin1'), /^age-encryption\.org\/v1\n-> X25519 /)
      // Nothing readable inside without the key.
      assert.doesNotMatch(encrypted.toString('latin1'), /PRIVATE KEY|hobby-fleet-ca/)

      const dir = untar(await decryptWithIdentity(identity, new Uint8Array(encrypted)))
      const files = walk(dir)
      for (const want of [
        'manifest.json',
        'authority/ca/fleet-ca.key',
        'authority/ca/fleet-ca.crt',
        'authority/ca/peer-ca.key',
        'authority/ca/peer-ca.crt',
        'authority/ca/peer-ca.crl',
        'authority/fleet.json',
        'certs/node-client.key',
        'certs/root.crt',
        'document.json',
        'headscale/db.sqlite',
        'headscale/noise_private.key',
        'headscale/derp_server_private.key',
        'headscale/config.yaml',
        'tailscale/tailscaled.state',
        'etcd/snapshot.db',
      ]) {
        assert.ok(files.includes(want), `${want} missing from ${files.join(', ')}`)
      }
      assert.deepEqual(body.files, ['manifest.json', ...files.filter((f) => f !== 'manifest.json')])
      assert.equal(readFileSync(join(dir, 'authority/ca/fleet-ca.key'), 'utf8'), readFileSync(join(ctx.paths.fleetCaDir, 'fleet-ca.key'), 'utf8'))
      assert.equal(readFileSync(join(dir, 'etcd/snapshot.db'), 'utf8'), fake.state.snapshotBytes)

      const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
      assert.equal(manifest.format, 'hobby-fleet-authority-export')
      assert.equal(manifest.fleet.name, 'acme')
      assert.equal(manifest.epoch, 1)
      assert.equal(manifest.recipient, body.recipient)
      for (const entry of manifest.files as Array<{ path: string; sha256: string }>) {
        assert.equal(createHash('sha256').update(readFileSync(join(dir, entry.path))).digest('hex'), entry.sha256, entry.path)
      }

      // VACUUM INTO took the row that was only in the WAL.
      const copy = openDatabaseReadOnly(join(dir, 'headscale/db.sqlite'))
      assert.deepEqual(copy.prepare('SELECT given_name FROM nodes').all().map((row) => ({ ...(row as object) })), [{ given_name: 'authority' }])
      copy.close()

      // etcdctl ran as root against the mesh IP.
      const argv = fake.state.etcdctl[0] as string[]
      assert.deepEqual(argv.slice(-3).slice(0, 2), ['snapshot', 'save'])
      assert.equal(argv[argv.indexOf('--endpoints') + 1], 'https://100.64.0.1:2379')
      assert.match(argv[argv.indexOf('--cert') + 1] as string, /certs\/root\.crt$/)

      // The private half is nowhere in the export, and the staging folder is gone.
      for (const file of files) assert.doesNotMatch(readFileSync(join(dir, file), 'latin1'), /AGE-SECRET-KEY/, file)
      assert.deepEqual(readdirSync(join(ctx.paths.fleetDir, 'authority')).filter((n) => n.startsWith('.export-')), [])

      // A second export to the same file is refused and leaves it alone.
      const again = await hobby(['fleet', 'authority', 'export', '--out', out], env)
      assert.equal(again.code, 2)
      assert.match(again.err.join('\n'), /already exists, and I will not write an export over it/)
      assert.deepEqual(readFileSync(out), encrypted)
    } finally {
      db.close()
    }
  })
})

test('another recovery key does not open it', async () => {
  await withAuthority(async (env, _ctx, fake) => {
    const db = headscaleDatabase(fake)
    try {
      const out = join(mkdtempSync(join(tmpdir(), 'hobby-fleet-export-')), 'x.age')
      assert.equal((await hobby(['fleet', 'authority', 'export', '--out', out], env)).code, 0)
      const { generateRecoveryKey } = await import('../src/daemon/fleet/recovery.js')
      const other = await generateRecoveryKey()
      await assert.rejects(decryptWithIdentity(other.identity, new Uint8Array(readFileSync(out))), /does not open this export/)
    } finally {
      db.close()
    }
  })
})

test('a failed snapshot writes no export', async () => {
  await withAuthority(async (env, ctx, fake) => {
    const db = headscaleDatabase(fake)
    try {
      fake.system.etcdctl = async () => {
        throw new Error('permission denied')
      }
      const out = join(mkdtempSync(join(tmpdir(), 'hobby-fleet-export-')), 'x.age')
      const res = await hobby(['fleet', 'authority', 'export', '--out', out], env)
      assert.equal(res.code, 1)
      assert.match(res.err.join('\n'), /etcd did not give a snapshot: permission denied/)
      assert.equal(existsSync(out), false)
      assert.deepEqual(readdirSync(join(ctx.paths.fleetDir, 'authority')).filter((n) => n.startsWith('.export-')), [])
    } finally {
      db.close()
    }
  })
})

test('a box that is not a finished authority has nothing to export', async () => {
  await withSocketDaemon(async (env) => {
    const res = await hobby(['fleet', 'authority', 'export', '--out', '/tmp/never.age'], env)
    assert.equal(res.code, 4)
    assert.match(res.err.join('\n'), /this box is not the authority of a fleet/)
  })
  const usage = await hobby(['fleet', 'authority', 'export'], {})
  assert.equal(usage.code, 2)
  assert.match(usage.err.join('\n'), /hobby fleet authority export --out <file>/)
})
