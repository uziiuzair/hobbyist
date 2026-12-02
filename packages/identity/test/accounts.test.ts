// Accounts: created on the box, never by the network, and asked about on
// every request from the database rather than from the session.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HobbyError, openDatabaseReadOnly } from '@hobby.sh/core'
import {
  ACCOUNT_SESSION_COOKIE,
  countAdmins,
  createAdmin,
  createIdentity,
  hasAccountCookie,
  setPassword,
  signInWithPassword,
  signOut,
  whoIs,
  type Identity,
} from '../src/index.js'
import { call, freshPaths, GOOD_PASSWORD, TEST_BASE_URL } from './helpers.js'

async function fresh(): Promise<{ identity: Identity; dbPath: string }> {
  const paths = freshPaths()
  return { identity: await createIdentity({ paths, baseUrl: TEST_BASE_URL }), dbPath: paths.identityDbPath }
}

const ADA = { name: 'Ada Admin', email: 'ada@acme.test', password: GOOD_PASSWORD }

test('an admin can be created, signs in, and whoIs names them', async () => {
  const { identity } = await fresh()
  const created = await createAdmin(identity, ADA)
  assert.equal(created.isAdmin, true)
  const signedIn = await call(identity, 'POST', '/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
  assert.equal(signedIn.status, 200)
  const who = await whoIs(identity, new Headers({ cookie: signedIn.cookie }))
  assert.deepEqual(who, { id: created.id, name: 'Ada Admin', email: 'ada@acme.test', isAdmin: true })
  identity.close()
})

test('whoIs is null with no cookie and with a made-up one', async () => {
  const { identity } = await fresh()
  assert.equal(await whoIs(identity, new Headers()), null)
  assert.equal(await whoIs(identity, new Headers({ cookie: 'hobby.session_token=nope.nope' })), null)
  identity.close()
})

test('the stored hash of a new password is argon2id', async () => {
  const { identity, dbPath } = await fresh()
  await createAdmin(identity, ADA)
  const row = openDatabaseReadOnly(dbPath).prepare('SELECT password FROM account').get() as { password: string }
  assert.match(row.password, /^\$argon2id\$/)
  identity.close()
})

test('a password shorter than twelve characters is refused and nothing is created', async () => {
  const { identity } = await fresh()
  await assert.rejects(createAdmin(identity, { ...ADA, password: 'short' }), (err: unknown) => err instanceof HobbyError && err.code === 'usage')
  assert.equal(await countAdmins(identity), 0)
  identity.close()
})

test('an email with no @, and an empty name, are refused', async () => {
  const { identity } = await fresh()
  await assert.rejects(createAdmin(identity, { ...ADA, email: 'ada' }), (err: unknown) => err instanceof HobbyError && err.code === 'usage')
  await assert.rejects(createAdmin(identity, { ...ADA, name: '  ' }), (err: unknown) => err instanceof HobbyError && err.code === 'usage')
  identity.close()
})

test('an email already in use is refused, whatever its case', async () => {
  const { identity } = await fresh()
  await createAdmin(identity, ADA)
  await assert.rejects(
    createAdmin(identity, { ...ADA, email: 'ADA@acme.test' }),
    (err: unknown) => err instanceof HobbyError && err.code === 'conflict'
  )
  assert.equal(await countAdmins(identity), 1)
  identity.close()
})

test('setPassword ends the sessions that were open, and the new password works', async () => {
  const { identity } = await fresh()
  const ada = await createAdmin(identity, ADA)
  const before = await call(identity, 'POST', '/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
  await setPassword(identity, ada.id, 'a different long password')
  assert.equal(await whoIs(identity, new Headers({ cookie: before.cookie })), null)
  const old = await call(identity, 'POST', '/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
  assert.equal(old.status, 401)
  const now = await call(identity, 'POST', '/sign-in/email', { body: { email: ADA.email, password: 'a different long password' } })
  assert.equal(now.status, 200)
  identity.close()
})

test('the network cannot create an account', async () => {
  const { identity } = await fresh()
  const response = await call(identity, 'POST', '/sign-up/email', {
    body: { name: 'Mallory', email: 'mallory@acme.test', password: GOOD_PASSWORD },
  })
  assert.equal(response.status, 400)
  assert.equal(await countAdmins(identity), 0)
  identity.close()
})

test('a signed-in person cannot make themselves an admin', async () => {
  const { identity, dbPath } = await fresh()
  const ada = await createAdmin(identity, ADA)
  // Demote directly, the way no request can, to have a non-admin to test with.
  const ctx = await identity.auth.$context
  await ctx.internalAdapter.updateUser(ada.id, { isAdmin: false })
  const session = await call(identity, 'POST', '/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
  await call(identity, 'POST', '/update-user', { body: { isAdmin: true, name: 'Ada' }, cookie: session.cookie })
  const row = openDatabaseReadOnly(dbPath).prepare('SELECT isAdmin FROM user').get() as { isAdmin: number }
  assert.equal(Boolean(row.isAdmin), false)
  assert.equal((await whoIs(identity, new Headers({ cookie: session.cookie })))?.isAdmin, false)
  identity.close()
})

test('signInWithPassword returns cookies for the right password and nothing for a wrong one or an unknown account', async () => {
  const { identity } = await fresh()
  const ada = await createAdmin(identity, ADA)
  const good = await signInWithPassword(identity, ADA.email, ADA.password)
  assert.equal(good.ok, true)
  if (good.ok) {
    assert.equal(good.setCookies.some((cookie) => /__Host-hobby_account_session=/.test(cookie) && /Secure/i.test(cookie) && /HttpOnly/i.test(cookie)), true)
    const cookie = good.setCookies.map((value) => value.split(';')[0]).join('; ')
    assert.equal((await whoIs(identity, new Headers({ cookie })))?.id, ada.id)
  }
  assert.deepEqual(await signInWithPassword(identity, ADA.email, 'wrong wrong wrong'), { ok: false })
  assert.deepEqual(await signInWithPassword(identity, 'nobody@acme.test', ADA.password), { ok: false })
  assert.deepEqual(await signInWithPassword(identity, 'ADA@ACME.TEST', ADA.password).then((r) => r.ok), true)
  identity.close()
})

test('the account session cookie has the name the daemon looks for', async () => {
  const { identity } = await fresh()
  await createAdmin(identity, ADA)
  const good = await signInWithPassword(identity, ADA.email, ADA.password)
  assert.equal(good.ok && good.setCookies.some((cookie) => cookie.startsWith(`${ACCOUNT_SESSION_COOKIE}=`)), true)
  assert.equal(hasAccountCookie(`a=b; ${ACCOUNT_SESSION_COOKIE}=x.y`), true)
  assert.equal(hasAccountCookie(`a=b; not${ACCOUNT_SESSION_COOKIE}=x.y`), false)
  assert.equal(hasAccountCookie(undefined), false)
  identity.close()
})

test('signOut ends the session in the database', async () => {
  const { identity } = await fresh()
  await createAdmin(identity, ADA)
  const good = await signInWithPassword(identity, ADA.email, ADA.password)
  assert.equal(good.ok, true)
  const cookie = good.ok ? good.setCookies.map((value) => value.split(';')[0]).join('; ') : ''
  assert.notEqual(await whoIs(identity, new Headers({ cookie })), null)
  await signOut(identity, cookie)
  assert.equal(await whoIs(identity, new Headers({ cookie })), null)
  identity.close()
})

// Review of Phase B, finding 2. The library refuses a malformed email, or an
// over-long password, before it hashes anything. Answered as it comes, that
// is under a millisecond against twenty for every other failure, and it
// tells a stranger the box has accounts.
test('a sign-in the library refuses outright still costs a hash comparison', async () => {
  const { identity } = await fresh()
  await createAdmin(identity, ADA)
  const time = async (email: string, password: string): Promise<number> => {
    const started = performance.now()
    assert.deepEqual(await signInWithPassword(identity, email, password), { ok: false })
    return performance.now() - started
  }
  const ordinary = await time(ADA.email, 'wrong wrong wrong')
  for (const [email, password] of [
    ['notanemail', 'wrong wrong wrong'],
    ['a@b', 'wrong wrong wrong'],
    [ADA.email, 'x'.repeat(300)],
  ] as const) {
    const took = await time(email, password)
    assert.ok(took > ordinary / 3, `${email.slice(0, 12)}: ${took.toFixed(1)}ms against ${ordinary.toFixed(1)}ms for an ordinary failure`)
  }
  identity.close()
})
