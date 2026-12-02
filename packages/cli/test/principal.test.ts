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
    const operator = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })
    assert.ok(operator.setCookies.some((c) => /^__Secure-hobby\.session_token=;/.test(c)), 'box login clears the account session')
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
    assert.ok(res.status === 401 || res.status === 403, `got ${res.status}`)
  })
})

test('an account cookie means nothing on a box with no accounts', async () => {
  const ctx = buildContext()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'GET', '/v1/projects', { cookie: '__Secure-hobby.session_token=made.up' })
    assert.equal(res.status, 401)
  })
})

test('logging out ends the account session, not only the cookie', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await accountCookie(baseUrl)
    const out = await send(baseUrl, 'POST', '/studio/logout', { cookie, body: {} })
    assert.equal(out.status, 200)
    assert.ok(out.setCookies.some((c) => /^__Secure-hobby\.session_token=;/.test(c)))
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 401)
  })
})

test('a made-up account cookie beside a real token still lets the token in', async () => {
  const { ctx } = await buildContextWithAdmin()
  const token = await issueToken(ctx.paths, 'laptop')
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'GET', '/v1/projects', {
      cookie: '__Secure-hobby.session_token=made.up',
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(res.status, 200)
  })
})
