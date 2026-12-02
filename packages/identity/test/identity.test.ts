// createIdentity: the database file, its permissions, and that starting twice
// is safe.

import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { test } from 'node:test'
import { createIdentity } from '../src/index.js'
import { freshPaths, TEST_BASE_URL } from './helpers.js'

test('createIdentity makes identity.db, mode 0600, and its sidecar files too', async () => {
  const paths = freshPaths()
  const identity = await createIdentity({ paths, baseUrl: TEST_BASE_URL })
  for (const suffix of ['', '-wal', '-shm']) {
    const file = paths.identityDbPath + suffix
    if (existsSync(file)) {
      assert.equal(statSync(file).mode & 0o777, 0o600, `${file} should be private`)
    }
  }
  assert.equal(existsSync(paths.identityDbPath), true)
  identity.close()
})

test('createIdentity is safe to run twice on the same home', async () => {
  const paths = freshPaths()
  const first = await createIdentity({ paths, baseUrl: TEST_BASE_URL })
  first.close()
  const second = await createIdentity({ paths, baseUrl: TEST_BASE_URL })
  second.close()
})

test('createIdentity refuses a base URL that is not https, loopback excepted', async () => {
  await assert.rejects(createIdentity({ paths: freshPaths(), baseUrl: 'http://hobby.acme.com' }))
})
