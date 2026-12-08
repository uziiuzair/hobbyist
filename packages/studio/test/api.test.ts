// Pure, no network: every call below is asserted against a fake global
// fetch, verifying api.ts sends the exact method and path the daemon
// documents (packages/cli/src/daemon/routes.ts) and that a non-ok response
// in the documented { error: { code, message, hint } } envelope surfaces
// as an ApiError with that code, message and hint intact.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as api from '../src/api.js'

interface RecordedCall {
  url: string
  method: string
  body: unknown
}

function installFakeFetch(handler: (call: RecordedCall) => Response): RecordedCall[] {
  const calls: RecordedCall[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = init?.method ?? 'GET'
    const body = init?.body !== undefined ? JSON.parse(String(init.body)) : undefined
    const call = { url, method, body }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  return calls
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

test('login posts to /studio/login with the password alone', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, {}))
  await api.login('correct horse battery staple')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, '/studio/login')
  assert.equal(calls[0]?.method, 'POST')
  // Password only (issue #123): the daemon's login handler
  // (packages/cli/src/daemon/studio/routes.ts, loginHandler) reads `password`
  // and nothing else, because Studio has one operator credential and no
  // user table. A username used to travel here and was never read.
  assert.deepEqual(calls[0]?.body, { password: 'correct horse battery staple' })
})

// Issue #124: a 401 from an authenticated route reaches the registered
// handler so the auth provider can return to the login page. The login route
// is excluded, because a wrong password is a 401 that belongs to the form.
test('a 401 on an authenticated route calls the onUnauthorized handler, and the login route does not', async () => {
  installFakeFetch(() =>
    jsonResponse(401, { error: { code: 'unauthorized', message: 'authentication required' } }),
  )
  let fired = 0
  const off = api.onUnauthorized(() => {
    fired += 1
  })
  try {
    await assert.rejects(() => api.listProjects(), (err: unknown) => err instanceof api.ApiError && err.code === 'unauthorized')
    assert.equal(fired, 1)

    await assert.rejects(() => api.login('wrong password here'), (err: unknown) => err instanceof api.ApiError && err.status === 401)
    assert.equal(fired, 1, 'a failed login is not a lost session')
  } finally {
    off()
  }

  // Unsubscribed: a later 401 is the caller's own error again.
  await assert.rejects(() => api.listProjects())
  assert.equal(fired, 1)
})

test('a non-401 failure never calls the onUnauthorized handler', async () => {
  installFakeFetch(() => jsonResponse(400, { error: { code: 'usage', message: 'bad', hint: 'SQLSTATE 42601' } }))
  let fired = 0
  const off = api.onUnauthorized(() => {
    fired += 1
  })
  try {
    await assert.rejects(() => api.runQuery('res-1', 'selec 1'), (err: unknown) => err instanceof api.ApiError && err.hint === 'SQLSTATE 42601')
  } finally {
    off()
  }
  assert.equal(fired, 0)
})

test('logout posts to /studio/logout', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, {}))
  await api.logout()
  assert.equal(calls[0]?.url, '/studio/logout')
  assert.equal(calls[0]?.method, 'POST')
})

test('session gets /studio/session and returns the authenticated flag', async () => {
  installFakeFetch(() => jsonResponse(200, { authenticated: true }))
  const result = await api.session()
  assert.equal(result.authenticated, true)
})

test('listProjects gets /v1/projects', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { projects: [] }))
  await api.listProjects()
  assert.equal(calls[0]?.url, '/v1/projects')
  assert.equal(calls[0]?.method, 'GET')
})

test('createProject posts to /v1/projects with the name', async () => {
  const calls = installFakeFetch(() => jsonResponse(201, { project: { id: '1', name: 'blog' } }))
  await api.createProject('blog')
  assert.equal(calls[0]?.url, '/v1/projects')
  assert.equal(calls[0]?.method, 'POST')
  assert.deepEqual(calls[0]?.body, { name: 'blog' })
})

test('getProject gets /v1/projects/:name, encoded', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { project: {}, resources: [] }))
  await api.getProject('my project')
  assert.equal(calls[0]?.url, '/v1/projects/my%20project')
})

test('deleteProject deletes /v1/projects/:name, with ?force=true when asked', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { deleted: true }))
  await api.deleteProject('blog', { force: true })
  assert.equal(calls[0]?.url, '/v1/projects/blog?force=true')
  assert.equal(calls[0]?.method, 'DELETE')
})

test('createResource posts kind postgres to /v1/projects/:name/resources', async () => {
  const calls = installFakeFetch(() => jsonResponse(201, { resource: {} }))
  await api.createResource('blog', 'primary')
  assert.equal(calls[0]?.url, '/v1/projects/blog/resources')
  assert.deepEqual(calls[0]?.body, { kind: 'postgres', name: 'primary' })
})

test('wakeResource posts to /v1/resources/:id/start', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { resource: {} }))
  await api.wakeResource('res-1')
  assert.equal(calls[0]?.url, '/v1/resources/res-1/start')
  assert.equal(calls[0]?.method, 'POST')
})

test('sleepResource posts to /v1/resources/:id/stop', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { resource: {} }))
  await api.sleepResource('res-1')
  assert.equal(calls[0]?.url, '/v1/resources/res-1/stop')
  assert.equal(calls[0]?.method, 'POST')
})

test('connectionString gets /v1/resources/:id/connection', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { connectionString: 'postgres://...' }))
  await api.connectionString('res-1')
  assert.equal(calls[0]?.url, '/v1/resources/res-1/connection')
})

test('logs gets /v1/resources/:id/logs with the tail param', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { logs: '' }))
  await api.logs('res-1', 50)
  assert.equal(calls[0]?.url, '/v1/resources/res-1/logs?tail=50')
})

test('runQuery posts sql and params to /v1/resources/:id/query', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { columns: [], rows: [], rowCount: 0, command: 'SELECT' }))
  await api.runQuery('res-1', 'select 1', [1, 2])
  assert.equal(calls[0]?.url, '/v1/resources/res-1/query')
  assert.equal(calls[0]?.method, 'POST')
  assert.deepEqual(calls[0]?.body, { sql: 'select 1', params: [1, 2] })
})

test('a non-ok response in the documented envelope surfaces as an ApiError with code, message and hint', async () => {
  installFakeFetch(() =>
    jsonResponse(404, { error: { code: 'resource_not_found', message: 'no resource with id x', hint: 'check the id' } })
  )
  await assert.rejects(
    () => api.getResource('x'),
    (err: unknown) => {
      assert.ok(err instanceof api.ApiError)
      assert.equal(err.code, 'resource_not_found')
      assert.equal(err.message, 'no resource with id x')
      assert.equal(err.hint, 'check the id')
      assert.equal(err.status, 404)
      return true
    }
  )
})

test('a non-ok response with no recognizable envelope becomes code unreachable', async () => {
  installFakeFetch(() => new Response('<html>bad gateway</html>', { status: 502 }))
  await assert.rejects(
    () => api.listProjects(),
    (err: unknown) => {
      assert.ok(err instanceof api.ApiError)
      assert.equal(err.code, 'unreachable')
      return true
    }
  )
})

test('a network failure (fetch throws) becomes code unreachable', async () => {
  globalThis.fetch = (async () => {
    throw new TypeError('failed to fetch')
  }) as typeof fetch
  await assert.rejects(
    () => api.listProjects(),
    (err: unknown) => {
      assert.ok(err instanceof api.ApiError)
      assert.equal(err.code, 'unreachable')
      return true
    }
  )
})

// --- accounts (ADR 0026) ----------------------------------------------------

test('signIn posts the email and password to /identity/sign-in/email', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { ok: true }))
  await api.signIn('ada@acme.test', 'a long enough password')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, '/identity/sign-in/email')
  assert.equal(calls[0]?.method, 'POST')
  assert.deepEqual(calls[0]?.body, { email: 'ada@acme.test', password: 'a long enough password' })
})

test('a wrong account password belongs to the form, and does not end the session view', async () => {
  let dropped = 0
  const off = api.onUnauthorized(() => {
    dropped += 1
  })
  installFakeFetch(() => jsonResponse(401, { error: { code: 'unauthorized', message: 'invalid credentials' } }))
  await assert.rejects(api.signIn('ada@acme.test', 'wrong wrong wrong'), (err: unknown) => err instanceof api.ApiError && err.message === 'invalid credentials')
  off()
  assert.equal(dropped, 0)
})

test('session passes through who is signed in, when the daemon says', async () => {
  installFakeFetch(() => jsonResponse(200, { authenticated: true, who: { kind: 'account', name: 'Ada Admin', email: 'ada@acme.test', isAdmin: true, role: 'admin' }, org: { name: 'Acme' } }))
  const result = await api.session()
  assert.deepEqual(result.who, { kind: 'account', name: 'Ada Admin', email: 'ada@acme.test', isAdmin: true, role: 'admin' })
})

test('describeWho says who is signed in, in words', () => {
  assert.equal(api.describeWho(undefined), null)
  assert.equal(api.describeWho({ kind: 'box-owner' }), 'Signed in with the box password')
  assert.equal(api.describeWho({ kind: 'account', name: 'Ada Admin', email: 'ada@acme.test', isAdmin: true, role: 'admin' }), 'Ada Admin')
  assert.equal(api.describeWho({ kind: 'account', name: '', email: 'ada@acme.test', isAdmin: true, role: 'admin' }), 'ada@acme.test')
})

// --- people (ADR 0026, Phase C) ---------------------------------------------

test('the people calls use the routes the daemon documents', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { people: [], link: { url: 'x', expiresAt: 'y' }, ok: true }))
  await api.listPeople()
  await api.addPerson('Dana Reyes', 'dana@acme.test')
  await api.setPersonAdmin('p 1', true)
  await api.setPersonCliAccess('p 1', false)
  await api.resetPersonPassword('p 1')
  await api.removePerson('p 1')
  await api.setPasswordFromLink('tok', 'a long enough password')
  assert.deepEqual(
    calls.map((c) => [c.method, c.url, c.body]),
    [
      ['GET', '/v1/people', undefined],
      ['POST', '/v1/people', { name: 'Dana Reyes', email: 'dana@acme.test' }],
      ['POST', '/v1/people/p%201/admin', { admin: true }],
      ['POST', '/v1/people/p%201/cli-access', { enabled: false }],
      ['POST', '/v1/people/p%201/reset-password', {}],
      ['DELETE', '/v1/people/p%201', undefined],
      ['POST', '/identity/set-password', { token: 'tok', password: 'a long enough password' }],
    ]
  )
})

test('a refused set-password link belongs to that page, and does not end a session view', async () => {
  let dropped = 0
  const off = api.onUnauthorized(() => {
    dropped += 1
  })
  installFakeFetch(() => jsonResponse(401, { error: { code: 'unauthorized', message: 'this link is not valid' } }))
  await assert.rejects(api.setPasswordFromLink('tok', 'a long enough password'))
  off()
  assert.equal(dropped, 0)
})

test('landingFor sends each kind of person to the right place', () => {
  assert.equal(api.landingFor(undefined), 'studio', 'a box with no accounts is Studio, as always')
  assert.equal(api.landingFor({ kind: 'box-owner' }), 'studio')
  assert.equal(api.landingFor({ kind: 'account', name: 'A', email: 'a@x', isAdmin: true, role: 'admin' }), 'studio')
  assert.equal(api.landingFor({ kind: 'account', name: 'S', email: 's@x', isAdmin: false, role: 'developer' }), 'studio')
  assert.equal(api.landingFor({ kind: 'account', name: 'D', email: 'd@x', isAdmin: false, role: 'member' }), 'member')
  assert.equal(api.landingFor({ kind: 'account', name: 'N', email: 'n@x', isAdmin: false, role: null }), 'member')
})

test('mayManagePeople is true for the box owner and admins on a box with accounts, and nobody else', () => {
  assert.equal(api.mayManagePeople(undefined), false, 'a box with no accounts has no People screen')
  assert.equal(api.mayManagePeople({ kind: 'box-owner' }), true)
  assert.equal(api.mayManagePeople({ kind: 'account', name: 'A', email: 'a@x', isAdmin: true, role: 'admin' }), true)
  assert.equal(api.mayManagePeople({ kind: 'account', name: 'S', email: 's@x', isAdmin: false, role: 'developer' }), false)
})

test('the access calls use the routes the daemon documents', async () => {
  const calls = installFakeFetch(() => jsonResponse(200, { changes: [], permissions: [] }))
  const assignment = api.defaultsFor('viewer')
  await api.getPersonAccess('p 1')
  await api.setPersonAccess('p 1', assignment)
  await api.previewAccess(assignment)
  await api.myAccess()
  await api.listAccessChanges()
  assert.deepEqual(
    calls.map((c) => [c.method, c.url, c.body]),
    [
      ['GET', '/v1/people/p%201/access', undefined],
      ['POST', '/v1/people/p%201/access', assignment],
      ['POST', '/v1/people/access/preview', assignment],
      ['GET', '/v1/access', undefined],
      ['GET', '/v1/people/changes', undefined],
    ]
  )
})

test('defaultsFor starts a developer as today\'s developer, a viewer reading everything, and a member with nothing', () => {
  assert.deepEqual(api.defaultsFor('developer'), { role: 'developer', projects: 'all', secrets: true, runsCode: true, createProjects: true })
  assert.deepEqual(api.defaultsFor('viewer'), { role: 'viewer', projects: 'all', secrets: false, runsCode: false, createProjects: false })
  assert.deepEqual(api.defaultsFor('member'), { role: 'member', projects: [], secrets: false, runsCode: false, createProjects: false })
})

test('isTrustedWithTheBox is true for an admin and for a developer with either switch on, and for nobody else', () => {
  const dev = api.defaultsFor('developer')
  assert.equal(api.isTrustedWithTheBox({ role: 'admin', assignment: null }), true)
  assert.equal(api.isTrustedWithTheBox({ role: 'developer', assignment: dev }), true)
  assert.equal(api.isTrustedWithTheBox({ role: 'developer', assignment: { ...dev, secrets: false } }), true)
  assert.equal(api.isTrustedWithTheBox({ role: 'developer', assignment: { ...dev, secrets: false, runsCode: false } }), false)
  assert.equal(api.isTrustedWithTheBox({ role: 'viewer', assignment: api.defaultsFor('viewer') }), false)
  assert.equal(api.isTrustedWithTheBox({ role: 'member', assignment: api.defaultsFor('member') }), false)
})

test('a viewer lands in Studio', () => {
  assert.equal(api.landingFor({ kind: 'account', name: 'V', email: 'v@x', isAdmin: false, role: 'viewer' }), 'studio')
})

test('describeChange says a row of the record as a sentence', () => {
  const row = { at: '', by: '', byName: 'Ada', about: '', aboutName: 'Sam', before: '', after: '' }
  assert.equal(api.describeChange({ ...row, what: 'added' }), 'Ada added Sam')
  assert.equal(api.describeChange({ ...row, what: 'removed' }), 'Ada removed Sam')
  assert.equal(api.describeChange({ ...row, what: 'password-reset' }), "Ada reset Sam's password")
  assert.equal(api.describeChange({ ...row, what: 'admin', after: 'Everything' }), 'Ada made Sam an admin')
  assert.equal(api.describeChange({ ...row, what: 'admin', after: 'No Studio access' }), 'Ada unmade Sam as an admin')
  assert.equal(api.describeChange({ ...row, what: 'access' }), "Ada changed Sam's access")
})

// Found by using it: on a box with no hostname configured the daemon builds
// links on http://127.0.0.1, which is no use to a person on another machine.
// The admin's own browser is, by definition, on an address that reaches the
// box, so the page shows the link on that.
test('linkOnThisOrigin moves a one-time link onto the address the admin is using', () => {
  assert.equal(
    api.linkOnThisOrigin('http://127.0.0.1:7432/#/set-password/tok_en-1', 'https://hobby.acme.test'),
    'https://hobby.acme.test/#/set-password/tok_en-1'
  )
  assert.equal(
    api.linkOnThisOrigin('https://hobby.acme.test/#/set-password/tok', 'https://hobby.acme.test'),
    'https://hobby.acme.test/#/set-password/tok'
  )
})

test('linkOnThisOrigin leaves alone anything that is not a set-password link', () => {
  assert.equal(api.linkOnThisOrigin('not a url', 'https://hobby.acme.test'), 'not a url')
  assert.equal(api.linkOnThisOrigin('https://evil.test/#/elsewhere/tok', 'https://hobby.acme.test'), 'https://evil.test/#/elsewhere/tok')
})

test('mayManageAdmins is true only for an admin signed in with their own account', () => {
  assert.equal(api.mayManageAdmins(undefined), false)
  assert.equal(api.mayManageAdmins({ kind: 'box-owner' }), false, 'the box password cannot mint an admin over the network')
  assert.equal(api.mayManageAdmins({ kind: 'account', name: 'A', email: 'a@x', isAdmin: true, role: 'admin' }), true)
  assert.equal(api.mayManageAdmins({ kind: 'account', name: 'S', email: 's@x', isAdmin: false, role: 'developer' }), false)
})
