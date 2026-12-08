// The org: one per box, or none. And the role each account has in it, which
// is worked out from the database every time it is asked.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HobbyError } from '@hobby.sh/core'
import { createAdmin, createIdentity, createOrg, getOrg, roleOf, slugify, type Identity } from '../src/index.js'
import { freshPaths, GOOD_PASSWORD, TEST_BASE_URL } from './helpers.js'

async function fresh(): Promise<Identity> {
  return createIdentity({ paths: freshPaths(), baseUrl: TEST_BASE_URL })
}

const ADA = { name: 'Ada Admin', email: 'ada@acme.test', password: GOOD_PASSWORD }

test('a box starts with no org', async () => {
  const identity = await fresh()
  assert.equal(await getOrg(identity), null)
  identity.close()
})

test('an org can be created once, and is then what getOrg returns', async () => {
  const identity = await fresh()
  await createAdmin(identity, ADA)
  const org = await createOrg(identity, { name: 'Acme Widgets' })
  assert.equal(org.name, 'Acme Widgets')
  assert.equal(org.slug, 'acme-widgets')
  assert.deepEqual(await getOrg(identity), org)
  identity.close()
})

test('a second org is refused, whatever it is called', async () => {
  const identity = await fresh()
  await createAdmin(identity, ADA)
  await createOrg(identity, { name: 'Acme' })
  await assert.rejects(createOrg(identity, { name: 'Other' }), (err: unknown) => err instanceof HobbyError && err.code === 'conflict')
  assert.equal((await getOrg(identity))?.name, 'Acme')
  identity.close()
})

test('an org needs an admin to exist first, and a usable name', async () => {
  const identity = await fresh()
  await assert.rejects(createOrg(identity, { name: 'Acme' }), (err: unknown) => err instanceof HobbyError && err.code === 'conflict')
  await createAdmin(identity, ADA)
  for (const name of ['', '   ', '!!!', 'x'.repeat(81)]) {
    await assert.rejects(createOrg(identity, { name }), (err: unknown) => err instanceof HobbyError && err.code === 'usage', JSON.stringify(name))
  }
  assert.equal(await getOrg(identity), null)
  identity.close()
})

test('slugify makes a lowercase, hyphenated name and gives up on nothing usable', () => {
  assert.equal(slugify('Acme Widgets'), 'acme-widgets')
  assert.equal(slugify('  Ooozzy, Ltd.  '), 'ooozzy-ltd')
  assert.equal(slugify('Crème Brûlée'), 'creme-brulee')
  assert.equal(slugify('!!!'), '')
})

test('everyone who had an account when the org was made is in it, admins as admins', async () => {
  const identity = await fresh()
  const ada = await createAdmin(identity, ADA)
  const grace = await createAdmin(identity, { ...ADA, name: 'Grace', email: 'grace@acme.test' })
  assert.equal(await roleOf(identity, ada.id), null, 'no org yet, so no role in one')
  await createOrg(identity, { name: 'Acme' })
  assert.equal(await roleOf(identity, ada.id), 'admin')
  assert.equal(await roleOf(identity, grace.id), 'admin')
  identity.close()
})

test('roleOf is null for an account that does not exist, and follows the database when an admin is demoted', async () => {
  const identity = await fresh()
  const ada = await createAdmin(identity, ADA)
  await createOrg(identity, { name: 'Acme' })
  assert.equal(await roleOf(identity, 'no-such-id'), null)
  const ctx = await identity.auth.$context
  await ctx.internalAdapter.updateUser(ada.id, { isAdmin: false })
  assert.equal(await roleOf(identity, ada.id), 'member')
  identity.close()
})
