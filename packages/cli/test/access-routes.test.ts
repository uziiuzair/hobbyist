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
      ['POST', `/v1/resources/${res}/env`],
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
    assert.equal((hers.body as AccessBody).description, 'No apps yet')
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
        ['Dana Reyes', 'member', 'No apps yet'],
        ['Sam Okoro', 'developer', 'Developer, 1 project, no secrets'],
      ]
    )
  })
})
