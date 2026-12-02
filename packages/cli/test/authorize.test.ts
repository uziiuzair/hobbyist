// The gate: who may call what on the network listener (ADR 0026, Phase C).
// This is the security-critical test file of the whole project. Refusals
// first.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { removePerson, setAdmin, setCliAccess } from '@hobby.sh/identity'
import { decide, type Caller } from '../src/daemon/studio/authorize.js'
import type { RouteClass } from '../src/daemon/route-table.js'
import { issueToken } from '../src/daemon/studio/tokens.js'
import { setOperatorPassword } from '../src/index.js'
import { ADA, buildContextWithAdmin, buildOrgBox, DANA, OPERATOR_PASSWORD, SAM, send, signInAs, withNetworkListener } from './identity-helpers.js'

// --- the decision, as a table -----------------------------------------------

const account = { id: 'a', name: 'A', email: 'a@acme.test', isAdmin: false }
const callers: Record<string, Caller> = {
  anonymous: { kind: 'anonymous' },
  boxOwner: { kind: 'box-owner' },
  admin: { kind: 'account', account: { ...account, isAdmin: true }, role: 'admin' },
  developer: { kind: 'account', account, role: 'developer' },
  member: { kind: 'account', account, role: 'member' },
  outsider: { kind: 'account', account, role: null },
}

const expected: Record<RouteClass, Record<string, 'allow' | 401 | 403 | 404>> = {
  open: { anonymous: 'allow', boxOwner: 'allow', admin: 'allow', developer: 'allow', member: 'allow', outsider: 'allow' },
  'socket-only': { anonymous: 404, boxOwner: 404, admin: 404, developer: 404, member: 404, outsider: 404 },
  admin: { anonymous: 401, boxOwner: 'allow', admin: 'allow', developer: 403, member: 403, outsider: 403 },
  developer: { anonymous: 401, boxOwner: 'allow', admin: 'allow', developer: 'allow', member: 403, outsider: 403 },
}

for (const [cls, row] of Object.entries(expected)) {
  for (const [who, outcome] of Object.entries(row)) {
    test(`decide: ${who} calling a ${cls} route is ${outcome}`, () => {
      assert.equal(decide(cls as RouteClass, callers[who] as Caller), outcome)
    })
  }
}

test('decide never allows the socket caller through the network gate', () => {
  for (const cls of ['open', 'socket-only', 'admin', 'developer'] as const) {
    assert.notEqual(decide(cls, { kind: 'socket' }), 'allow', cls)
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

test('an admin who is unmade is refused admin routes on the very next request', async () => {
  const { ctx, admin, developer } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { cookie })).status, 200)
    await setAdmin(ctx.identity!, developer.id, true)
    await setAdmin(ctx.identity!, admin.id, false)
    assert.equal((await send(baseUrl, 'GET', '/v1/version', { cookie })).status, 403)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 403)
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

test('socket-only routes are 404 to every kind of caller', async () => {
  const { ctx } = await buildOrgBox()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  const token = await issueToken(ctx.paths, 'laptop')
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    for (const path of ['/v1/identity/admins', '/v1/org', '/v1/identity/admins/password']) {
      for (const opts of [{}, { cookie: admin }, { headers: { authorization: `Bearer ${token}` } }]) {
        assert.equal((await send(baseUrl, 'POST', path, { ...opts, body: { name: 'X' } })).status, 404, path)
      }
    }
  })
})
