// The install secret. Better Auth will happily run with a wrong or missing
// secret (docs/identity/research/2026-12-01-better-auth-gate.md, check 16),
// so refusing has to be ours.

import assert from 'node:assert/strict'
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { HobbyError } from '@hobby.sh/core'
import { loadOrCreateSecret } from '../src/index.js'
import { freshPaths } from './helpers.js'

test('a first start creates the secret, mode 0600', () => {
  const paths = freshPaths()
  const secret = loadOrCreateSecret(paths)
  assert.match(secret, /^[0-9a-f]{64}$/)
  assert.equal(statSync(paths.identitySecretPath).mode & 0o777, 0o600)
})

test('a second start returns the same secret', () => {
  const paths = freshPaths()
  assert.equal(loadOrCreateSecret(paths), loadOrCreateSecret(paths))
})

test('identity.db present and the secret gone is refused, and no secret is written', () => {
  const paths = freshPaths()
  loadOrCreateSecret(paths)
  writeFileSync(paths.identityDbPath, '')
  rmSync(paths.identitySecretPath)
  assert.throws(
    () => loadOrCreateSecret(paths),
    (err: unknown) => err instanceof HobbyError && err.message.includes(paths.identitySecretPath)
  )
  assert.equal(existsSync(paths.identitySecretPath), false)
})

test('a secret file that is not 64 hex characters is refused, not replaced', () => {
  const paths = freshPaths()
  writeFileSync(paths.identitySecretPath, 'short')
  assert.throws(() => loadOrCreateSecret(paths), (err: unknown) => err instanceof HobbyError)
})

test('a secret that was world-readable is tightened when read', () => {
  const paths = freshPaths()
  loadOrCreateSecret(paths)
  writeFileSync(paths.identitySecretPath, 'a'.repeat(64), { mode: 0o644 })
  loadOrCreateSecret(paths)
  assert.equal(statSync(paths.identitySecretPath).mode & 0o777, 0o600)
})
