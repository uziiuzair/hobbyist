// A person's access limited to some projects (design 5.3, 5.4). What is not
// in their list does not exist for them: lists leave it out, and asking for
// it answers exactly as asking for nothing does.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAssignment, setAssignment, setCliAccess, DEVELOPER_DEFAULTS, MEMBER, type Assignment } from '@hobby.sh/identity'
import type { DaemonContext } from '../src/index.js'
import { ADA, buildOrgBox, DANA, SAM, send, signInAs, withNetworkListener, withSocketApp } from './identity-helpers.js'

const POSTGRES = { image: 'postgres:18-alpine', dataDir: '/tmp/none', port: 5432, password: 'x', user: 'postgres', database: 'postgres' }

// Two projects, each with one database. Returns their ids.
function twoProjects(ctx: DaemonContext): { a: string; b: string; resA: string; resB: string } {
  const a = ctx.store.createProject({ name: 'alpha', sleepAfterSeconds: 300 })
  const b = ctx.store.createProject({ name: 'beta', sleepAfterSeconds: 300 })
  const resA = ctx.store.createResource({ projectId: a.id, kind: 'postgres', name: 'primary', config: POSTGRES as never })
  const resB = ctx.store.createResource({ projectId: b.id, kind: 'postgres', name: 'primary', config: POSTGRES as never })
  return { a: a.id, b: b.id, resA: resA.id, resB: resB.id }
}

function developerOn(projects: string[], extra: Partial<Assignment> = {}): Assignment {
  return { ...DEVELOPER_DEFAULTS, projects, createProjects: false, ...extra }
}

test('a developer limited to one project sees that one in the list, and only that one', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    const list = await send(baseUrl, 'GET', '/v1/projects', { cookie: sam })
    assert.equal(list.status, 200)
    assert.deepEqual((list.body as { projects: Array<{ name: string }> }).projects.map((p) => p.name), ['alpha'])
    const admin = await signInAs(baseUrl, ADA)
    const all = await send(baseUrl, 'GET', '/v1/projects', { cookie: admin })
    assert.deepEqual((all.body as { projects: Array<{ name: string }> }).projects.map((p) => p.name).sort(), ['alpha', 'beta'])
  })
})

test('a project that is not theirs answers exactly as one that does not exist, by every way of naming it', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    const pairs: Array<[string, string, string]> = [
      ['GET', '/v1/projects/beta', '/v1/projects/nosuch'],
      ['DELETE', '/v1/projects/beta', '/v1/projects/nosuch'],
      ['GET', '/v1/projects/beta/queues', '/v1/projects/nosuch/queues'],
      ['GET', '/v1/projects/beta/crons', '/v1/projects/nosuch/crons'],
      ['GET', '/v1/projects/beta/snapshots', '/v1/projects/nosuch/snapshots'],
      ['POST', '/v1/projects/beta/branch', '/v1/projects/nosuch/branch'],
      ['POST', '/v1/projects/beta/eject', '/v1/projects/nosuch/eject'],
      ['POST', '/v1/projects/beta/resources', '/v1/projects/nosuch/resources'],
      ['GET', `/v1/resources/${ids.resB}`, '/v1/resources/nosuch'],
      ['GET', `/v1/resources/${ids.resB}/connection`, '/v1/resources/nosuch/connection'],
      ['POST', `/v1/resources/${ids.resB}/query`, '/v1/resources/nosuch/query'],
      ['POST', `/v1/resources/${ids.resB}/stop`, '/v1/resources/nosuch/stop'],
      ['DELETE', `/v1/resources/${ids.resB}`, '/v1/resources/nosuch'],
    ]
    for (const [method, theirs, missing] of pairs) {
      const body = method === 'GET' || method === 'DELETE' ? {} : { body: { name: 'x', sql: 'select 1' } }
      const hidden = await send(baseUrl, method, theirs, { cookie: sam, ...body })
      const absent = await send(baseUrl, method, missing, { cookie: sam, ...body })
      assert.equal(hidden.status, 404, `${method} ${theirs}`)
      assert.equal(absent.status, 404, `${method} ${missing}`)
      const strip = (res: typeof hidden): string => JSON.stringify(res.body).replace(/beta|nosuch/g, 'NAME').replace(new RegExp(ids.resB, 'g'), 'NAME')
      assert.equal(strip(hidden), strip(absent), `${method} ${theirs} reads the same as a missing one`)
    }
    assert.equal(ctx.store.listProjects().length, 2, 'nothing was deleted')
  })
})

test('the project that is theirs works as before', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects/alpha', { cookie: sam })).status, 200)
    assert.equal((await send(baseUrl, 'GET', `/v1/resources/${ids.resA}`, { cookie: sam })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects/alpha/queues', { cookie: sam })).status, 200)
  })
})

test('a schema diff cannot be pointed at a project that is not theirs', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    const hidden = await send(baseUrl, 'POST', '/v1/projects/alpha/diff', { cookie: sam, body: { against: 'beta' } })
    const absent = await send(baseUrl, 'POST', '/v1/projects/alpha/diff', { cookie: sam, body: { against: 'nosuch' } })
    assert.equal(hidden.status, 404)
    assert.equal(JSON.stringify(hidden.body).replace('beta', 'NAME'), JSON.stringify(absent.body).replace('nosuch', 'NAME'))
  })
})

test('a viewer reads their projects and changes nothing', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, { role: 'viewer', projects: [ids.a], secrets: false, runsCode: false, createProjects: false })
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects/alpha', { cookie: sam })).status, 200)
    assert.equal((await send(baseUrl, 'GET', `/v1/resources/${ids.resA}`, { cookie: sam })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects/beta', { cookie: sam })).status, 404)
    for (const [method, path] of [
      ['POST', '/v1/projects'],
      ['DELETE', '/v1/projects/alpha'],
      ['POST', '/v1/projects/alpha/resources'],
      ['POST', '/v1/projects/alpha/branch'],
      ['POST', '/v1/projects/alpha/eject'],
      ['POST', `/v1/resources/${ids.resA}/query`],
      ['POST', `/v1/resources/${ids.resA}/stop`],
      ['GET', `/v1/resources/${ids.resA}/connection`],
      ['GET', `/v1/resources/${ids.resA}/logs`],
      ['DELETE', `/v1/resources/${ids.resA}`],
    ] as const) {
      const res = await send(baseUrl, method, path, { cookie: sam, ...(method === 'POST' ? { body: { name: 'x' } } : {}) })
      assert.equal(res.status, 403, `${method} ${path}`)
    }
    assert.equal(ctx.store.listProjects().length, 2)
    assert.equal(ctx.store.listResources().length, 2)
  })
})

test('making a project needs its own permission, and a project someone makes is theirs', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'POST', '/v1/projects', { cookie: sam, body: { name: 'gamma', empty: true } })).status, 403)
    await setAssignment(ctx.identity!, developer.id, developerOn([ids.a], { createProjects: true }))
    assert.equal((await send(baseUrl, 'POST', '/v1/projects', { cookie: sam, body: { name: 'gamma', empty: true } })).status, 201)
    const list = await send(baseUrl, 'GET', '/v1/projects', { cookie: sam })
    assert.deepEqual((list.body as { projects: Array<{ name: string }> }).projects.map((p) => p.name).sort(), ['alpha', 'gamma'])
    assert.equal((await getAssignment(ctx.identity!, developer.id)).projects.length, 2)
  })
})

test('a deleted project leaves every list, and its name reused belongs to nobody', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a, ids.b]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    const sam = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'DELETE', '/v1/projects/beta', { cookie: admin })).status, 200)
    assert.deepEqual((await getAssignment(ctx.identity!, developer.id)).projects, [ids.a])
    ctx.store.createProject({ name: 'beta', sleepAfterSeconds: 300 })
    assert.equal((await send(baseUrl, 'GET', '/v1/projects/beta', { cookie: sam })).status, 404)
  })
})

test('deleting over the unix socket prunes lists too', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a, ids.b]))
  await withSocketApp(ctx, async (baseUrl) => {
    assert.equal((await send(baseUrl, 'DELETE', '/v1/projects/beta')).status, 200)
    assert.deepEqual((await getAssignment(ctx.identity!, developer.id)).projects, [ids.a])
  })
})

test('someone with every project still has every project, and a member none', async () => {
  const { ctx } = await buildOrgBox()
  twoProjects(ctx)
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    assert.equal(((await send(baseUrl, 'GET', '/v1/projects', { cookie: sam })).body as { projects: unknown[] }).projects.length, 2)
    const dana = await signInAs(baseUrl, DANA)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: dana })).status, 403)
  })
})

test('the old switch still works: on is today\'s developer, off is a member, and on again does not undo a narrowing', async () => {
  const { ctx, developer, member } = await buildOrgBox()
  const ids = twoProjects(ctx)
  assert.deepEqual(await getAssignment(ctx.identity!, developer.id), DEVELOPER_DEFAULTS)
  assert.deepEqual(await getAssignment(ctx.identity!, member.id), MEMBER)
  await setCliAccess(ctx.identity!, member.id, true)
  assert.deepEqual(await getAssignment(ctx.identity!, member.id), DEVELOPER_DEFAULTS)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a], { secrets: false }))
  await setCliAccess(ctx.identity!, developer.id, true)
  assert.deepEqual(await getAssignment(ctx.identity!, developer.id), developerOn([ids.a], { secrets: false }))
  await setCliAccess(ctx.identity!, developer.id, false)
  assert.deepEqual(await getAssignment(ctx.identity!, developer.id), MEMBER)
})

test('an admin has no assignment to narrow', async () => {
  const { ctx, admin } = await buildOrgBox()
  await assert.rejects(setAssignment(ctx.identity!, admin.id, MEMBER))
})
