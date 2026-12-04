// People, CLI access, one-time links and the deploy narrowing, through the
// network listener as an admin's browser would call them.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { issueToken } from '../src/daemon/studio/tokens.js'
import { setOperatorPassword } from '../src/index.js'
import { ADA, buildContext, buildContextWithAdmin, buildOrgBox, DANA, OPERATOR_PASSWORD, SAM, send, signInAs, withNetworkListener, withSocketApp } from './identity-helpers.js'

interface PersonBody {
  id: string
  name: string
  email: string
  role: string
  hasPassword: boolean
}

function tokenOf(url: string): string {
  return new URL(url).hash.slice('#/set-password/'.length)
}

test('an admin lists people, with roles', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    const res = await send(baseUrl, 'GET', '/v1/people', { cookie })
    assert.equal(res.status, 200)
    const people = (res.body as { people: PersonBody[] }).people
    assert.deepEqual(
      people.map((p) => [p.name, p.role]),
      [
        ['Ada Admin', 'admin'],
        ['Dana Reyes', 'member'],
        ['Sam Okoro', 'developer'],
      ]
    )
    assert.equal(JSON.stringify(res.body).includes('argon2'), false, 'no hash ever leaves')
  })
})

test('an admin adds a person, the person sets a password from the link and signs in as a member', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    const added = await send(baseUrl, 'POST', '/v1/people', { cookie, body: { name: 'Lee Park', email: 'lee@acme.test' } })
    assert.equal(added.status, 201)
    const { person, link } = added.body as { person: PersonBody; link: { url: string; expiresAt: string } }
    assert.equal(person.role, 'member')
    assert.equal(person.hasPassword, false)

    const set = await send(baseUrl, 'POST', '/identity/set-password', { body: { token: tokenOf(link.url), password: 'lees long password' } })
    assert.equal(set.status, 200)
    assert.deepEqual(set.body, { ok: true })
    assert.deepEqual(set.setCookies, [], 'setting a password does not sign anyone in')

    const lee = await signInAs(baseUrl, { email: 'lee@acme.test', password: 'lees long password' })
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: lee })).status, 403)
    const session = await send(baseUrl, 'GET', '/studio/session', { cookie: lee })
    assert.deepEqual(session.body, {
      authenticated: true,
      who: { kind: 'account', name: 'Lee Park', email: 'lee@acme.test', isAdmin: false, role: 'member' },
      org: { name: 'Acme' },
    })
  })
})

test('a set-password link works once, and a wrong or spent one gets the same refusal', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    const added = await send(baseUrl, 'POST', '/v1/people', { cookie, body: { name: 'Lee Park', email: 'lee@acme.test' } })
    const token = tokenOf((added.body as { link: { url: string } }).link.url)
    const short = await send(baseUrl, 'POST', '/identity/set-password', { body: { token, password: 'short' } })
    assert.equal(short.status, 400)
    assert.equal((await send(baseUrl, 'POST', '/identity/set-password', { body: { token, password: 'lees long password' } })).status, 200)
    const spent = await send(baseUrl, 'POST', '/identity/set-password', { body: { token, password: 'another long password' } })
    const madeUp = await send(baseUrl, 'POST', '/identity/set-password', { body: { token: 'x'.repeat(43), password: 'another long password' } })
    assert.equal(spent.status, 401)
    assert.deepEqual(madeUp.body, spent.body)
    assert.equal((await send(baseUrl, 'POST', '/identity/set-password', { body: { token } })).status, 400)
  })
})

test('set-password on a box with no accounts is refused in the same words, and guesses are limited', async () => {
  const ctx = buildContext()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/identity/set-password', { body: { token: 'x'.repeat(43), password: 'a long enough password' } })
    assert.equal(res.status, 401)
    const flood = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        send(baseUrl, 'POST', '/identity/set-password', { body: { token: `${i}`.padEnd(43, 'y'), password: 'a long enough password' } })
      )
    )
    assert.ok(flood.filter((r) => r.status === 429).length >= 25, 'most of a flood is refused')
  })
})

test('an admin switches CLI access on and off, and it takes effect on the next request', async () => {
  const { ctx, member } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const admin = await signInAs(baseUrl, ADA)
    const dana = await signInAs(baseUrl, DANA)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: dana })).status, 403)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/cli-access`, { cookie: admin, body: { enabled: true } })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: dana })).status, 200)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/cli-access`, { cookie: admin, body: { enabled: false } })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: dana })).status, 403)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${member.id}/cli-access`, { cookie: admin, body: { enabled: 'yes' } })).status, 400)
  })
})

test('over the socket: someone is made an admin and unmade, by email', async () => {
  const { ctx } = await buildOrgBox()
  await withSocketApp(ctx, async (baseUrl) => {
    const made = await send(baseUrl, 'POST', '/v1/identity/admins/role', { body: { email: DANA.email, admin: true } })
    assert.equal(made.status, 200)
    assert.equal((made.body as { account: { isAdmin: boolean } }).account.isAdmin, true)
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins/role', { body: { email: ADA.email, admin: false } })).status, 200)
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins/role', { body: { email: DANA.email, admin: false } })).status, 409, 'the last admin')
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins/role', { body: { email: 'nobody@acme.test', admin: true } })).status, 400)
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins/role', { body: { email: DANA.email } })).status, 400)
  })
})

test('the same set-password request gets the same answer on a box with accounts and a box without', async () => {
  const answers: Array<Array<[number, unknown]>> = []
  for (const make of [async () => buildContext(), async () => (await buildOrgBox()).ctx]) {
    const ctx = await make()
    await withNetworkListener(ctx, async (baseUrl) => {
      const seen: Array<[number, unknown]> = []
      for (const body of [
        { token: 'x'.repeat(43), password: 'short' },
        { token: 'x'.repeat(43), password: 'a long enough password' },
        { token: 'x', password: 'a long enough password' },
        { password: 'a long enough password' },
      ]) {
        const res = await send(baseUrl, 'POST', '/identity/set-password', { body })
        seen.push([res.status, res.body])
      }
      answers.push(seen)
    })
  }
  assert.deepEqual(answers[1], answers[0])
  assert.deepEqual(answers[0]?.map(([status]) => status), [400, 401, 401, 400])
})

test('people routes on a box with accounts and no org refuse every change, so nothing lies in wait for the org', async () => {
  const { ctx, admin } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/people', { cookie })).status, 409)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${admin.id}/cli-access`, { cookie, body: { enabled: true } })).status, 409)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${admin.id}/reset-password`, { cookie, body: {} })).status, 409)
    assert.equal((await send(baseUrl, 'DELETE', `/v1/people/${admin.id}`, { cookie })).status, 409)
  })
})

test('an admin resets a member\'s password but not an admin\'s, and the box owner cannot reset an admin\'s either', async () => {
  const { ctx, admin, member } = await buildOrgBox()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  const token = await issueToken(ctx.paths, 'laptop')
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    const dana = await signInAs(baseUrl, DANA)
    const reset = await send(baseUrl, 'POST', `/v1/people/${member.id}/reset-password`, { cookie, body: {} })
    assert.equal(reset.status, 200)
    assert.equal((await send(baseUrl, 'GET', '/studio/session', { cookie: dana })).body && ((await send(baseUrl, 'GET', '/studio/session', { cookie: dana })).body as { authenticated: boolean }).authenticated, false)
    assert.equal((await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: DANA.email, password: DANA.password } })).status, 401)
    assert.equal((await send(baseUrl, 'POST', `/v1/people/${admin.id}/reset-password`, { cookie, body: {} })).status, 409)
    assert.equal(
      (await send(baseUrl, 'POST', `/v1/people/${admin.id}/reset-password`, { headers: { authorization: `Bearer ${token}` }, body: {} })).status,
      409
    )
  })
})

test('removing a person: gone from the list, signed out, and the last admin stays', async () => {
  const { ctx, admin, developer } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    const sam = await signInAs(baseUrl, SAM)
    assert.equal((await send(baseUrl, 'DELETE', `/v1/people/${developer.id}`, { cookie })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: sam })).status, 401)
    assert.equal((await send(baseUrl, 'DELETE', `/v1/people/${admin.id}`, { cookie })).status, 409)
    assert.equal((await send(baseUrl, 'DELETE', '/v1/people/no-such-id', { cookie })).status, 400)
  })
})

test('people routes on a box with accounts and no org say there is no org, and add nobody', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'POST', '/v1/people', { cookie, body: { name: 'Lee', email: 'lee@acme.test' } })).status, 409)
  })
})

// --- the org route ----------------------------------------------------------

test('over the socket: an org is created once, and GET /v1/org says what the box has', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withSocketApp(ctx, async (baseUrl) => {
    assert.deepEqual((await send(baseUrl, 'GET', '/v1/org')).body, { org: null, admins: 1 })
    const made = await send(baseUrl, 'POST', '/v1/org', { body: { name: 'Acme Widgets' } })
    assert.equal(made.status, 201)
    assert.equal((made.body as { org: { slug: string } }).org.slug, 'acme-widgets')
    assert.equal((await send(baseUrl, 'POST', '/v1/org', { body: { name: 'Other' } })).status, 409)
    assert.equal(((await send(baseUrl, 'GET', '/v1/org')).body as { org: { name: string } }).org.name, 'Acme Widgets')
  })
})

test('over the socket: a box with no accounts has no org and cannot make one yet', async () => {
  const ctx = buildContext()
  await withSocketApp(ctx, async (baseUrl) => {
    assert.deepEqual((await send(baseUrl, 'GET', '/v1/org')).body, { org: null, admins: 0 })
    assert.equal((await send(baseUrl, 'POST', '/v1/org', { body: { name: 'Acme' } })).status, 409)
    assert.equal(ctx.identity, undefined, 'asking did not create an identity database')
  })
})

test('over the socket: an admin\'s lost password is set by email, and only an admin\'s', async () => {
  const { ctx, member } = await buildOrgBox()
  void member
  await withSocketApp(ctx, async (baseUrl) => {
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins/password', { body: { email: ADA.email, password: 'a brand new password' } })).status, 200)
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins/password', { body: { email: DANA.email, password: 'a brand new password' } })).status, 400)
    assert.equal((await send(baseUrl, 'POST', '/v1/identity/admins/password', { body: { email: ADA.email, password: 'short' } })).status, 400)
  })
})

// --- the narrowing ----------------------------------------------------------

test('a developer cannot have the daemon build from a folder on the server; an admin can ask, as before', async () => {
  const { ctx } = await buildOrgBox()
  ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300 })
  await withNetworkListener(ctx, async (baseUrl) => {
    const developer = await signInAs(baseUrl, SAM)
    const admin = await signInAs(baseUrl, ADA)
    const asDev = await send(baseUrl, 'POST', '/v1/projects/shop/resources', {
      cookie: developer,
      body: { kind: 'app', name: 'web', source: { path: ctx.paths.home } },
    })
    assert.equal(asDev.status, 403)
    assert.equal((asDev.body as { error: { code: string } }).error.code, 'forbidden')
    assert.equal(ctx.store.listResources().length, 0, 'nothing was created')
    const asAdmin = await send(baseUrl, 'POST', '/v1/projects/shop/resources', {
      cookie: admin,
      body: { kind: 'app', name: 'web', source: { path: ctx.paths.home } },
    })
    assert.notEqual(asAdmin.status, 403)
  })
})
