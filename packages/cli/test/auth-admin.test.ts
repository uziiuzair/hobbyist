// `hobby auth admin create`: the first account on a box. Made only by a
// command run on the box itself, over the unix socket, never by the network
// (ADR 0026: shell access to the box is the root of trust).

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { countAdmins } from '@hobby.sh/identity'
import { run, type Io, type ReadLineOptions } from '../src/cli/main.js'
import { saveRemote } from '../src/cli/remote.js'
import { issueToken } from '../src/daemon/studio/tokens.js'
import { setOperatorPassword } from '../src/index.js'
import {
  ADA,
  buildContext,
  buildContextWithAdmin,
  cookieFrom,
  OPERATOR_PASSWORD,
  send,
  withNetworkListener,
  withSocketApp,
  withSocketDaemon,
} from './identity-helpers.js'

// --- the route --------------------------------------------------------------

test('over the socket, POST /v1/identity/admins creates the first admin and the identity database', async () => {
  const ctx = buildContext()
  assert.equal(existsSync(ctx.paths.identityDbPath), false)
  await withSocketApp(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/v1/identity/admins', { body: ADA })
    assert.equal(res.status, 201)
    const body = res.body as { admin: { id: string; name: string; email: string } }
    assert.equal(body.admin.name, ADA.name)
    assert.equal(body.admin.email, ADA.email)
    assert.equal(typeof body.admin.id, 'string')
    assert.equal(JSON.stringify(res.body).includes(ADA.password), false)
    assert.equal(existsSync(ctx.paths.identityDbPath), true)
    assert.equal(existsSync(ctx.paths.identitySecretPath), true)
    assert.notEqual(ctx.identity, undefined)
    assert.equal(await countAdmins(ctx.identity!), 1)
  })
})

test('a second admin can be created, a duplicate email cannot, and a short password is refused', async () => {
  const ctx = buildContext()
  await withSocketApp(ctx, async (baseUrl) => {
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins', { body: ADA })).status, 201)
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins', { body: { ...ADA, email: 'grace@acme.test' } })).status, 201)
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins', { body: ADA })).status, 409)
    const short = await send(baseUrl, 'POST', '/v1/identity/admins', { body: { ...ADA, email: 'x@acme.test', password: 'short' } })
    assert.equal(short.status, 400)
    assert.equal(JSON.stringify(short.body).includes('short'), false, 'an error never repeats the password')
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins', { body: { name: 'x' } })).status, 400)
    assert.equal(await countAdmins(ctx.identity!), 2)
  })
})

test('on the network listener the route does not exist, for anyone', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  const token = await issueToken(ctx.paths, 'laptop')
  const eve = { name: 'Eve', email: 'eve@acme.test', password: 'a long enough password' }
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = cookieFrom(await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })).split('; ')[0]
    const account = cookieFrom(await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } }))
      .split('; ')
      .filter((pair) => !pair.endsWith('='))
      .join('; ')
    // Not signed in, it answers 401 like every other path, so it cannot be
    // told from a route that does not exist. Signed in as anyone, 404.
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins', { body: eve })).status, 401)
    const attempts = [
      await send(baseUrl, 'POST', '/v1/identity/admins', { body: eve, cookie: operator }),
      await send(baseUrl, 'POST', '/v1/identity/admins', { body: eve, cookie: account }),
      await send(baseUrl, 'POST', '/v1/identity/admins', { body: eve, headers: { authorization: `Bearer ${token}` } }),
      await send(baseUrl, 'POST', '/.//v1//identity//admins', { body: eve, cookie: operator }),
    ]
    for (const res of attempts) {
      assert.equal(res.status, 404)
    }
    assert.equal(await countAdmins(ctx.identity!), 1)
  })
})

// --- the command ------------------------------------------------------------

interface Captured {
  code: number
  out: string[]
  err: string[]
  silentReads: number
}

async function hobby(argv: string[], env: NodeJS.ProcessEnv, answers: string[] = [], isTTY = true): Promise<Captured> {
  const out: string[] = []
  const err: string[] = []
  const queue = [...answers]
  let silentReads = 0
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env,
    cwd: mkdtempSync(join(tmpdir(), 'hobby-auth-admin-cwd-')),
    isTTY,
    readLine: async (opts?: ReadLineOptions) => {
      if (opts?.silent === true) silentReads += 1
      return queue.shift() ?? ''
    },
  }
  const code = await run(argv, io)
  return { code, out, err, silentReads }
}

test('at a terminal the command asks, reads the password without showing it, and creates the admin', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const res = await hobby(['auth', 'admin', 'create'], env, [ADA.name, ADA.email, ADA.password, ADA.password])
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.equal(res.silentReads, 2)
    const text = res.out.join('\n')
    assert.match(text, /Ada Admin can now sign in to Studio/)
    assert.equal(text.includes(ADA.password), false)
    assert.equal(await countAdmins(ctx.identity!), 1)
  })
})

test('a password that is too short is asked for again, and the admin is created on the second try', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const res = await hobby(['auth', 'admin', 'create'], env, [ADA.name, ADA.email, 'short', ADA.password, ADA.password])
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.match(res.out.join('\n'), /That one is too short\. It needs 12 characters or more\. Let's try again\./)
    assert.equal(res.silentReads, 3, 'the short one was not asked for twice')
    assert.equal(await countAdmins(ctx.identity!), 1)
  })
})

test('two passwords that do not match are asked for again from the start', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const res = await hobby(['auth', 'admin', 'create'], env, [ADA.name, ADA.email, ADA.password, 'a different password', ADA.password, ADA.password])
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.match(res.out.join('\n'), /Those two did not match\. Let's try again\./)
    assert.equal(await countAdmins(ctx.identity!), 1)
  })
})

test('three passwords I cannot use and it stops, having created nothing', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const res = await hobby(['auth', 'admin', 'create'], env, [ADA.name, ADA.email, 'short', '', 'tiny'])
    assert.equal(res.code, 2)
    assert.match(res.err.join('\n'), /Nothing was changed/)
    assert.equal(ctx.identity, undefined)
  })
})

test('an empty name or email is asked for again', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const res = await hobby(['auth', 'admin', 'create'], env, ['', ADA.name, '', ADA.email, ADA.password, ADA.password])
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.equal(await countAdmins(ctx.identity!), 1)
    const gaveUp = await hobby(['auth', 'admin', 'create'], env, ['', '', ''])
    assert.equal(gaveUp.code, 2)
  })
})

test('with no terminal it needs every answer as a flag, and reads the password from stdin', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const missing = await hobby(['auth', 'admin', 'create', '--name', ADA.name], env, [], false)
    assert.equal(missing.code, 2)
    assert.equal(ctx.identity, undefined)

    const res = await hobby(
      ['auth', 'admin', 'create', '--name', ADA.name, '--email', ADA.email, '--password-stdin', '--json'],
      env,
      [ADA.password],
      false
    )
    assert.equal(res.code, 0, res.err.join('\n'))
    const parsed = JSON.parse(res.out.join('\n')) as { admin: { email: string } }
    assert.equal(parsed.admin.email, ADA.email)
    assert.equal(res.out.join('\n').includes(ADA.password), false)
    assert.equal(await countAdmins(ctx.identity!), 1)
  })
})

test('it refuses to run against another box', async () => {
  await withSocketDaemon(async (env, ctx) => {
    saveRemote(ctx.paths, { url: 'https://box.example.test', token: 'hob_x', name: 'laptop', addedAt: '2026-12-02T00:00:00.000Z' })
    const res = await hobby(['auth', 'admin', 'create'], env, [ADA.name, ADA.email, ADA.password, ADA.password])
    assert.equal(res.code, 2)
    assert.match(res.err.join('\n'), /on the box itself/)
    assert.equal(ctx.identity, undefined)
  })
})

test('an email already in use is reported plainly and exits non-zero', async () => {
  await withSocketDaemon(async (env) => {
    await hobby(['auth', 'admin', 'create'], env, [ADA.name, ADA.email, ADA.password, ADA.password])
    const res = await hobby(['auth', 'admin', 'create'], env, ['Other', ADA.email, ADA.password, ADA.password])
    assert.notEqual(res.code, 0)
    assert.match(res.err.join('\n'), /already an account for ada@acme\.test/)
  })
})
