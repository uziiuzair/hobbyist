// A person's access limited to some projects (design 5.3, 5.4). What is not
// in their list does not exist for them: lists leave it out, and asking for
// it answers exactly as asking for nothing does.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getAssignment, setAssignment, setCliAccess, DEVELOPER_DEFAULTS, MEMBER, type Assignment } from '@hobby.sh/identity'
import { ROUTES } from '../src/daemon/routes.js'
import { samplePath } from '../src/daemon/route-table.js'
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

// --- from the review of the gate --------------------------------------------

// Walks the route table, so a new route with the wrong project check, or
// none, fails here without anyone remembering to add it to a list.
test('every route about a project answers the same for one that is not theirs as for one that does not exist', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    let walked = 0
    for (const route of ROUTES) {
      const access = route.access
      if (access.class !== 'guarded' || access.project === undefined) continue
      // Snapshots are named by an id of their own and are covered below.
      if (route.pattern.startsWith('v1/snapshots/')) continue
      const path = (name: string, id: string): string =>
        '/' +
        samplePath(route.pattern)
          .map((part, index) => (route.pattern.split('/')[index] === ':name' ? name : route.pattern.split('/')[index] === ':id' ? id : part))
          .join('/')
      const body = route.method === 'GET' || route.method === 'DELETE' ? {} : { body: { name: 'x', sql: 'select 1', against: 'alpha' } }
      const hidden = await send(baseUrl, route.method, path('beta', ids.resB), { cookie: sam, ...body })
      const absent = await send(baseUrl, route.method, path('nosuch', 'nosuch'), { cookie: sam, ...body })
      const strip = (res: typeof hidden): string => JSON.stringify(res.body).replace(/beta|nosuch/g, 'NAME').replace(new RegExp(ids.resB, 'g'), 'NAME')
      assert.equal(hidden.status, absent.status, `${route.method} ${route.pattern}: status`)
      assert.ok(hidden.status === 404 || hidden.status === 403, `${route.method} ${route.pattern}: ${hidden.status}`)
      assert.equal(strip(hidden), strip(absent), `${route.method} ${route.pattern}: body`)
      walked += 1
    }
    assert.ok(walked >= 25, `walked ${walked} routes`)
    assert.equal(ctx.store.listProjects().length, 2)
    assert.equal(ctx.store.listResources().length, 2)
  })
})

test('resetting a branch is refused when the project it was branched from is not theirs', async () => {
  const { ctx, developer } = await buildOrgBox()
  const prod = ctx.store.createProject({ name: 'prod', sleepAfterSeconds: 300 })
  const sandbox = ctx.store.createProject({ name: 'sandbox', sleepAfterSeconds: 300, parentId: prod.id } as never)
  await setAssignment(ctx.identity!, developer.id, developerOn([sandbox.id], { secrets: false, runsCode: false }))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects/prod', { cookie: sam })).status, 404)
    const reset = await send(baseUrl, 'POST', '/v1/projects/sandbox/reset', { cookie: sam, body: {} })
    assert.equal(reset.status, 403)
    assert.equal(JSON.stringify(reset.body).includes('prod'), false, 'the refusal does not name the project')
    const admin = await signInAs(baseUrl, ADA)
    assert.notEqual((await send(baseUrl, 'POST', '/v1/projects/sandbox/reset', { cookie: admin, body: {} })).status, 403)
  })
})

// A snapshot is filed under its project's name and outlives the project.
function plantSnapshot(ctx: DaemonContext, projectName: string, id: string, projectId?: string): void {
  const dir = join(ctx.paths.home, 'snapshots', projectName, id)
  mkdirSync(dir, { recursive: true })
  const manifest = {
    version: 1,
    snapshotId: id,
    createdAt: '2026-12-01T00:00:00.000Z',
    clone: 'copy',
    project: { ...(projectId === undefined ? {} : { id: projectId }), name: projectName, sleepAfterSeconds: null },
    resources: [],
    verification: { ok: true, detail: null },
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
}

test('a deleted project\'s snapshots do not pass to whoever next takes its name', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  const old = '20261201t000000z-old1'
  const legacy = '20261201t000000z-old2'
  plantSnapshot(ctx, 'ghost', old, 'an-id-that-is-gone')
  plantSnapshot(ctx, 'ghost', legacy)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a], { createProjects: true }))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'POST', '/v1/projects', { cookie: sam, body: { name: 'ghost', empty: true } })).status, 201)
    const list = await send(baseUrl, 'GET', '/v1/projects/ghost/snapshots', { cookie: sam })
    assert.equal(list.status, 200)
    assert.deepEqual((list.body as { snapshots: unknown[] }).snapshots, [], 'the new ghost has no snapshots of its own')
    for (const id of [old, legacy]) {
      assert.equal((await send(baseUrl, 'DELETE', `/v1/snapshots/${id}`, { cookie: sam })).status, 404, id)
      assert.equal((await send(baseUrl, 'POST', `/v1/snapshots/${id}/restore`, { cookie: sam, body: { as: 'stolen' } })).status, 404, id)
    }
    assert.equal(ctx.store.getProjectByName('stolen'), null)
    // Someone with every project still sees and manages them, as before.
    const admin = await signInAs(baseUrl, ADA)
    assert.equal(((await send(baseUrl, 'GET', '/v1/projects/ghost/snapshots', { cookie: admin })).body as { snapshots: unknown[] }).snapshots.length, 2)
  })
})

test('a snapshot of a project that is theirs is theirs, matched by the project\'s id', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  const mine = '20261201t000000z-mine'
  const theirs = '20261201t000000z-thrs'
  plantSnapshot(ctx, 'alpha', mine, ids.a)
  plantSnapshot(ctx, 'beta', theirs, ids.b)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    assert.equal(((await send(baseUrl, 'GET', '/v1/projects/alpha/snapshots', { cookie: sam })).body as { snapshots: unknown[] }).snapshots.length, 1)
    assert.equal((await send(baseUrl, 'DELETE', `/v1/snapshots/${theirs}`, { cookie: sam })).status, 404)
    assert.equal((await send(baseUrl, 'DELETE', `/v1/snapshots/${mine}`, { cookie: sam })).status, 200)
  })
})

test('an app cannot be bound to a database in another project', async () => {
  const { ctx, developer } = await buildOrgBox()
  const ids = twoProjects(ctx)
  await setAssignment(ctx.identity!, developer.id, developerOn([ids.a]))
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    for (const kind of ['app', 'worker']) {
      const res = await send(baseUrl, 'POST', '/v1/projects/alpha/resources', {
        cookie: sam,
        body: { kind, name: `${kind}one`, image: 'nginx:alpine', databaseResourceId: ids.resB },
      })
      assert.equal(res.status, 404, kind)
    }
    assert.equal(ctx.store.listResources().length, 2, 'nothing was created')
    const admin = await signInAs(baseUrl, ADA)
    const asAdmin = await send(baseUrl, 'POST', '/v1/projects/alpha/resources', {
      cookie: admin,
      body: { kind: 'app', name: 'web', image: 'nginx:alpine', databaseResourceId: ids.resB },
    })
    assert.equal(asAdmin.status, 404, 'for an admin too: a binding is to a database in the same project')
  })
})

test('the address allowlist is not in a project body for someone who may not read it by its own route', async () => {
  const { ctx } = await buildOrgBox()
  const ids = twoProjects(ctx)
  ctx.store.setProjectAllowlist(ids.a as never, ['203.0.113.7'])
  await withNetworkListener(ctx, async (baseUrl) => {
    const sam = await signInAs(baseUrl, SAM)
    const admin = await signInAs(baseUrl, ADA)
    const asSam = await send(baseUrl, 'GET', '/v1/projects/alpha', { cookie: sam })
    assert.equal(JSON.stringify(asSam.body).includes('203.0.113.7'), false)
    assert.equal(JSON.stringify((await send(baseUrl, 'GET', '/v1/projects', { cookie: sam })).body).includes('203.0.113.7'), false)
    assert.equal(JSON.stringify((await send(baseUrl, 'GET', '/v1/projects/alpha', { cookie: admin })).body).includes('203.0.113.7'), true)
  })
})

test('the old switch is refused on an admin, and someone unmade as an admin is a member, whatever was stored before', async () => {
  const { ctx, admin, developer } = await buildOrgBox()
  const { setAdmin } = await import('@hobby.sh/identity')
  await assert.rejects(setCliAccess(ctx.identity!, admin.id, true))
  await setAdmin(ctx.identity!, developer.id, true)
  await setAdmin(ctx.identity!, developer.id, false)
  assert.deepEqual(await getAssignment(ctx.identity!, developer.id), MEMBER)
})
