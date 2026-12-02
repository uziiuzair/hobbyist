// `hobby create org`: the command that turns a box into one with an
// Organization. Run on the box, over the unix socket.

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { writeBoxConfig } from '@hobby.sh/core'
import { countAdmins, createAdmin, getOrg, signInWithPassword } from '@hobby.sh/identity'
import { run, type Io, type ReadLineOptions } from '../src/cli/main.js'
import { saveRemote } from '../src/cli/remote.js'
import { ensureIdentity } from '../src/daemon/identity.js'
import { ADA, withSocketDaemon } from './identity-helpers.js'

interface Captured {
  code: number
  out: string[]
  err: string[]
}

async function hobby(argv: string[], env: NodeJS.ProcessEnv, answers: string[] = [], isTTY = true): Promise<Captured> {
  const out: string[] = []
  const err: string[] = []
  const queue = [...answers]
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env,
    cwd: mkdtempSync(join(tmpdir(), 'hobby-create-org-cwd-')),
    isTTY,
    readLine: async (_opts?: ReadLineOptions) => queue.shift() ?? '',
  }
  const code = await run(argv, io)
  return { code, out, err }
}

test('on a fresh box, one command makes the admin and the Organization', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const res = await hobby(['create', 'org', 'Acme', 'Widgets'], env, [ADA.name, ADA.email, ADA.password, ADA.password])
    assert.equal(res.code, 0, res.err.join('\n'))
    const text = res.out.join('\n')
    assert.match(text, /An Organization needs an admin/)
    assert.match(text, /This box now has an Organization called Acme Widgets\./)
    assert.equal(text.includes(ADA.password), false)
    assert.equal((await getOrg(ctx.identity!))?.slug, 'acme-widgets')
    assert.equal(await countAdmins(ctx.identity!), 1)
    assert.equal((await signInWithPassword(ctx.identity!, ADA.email, ADA.password)).ok, true)
  })
})

test('with an admin already there it asks nothing and creates the Organization', async () => {
  await withSocketDaemon(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    const res = await hobby(['create', 'org', 'Acme'], env, [])
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.equal(res.out.some((line) => /admin first/.test(line)), false)
    assert.equal((await getOrg(ctx.identity!))?.name, 'Acme')
  })
})

test('a second create org is refused, and names the one that exists', async () => {
  await withSocketDaemon(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    await hobby(['create', 'org', 'Acme'], env)
    const res = await hobby(['create', 'org', 'Other'], env)
    assert.equal(res.code, 4)
    assert.match(res.err.join('\n'), /already has an Organization, Acme/)
    assert.equal((await getOrg(ctx.identity!))?.name, 'Acme')
  })
})

test('with no name it offers the one hobby setup wrote down', async () => {
  await withSocketDaemon(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    writeBoxConfig(ctx.paths, { version: 1, org: { intent: 'wanted', name: 'Noted Name' }, addressing: { kind: 'local' }, setupAt: '2026-12-02T00:00:00.000Z' })
    const res = await hobby(['create', 'org'], env, [''])
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.match(res.out.join('\n'), /Noted Name/)
    assert.equal((await getOrg(ctx.identity!))?.name, 'Noted Name')
  })
})

test('with no name and nothing noted it asks, and gives up politely on nothing', async () => {
  await withSocketDaemon(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    const res = await hobby(['create', 'org'], env, ['', '', ''])
    assert.equal(res.code, 2)
    assert.equal(await getOrg(ctx.identity!), null)
    const named = await hobby(['create', 'org'], env, ['Typed Name'])
    assert.equal(named.code, 0, named.err.join('\n'))
    assert.equal((await getOrg(ctx.identity!))?.name, 'Typed Name')
  })
})

test('with no terminal it needs a name, and on a fresh box the admin as flags', async () => {
  await withSocketDaemon(async (env, ctx) => {
    assert.equal((await hobby(['create', 'org'], env, [], false)).code, 2)
    const noAdmin = await hobby(['create', 'org', 'Acme'], env, [], false)
    assert.equal(noAdmin.code, 2)
    assert.match(noAdmin.err.join('\n'), /--admin-name/)
    assert.equal(ctx.identity, undefined, 'nothing was created')

    const res = await hobby(
      ['create', 'org', 'Acme', '--admin-name', ADA.name, '--admin-email', ADA.email, '--password-stdin', '--json'],
      env,
      [ADA.password],
      false
    )
    assert.equal(res.code, 0, res.err.join('\n'))
    const parsed = JSON.parse(res.out.join('\n')) as { org: { name: string; slug: string }; admin: { email: string } | null }
    assert.equal(parsed.org.slug, 'acme')
    assert.equal(parsed.admin?.email, ADA.email)
    assert.equal(res.out.join('\n').includes(ADA.password), false)
  })
})

test('it refuses to run against another box', async () => {
  await withSocketDaemon(async (env, ctx) => {
    saveRemote(ctx.paths, { url: 'https://box.example.test', token: 'hob_x', name: 'laptop', addedAt: '2026-12-02T00:00:00.000Z' })
    const res = await hobby(['create', 'org', 'Acme'], env, [])
    assert.equal(res.code, 2)
    assert.match(res.err.join('\n'), /on the box itself/)
  })
})

test('a name with nothing usable in it is refused before anything is created', async () => {
  await withSocketDaemon(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    const res = await hobby(['create', 'org', '!!!'], env, [])
    assert.equal(res.code, 2)
    assert.equal(await getOrg(ctx.identity!), null)
  })
})

// --- the commands around it -------------------------------------------------

test('hobby add <capability> on a box with no Organization says to make one first', async () => {
  await withSocketDaemon(async (env) => {
    const res = await hobby(['add', 'mail'], env)
    assert.equal(res.code, 7)
    assert.deepEqual(res.err, ['This box has no Organization yet, and apps need one.', 'Run hobby create org to make one.'])
    const json = await hobby(['add', 'mail', '--json'], env)
    assert.equal(json.code, 7)
    assert.equal((JSON.parse(json.err[0] as string) as { error: { code: string } }).error.code, 'not_built')
  })
})

test('hobby add <capability> on a box with an Organization says the capability is not built', async () => {
  await withSocketDaemon(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    await hobby(['create', 'org', 'Acme'], env)
    const res = await hobby(['add', 'mail'], env)
    assert.equal(res.code, 7)
    assert.equal(res.err[0], 'hobby add mail is not built yet. It is on the way.')
  })
})

test('hobby auth admin passwd sets a lost admin password, on the box', async () => {
  await withSocketDaemon(async (env, ctx) => {
    await createAdmin(await ensureIdentity(ctx), ADA)
    const res = await hobby(['auth', 'admin', 'passwd'], env, [ADA.email, 'a brand new password', 'a brand new password'])
    assert.equal(res.code, 0, res.err.join('\n'))
    assert.equal((await signInWithPassword(ctx.identity!, ADA.email, 'a brand new password')).ok, true)
    assert.equal((await signInWithPassword(ctx.identity!, ADA.email, ADA.password)).ok, false)
    const unknown = await hobby(['auth', 'admin', 'passwd'], env, ['nobody@acme.test', 'a brand new password', 'a brand new password'])
    assert.equal(unknown.code, 2)
  })
})

test('hobby auth admin make and unmake decide who is an admin, on the box', async () => {
  await withSocketDaemon(async (env, ctx) => {
    const identity = await ensureIdentity(ctx)
    await createAdmin(identity, ADA)
    await createAdmin(identity, { name: 'Grace', email: 'grace@acme.test', password: 'graces long password' })
    const unmade = await hobby(['auth', 'admin', 'unmake', '--email', 'grace@acme.test'], env, [], false)
    assert.equal(unmade.code, 0, unmade.err.join('\n'))
    assert.match(unmade.out.join('\n'), /Grace is no longer an admin/)
    assert.equal(await countAdmins(identity), 1)
    const last = await hobby(['auth', 'admin', 'unmake'], env, [ADA.email])
    assert.equal(last.code, 4)
    const made = await hobby(['auth', 'admin', 'make'], env, ['grace@acme.test'])
    assert.equal(made.code, 0, made.err.join('\n'))
    assert.equal(await countAdmins(identity), 2)
    assert.equal((await hobby(['auth', 'admin', 'make'], env, [], false)).code, 2)
  })
})
