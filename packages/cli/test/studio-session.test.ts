// GET /studio/session: how Studio finds out whether anyone is signed in, and
// on a box with accounts, who. It is open to everyone, so what it says to a
// stranger must not change.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setOperatorPassword } from '../src/index.js'
import { ADA, buildContext, buildContextWithAdmin, cookieFrom, OPERATOR_PASSWORD, send, withNetworkListener, type JsonResponse } from './identity-helpers.js'

function live(res: JsonResponse): string {
  return cookieFrom(res)
    .split('; ')
    .filter((pair) => !pair.endsWith('='))
    .join('; ')
}

test('to a stranger the answer is the same on a box with accounts and a box without', async () => {
  for (const make of [async () => buildContext(), async () => (await buildContextWithAdmin()).ctx]) {
    const ctx = await make()
    await withNetworkListener(ctx, async (baseUrl) => {
      const res = await send(baseUrl, 'GET', '/studio/session')
      assert.equal(res.status, 200)
      assert.deepEqual(res.body, { authenticated: false })
      const stale = await send(baseUrl, 'GET', '/studio/session', { cookie: '__Host-hobby_account_session=made.up' })
      assert.deepEqual(stale.body, { authenticated: false })
    })
  }
})

test('on a box with no accounts a signed-in box owner gets exactly what they always got', async () => {
  const ctx = buildContext()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = live(await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } }))
    assert.deepEqual((await send(baseUrl, 'GET', '/studio/session', { cookie })).body, { authenticated: true })
  })
})

test('on a box with accounts the answer says who: the box owner, or the account', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = live(await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } }))
    assert.deepEqual((await send(baseUrl, 'GET', '/studio/session', { cookie: operator })).body, {
      authenticated: true,
      who: { kind: 'box-owner' },
      org: null,
    })
    const account = live(await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } }))
    assert.deepEqual((await send(baseUrl, 'GET', '/studio/session', { cookie: account })).body, {
      authenticated: true,
      who: { kind: 'account', name: ADA.name, email: ADA.email, isAdmin: true, role: 'admin' },
      org: null,
    })
  })
})

test('both sessions at once is not signed in', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = live(await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } }))
    const account = live(await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } }))
    assert.deepEqual((await send(baseUrl, 'GET', '/studio/session', { cookie: `${operator}; ${account}` })).body, { authenticated: false })
  })
})

test('asking who is signed in never costs a token check or touches the throttle', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    for (let i = 0; i < 5; i++) {
      const res = await send(baseUrl, 'GET', '/studio/session', { headers: { authorization: 'Bearer hob_not_a_real_token' } })
      assert.equal(res.status, 200)
      assert.deepEqual(res.body, { authenticated: false })
    }
  })
})
