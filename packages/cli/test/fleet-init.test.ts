// `hobby fleet init` and POST /v1/fleet/init (ADR 0024, F1 "Creating a
// fleet"). Only the CAs are built: the command makes them, refuses a box
// that cannot be an authority, and exits 7 for the steps still to come.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAdmin, createOrg } from '@hobby.sh/identity'
import { run, type Io, type ReadLineOptions } from '../src/cli/main.js'
import { saveRemote } from '../src/cli/remote.js'
import { ensureIdentity } from '../src/daemon/identity.js'
import { caFiles, loadAuthorityCa, readPeerRevocationList } from '../src/daemon/fleet/ca-store.js'
import { NOT_BUILT_STEPS } from '../src/daemon/fleet/init.js'
import { ADA, withSocketDaemon } from './identity-helpers.js'

interface Captured {
  code: number
  out: string[]
  err: string[]
}

async function hobby(argv: string[], env: NodeJS.ProcessEnv): Promise<Captured> {
  const out: string[] = []
  const err: string[] = []
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env,
    cwd: mkdtempSync(join(tmpdir(), 'hobby-fleet-init-cwd-')),
    isTTY: false,
    readLine: async (_opts?: ReadLineOptions) => '',
  }
  const code = await run(argv, io)
  return { code, out, err }
}

const INIT = ['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test']

test('on a fresh box it makes both CAs and the empty peer list, then says the rest is not built (exit 7)', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const res = await hobby(INIT, env)
    assert.equal(res.code, 7, res.err.join('\n'))
    assert.match(res.out.join('\n'), /I made the two certificate authorities for the fleet acme/)
    assert.match(res.err.join('\n'), /hobby fleet init is not built yet/)
    assert.match(res.err.join('\n'), /auth\.acme\.test/)

    const paths = ctx.paths
    for (const kind of ['fleet', 'peer'] as const) {
      assert.equal(statSync(caFiles(paths.fleetCaDir, kind).key).mode & 0o777, 0o600)
      const ca = await loadAuthorityCa(paths, kind)
      assert.match(ca.certificate.subject, /O=acme/)
    }
    assert.deepEqual(readPeerRevocationList(paths).entries, [])
    const record = JSON.parse(readFileSync(join(paths.fleetDir, 'authority', 'fleet.json'), 'utf8'))
    assert.equal(record.name, 'acme')
    assert.equal(record.host, 'auth.acme.test')
    assert.equal(statSync(join(paths.fleetDir, 'authority', 'fleet.json')).mode & 0o777, 0o600)
    // The staging directory was renamed into place, not left beside it.
    assert.deepEqual(readdirSync(paths.home).filter((name) => name.startsWith('fleet.')), [])
  })
})

test('--json prints the result on stdout and a not_built envelope on stderr', async () => {
  await withSocketDaemon(async (env) => {
    const res = await hobby([...INIT, '--json'], env)
    assert.equal(res.code, 7)
    const body = JSON.parse(res.out.join(''))
    assert.equal(body.fleet.name, 'acme')
    assert.match(body.ca.fleet.sha256, /^[0-9a-f]{64}$/)
    assert.match(body.ca.peer.sha256, /^[0-9a-f]{64}$/)
    assert.notEqual(body.ca.fleet.sha256, body.ca.peer.sha256)
    assert.deepEqual(body.ca.peerRevocationList, { number: 1, revoked: 0 })
    assert.deepEqual(body.notBuilt, [...NOT_BUILT_STEPS])
    assert.equal(JSON.parse(res.err.join('')).error.code, 'not_built')
  })
})

test('a second fleet init is refused and leaves the first CAs alone', async () => {
  await withSocketDaemon(async (env, ctx) => {
    await hobby(INIT, env)
    const before = readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').key)
    const res = await hobby(['fleet', 'init', '--name', 'other', '--host', 'other.acme.test'], env)
    assert.equal(res.code, 4)
    assert.match(res.err.join('\n'), /already part of a fleet/)
    assert.deepEqual(readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').key), before)
  })
})

test('a box with a project is refused, and no fleet state is written', async () => {
  await withSocketDaemon(async (env, ctx) => {
    ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300 })
    const res = await hobby(INIT, env)
    assert.equal(res.code, 4)
    assert.match(res.err.join('\n'), /has a project, and a fleet's authority holds none/)
    assert.equal(existsSync(ctx.paths.fleetDir), false)
  })
})

test('a box with an Organization is refused', async () => {
  await withSocketDaemon(async (env, ctx) => {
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
  await withSocketDaemon(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    const res = await hobby(INIT, env)
    assert.equal(res.code, 7, res.err.join('\n'))
  })
})

test('usage: name and host are required, and must be a valid name and a DNS name', async () => {
  await withSocketDaemon(async (env, ctx) => {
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
  await withSocketDaemon(async (env, ctx) => {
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
  assert.match(planned, /hobby fleet init --name <fleet> --host <dns name>/)
})
