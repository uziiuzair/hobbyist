// The two switches on a developer (secrets, running code), and the routes
// that show and set a person's access.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEVELOPER_DEFAULTS, setAssignment, type Assignment } from '@hobby.sh/identity'
import type { DaemonContext } from '../src/index.js'
import { ADA, buildOrgBox, DANA, SAM, send, signInAs, withNetworkListener } from './identity-helpers.js'

const POSTGRES = { image: 'postgres:18-alpine', dataDir: '/tmp/none', port: 5432, password: 'x', user: 'postgres', database: 'postgres' }

function oneProject(ctx: DaemonContext): { id: string; res: string } {
  const project = ctx.store.createProject({ name: 'alpha', sleepAfterSeconds: 300 })
  const res = ctx.store.createResource({ projectId: project.id, kind: 'postgres', name: 'primary', config: POSTGRES as never })
  return { id: project.id, res: res.id }
}

function developer(extra: Partial<Assignment>): Assignment {
  return { ...DEVELOPER_DEFAULTS, ...extra }
}

interface AccessBody {
  role: string
  assignment: Assignment | null
  description: string
  permissions: Array<{ name: string; covers: string; scope: string; contained: boolean }>
}

test('secrets off: the routes that hand back a credential are refused, and nothing else changes', async () => {
  const { ctx, developer: sam } = await buildOrgBox()
  const { res } = oneProject(ctx)
  await setAssignment(ctx.identity!, sam.id, developer({ secrets: false }))
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, SAM)
    for (const [method, path] of [
      ['GET', `/v1/resources/${res}/connection`],
      ['GET', `/v1/resources/${res}/logs`],
      ['GET', `/v1/resources/${res}/queue/messages`],
      ['POST', '/v1/projects/alpha/eject'],
    ] as const) {
      assert.equal((await send(baseUrl, method, path, { cookie, ...(method === 'POST' ? { body: {} } : {}) })).status, 403, `${method} ${path}`)
    }
    assert.equal((await send(baseUrl, 'GET', '/v1/projects/alpha', { cookie })).status, 200)
    assert.notEqual((await send(baseUrl, 'POST', `/v1/resources/${res}/query`, { cookie, body: { sql: 'select 1' } })).status, 403)
  })
})

test('code off: running SQL, deploying, and creating an app or a worker are refused; a database is not', async () => {
  const { ctx, developer: sam } = await buildOrgBox()
  const { res } = oneProject(ctx)
  await setAssignment(ctx.identity!, sam.id, developer({ runsCode: false }))
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'POST', `/v1/resources/${res}/query`, { cookie, body: { sql: 'select 1' } })).status, 403)
    assert.equal((await send(baseUrl, 'POST', `/v1/resources/${res}/deploy`, { cookie, body: {} })).status, 403)
    // Setting env values changes what a program runs with (NODE_OPTIONS,
    // the database it talks to): it is running code by another door.
    assert.equal((await send(baseUrl, 'POST', `/v1/resources/${res}/env`, { cookie, body: { set: { NODE_OPTIONS: '--inspect' } } })).status, 403)
    for (const kind of ['app', 'worker']) {
      const made = await send(baseUrl, 'POST', '/v1/projects/alpha/resources', { cookie, body: { kind, name: `${kind}one`, image: 'nginx:alpine' } })
      assert.equal(made.status, 403, kind)
    }
    assert.equal(ctx.store.listResources().length, 1)
    const database = await send(baseUrl, 'POST', '/v1/projects/alpha/resources', { cookie, body: { kind: 'postgres', name: 'second' } })
    assert.notEqual(database.status, 403)
    assert.notEqual(database.status, 401)
    assert.notEqual((await send(baseUrl, 'GET', `/v1/resources/${res}/connection`, { cookie })).status, 403, 'secrets are a separate switch')
  })
})

test('a switch turned off while signed in refuses the very next request', async () => {
  const { ctx, developer: sam } = await buildOrgBox()
  const { res } = oneProject(ctx)
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, SAM)
    assert.notEqual((await send(baseUrl, 'GET', `/v1/resources/${res}/connection`, { cookie })).status, 403)
    await setAssignment(ctx.identity!, sam.id, developer({ secrets: false }))
    assert.equal((await send(baseUrl, 'GET', `/v1/resources/${res}/connection`, { cookie })).status, 403)
  })
})

test('an admin reads and sets a person\'s access, and the answer says it in words', async () => {
  const { ctx, developer: sam } = await buildOrgBox()
  const { id } = oneProject(ctx)
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    const before = (await send(baseUrl, 'GET', `/v1/people/${sam.id}/access`, { cookie: admin })).body as AccessBody
    assert.equal(before.role, 'developer')
    assert.equal(before.description, 'Developer, all projects')
    assert.deepEqual(before.assignment, DEVELOPER_DEFAULTS)
    assert.deepEqual(before.permissions.filter((p) => !p.contained).map((p) => p.name).sort(), ['app.deploy', 'database.query', 'secrets.read'])
    assert.ok(before.permissions.every((p) => p.covers.length > 10))

    const set = await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, {
      cookie: admin,
      body: { role: 'developer', projects: [id], secrets: false, runsCode: false },
    })
    assert.equal(set.status, 200)
    const after = set.body as AccessBody
    assert.equal(after.description, 'Developer, 1 project, no secrets, no code')
    assert.deepEqual(after.permissions.filter((p) => !p.contained), [], 'nothing left that cannot be contained')
    assert.equal(after.assignment?.createProjects, false)

    const viewer = (await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: admin, body: { role: 'viewer', projects: 'all' } })).body as AccessBody
    assert.deepEqual(viewer.permissions.map((p) => p.name), ['project.read'])
  })
})

test('an assignment that makes no sense, names a project that does not exist, or targets an admin is refused', async () => {
  const { ctx, developer: sam, admin: ada } = await buildOrgBox()
  oneProject(ctx)
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: admin, body: { role: 'king' } })).status, 400)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: admin, body: { role: 'developer', projects: ['no-such-id'] } })).status, 400)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${ada.id}/access`, { cookie: admin, body: { role: 'member' } })).status, 409)
    assert.equal((await send(baseUrl, 'POST', '/v1/people/no-such-person/access', { cookie: admin, body: { role: 'member' } })).status, 400)
    const still = (await send(baseUrl, 'GET', `/v1/people/${sam.id}/access`, { cookie: admin })).body as AccessBody
    assert.equal(still.description, 'Developer, all projects')
    const adminAccess = (await send(baseUrl, 'GET', `/v1/people/${ada.id}/access`, { cookie: admin })).body as AccessBody
    assert.equal(adminAccess.description, 'Everything')
    assert.equal(adminAccess.assignment, null)
    assert.equal(adminAccess.permissions.length, 15)
  })
})

test('nobody but an admin reads or sets someone else\'s access, and anyone signed in reads their own', async () => {
  const { ctx, developer: sam, member: dana } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const samCookie = await signInAs(baseUrl, SAM)
    const danaCookie = await signInAs(baseUrl, DANA)
    assert.equal((await send(baseUrl, 'GET', `/v1/people/${dana.id}/access`, { cookie: samCookie })).status, 403)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: samCookie, body: { role: 'developer' } })).status, 403)
    assert.equal((await send(baseUrl, 'GET', '/v1/access')).status, 401)

    const mine = await send(baseUrl, 'GET', '/v1/access', { cookie: samCookie })
    assert.equal(mine.status, 200)
    assert.equal((mine.body as AccessBody).description, 'Developer, all projects')
    const hers = await send(baseUrl, 'GET', '/v1/access', { cookie: danaCookie })
    assert.equal(hers.status, 200)
    assert.equal((hers.body as AccessBody).description, 'No Studio access')
    assert.deepEqual((hers.body as AccessBody).permissions, [])
    const admins = await send(baseUrl, 'GET', '/v1/access', { cookie: await signInAs(baseUrl, ADA) })
    assert.equal((admins.body as AccessBody).description, 'Everything')
  })
})

test('the people list carries each person\'s access in words', async () => {
  const { ctx, developer: sam } = await buildOrgBox()
  const { id } = oneProject(ctx)
  await setAssignment(ctx.identity!, sam.id, developer({ projects: [id], createProjects: false, secrets: false }))
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    const people = ((await send(baseUrl, 'GET', '/v1/people', { cookie: admin })).body as { people: Array<{ name: string; access: string; role: string }> }).people
    assert.deepEqual(
      people.map((p) => [p.name, p.role, p.access]),
      [
        ['Ada Admin', 'admin', 'Everything'],
        ['Dana Reyes', 'member', 'No Studio access'],
        ['Sam Okoro', 'developer', 'Developer, 1 project, no secrets'],
      ]
    )
  })
})

// --- the record of changes --------------------------------------------------

interface Change {
  at: string
  by: string
  byName: string
  about: string
  aboutName: string
  what: string
  before: string
  after: string
}

test('every change to who can do what is recorded, with who, whom, before and after', async () => {
  const { ctx, developer: sam, member: dana } = await buildOrgBox()
  const { id } = oneProject(ctx)
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: admin, body: { role: 'developer', projects: [id], secrets: false } })
    await send(baseUrl, 'POST', `/v1/people/${dana.id}/cli-access`, { cookie: admin, body: { enabled: true } })
    await send(baseUrl, 'POST', `/v1/people/${dana.id}/admin`, { cookie: admin, body: { admin: true } })
    const added = await send(baseUrl, 'POST', '/v1/people', { cookie: admin, body: { name: 'Lee Park', email: 'lee@acme.test' } })
    const lee = (added.body as { person: { id: string } }).person.id
    await send(baseUrl, 'POST', `/v1/people/${lee}/reset-password`, { cookie: admin, body: {} })
    await send(baseUrl, 'DELETE', `/v1/people/${lee}`, { cookie: admin })

    const changes = ((await send(baseUrl, 'GET', '/v1/people/changes', { cookie: admin })).body as { changes: Change[] }).changes
    assert.deepEqual(
      changes.map((c) => [c.byName, c.aboutName, c.what, c.before, c.after]),
      [
        ['Ada Admin', 'Lee Park', 'removed', 'No Studio access', 'Removed'],
        ['Ada Admin', 'Lee Park', 'password-reset', 'Password in use', 'Password taken away, a new link made'],
        ['Ada Admin', 'Lee Park', 'added', 'Not in the Organization', 'No Studio access'],
        ['Ada Admin', 'Dana Reyes', 'admin', 'Developer, all projects', 'Everything'],
        ['Ada Admin', 'Dana Reyes', 'access', 'No Studio access', 'Developer, all projects'],
        ['Ada Admin', 'Sam Okoro', 'access', 'Developer, all projects', 'Developer, 1 project, no secrets'],
      ]
    )
    assert.ok(changes.every((c) => !Number.isNaN(Date.parse(c.at))))
    assert.equal(((await send(baseUrl, 'GET', '/v1/people/changes?limit=2', { cookie: admin })).body as { changes: Change[] }).changes.length, 2)
  })
})

test('a change that was refused, or changed nothing, leaves no row', async () => {
  const { ctx, developer: sam, admin: ada } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: admin, body: { role: 'king' } })
    await send(baseUrl, 'POST', `/v1/people/${ada.id}/access`, { cookie: admin, body: { role: 'member' } })
    await send(baseUrl, 'POST', `/v1/people/${ada.id}/admin`, { cookie: admin, body: { admin: false } })
    await send(baseUrl, 'POST', `/v1/people/${sam.id}/cli-access`, { cookie: admin, body: { enabled: true } })
    await send(baseUrl, 'DELETE', '/v1/people/no-such-id', { cookie: admin })
    assert.deepEqual(((await send(baseUrl, 'GET', '/v1/people/changes', { cookie: admin })).body as { changes: Change[] }).changes, [])
  })
})

test('the record is for those who may see people, and nothing can write to it or remove from it', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    const admin = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/people/changes', { cookie: sam })).status, 403)
    for (const method of ['POST', 'DELETE', 'PUT', 'PATCH']) {
      const res = await send(baseUrl, method, '/v1/people/changes', { cookie: admin, ...(method === 'DELETE' ? {} : { body: {} }) })
      assert.ok(res.status === 404 || res.status === 400, `${method}: ${res.status}`)
    }
  })
})

test('a preview says what an assignment would give, and changes nobody', async () => {
  const { ctx, developer: sam } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    const preview = await send(baseUrl, 'POST', '/v1/people/access/preview', { cookie: admin, body: { role: 'developer', projects: 'all', secrets: false, runsCode: false } })
    assert.equal(preview.status, 200)
    const body = preview.body as AccessBody
    assert.equal(body.description, 'Developer, all projects, no secrets, no code')
    assert.deepEqual(body.permissions.filter((p) => !p.contained), [])
    assert.equal((await send(baseUrl, 'POST', '/v1/people/access/preview', { cookie: admin, body: { role: 'king' } })).status, 400)
    assert.equal((await send(baseUrl, 'POST', '/v1/people/access/preview', { cookie: await signInAs(baseUrl, SAM), body: { role: 'member' } })).status, 403)
    const still = (await send(baseUrl, 'GET', `/v1/people/${sam.id}/access`, { cookie: admin })).body as AccessBody
    assert.equal(still.description, 'Developer, all projects')
    assert.deepEqual(((await send(baseUrl, 'GET', '/v1/people/changes', { cookie: admin })).body as { changes: unknown[] }).changes, [])
  })
})

// Found by walking it: a change the short description does not show (may
// make projects) left no row.
test('a change the short description does not show is still recorded, in words that show it', async () => {
  const { ctx, developer: sam } = await buildOrgBox()
  const { id } = oneProject(ctx)
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: admin, body: { role: 'developer', projects: [id] } })
    await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: admin, body: { role: 'developer', projects: [id], createProjects: true } })
    await send(baseUrl, 'POST', `/v1/people/${sam.id}/access`, { cookie: admin, body: { role: 'developer', projects: [id], createProjects: true } })
    const changes = ((await send(baseUrl, 'GET', '/v1/people/changes', { cookie: admin })).body as { changes: Change[] }).changes
    assert.deepEqual(
      changes.map((c) => [c.before, c.after]),
      [
        ['Developer, 1 project', 'Developer, 1 project, may make projects'],
        ['Developer, all projects', 'Developer, 1 project'],
      ],
      'two real changes, and the third request, which changed nothing, left no row'
    )
  })
})
