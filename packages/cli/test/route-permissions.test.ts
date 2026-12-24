// Every control-plane route names the permission it needs (design:
// docs/superpowers/specs/2026-12-04-permissions-roles-and-scope-design.md).
//
// The first test here is the promise that nobody's access changed when
// classes became permissions: for every route and every kind of caller that
// existed before, the new decision is the old one.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DEVELOPER_DEFAULTS, MEMBER, permissionInfo, PERMISSIONS } from '@hobby.sh/identity'
import { accessOf, findOverlaps, matchRoute, samplePath, type Caller, type RouteDef } from '../src/daemon/route-table.js'
import { ROUTES } from '../src/daemon/routes.js'
import { decide } from '../src/daemon/studio/authorize.js'

// What each route's class was on 2026-12-04, before permissions. Frozen: it
// is the reference the new table is held to, and is not to be edited to make
// a test pass.
const CLASS_BEFORE: Array<[string, 'open' | 'socket-only' | 'admin' | 'developer']> = [
  ['GET v1/health', 'open'],
  ['GET v1/version', 'admin'],
  ['POST v1/identity/admins', 'socket-only'],
  ['POST v1/identity/admins/password', 'socket-only'],
  ['POST v1/identity/admins/role', 'socket-only'],
  ['GET v1/org', 'admin'],
  ['POST v1/org', 'socket-only'],
  ['GET v1/people', 'admin'],
  ['POST v1/people', 'admin'],
  ['POST v1/people/:id/admin', 'admin'],
  ['POST v1/people/:id/cli-access', 'admin'],
  ['POST v1/people/:id/reset-password', 'admin'],
  ['DELETE v1/people/:id', 'admin'],
  ['POST v1/import', 'admin'],
  ['GET v1/preflight', 'admin'],
  ['GET v1/projects', 'developer'],
  ['POST v1/projects', 'developer'],
  ['GET v1/projects/:name', 'developer'],
  ['DELETE v1/projects/:name', 'developer'],
  ['POST v1/projects/:name/resources', 'developer'],
  ['GET v1/projects/:name/crons', 'developer'],
  ['GET v1/projects/:name/allowlist', 'admin'],
  ['POST v1/projects/:name/allowlist', 'admin'],
  ['DELETE v1/projects/:name/allowlist', 'admin'],
  ['POST v1/projects/:name/sleep-policy', 'admin'],
  ['POST v1/projects/:name/branch', 'developer'],
  ['POST v1/projects/:name/reset', 'developer'],
  ['POST v1/projects/:name/expiry', 'developer'],
  ['POST v1/projects/:name/diff', 'developer'],
  ['POST v1/projects/:name/eject', 'developer'],
  ['POST v1/projects/:name/adopt', 'admin'],
  ['GET v1/projects/:name/queues', 'developer'],
  ['POST v1/projects/:name/snapshots', 'developer'],
  ['GET v1/projects/:name/snapshots', 'developer'],
  ['DELETE v1/snapshots/:id', 'developer'],
  ['POST v1/snapshots/:id/restore', 'developer'],
  ['GET v1/resources/:id', 'developer'],
  ['DELETE v1/resources/:id', 'developer'],
  ['POST v1/resources/:id/start', 'developer'],
  ['POST v1/resources/:id/stop', 'developer'],
  ['GET v1/resources/:id/connection', 'developer'],
  ['GET v1/resources/:id/logs', 'developer'],
  ['POST v1/resources/:id/query', 'developer'],
  ['GET v1/resources/:id/extensions', 'developer'],
  ['POST v1/resources/:id/extensions', 'developer'],
  ['GET v1/resources/:id/settings', 'developer'],
  ['POST v1/resources/:id/settings', 'developer'],
  ['POST v1/resources/:id/deploy', 'developer'],
  ['POST v1/resources/:id/env', 'developer'],
  ['GET v1/resources/:id/queue/messages', 'developer'],
  ['POST v1/resources/:id/queue/messages', 'developer'],
  ['DELETE v1/resources/:id/queue/messages', 'developer'],
  ['POST v1/resources/:id/queue/retention', 'developer'],
]

const account = { id: 'a', name: 'A', email: 'a@acme.test', isAdmin: false }
const CALLERS: Record<string, Caller> = {
  anonymous: { kind: 'anonymous' },
  boxOwner: { kind: 'box-owner' },
  admin: { kind: 'account', account: { ...account, isAdmin: true }, role: 'admin', access: { kind: 'everything' } },
  developer: { kind: 'account', account, role: 'developer', access: { kind: 'assigned', assignment: DEVELOPER_DEFAULTS } },
  member: { kind: 'account', account, role: 'member', access: { kind: 'assigned', assignment: MEMBER } },
  outsider: { kind: 'account', account, role: null, access: { kind: 'none' } },
}

const OLD: Record<string, Record<string, 'allow' | 401 | 403 | 404>> = {
  open: { anonymous: 'allow', boxOwner: 'allow', admin: 'allow', developer: 'allow', member: 'allow', outsider: 'allow' },
  'socket-only': { anonymous: 401, boxOwner: 404, admin: 404, developer: 404, member: 404, outsider: 404 },
  admin: { anonymous: 401, boxOwner: 'allow', admin: 'allow', developer: 403, member: 403, outsider: 403 },
  developer: { anonymous: 401, boxOwner: 'allow', admin: 'allow', developer: 'allow', member: 403, outsider: 403 },
}

function find(key: string): RouteDef {
  const route = ROUTES.find((r) => `${r.method} ${r.pattern}` === key)
  assert.ok(route !== undefined, `no route ${key}`)
  return route
}

test('nobody\'s access changed: every route decides as its class did, for every kind of caller there was', () => {
  const plain = new URL('http://x/')
  for (const [key, cls] of CLASS_BEFORE) {
    const route = find(key)
    for (const [who, caller] of Object.entries(CALLERS)) {
      // A project that exists and is the caller's to see: the old classes
      // knew nothing of projects, and a developer had all of them.
      assert.equal(decide(accessOf(route, plain), caller, 'some-project-id'), OLD[cls]?.[who], `${key} as ${who}`)
    }
  }
})

test('the frozen table and the route table name the same routes, apart from ones added since', () => {
  const before = new Set(CLASS_BEFORE.map(([key]) => key))
  const now = ROUTES.map((r) => `${r.method} ${r.pattern}`)
  assert.deepEqual([...before].filter((key) => !now.includes(key)), [], 'a route that existed is gone')
  for (const key of now.filter((k) => !before.has(k))) {
    assert.ok(ADDED_SINCE.includes(key), `${key} is new: add it to ADDED_SINCE with its permission in mind`)
  }
})

// Routes that did not exist when the table above was frozen.
const ADDED_SINCE: string[] = ['GET v1/people/:id/access', 'POST v1/people/:id/access', 'GET v1/access', 'GET v1/people/changes', 'POST v1/people/access/preview', 'POST v1/fleet/init', 'POST v1/fleet/authority/export', 'POST v1/fleet/authority/recovery-key', 'POST v1/fleet/invites', 'POST v1/fleet/join', 'GET v1/fleet', 'POST v1/fleet/voters/promote', 'POST v1/fleet/voters/:node/demote', 'POST v1/fleet/voters/:node/allow', 'POST v1/fleet/reconcile', 'POST v1/fleet/names/repair', 'POST v1/fleet/leave', 'DELETE v1/fleet/members/:node', 'POST v1/fleet/members/:node/forget-projects']

test('eject with release=true is still an admin\'s', () => {
  const eject = find('POST v1/projects/:name/eject')
  const release = accessOf(eject, new URL('http://x/v1/projects/a/eject?release=true'))
  assert.equal(decide(release, CALLERS['developer'] as Caller, 'p'), 403)
  assert.equal(decide(release, CALLERS['admin'] as Caller, 'p'), 'allow')
  assert.equal(decide(accessOf(eject, new URL('http://x/v1/projects/a/eject?release=false')), CALLERS['developer'] as Caller, 'p'), 'allow')
})

test('no two routes can match the same request, and each matches its own sample path', () => {
  assert.deepEqual(findOverlaps(ROUTES), [])
  for (const route of ROUTES) {
    assert.equal(matchRoute(ROUTES, route.method, samplePath(route.pattern))?.route, route, `${route.method} ${route.pattern}`)
  }
})

test('health is the only open route, and the socket-only routes are the ones that make an owner of the box', () => {
  assert.deepEqual(ROUTES.filter((r) => r.access.class === 'open').map((r) => `${r.method} ${r.pattern}`), ['GET v1/health'])
  assert.deepEqual(
    ROUTES.filter((r) => r.access.class === 'socket-only')
      .map((r) => `${r.method} ${r.pattern}`)
      .sort(),
    ['DELETE v1/fleet/members/:node', 'GET v1/fleet', 'POST v1/fleet/authority/export', 'POST v1/fleet/authority/recovery-key', 'POST v1/fleet/init', 'POST v1/fleet/invites', 'POST v1/fleet/join', 'POST v1/fleet/leave', 'POST v1/fleet/members/:node/forget-projects', 'POST v1/fleet/names/repair', 'POST v1/fleet/reconcile', 'POST v1/fleet/voters/:node/allow', 'POST v1/fleet/voters/:node/demote', 'POST v1/fleet/voters/promote', 'POST v1/identity/admins', 'POST v1/identity/admins/password', 'POST v1/identity/admins/role', 'POST v1/org']
  )
})

test('every guarded route names a real permission, and one about a project says how to find the project', () => {
  const known = new Set(PERMISSIONS.map((p) => p.name))
  for (const route of ROUTES) {
    const access = route.access
    if (access.class !== 'guarded') continue
    const key = `${route.method} ${route.pattern}`
    assert.ok(known.has(access.permission), key)
    if (permissionInfo(access.permission).scope === 'project') {
      assert.ok(access.project !== undefined || access.acrossProjects === true, `${key}: a project permission with no project finder`)
    } else {
      assert.equal(access.project, undefined, `${key}: a box permission does not need a project`)
    }
  }
})

test('the routes that hand back a credential need secrets.read, and the ones that run what was sent need their own', () => {
  for (const key of ['GET v1/resources/:id/connection', 'GET v1/resources/:id/logs', 'GET v1/resources/:id/queue/messages', 'POST v1/projects/:name/eject']) {
    const access = find(key).access
    assert.equal(access.class === 'guarded' && access.permission, 'secrets.read', key)
  }
  const query = find('POST v1/resources/:id/query').access
  assert.equal(query.class === 'guarded' && query.permission, 'database.query')
  for (const key of ['POST v1/resources/:id/deploy', 'POST v1/resources/:id/env']) {
    const access = find(key).access
    assert.equal(access.class === 'guarded' && access.permission, 'app.deploy', key)
  }
})

// The same table, written out for a person to read without opening the code.
function renderRow(route: RouteDef): string {
  const access = route.access
  const needs =
    access.class === 'guarded'
      ? `\`${access.permission}\`${route.accessFor === undefined ? '' : ', `box.manage` with release=true'}`
      : access.class
  return `| \`${route.method} /${route.pattern}\` | ${needs} |`
}

test('the written table matches the table in code', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const doc = readFileSync(join(here, '..', '..', '..', '..', 'docs', 'identity', 'specs', '2026-12-04-route-permissions.md'), 'utf8')
  const written = doc.split('\n').filter((line) => line.startsWith('| `GET') || line.startsWith('| `POST') || line.startsWith('| `DELETE') || line.startsWith('| `PUT'))
  assert.deepEqual(written, ROUTES.map(renderRow))
})

test('a viewer holds only project.read, so every route a viewer can call is a read that changes nothing', () => {
  const readable = ROUTES.filter((r) => r.access.class === 'guarded' && r.access.permission === 'project.read').map((r) => `${r.method} ${r.pattern}`)
  // Listed by hand on purpose: adding a route to what a viewer can reach
  // should be a decision someone made, not a side effect.
  assert.deepEqual(readable.sort(), [
    'GET v1/projects',
    'GET v1/projects/:name',
    'GET v1/projects/:name/crons',
    'GET v1/projects/:name/queues',
    'GET v1/projects/:name/snapshots',
    'GET v1/resources/:id',
    'GET v1/resources/:id/settings',
  ])
})
