// openRawDatabase hands back the runtime's own sqlite object, not the
// normalised wrapper openDatabase returns. Better Auth picks its driver by
// looking at the object it is given, so the identity database needs the real
// thing.

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openRawDatabase, resolvePaths } from '../src/index.js'

test('openRawDatabase returns the native handle, not the wrapper', () => {
  const db = openRawDatabase(join(mkdtempSync(join(tmpdir(), 'hobby-raw-')), 'x.db')) as {
    constructor: { name: string }
    close(): void
  }
  assert.match(db.constructor.name, /^(DatabaseSync|Database)$/)
  db.close()
})

test('the identity database and secret live in HOBBY_HOME', () => {
  const paths = resolvePaths({ HOBBY_HOME: '/tmp/h' })
  assert.equal(paths.identityDbPath, '/tmp/h/identity.db')
  assert.equal(paths.identitySecretPath, '/tmp/h/identity.secret')
})
