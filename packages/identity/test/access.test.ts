// Permissions, role templates, and the one question: may this access do this
// permission on this project. Pure: no database.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HobbyError } from '@hobby.sh/core'
import {
  assertAssignment,
  can,
  describeAccess,
  DEVELOPER_DEFAULTS,
  MEMBER,
  parseAssignment,
  PERMISSIONS,
  permissionsOf,
  type Access,
  type Assignment,
  type Permission,
} from '../src/index.js'

function assigned(overrides: Partial<Assignment> = {}): Access {
  return { kind: 'assigned', assignment: { ...DEVELOPER_DEFAULTS, ...overrides } }
}

const EVERYTHING: Access = { kind: 'everything' }
const NONE: Access = { kind: 'none' }
const UNCONTAINED: Permission[] = ['app.deploy', 'box.manage', 'database.query', 'secrets.read']

test('the catalogue has every permission once, each with a sentence, and exactly four that cannot be contained', () => {
  const names = PERMISSIONS.map((p) => p.name)
  assert.equal(new Set(names).size, names.length)
  assert.equal(names.length, 15)
  for (const info of PERMISSIONS) {
    assert.ok(info.covers.length > 10, info.name)
    assert.ok(['box', 'project', 'app'].includes(info.scope), info.name)
  }
  assert.deepEqual(PERMISSIONS.filter((p) => !p.contained).map((p) => p.name).sort(), UNCONTAINED)
})

test('an admin, and the box owner, hold every permission', () => {
  assert.deepEqual(permissionsOf(EVERYTHING).sort(), PERMISSIONS.map((p) => p.name).sort())
  for (const info of PERMISSIONS) {
    assert.equal(can(EVERYTHING, info.name, 'any-project'), true, info.name)
    assert.equal(can(EVERYTHING, info.name, null), true, info.name)
  }
})

test('the developer template is today\'s developer: project work, secrets and code, and nothing about the box or people', () => {
  assert.deepEqual(permissionsOf(assigned()).sort(), [
    'app.deploy',
    'data.branch',
    'database.query',
    'project.create',
    'project.delete',
    'project.read',
    'queue.write',
    'resource.manage',
    'secrets.read',
  ])
})

test('the viewer template reads projects and does nothing else', () => {
  assert.deepEqual(permissionsOf(assigned({ role: 'viewer', createProjects: false })), ['project.read'])
})

test('a member, and an account with no access, hold nothing in the control plane', () => {
  assert.deepEqual(permissionsOf({ kind: 'assigned', assignment: MEMBER }), [])
  assert.deepEqual(permissionsOf(NONE), [])
  assert.equal(can(NONE, 'project.read', 'p1'), false)
})

test('secrets off removes secrets.read and nothing else', () => {
  const access = assigned({ secrets: false })
  assert.equal(can(access, 'secrets.read', 'p1'), false)
  assert.equal(can(access, 'database.query', 'p1'), true)
  assert.equal(can(access, 'project.read', 'p1'), true)
})

test('code off removes running SQL and deploying, and nothing else', () => {
  const access = assigned({ runsCode: false })
  assert.equal(can(access, 'database.query', 'p1'), false)
  assert.equal(can(access, 'app.deploy', 'p1'), false)
  assert.equal(can(access, 'secrets.read', 'p1'), true)
  assert.equal(can(access, 'resource.manage', 'p1'), true)
})

test('with both switches off a developer holds no permission that cannot be contained', () => {
  const held = permissionsOf(assigned({ secrets: false, runsCode: false }))
  assert.deepEqual(held.filter((p) => UNCONTAINED.includes(p)), [])
})

test('a list of projects limits project permissions to those projects', () => {
  const access = assigned({ projects: ['p1', 'p2'], createProjects: false })
  assert.equal(can(access, 'project.read', 'p1'), true)
  assert.equal(can(access, 'project.read', 'p3'), false)
  assert.equal(can(access, 'database.query', 'p3'), false)
  assert.equal(can(access, 'project.create', null), false)
})

test('a project permission asked about no project in particular is only for someone with all projects', () => {
  assert.equal(can(assigned(), 'project.read', null), true)
  assert.equal(can(assigned({ projects: ['p1'] }), 'project.read', null), false)
  assert.equal(can(assigned({ projects: [] }), 'project.read', 'p1'), false)
})

test('creating projects follows its own switch', () => {
  assert.equal(can(assigned({ createProjects: false }), 'project.create', null), false)
  assert.equal(can(assigned({ projects: ['p1'], createProjects: true }), 'project.create', null), true)
})

test('nobody but an admin holds anything about the box, people or admins', () => {
  for (const permission of ['box.read', 'box.manage', 'people.read', 'people.manage', 'admins.manage'] as const) {
    assert.equal(can(assigned(), permission, null), false, permission)
    assert.equal(can(assigned({ role: 'viewer', createProjects: false }), permission, null), false, permission)
  }
})

test('describeAccess says it in a few words', () => {
  assert.equal(describeAccess(EVERYTHING), 'Everything')
  assert.equal(describeAccess(assigned()), 'Developer, all projects')
  assert.equal(describeAccess(assigned({ projects: ['a', 'b'], secrets: false })), 'Developer, 2 projects, no secrets')
  assert.equal(describeAccess(assigned({ projects: ['a'], secrets: false, runsCode: false })), 'Developer, 1 project, no secrets, no code')
  assert.equal(describeAccess(assigned({ projects: [], runsCode: false })), 'Developer, no projects, no code')
  assert.equal(describeAccess(assigned({ role: 'viewer', createProjects: false })), 'Viewer, all projects')
  assert.equal(describeAccess({ kind: 'assigned', assignment: MEMBER }), 'No Studio access')
  assert.equal(describeAccess(NONE), 'Nothing')
})

test('parseAssignment reads what is stored today, and anything it cannot read is a member', () => {
  assert.deepEqual(parseAssignment('{"enabled":true,"scope":{"projects":"all","actions":"all"}}'), DEVELOPER_DEFAULTS)
  assert.deepEqual(parseAssignment('{"enabled":false,"scope":{"projects":"all","actions":"all"}}'), MEMBER)
  for (const stored of [null, undefined, '', 'not json', '[]', '7', '{"v":2,"role":"king"}', '{"v":2}']) {
    assert.deepEqual(parseAssignment(stored), MEMBER, String(stored))
  }
})

test('a stored assignment comes back as it went in', () => {
  const narrowed: Assignment = { role: 'developer', projects: ['p1', 'p2'], secrets: false, runsCode: true, createProjects: false }
  assert.deepEqual(parseAssignment(JSON.stringify({ v: 2, ...narrowed })), narrowed)
  const viewer: Assignment = { role: 'viewer', projects: 'all', secrets: false, runsCode: false, createProjects: false }
  assert.deepEqual(parseAssignment(JSON.stringify({ v: 2, ...viewer })), viewer)
})

test('assertAssignment accepts a full assignment and fills a viewer and a member with nothing', () => {
  assert.deepEqual(assertAssignment({ role: 'developer', projects: ['p1'], secrets: true, runsCode: false, createProjects: false }), {
    role: 'developer',
    projects: ['p1'],
    secrets: true,
    runsCode: false,
    createProjects: false,
  })
  assert.deepEqual(assertAssignment({ role: 'viewer', projects: 'all' }), { role: 'viewer', projects: 'all', secrets: false, runsCode: false, createProjects: false })
  assert.deepEqual(assertAssignment({ role: 'member' }), MEMBER)
  assert.deepEqual(assertAssignment({ role: 'developer' }), DEVELOPER_DEFAULTS)
  assert.equal(assertAssignment({ role: 'developer', projects: ['p1'] }).createProjects, false, 'a list means no creating, unless asked for')
})

test('assertAssignment refuses what it cannot make sense of', () => {
  const refused = (err: unknown): boolean => err instanceof HobbyError && err.code === 'usage'
  for (const bad of [
    null,
    'developer',
    {},
    { role: 'admin' },
    { role: 'king' },
    { role: 'developer', projects: 'some' },
    { role: 'developer', projects: [1] },
    { role: 'developer', projects: ['p1', 'p1'] },
    { role: 'developer', projects: [''] },
    { role: 'developer', secrets: 'yes' },
    { role: 'viewer', secrets: true },
    { role: 'viewer', runsCode: true },
    { role: 'viewer', createProjects: true },
    { role: 'member', projects: ['p1'] },
  ]) {
    assert.throws(() => assertAssignment(bad), refused, JSON.stringify(bad))
  }
})
