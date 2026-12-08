// Account sign-in on the daemon's network listener (ADR 0026, Phase B).
// What is reachable under /identity, and what is not, with and without
// accounts on the box.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ADA, buildContext, buildContextWithAdmin, cookieFrom, send, withNetworkListener, withSocketApp } from './identity-helpers.js'

const INVALID = { error: { code: 'unauthorized', message: 'invalid credentials' } }

test('a good email and password signs in, with a private cookie', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true })
    const cookie = res.setCookies.join('\n')
    assert.match(cookie, /__Host-hobby_account_session=/)
    assert.match(cookie, /HttpOnly/i)
    assert.match(cookie, /Secure/i)
    assert.match(cookie, /SameSite=Strict/i)
    assert.ok(cookieFrom(res).length > 0)
  })
})

test('a wrong password is refused with the box login\'s own words', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: 'wrong wrong wrong' } })
    assert.equal(res.status, 401)
    assert.deepEqual(res.body, INVALID)
    assert.deepEqual(res.setCookies, [])
  })
})

test('a box with no accounts answers sign-in exactly as a box with accounts answers a wrong password', async () => {
  const ctx = buildContext()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
    assert.equal(res.status, 401)
    assert.deepEqual(res.body, INVALID)
  })
})

test('nothing else under /identity is served, with or without accounts on the box', async () => {
  const paths: Array<[string, string]> = [
    ['POST', '/identity/sign-up/email'],
    ['GET', '/identity/get-session'],
    ['POST', '/identity/sign-out'],
    ['POST', '/identity/organization/create'],
    ['GET', '/identity/'],
    ['GET', '/identity'],
    ['POST', '/identity/sign-in/email/extra'],
  ]
  for (const make of [async () => buildContext(), async () => (await buildContextWithAdmin()).ctx]) {
    const ctx = await make()
    await withNetworkListener(ctx, async (baseUrl) => {
      for (const [method, path] of paths) {
        const res = await send(baseUrl, method, path, method === 'POST' ? { body: {} } : {})
        assert.equal(res.status, 404, `${method} ${path}`)
      }
    })
  }
})

test('the unix socket app never serves /identity', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withSocketApp(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
    assert.equal(res.status, 404)
    assert.deepEqual(res.setCookies, [])
  })
})

test('a path with empty and dot segments is read the same way as the plain one', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const signUp = await send(baseUrl, 'POST', '/.//identity//sign-up//email', { body: {} })
    assert.equal(signUp.status, 404)
    const signIn = await send(baseUrl, 'POST', '/.//identity//sign-in//email', { body: { email: ADA.email, password: 'wrong wrong wrong' } })
    assert.equal(signIn.status, 401)
    assert.deepEqual(signIn.body, INVALID)
  })
})

test('a cross-site sign-in is refused before anything is checked', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/identity/sign-in/email', {
      body: { email: ADA.email, password: ADA.password },
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(res.status, 403)
    assert.deepEqual(res.setCookies, [])
  })
})

test('a sign-in body that is not JSON is refused', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const res = await send(baseUrl, 'POST', '/identity/sign-in/email', {
      rawBody: JSON.stringify({ email: ADA.email, password: ADA.password }),
      headers: { 'content-type': 'text/plain' },
    })
    assert.equal(res.status, 415)
  })
})

test('a sign-in with no email or no password is a usage error, not a guess', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    for (const body of [{ email: ADA.email }, { password: ADA.password }, { email: 7, password: ADA.password }, []]) {
      const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body })
      assert.equal(res.status, 400, JSON.stringify(body))
    }
  })
})
