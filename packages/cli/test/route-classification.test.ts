// Who may call each control-plane route (ADR 0026, Phase C). The table is
// ROUTES in src/daemon/routes.ts. These tests pin the classes that matter
// most, check the table against the written copy in docs, and check the
// properties the gate depends on.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { effectiveClass, findOverlaps, matchRoute, samplePath, type RouteDef } from '../src/daemon/route-table.js'
import { ROUTES } from '../src/daemon/routes.js'

function find(method: string, pattern: string): RouteDef {
  const route = ROUTES.find((r) => r.method === method && r.pattern === pattern)
  assert.ok(route !== undefined, `no route ${method} ${pattern}`)
  return route
}

test('no two routes can match the same request', () => {
  assert.deepEqual(findOverlaps(ROUTES), [])
})

test('every route matches its own sample path, and only itself', () => {
  for (const route of ROUTES) {
    assert.equal(matchRoute(ROUTES, route.method, samplePath(route.pattern))?.route, route, `${route.method} ${route.pattern}`)
  }
})

test('every pattern starts v1, has no empty or dotted segment, and no leading slash', () => {
  for (const route of ROUTES) {
    const parts = route.pattern.split('/')
    assert.equal(parts[0], 'v1', route.pattern)
    for (const part of parts) {
      assert.ok(part.length > 0 && part !== '.' && part !== '..', route.pattern)
    }
  }
})

test('health is the only route open to everyone', () => {
  assert.deepEqual(
    ROUTES.filter((r) => r.class === 'open').map((r) => `${r.method} ${r.pattern}`),
    ['GET v1/health']
  )
})

test('whatever makes an owner of the box is socket-only', () => {
  assert.deepEqual(
    ROUTES.filter((r) => r.class === 'socket-only')
      .map((r) => `${r.method} ${r.pattern}`)
      .sort(),
    ['POST v1/identity/admins', 'POST v1/identity/admins/password', 'POST v1/identity/admins/role', 'POST v1/org']
  )
})

test('the routes that belong to an admin and not to a developer', () => {
  for (const [method, pattern] of [
    ['GET', 'v1/version'],
    ['GET', 'v1/preflight'],
    ['POST', 'v1/import'],
    ['POST', 'v1/projects/:name/adopt'],
    ['GET', 'v1/projects/:name/allowlist'],
    ['POST', 'v1/projects/:name/allowlist'],
    ['DELETE', 'v1/projects/:name/allowlist'],
    ['POST', 'v1/projects/:name/sleep-policy'],
    ['GET', 'v1/org'],
    ['GET', 'v1/people'],
    ['POST', 'v1/people'],
    ['POST', 'v1/people/:id/admin'],
    ['POST', 'v1/people/:id/cli-access'],
    ['POST', 'v1/people/:id/reset-password'],
    ['DELETE', 'v1/people/:id'],
  ] as const) {
    assert.equal(find(method, pattern).class, 'admin', `${method} ${pattern}`)
  }
})

test('eject is a developer\'s, and eject with release=true is an admin\'s', () => {
  const eject = find('POST', 'v1/projects/:name/eject')
  assert.equal(effectiveClass(eject, new URL('http://x/v1/projects/a/eject')), 'developer')
  assert.equal(effectiveClass(eject, new URL('http://x/v1/projects/a/eject?release=false')), 'developer')
  assert.equal(effectiveClass(eject, new URL('http://x/v1/projects/a/eject?release=true')), 'admin')
})

test('every route that hands back a credential is marked', () => {
  for (const [method, pattern] of [
    ['GET', 'v1/resources/:id/connection'],
    ['GET', 'v1/resources/:id/logs'],
    ['POST', 'v1/resources/:id/env'],
    ['POST', 'v1/projects/:name/eject'],
  ] as const) {
    assert.equal(find(method, pattern).sensitive, 'secrets', `${method} ${pattern}`)
  }
})

test('every route that runs what the caller sent is marked', () => {
  for (const [method, pattern] of [
    ['POST', 'v1/resources/:id/query'],
    ['POST', 'v1/resources/:id/deploy'],
    ['POST', 'v1/projects/:name/resources'],
  ] as const) {
    assert.equal(find(method, pattern).sensitive, 'runs-code', `${method} ${pattern}`)
  }
})

// The same table, written out for a person to read without opening the code.
// If this fails, the doc and the code disagree: fix whichever is wrong, on
// purpose.
function renderRow(route: RouteDef): string {
  const cls = route.adminWhen === undefined ? route.class : `${route.class}, admin with release=true`
  return `| \`${route.method} /${route.pattern}\` | ${cls} | ${route.sensitive ?? ''} |`
}

test('the written classification matches the table in code', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const doc = readFileSync(
    join(here, '..', '..', '..', '..', 'docs', 'identity', 'specs', '2026-12-02-route-classification.md'),
    'utf8'
  )
  const written = doc.split('\n').filter((line) => line.startsWith('| `'))
  assert.deepEqual(written, ROUTES.map(renderRow))
})
