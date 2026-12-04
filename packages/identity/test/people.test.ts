// People in the org: adding them, what they may do, and the one-time links
// that let them set a password without any mail being sent.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HobbyError, openDatabaseReadOnly } from '@hobby.sh/core'
import {
  addPerson,
  addProjectToAssignment,
  getAssignment,
  setAssignment,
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
  setAdminByEmail,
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
  const { account, link } = await addPerson(identity, { name: 'Sam', email: 'sam@acme.test' })
  await assert.rejects(setAdmin(identity, ada.id, false), isRefused('conflict'))
  await assert.rejects(setAdmin(identity, account.id, true), isRefused('conflict'), 'no password yet')
  await redeemLink(identity, tokenOf(link.url), 'sams long password')
  await setAdmin(identity, account.id, true)
  assert.equal(await roleOf(identity, account.id), 'admin')
  await setAdmin(identity, ada.id, false)
  assert.equal(await roleOf(identity, ada.id), 'member')
  await assert.rejects(setAdmin(identity, account.id, false), isRefused('conflict'))
  identity.close()
})

test('a change of admin signs that person out, so it takes effect', async () => {
  const { identity } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Sam', email: 'sam@acme.test' })
  await redeemLink(identity, tokenOf(link.url), 'sams long password')
  const session = await signInWithPassword(identity, 'sam@acme.test', 'sams long password')
  const cookie = session.ok ? session.setCookies.map((c) => c.split(';')[0]).join('; ') : ''
  await setAdminByEmail(identity, 'SAM@acme.test', true)
  assert.equal(await whoIs(identity, new Headers({ cookie })), null)
  await assert.rejects(setAdminByEmail(identity, 'nobody@acme.test', true), isRefused('usage'))
  void account
  identity.close()
})

// The takeover the review of Phase C found, step by step: unmake an admin,
// reset them with a link, redeem it, make them an admin again.
test('a link never sets the password of someone who is an admin when it is used', async () => {
  const { identity, ada, now } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Bob', email: 'bob@acme.test' })
  await redeemLink(identity, tokenOf(link.url), 'bobs first password')
  // A reset link made while Bob is a member...
  const reset = await resetPassword(identity, ada, account.id)
  // ...is worthless once he has a password again and is made an admin,
  await redeemLink(identity, tokenOf(reset.url), 'bobs second password')
  const stale = await resetPassword(identity, ada, account.id)
  await redeemLink(identity, tokenOf(stale.url), 'bobs third password')
  await setAdmin(identity, account.id, true)
  await assert.rejects(resetPassword(identity, ada, account.id), isRefused('conflict'))
  // and one that somehow still exists for an admin is refused at the door.
  const ctx = await identity.auth.$context
  await ctx.internalAdapter.updateUser(account.id, { isAdmin: false })
  // Past the day's hold, so it is the admin check at the door being tested.
  now.value += 25 * 60 * 60 * 1000
  const planted = await resetPassword(identity, ada, account.id)
  await ctx.internalAdapter.updateUser(account.id, { isAdmin: true })
  await assert.rejects(redeemLink(identity, tokenOf(planted.url), 'an attackers password'), isRefused('unauthorized'))
  assert.equal((await signInWithPassword(identity, 'bob@acme.test', 'an attackers password')).ok, false)
  identity.close()
})

test('making someone an admin withdraws any link waiting for them', async () => {
  const { identity, ada } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Bob', email: 'bob@acme.test' })
  await redeemLink(identity, tokenOf(link.url), 'bobs first password')
  const ctx = await identity.auth.$context
  // A link made for Bob, with his password put back as it would be if the
  // reset had never been used.
  const waiting = await resetPassword(identity, ada, account.id)
  await ctx.internalAdapter.linkAccount({ userId: account.id, providerId: 'credential', accountId: account.id, password: 'x' })
  await setAdmin(identity, account.id, true)
  await ctx.internalAdapter.updateUser(account.id, { isAdmin: false })
  await assert.rejects(redeemLink(identity, tokenOf(waiting.url), 'an attackers password'), isRefused('unauthorized'))
  identity.close()
})

test('two requests with one link: exactly one of them sets the password', async () => {
  const { identity } = await orgBox()
  const { link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  const results = await Promise.allSettled([
    redeemLink(identity, tokenOf(link.url), 'the first long password'),
    redeemLink(identity, tokenOf(link.url), 'the second long password'),
  ])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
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
  // The last admin stays. Another admin can be removed.
  await assert.rejects(removePerson(identity, ada.id), isRefused('conflict'))
  const grace = await createAdmin(identity, { name: 'Grace', email: 'grace@acme.test', password: GOOD_PASSWORD })
  await removePerson(identity, grace.id)
  assert.equal(await roleOf(identity, grace.id), null)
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

// The takeover the review of Phase C found: unmake an admin, reset them with
// a link, redeem it, make them an admin again. Admins are managed in Studio
// (Uzair, 2026-12-04), so the first step is allowed. The second is what is
// held back, for a day, in which the person and every other admin can see
// what happened.
test('someone just unmade as an admin cannot have their password reset by link for a day', async () => {
  const { identity, ada, now } = await orgBox()
  const bob = await createAdmin(identity, { name: 'Bob', email: 'bob@acme.test', password: GOOD_PASSWORD })
  await setAdmin(identity, bob.id, false)
  await assert.rejects(resetPassword(identity, ada, bob.id), (err: unknown) => err instanceof HobbyError && err.code === 'conflict' && /was an admin/.test(err.message))
  now.value += 23 * 60 * 60 * 1000
  await assert.rejects(resetPassword(identity, ada, bob.id), isRefused('conflict'))
  now.value += 2 * 60 * 60 * 1000
  const link = await resetPassword(identity, ada, bob.id)
  assert.ok(link.url.includes('/#/set-password/'))
  identity.close()
})

test('a person who was never an admin can be reset at once', async () => {
  const { identity, ada } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Dana', email: 'dana@acme.test' })
  await redeemLink(identity, tokenOf(link.url), 'danas long password')
  await resetPassword(identity, ada, account.id)
  identity.close()
})

// Review of the permission gate, finding 5: two writers on one assignment.
test('a narrowing made at the same moment as a join is not undone by it', async () => {
  const { identity } = await orgBox()
  const { account, link } = await addPerson(identity, { name: 'Sam', email: 'sam@acme.test' })
  await redeemLink(identity, tokenOf(link.url), 'sams long password')
  await setAssignment(identity, account.id, { role: 'developer', projects: ['alpha'], secrets: true, runsCode: true, createProjects: true })
  await Promise.all([
    setAssignment(identity, account.id, { role: 'developer', projects: ['alpha'], secrets: false, runsCode: false, createProjects: false }),
    addProjectToAssignment(identity, account.id, 'beta'),
    addProjectToAssignment(identity, account.id, 'gamma'),
  ])
  const after = await getAssignment(identity, account.id)
  // Whichever order they ran in, each saw the one before it. So the admin's
  // switches are what is stored, and nothing wrote back a record it read
  // before the narrowing.
  assert.equal(after.secrets, false, 'the narrowing held')
  assert.equal(after.runsCode, false, 'the narrowing held')
  assert.equal(after.createProjects, false, 'the narrowing held')
  assert.ok(after.projects !== 'all' && after.projects.includes('alpha'))

  // And in a fixed order: narrow first, then two joins at once. Both land.
  await setAssignment(identity, account.id, { role: 'developer', projects: ['alpha'], secrets: false, runsCode: false, createProjects: false })
  await Promise.all([addProjectToAssignment(identity, account.id, 'beta'), addProjectToAssignment(identity, account.id, 'gamma')])
  const joined = await getAssignment(identity, account.id)
  assert.deepEqual([...joined.projects].sort(), ['alpha', 'beta', 'gamma'], 'two joins at once both land')
  assert.equal(joined.secrets, false)
  identity.close()
})
