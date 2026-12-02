// One function says who a request is: the box owner (box password session or
// a legacy token) or an account. These tests go through the network listener,
// because the gate is what matters, and then check the function itself.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { issueToken } from '../src/daemon/studio/tokens.js'
import { setOperatorPassword } from '../src/index.js'
import { ADA, buildContext, buildContextWithAdmin, cookieFrom, OPERATOR_PASSWORD, send, withNetworkListener, type JsonResponse } from './identity-helpers.js'

async function accountCookie(baseUrl: string): Promise<string> {
  const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
  assert.equal(res.status, 200)
  return liveCookies(res)
}

async function operatorCookie(baseUrl: string): Promise<string> {
  const res = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })
  assert.equal(res.status, 200)
  return liveCookies(res)
}

// What a browser keeps after a response: cookies that were set, without the
// ones the same response cleared.
function liveCookies(res: JsonResponse): string {
  return cookieFrom(res)
    .split('; ')
    .filter((pair) => !pair.endsWith('='))
    .join('; ')
}

test('each of the three credentials reaches the control plane', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  const token = await issueToken(ctx.paths, 'laptop')
  await withNetworkListener(ctx, async (baseUrl) => {
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: await operatorCookie(baseUrl) })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: await accountCookie(baseUrl) })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { headers: { authorization: `Bearer ${token}` } })).status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects')).status, 401)
  })
})

test('a request carrying both session cookies is refused, not resolved to the stronger one', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const both = `${await operatorCookie(baseUrl)}; ${await accountCookie(baseUrl)}`
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: both })).status, 401)
  })
})

test('signing in one way clears the other way\'s cookie, so a browser never holds both', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const account = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
    assert.ok(account.setCookies.some((c) => /^__Host-hobby_studio_session=;/.test(c)), 'account sign-in clears the box session')
    const operator = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD }, cookie: liveCookies(account) })
    assert.ok(operator.setCookies.some((c) => /^__Host-hobby_account_session=;/.test(c)), 'box login clears the account session')
    const fresh = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })
    assert.equal(fresh.setCookies.length, 1, 'with no account cookie sent, the box login sets the one cookie it always has')
  })
})

test('on a box with no accounts the box login sets exactly the one cookie it always has', async () => {
  const ctx = buildContext()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })
    assert.equal(operator.setCookies.length, 1)
    assert.match(operator.setCookies[0] ?? '', /^__Host-hobby_studio_session=[^;]+;/)
  })
})

test('an account that was deleted is refused on its next request with the same cookie', async () => {
  const { ctx, admin } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await accountCookie(baseUrl)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 200)
    const internal = await ctx.identity!.auth.$context
    await internal.internalAdapter.deleteUser(admin.id)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 401)
  })
})

test('an account that is not an admin does not reach the control plane', async () => {
  const { ctx, admin } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await accountCookie(baseUrl)
    const internal = await ctx.identity!.auth.$context
    await internal.internalAdapter.updateUser(admin.id, { isAdmin: false })
    const res = await send(baseUrl, 'GET', '/v1/projects', { cookie })
    // Signed in, and allowed nothing: 403, not 401. Signing in again would
    // not help.
    assert.equal(res.status, 403)
  })
})

test('an account cookie means nothing on a box with no accounts', async () => {
  const ctx = buildContext()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'GET', '/v1/projects', { cookie: '__Host-hobby_account_session=made.up' })
    assert.equal(res.status, 401)
  })
})

test('logging out ends the account session, not only the cookie', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await accountCookie(baseUrl)
    const out = await send(baseUrl, 'POST', '/studio/logout', { cookie, body: {} })
    assert.equal(out.status, 200)
    assert.ok(out.setCookies.some((c) => /^__Host-hobby_account_session=;/.test(c)))
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 401)
  })
})

test('a made-up account cookie beside a real token still lets the token in', async () => {
  const { ctx } = await buildContextWithAdmin()
  const token = await issueToken(ctx.paths, 'laptop')
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'GET', '/v1/projects', {
      cookie: '__Host-hobby_account_session=made.up',
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(res.status, 200)
  })
})

// --- review of Phase B, findings 3, 4, 5 and 9 ------------------------------

test('a junk account cookie does not lock out a signed-in box owner', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = await operatorCookie(baseUrl)
    const res = await send(baseUrl, 'GET', '/v1/projects', { cookie: `__Host-hobby_account_session=junk.junk; ${operator}` })
    assert.equal(res.status, 200)
  })
})

test('a junk account cookie ahead of a real one does not lock out the account', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const account = await accountCookie(baseUrl)
    const res = await send(baseUrl, 'GET', '/v1/projects', { cookie: `__Host-hobby_account_session=junk.junk; ${account}` })
    assert.equal(res.status, 200)
  })
})

test('the account cookie cannot be given a Domain: its name starts __Host-', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
    const session = res.setCookies.find((c) => /^__Host-hobby_account_session=[^;]+;/.test(c)) ?? ''
    assert.match(session, /; Path=\/(;|$)/)
    assert.match(session, /; Secure/)
    assert.doesNotMatch(session, /Domain=/i)
  })
})

test('signing in with an account ends the box session on the server, not only in the browser', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = await operatorCookie(baseUrl)
    const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password }, cookie: operator })
    assert.equal(res.status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: operator })).status, 401)
  })
})

test('signing in with the box password ends the account session on the server', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const account = await accountCookie(baseUrl)
    const res = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD }, cookie: account })
    assert.equal(res.status, 200)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie: account })).status, 401)
  })
})

test('a stranger logging out gets the same answer on a box with accounts and a box without', async () => {
  const answers: string[][] = []
  for (const make of [async () => buildContext(), async () => (await buildContextWithAdmin()).ctx]) {
    const ctx = await make()
    await withNetworkListener(ctx, async (baseUrl) => {
      const res = await send(baseUrl, 'POST', '/studio/logout', { body: {} })
      assert.equal(res.status, 200)
      answers.push(res.setCookies)
    })
  }
  assert.equal(answers[0]?.length, 1)
  assert.deepEqual(answers[1], answers[0])
})

test('a cookie that cannot be decoded is not signed in, and is not a server error', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    for (const cookie of ['__Host-hobby_studio_session=%E0%A4%A', '__Host-hobby_account_session=%E0%A4%A']) {
      assert.equal((await send(baseUrl, 'GET', '/studio/session', { cookie })).status, 200)
      assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 401)
    }
  })
})
