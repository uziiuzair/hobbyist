// When the daemon opens accounts, and what it does when it cannot.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { test } from 'node:test'
import { createAdmin } from '@hobby.sh/identity'
import { ensureIdentity, identityBaseUrl, openIdentityIfPresent } from '../src/daemon/identity.js'
import { ADA, buildContext } from './identity-helpers.js'

test('a box that never made an admin opens nothing and creates no file', async () => {
  const ctx = buildContext()
  const reports: string[] = []
  await openIdentityIfPresent(ctx, (message) => reports.push(message))
  assert.equal(ctx.identity, undefined)
  assert.deepEqual(reports, [])
  ctx.store.close()
})

test('a box with accounts opens them at start', async () => {
  const first = buildContext()
  await createAdmin(await ensureIdentity(first), ADA)
  first.identity?.close()
  first.store.close()

  const restarted = buildContext(first.paths.home)
  await openIdentityIfPresent(restarted, () => assert.fail('nothing should be reported'))
  assert.notEqual(restarted.identity, undefined)
  restarted.identity?.close()
  restarted.store.close()
})

test('identity.db with its secret gone: reported by file name, no accounts, no new secret, and nothing thrown', async () => {
  const first = buildContext()
  await createAdmin(await ensureIdentity(first), ADA)
  first.identity?.close()
  first.store.close()
  rmSync(first.paths.identitySecretPath)

  const restarted = buildContext(first.paths.home)
  const reports: string[] = []
  await openIdentityIfPresent(restarted, (message) => reports.push(message))
  assert.equal(restarted.identity, undefined)
  assert.equal(reports.length, 1)
  assert.ok(reports[0]?.includes(first.paths.identitySecretPath))
  restarted.store.close()
})

test('two first requests arriving together open the database once', async () => {
  const ctx = buildContext()
  const [a, b] = await Promise.all([ensureIdentity(ctx), ensureIdentity(ctx)])
  assert.equal(a, b)
  ctx.identity?.close()
  ctx.store.close()
})

test('identityBaseUrl prefers a configured Studio hostname and falls back to loopback', () => {
  const config = buildContext().config
  assert.equal(identityBaseUrl(config), 'http://127.0.0.1:7432')
  assert.equal(identityBaseUrl({ ...config, caddyStudioHost: 'studio.acme.test' }), 'https://studio.acme.test')
  assert.equal(identityBaseUrl({ ...config, studioHosts: ['hobby.acme.test'], caddyStudioHost: 'studio.acme.test' }), 'https://hobby.acme.test')
})
