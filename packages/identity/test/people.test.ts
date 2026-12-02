// People in the org: adding them, what they may do, and the one-time links
// that let them set a password without any mail being sent.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HobbyError, openDatabaseReadOnly } from '@hobby.sh/core'
import {
  addPerson,
  createAdmin,
  createIdentity,
  createOrg,
  getCliPolicy,
  listPeople,
  redeemLink,
  removePerson,
  resetPassword,
  roleOf,
  setAdmin,
  setCliAccess,
  signInWithPassword,
  whoIs,
  type Account,
  type Identity,
} from '../src/index.js'
import { freshPaths, GOOD_PASSWORD, TEST_BASE_URL } from './helpers.js'

const ADA = { name: 'Ada Admin', email: 'ada@acme.test', password: GOOD_PASSWORD }

async function orgBox(): Promise<{ identity: Identity; ada: Account; dbPath: string; now: { value: number } }> {
  const paths = freshPaths()
  const now = { value: Date.parse('2026-12-02T10:00:00Z') }
  const identity = await createIdentity({ paths, baseUrl: TEST_BASE_URL, now: () => new Date(now.value) })
  const ada = await createAdmin(identity, ADA)
  await createOrg(identity, { name: 'Acme' })
  return { identity, ada, dbPath: paths.identityDbPath, now }
}

// The token is the last part of the page address after the "#", so a browser
// never sends it to the server as part of a request line.
function tokenOf(url: string): string {
  const hash = new URL(url).hash
  assert.ok(hash.startsWith('#/set-password/'), url)
  return hash.slice('#/set-password/'.length)
}

function isRefused(code: string): (err: unknown) => boolean {
  return (err) => err instanceof HobbyError && err.code === code
}

test('adding a person makes a member with no password, and a link to set one', async () => {
  const { identity } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Dana Reyes', email: 'Dana@Acme.test' })
  assert.equal(account.email, 'dana@acme.test')
  assert.equal(account.isAdmin, false)
  assert.equal(await roleOf(identity, account.id), 'member')
  assert.ok(link.url.startsWith(`${TEST_BASE_URL}/#/set-password/`), link.url)
  assert.equal(new URL(link.url).search, '', 'nothing about the link is in the part a server sees')
  assert.equal(tokenOf(link.url).length >= 43, true, 'at least 256 bits, base64url')
  assert.deepEqual(await signInWithPassword(identity, 'dana@acme.test', GOOD_PASSWORD), { ok: false })
  identity.close()
})

test('adding a person needs an org, a name, an email, and an email nobody has', async () => {
  const paths = freshPaths()
  const solo = await createIdentity({ paths, baseUrl: TEST_BASE_URL })
  await createAdmin(solo, ADA)
  await assert.rejects(addPerson(solo, { name: 'Dana', email: 'dana@acme.test' }), isRefused('conflict'))
  solo.close()

  const { identity } = await orgBox()
  await assert.rejects(addPerson(identity, { name: ' ', email: 'dana@acme.test' }), isRefused('usage'))
  await assert.rejects(addPerson(identity, { name: 'Dana', email: 'dana' }), isRefused('usage'))
  await assert.rejects(addPerson(identity, { name: 'Other Ada', email: 'ADA@acme.test' }), isRefused('conflict'))
  identity.close()
})

test('a link sets the password once, signs nobody in by itself, and then is spent', async () => {
  const { identity } = await orgBox()
  const { link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  await redeemLink(identity, tokenOf(link.url), 'danas long password')
  assert.equal((await signInWithPassword(identity, 'dana@acme.test', 'danas long password')).ok, true)
  await assert.rejects(redeemLink(identity, tokenOf(link.url), 'another long password'), isRefused('unauthorized'))
  assert.equal((await signInWithPassword(identity, 'dana@acme.test', 'another long password')).ok, false)
  identity.close()
})

test('a link is refused when it is made up, too short a password is refused without spending it, and it expires', async () => {
  const { identity, now } = await orgBox()
  const { link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  await assert.rejects(redeemLink(identity, 'not-a-real-token', 'danas long password'), isRefused('unauthorized'))
  await assert.rejects(redeemLink(identity, '', 'danas long password'), isRefused('unauthorized'))
  await assert.rejects(redeemLink(identity, tokenOf(link.url), 'short'), isRefused('usage'))
  now.value += 24 * 60 * 60 * 1000 + 1000
  await assert.rejects(redeemLink(identity, tokenOf(link.url), 'danas long password'), isRefused('unauthorized'))
  identity.close()
})

test('the token is not what is stored', async () => {
  const { identity, dbPath } = await orgBox()
  const { link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  const rows = openDatabaseReadOnly(dbPath).prepare('SELECT identifier, value FROM verification').all() as Array<{ identifier: string; value: string }>
  assert.equal(rows.length, 1)
  assert.equal(JSON.stringify(rows).includes(tokenOf(link.url)), false)
  identity.close()
})

test('a new link for the same person kills the old one', async () => {
  const { identity, ada } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  const second = await resetPassword(identity, ada, account.id)
  await assert.rejects(redeemLink(identity, tokenOf(link.url), 'danas long password'), isRefused('unauthorized'))
  await redeemLink(identity, tokenOf(second.url), 'danas long password')
  identity.close()
})

test('resetting a password ends that person\'s sessions when the link is used, and the old password stops working', async () => {
  const { identity, ada } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  await redeemLink(identity, tokenOf(link.url), 'danas long password')
  const session = await signInWithPassword(identity, 'dana@acme.test', 'danas long password')
  assert.equal(session.ok, true)
  const cookie = session.ok ? session.setCookies.map((c) => c.split(';')[0]).join('; ') : ''
  const reset = await resetPassword(identity, ada, account.id)
  assert.equal(await whoIs(identity, new Headers({ cookie })), null, 'a reset ends sessions at once')
  await redeemLink(identity, tokenOf(reset.url), 'a brand new password')
  assert.equal((await signInWithPassword(identity, 'dana@acme.test', 'danas long password')).ok, false)
  identity.close()
})

test('an admin cannot reset another admin\'s password, nor their own this way', async () => {
  const { identity, ada } = await orgBox()
  const grace = await createAdmin(identity, { name: 'Grace', email: 'grace@acme.test', password: GOOD_PASSWORD })
  await assert.rejects(resetPassword(identity, ada, grace.id), isRefused('conflict'))
  await assert.rejects(resetPassword(identity, ada, ada.id), isRefused('conflict'))
  identity.close()
})

test('CLI access is off until an admin switches it on, and off again is seen at once', async () => {
  const { identity } = await orgBox()
  const { account } = await addPerson(identity, { name: 'Sam', email: 'sam@acme.test' })
  assert.deepEqual(await getCliPolicy(identity, account.id), { accountId: account.id, enabled: false, scope: { projects: 'all', actions: 'all' } })
  await setCliAccess(identity, account.id, true)
  assert.equal((await getCliPolicy(identity, account.id)).enabled, true)
  assert.equal(await roleOf(identity, account.id), 'developer')
  await setCliAccess(identity, account.id, false)
  assert.equal(await roleOf(identity, account.id), 'member')
  identity.close()
})

test('making someone an admin and unmaking them, but never the last admin', async () => {
  const { identity, ada } = await orgBox()
  const { account } = await addPerson(identity, { name: 'Sam', email: 'sam@acme.test' })
  await assert.rejects(setAdmin(identity, ada.id, false), isRefused('conflict'))
  await setAdmin(identity, account.id, true)
  assert.equal(await roleOf(identity, account.id), 'admin')
  await setAdmin(identity, ada.id, false)
  assert.equal(await roleOf(identity, ada.id), 'member')
  await assert.rejects(setAdmin(identity, account.id, false), isRefused('conflict'))
  identity.close()
})

test('removing a person ends their sessions and frees their email, but never the last admin', async () => {
  const { identity, ada } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  await redeemLink(identity, tokenOf(link.url), 'danas long password')
  const session = await signInWithPassword(identity, 'dana@acme.test', 'danas long password')
  const cookie = session.ok ? session.setCookies.map((c) => c.split(';')[0]).join('; ') : ''
  await removePerson(identity, account.id)
  assert.equal(await whoIs(identity, new Headers({ cookie })), null)
  assert.equal(await roleOf(identity, account.id), null)
  assert.equal((await signInWithPassword(identity, 'dana@acme.test', 'danas long password')).ok, false)
  await addPerson(identity, { name: 'New Dana', email: 'dana@acme.test' })
  await assert.rejects(removePerson(identity, ada.id), isRefused('conflict'))
  await assert.rejects(removePerson(identity, 'no-such-id'), isRefused('usage'))
  identity.close()
})

test('listPeople gives everyone with their role, admins first then by name', async () => {
  const { identity } = await orgBox()
  const sam = await addPerson(identity, { name: 'Sam Okoro', email: 'sam@acme.test' })
  await addPerson(identity, { name: 'Dana Reyes', email: 'dana@acme.test' })
  await setCliAccess(identity, sam.account.id, true)
  const people = await listPeople(identity)
  assert.deepEqual(
    people.map((p) => [p.name, p.role, p.hasPassword]),
    [
      ['Ada Admin', 'admin', true],
      ['Dana Reyes', 'member', false],
      ['Sam Okoro', 'developer', false],
    ]
  )
  identity.close()
})

test('a link is built from the stored address of the box, whatever that is', async () => {
  const identity = await createIdentity({ paths: freshPaths(), baseUrl: 'https://hobby.acme.test' })
  await createAdmin(identity, ADA)
  await createOrg(identity, { name: 'Acme' })
  const { link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  assert.ok(link.url.startsWith('https://hobby.acme.test/'), link.url)
  identity.close()
})
