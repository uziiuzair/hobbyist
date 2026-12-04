// The record of changes to who can do what. Append-only, and readable
// without a decoder: each row says who changed what about whom, from what to
// what, and when.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDatabaseReadOnly } from '@hobby.sh/core'
import { createAdmin, createIdentity, listChanges, recordChange, type Identity } from '../src/index.js'
import { freshPaths, GOOD_PASSWORD, TEST_BASE_URL } from './helpers.js'

async function fresh(): Promise<{ identity: Identity; now: { value: number }; dbPath: string }> {
  const paths = freshPaths()
  const now = { value: Date.parse('2026-12-04T10:00:00Z') }
  const identity = await createIdentity({ paths, baseUrl: TEST_BASE_URL, now: () => new Date(now.value) })
  return { identity, now, dbPath: paths.identityDbPath }
}

const CHANGE = {
  by: 'ada-id',
  byName: 'Ada Admin',
  about: 'sam-id',
  aboutName: 'Sam Okoro',
  what: 'access' as const,
  before: 'Developer, all projects',
  after: 'Developer, 1 project, no secrets',
}

test('a box with no changes has an empty record', async () => {
  const { identity } = await fresh()
  assert.deepEqual(await listChanges(identity), [])
  identity.close()
})

test('a change is written with who, whom, from what, to what, and when', async () => {
  const { identity } = await fresh()
  await recordChange(identity, CHANGE)
  assert.deepEqual(await listChanges(identity), [{ at: '2026-12-04T10:00:00.000Z', ...CHANGE }])
  identity.close()
})

test('the record is newest first, and can be capped', async () => {
  const { identity, now } = await fresh()
  for (let i = 0; i < 5; i++) {
    now.value += 60_000
    await recordChange(identity, { ...CHANGE, after: `step ${i}` })
  }
  const all = await listChanges(identity)
  assert.deepEqual(all.map((c) => c.after), ['step 4', 'step 3', 'step 2', 'step 1', 'step 0'])
  assert.deepEqual((await listChanges(identity, 2)).map((c) => c.after), ['step 4', 'step 3'])
  identity.close()
})

test('the record survives a restart, and lives in identity.db', async () => {
  const paths = freshPaths()
  const first = await createIdentity({ paths, baseUrl: TEST_BASE_URL })
  await createAdmin(first, { name: 'Ada', email: 'ada@acme.test', password: GOOD_PASSWORD })
  await recordChange(first, CHANGE)
  first.close()
  const second = await createIdentity({ paths, baseUrl: TEST_BASE_URL })
  assert.equal((await listChanges(second)).length, 1)
  second.close()
  const tables = openDatabaseReadOnly(paths.identityDbPath).prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  assert.ok(tables.some((t) => t.name === 'accessChange'), JSON.stringify(tables))
})

test('long or odd text is stored as it is, and nothing in the module can change or remove a row', async () => {
  const { identity } = await fresh()
  const odd = { ...CHANGE, aboutName: "Robert'); DROP TABLE accessChange;--", after: 'x'.repeat(500) }
  await recordChange(identity, odd)
  const [row] = await listChanges(identity)
  assert.equal(row?.aboutName, odd.aboutName)
  assert.equal(row?.after.length, 500)
  const exported = Object.keys(await import('../src/changes.js'))
  assert.deepEqual(exported.sort(), ['listChanges', 'recordChange'])
  identity.close()
})
