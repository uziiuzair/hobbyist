// The control plane's routes as data: matching, and the properties the gate
// depends on. The table itself (ROUTES, in src/daemon/routes.ts) is checked in
// route-classification.test.ts.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findOverlaps, matchRoute, samplePath, type RouteDef } from '../src/daemon/route-table.js'

const never = async (): Promise<never> => {
  throw new Error('a route-table test never calls a handler')
}

function route(method: RouteDef['method'], pattern: string, open = false): RouteDef {
  return { method, pattern, access: open ? { class: 'open' } : { class: 'guarded', permission: 'box.manage' }, handler: never }
}

const TABLE: RouteDef[] = [
  route('GET', 'v1/health', true),
  route('GET', 'v1/projects'),
  route('POST', 'v1/projects'),
  route('GET', 'v1/projects/:name'),
  route('POST', 'v1/projects/:name/resources'),
  route('GET', 'v1/resources/:id/queue/messages'),
]

test('matchRoute finds a route by method and whole path', () => {
  assert.equal(matchRoute(TABLE, 'GET', ['v1', 'health'])?.route.pattern, 'v1/health')
  assert.equal(matchRoute(TABLE, 'POST', ['v1', 'projects'])?.route.method, 'POST')
})

test('matchRoute returns the parameters, still encoded, exactly as they were in the path', () => {
  const found = matchRoute(TABLE, 'GET', ['v1', 'projects', 'my%20shop'])
  assert.deepEqual(found?.params, { name: 'my%20shop' })
  const deep = matchRoute(TABLE, 'GET', ['v1', 'resources', 'abc', 'queue', 'messages'])
  assert.deepEqual(deep?.params, { id: 'abc' })
})

test('matchRoute is null for a wrong method, a prefix, a longer path, and nothing at all', () => {
  assert.equal(matchRoute(TABLE, 'DELETE', ['v1', 'health']), null)
  assert.equal(matchRoute(TABLE, 'GET', ['v1']), null)
  assert.equal(matchRoute(TABLE, 'GET', ['v1', 'health', 'extra']), null)
  assert.equal(matchRoute(TABLE, 'GET', []), null)
  assert.equal(matchRoute(TABLE, 'GET', ['v1', 'projects', 'a', 'b', 'c']), null)
})

test('a literal segment never matches as a parameter of a shorter pattern, and case matters', () => {
  assert.equal(matchRoute(TABLE, 'GET', ['V1', 'health']), null)
  assert.equal(matchRoute(TABLE, 'GET', ['v1', 'Health']), null)
})

test('samplePath fills each parameter so a pattern can be matched against the table', () => {
  assert.deepEqual(samplePath('v1/projects/:name/resources'), ['v1', 'projects', 'x', 'resources'])
})

test('findOverlaps is empty for a table where no two routes can match one request', () => {
  assert.deepEqual(findOverlaps(TABLE), [])
})

test('findOverlaps names two routes that could both match', () => {
  const clashing = [...TABLE, route('GET', 'v1/projects/:other')]
  assert.deepEqual(findOverlaps(clashing), ['GET v1/projects/:name overlaps GET v1/projects/:other'])
  const literal = [route('GET', 'v1/snapshots/:id'), route('GET', 'v1/snapshots/latest')]
  assert.deepEqual(findOverlaps(literal), ['GET v1/snapshots/:id overlaps GET v1/snapshots/latest'])
})
