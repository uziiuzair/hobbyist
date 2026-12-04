// The gate: who may call what on the network listener (ADR 0026, Phase C).
// This is the security-critical test file of the whole project. Refusals
// first.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HobbyError } from '@hobby.sh/core'
import { DEVELOPER_DEFAULTS, MEMBER, removePerson, setAdmin, setCliAccess } from '@hobby.sh/identity'
import { decide, type Caller } from '../src/daemon/studio/authorize.js'
import type { RouteAccess } from '../src/daemon/route-table.js'
import { issueToken } from '../src/daemon/studio/tokens.js'
import { setOperatorPassword } from '../src/index.js'
import { ADA, buildContextWithAdmin, buildOrgBox, DANA, OPERATOR_PASSWORD, SAM, send, signInAs, withNetworkListener } from './identity-helpers.js'

// --- the decision, as a table -----------------------------------------------

const account = { id: 'a', name: 'A', email: 'a@acme.test', isAdmin: false }
const callers: Record<string, Caller> = {
  anonymous: { kind: 'anonymous' },
  boxOwner: { kind: 'box-owner' },
  admin: { kind: 'account', account: { ...account, isAdmin: true }, role: 'admin', access: { kind: 'everything' } },
  developer: { kind: 'account', account, role: 'developer', access: { kind: 'assigned', assignment: DEVELOPER_DEFAULTS } },
  member: { kind: 'account', account, role: 'member', access: { kind: 'assigned', assignment: MEMBER } },
  outsider: { kind: 'account', account, role: null, access: { kind: 'none' } },
}

// One route of each kind: open, socket-only, about oneself, an admin's, and a
// developer's.
const routes: Record<string, RouteAccess> = {
  open: { class: 'open' },
  'socket-only': { class: 'socket-only' },
  'signed-in': { class: 'signed-in' },
  'people.manage': { class: 'guarded', permission: 'people.manage' },
  'project.read': { class: 'guarded', permission: 'project.read', project: () => ({ id: 'p', missing: new HobbyError('project_not_found', 'x') }) },
}

const expected: Record<string, Record<string, 'allow' | 401 | 403 | 404>> = {
  open: { anonymous: 'allow', boxOwner: 'allow', admin: 'allow', developer: 'allow', member: 'allow', outsider: 'allow' },
  'socket-only': { anonymous: 401, boxOwner: 404, admin: 404, developer: 404, member: 404, outsider: 404 },
  'signed-in': { anonymous: 401, boxOwner: 'allow', admin: 'allow', developer: 'allow', member: 'allow', outsider: 'allow' },
  'people.manage': { anonymous: 401, boxOwner: 'allow', admin: 'allow', developer: 403, member: 403, outsider: 403 },
  'project.read': { anonymous: 401, boxOwner: 'allow', admin: 'allow', developer: 'allow', member: 403, outsider: 403 },
}

for (const [name, row] of Object.entries(expected)) {
  for (const [who, outcome] of Object.entries(row)) {
    test(`decide: ${who} calling a ${name} route is ${outcome}`, () => {
      assert.equal(decide(routes[name] as RouteAccess, callers[who] as Caller, 'p'), outcome)
    })
  }
}

test('decide never allows the socket caller through the network gate', () => {
  for (const access of Object.values(routes)) {
    assert.notEqual(decide(access, { kind: 'socket' }, 'p'), 'allow', access.class)
  }
})

// --- through the listener ---------------------------------------------------

const DEVELOPER_ROUTES: Array<[string, string]> = [
  ['GET', '/v1/projects'],
  ['GET', '/v1/projects/nope'],
  ['GET', '/v1/resources/nope'],
  ['GET', '/v1/resources/nope/connection'],
  ['POST', '/v1/resources/nope/query'],
]
const ADMIN_ROUTES: Array<[string, string]> = [
  ['GET', '/v1/version'],
  ['GET', '/v1/preflight'],
  ['POST', '/v1/import'],
  ['GET', '/v1/projects/nope/allowlist'],
  ['POST', '/v1/projects/nope/sleep-policy'],
  ['POST', '/v1/projects/nope/adopt'],
  ['POST', '/v1/projects/nope/eject?release=true'],
  ['GET', '/v1/people'],
  ['POST', '/v1/people'],
]

function body(method: string): { body?: unknown } {
  return method === 'POST' ? { body: {} } : {}
}

test('a member reaches nothing in the control plane: every route is 403', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, DANA)
    for (const [method, path] of [...DEVELOPER_ROUTES, ...ADMIN_ROUTES]) {
      const res = await send(baseUrl, method, path, { cookie, ...body(method) })
      assert.equal(res.status, 403, `${method} ${path}`)
    }
    assert.equal((await send(baseUrl, 'GET', '/v1/health', { cookie })).status, 200)
  })
})

test('a developer reaches developer routes and is refused every admin route', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 200)
    for (const [method, path] of DEVELOPER_ROUTES.slice(1)) {
      const res = await send(baseUrl, method, path, { cookie, ...body(method) })
      assert.notEqual(res.status, 401, `${method} ${path}`)
      assert.notEqual(res.status, 403, `${method} ${path}`)
    }
    for (const [method, path] of ADMIN_ROUTES) {
      const res = await send(baseUrl, method, path, { cookie, ...body(method) })
      assert.equal(res.status, 403, `${method} ${path}`)
    }
  })
})

test('an admin, the box password and a legacy token reach admin routes', async () => {
  const { ctx } = await buildOrgBox()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  const token = await issueToken(ctx.paths, 'laptop')
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { cookie: admin })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/people', { cookie: admin })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { headers: { authorization: `Bearer ${token}` } })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/people', { headers: { authorization: `Bearer ${token}` } })).status, 200)
  })
})

test('nobody signed in gets 401 on everything but health, and learns nothing about which routes exist', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    for (const [method, path] of [...DEVELOPER_ROUTES, ...ADMIN_ROUTES, ['GET', '/v1/no-such-route'] as [string, string]]) {
      assert.equal((await send(baseUrl, method, path, body(method))).status, 401, `${method} ${path}`)
    }
    assert.equal((await send(baseUrl, 'GET', '/v1/health')).status, 200)
  })
})

test('a path that matches no route is closed to a developer, not open', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const developer = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'GET', '/v1/no-such-route', { cookie: developer })).status, 403)
    assert.equal((await send(baseUrl, 'PUT', '/v1/projects', { cookie: developer, body: {} })).status, 403)
    const admin = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/no-such-route', { cookie: admin })).status, 404)
  })
})

test('switching CLI access off refuses the very next request, same cookie', async () => {
  const { ctx, developer } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 200)
    await setCliAccess(ctx.identity!, developer.id, false)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 403)
    await setCliAccess(ctx.identity!, developer.id, true)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 200)
  })
})

test('an admin who is unmade is signed out, and signing in again finds them a member', async () => {
  const { ctx, admin, developer } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { cookie })).status, 200)
    await setAdmin(ctx.identity!, developer.id, true)
    await setAdmin(ctx.identity!, admin.id, false)
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { cookie })).status, 401)
    const again = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { cookie: again })).status, 403)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: again })).status, 403)
  })
})

test('a removed person is signed out on their next request', async () => {
  const { ctx, developer } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, SAM)
    await removePerson(ctx.identity!, developer.id)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 401)
  })
})

test('odd spellings of a path get the same answer as the plain one', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const member = await signInAs(baseUrl, DANA)
    const developer = await signInAs(baseUrl, SAM)
    for (const path of ['/.//v1/projects', '/v1//projects', '/v1/./projects', '/x/../v1/projects', '/v1/projects/']) {
      assert.equal((await send(baseUrl, 'GET', path, { cookie: member })).status, 403, `member ${path}`)
      assert.equal((await send(baseUrl, 'GET', path, { cookie: developer })).status, 200, `developer ${path}`)
    }
    for (const path of ['/.//v1/version', '/v1//version', '/v1/version/', '/v1/people/../version']) {
      assert.equal((await send(baseUrl, 'GET', path, { cookie: developer })).status, 403, `developer ${path}`)
    }
    assert.equal((await send(baseUrl, 'GET', '/v1/Projects', { cookie: developer })).status, 403, 'a different case is a different, unknown path')
  })
})

test('eject is a developer\'s, and eject with release=true is refused to a developer', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const developer = await signInAs(baseUrl, SAM)
    assert.notEqual((await send(baseUrl, 'POST', '/v1/projects/nope/eject', { cookie: developer, body: {} })).status, 403)
    for (const query of ['?release=true', '?x=1&release=true', '?release=true&release=false']) {
      assert.equal((await send(baseUrl, 'POST', `/v1/projects/nope/eject${query}`, { cookie: developer, body: {} })).status, 403, query)
    }
  })
})

test('on a box with accounts and no org, an admin still reaches everything and nobody else exists', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { cookie: admin })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: admin })).status, 200)
  })
})

test('socket-only routes are 404 to everyone signed in, and to a stranger look like any other path', async () => {
  const { ctx } = await buildOrgBox()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  const token = await issueToken(ctx.paths, 'laptop')
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    const developer = await signInAs(baseUrl, SAM)
    const member = await signInAs(baseUrl, DANA)
    const operator = (await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })).setCookies[0]?.split(';')[0] ?? ''
    const unknown = await send(baseUrl, 'POST', '/v1/no-such-route', { cookie: admin, body: {} })
    for (const path of ['/v1/identity/admins', '/v1/org', '/v1/identity/admins/password', '/v1/identity/admins/role']) {
      for (const opts of [{ cookie: admin }, { cookie: operator }, { headers: { authorization: `Bearer ${token}` } }]) {
        const res = await send(baseUrl, 'POST', path, { ...opts, body: { name: 'X' } })
        assert.equal(res.status, 404, path)
        assert.deepEqual(
          { ...(res.body as { error: object }).error, message: '' },
          { ...(unknown.body as { error: object }).error, message: '' },
          'the same shape as a route that does not exist'
        )
      }
      assert.equal((await send(baseUrl, 'POST', path, { cookie: developer, body: {} })).status, 404, path)
      assert.equal((await send(baseUrl, 'POST', path, { cookie: member, body: {} })).status, 404, path)
      assert.equal((await send(baseUrl, 'POST', path, { body: {} })).status, 401, `${path}, not signed in`)
    }
  })
})

test('the box password session passes the gate as the box owner', async () => {
  const { ctx } = await buildOrgBox()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = (await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })).setCookies[0]?.split(';')[0] ?? ''
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { cookie: operator })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/people', { cookie: operator })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: operator })).status, 200)
  })
})

// --- from the review of the gate --------------------------------------------

test('an admin makes and unmakes an admin in Studio; the box password and a token cannot', async () => {
  const { ctx, admin, member, developer } = await buildOrgBox()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  const token = await issueToken(ctx.paths, 'laptop')
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = (await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })).setCookies[0]?.split(';')[0] ?? ''
    // A leaked token or box password must not be able to mint an admin that
    // outlives it, nor to remove one.
    for (const opts of [{ cookie: operator }, { headers: { authorization: `Bearer ${token}` } }]) {
      const res = await send(baseUrl, 'POST', `/v1/people/${member.id}/admin`, { ...opts, body: { admin: true } })
      assert.equal(res.status, 403)
      assert.equal((await send(baseUrl, 'POST', `/v1/people/${admin.id}/admin`, { ...opts, body: { admin: false } })).status, 403)
      assert.equal((await send(baseUrl, 'DELETE', `/v1/people/${admin.id}`, opts)).status, 403)
    }
    const sam = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/admin`, { cookie: sam, body: { admin: true } })).status, 403)

    const cookie = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${admin.id}/admin`, { cookie, body: { admin: false } })).status, 409, 'the last admin')
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/admin`, { cookie, body: { admin: true } })).status, 200)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/admin`, { cookie, body: { admin: 'yes' } })).status, 400)
    const dana = await signInAs(baseUrl, DANA)
    assert.equal((await send(baseUrl, 'GET', '/v1/people', { cookie: dana })).status, 200, 'the new admin, signed in again')
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/admin`, { cookie, body: { admin: false } })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/people', { cookie: dana })).status, 401, 'signed out by the change')
    void developer
  })
})

test('the takeover does not work: unmake, then reset by link, is refused', async () => {
  const { ctx, member } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/admin`, { cookie, body: { admin: true } })).status, 200)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/reset-password`, { cookie, body: {} })).status, 409, 'an admin')
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/admin`, { cookie, body: { admin: false } })).status, 200)
    const reset = await send(baseUrl, 'POST', `/v1/people/${member.id}/reset-password`, { cookie, body: {} })
    assert.equal(reset.status, 409, 'just unmade')
    assert.equal(JSON.stringify(reset.body).includes('set-password'), false)
    assert.equal((await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: DANA.email, password: DANA.password } })).status, 200, 'their own password still works')
  })
})

test('an admin removes another admin, never the last one', async () => {
  const { ctx, admin, member } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    await send(baseUrl, 'POST', `/v1/people/${member.id}/admin`, { cookie, body: { admin: true } })
    assert.equal((await send(baseUrl, 'DELETE', `/v1/people/${member.id}`, { cookie })).status, 200)
    assert.equal((await send(baseUrl, 'DELETE', `/v1/people/${admin.id}`, { cookie })).status, 409)
  })
})

test('a developer cannot pin a project awake by creating it that way', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const developer = await signInAs(baseUrl, SAM)
    const admin = await signInAs(baseUrl, ADA)
    for (const sleepAfterSeconds of [null, 999999]) {
      const res = await send(baseUrl, 'POST', '/v1/projects', { cookie: developer, body: { name: 'pinned', sleepAfterSeconds } })
      assert.equal(res.status, 403, String(sleepAfterSeconds))
    }
    assert.equal(ctx.store.listProjects().length, 0)
    assert.equal((await send(baseUrl, 'POST', '/v1/projects', { cookie: developer, body: { name: 'plain' } })).status, 201)
    assert.equal((await send(baseUrl, 'POST', '/v1/projects', { cookie: admin, body: { name: 'pinned', sleepAfterSeconds: null } })).status, 201)
  })
})

test('a developer cannot have the daemon build from a server folder, for an app or a worker', async () => {
  const { ctx } = await buildOrgBox()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300 })
  await withNetworkListener(ctx, async (baseUrl) => {
    const developer = await signInAs(baseUrl, SAM)
    const operator = (await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })).setCookies[0]?.split(';')[0] ?? ''
    for (const kind of ['app', 'worker']) {
      const res = await send(baseUrl, 'POST', '/v1/projects/shop/resources', {
        cookie: developer,
        body: { kind, name: `${kind}one`, source: { path: ctx.paths.home, context: ctx.paths.home, dockerfile: 'Dockerfile' } },
      })
      assert.equal(res.status, 403, kind)
    }
    assert.equal(ctx.store.listResources().length, 0)
    const asOwner = await send(baseUrl, 'POST', '/v1/projects/shop/resources', {
      cookie: operator,
      body: { kind: 'app', name: 'web', source: { path: ctx.paths.home } },
    })
    assert.notEqual(asOwner.status, 403)
    assert.notEqual(asOwner.status, 401)
  })
})
