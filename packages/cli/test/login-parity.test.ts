// The box password login and the account sign-in are one door with two
// keyholes. If either answers differently from the other, the weaker one is
// the door. These tests hold them to one behaviour.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FRONT_DOOR_HEADER, LoginThrottle, setOperatorPassword } from '../src/index.js'
import { ADA, buildContext, buildContextWithAdmin, OPERATOR_PASSWORD, send, withNetworkListener } from './identity-helpers.js'

const SECRET = 'front-door-secret-for-tests'

function viaFrontDoor(client: string): Record<string, string> {
  return { [FRONT_DOOR_HEADER]: SECRET, 'x-forwarded-for': client }
}

test('wrong password: both logins answer with the same status and body', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = await send(baseUrl, 'POST', '/studio/login', { body: { password: 'wrong wrong wrong' } })
    const account = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: 'wrong wrong wrong' } })
    assert.equal(operator.status, 401)
    assert.equal(account.status, operator.status)
    assert.deepEqual(account.body, operator.body)
  })
})

test('nothing to sign in to: no box password and no such account answer the same', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })
    const account = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: 'nobody@acme.test', password: ADA.password } })
    assert.equal(operator.status, 401)
    assert.equal(account.status, operator.status)
    assert.deepEqual(account.body, operator.body)
  })
})

test('a good login answers the same from both', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(ctx, async (baseUrl) => {
    const operator = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD } })
    const account = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
    assert.equal(operator.status, 200)
    assert.equal(account.status, 200)
    assert.deepEqual(account.body, operator.body)
  })
})

test('throttled source, through the front door: both logins answer 429 in the same shape', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(
    ctx,
    async (baseUrl) => {
      await send(baseUrl, 'POST', '/studio/login', { body: { password: 'wrong wrong wrong' }, headers: viaFrontDoor('203.0.113.5') })
      const operator = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD }, headers: viaFrontDoor('203.0.113.5') })

      await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: 'wrong wrong wrong' }, headers: viaFrontDoor('198.51.100.9') })
      const account = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password }, headers: viaFrontDoor('198.51.100.9') })

      assert.equal(operator.status, 429)
      assert.equal(account.status, 429)
      assert.deepEqual(account.body, operator.body)
    },
    { frontDoorSecret: SECRET }
  )
})

test('a wrong account password counts against the source for the box login too', async () => {
  const { ctx } = await buildContextWithAdmin()
  await setOperatorPassword(ctx.paths, OPERATOR_PASSWORD)
  await withNetworkListener(
    ctx,
    async (baseUrl) => {
      await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: 'wrong wrong wrong' }, headers: viaFrontDoor('203.0.113.77') })
      const operator = await send(baseUrl, 'POST', '/studio/login', { body: { password: OPERATOR_PASSWORD }, headers: viaFrontDoor('203.0.113.77') })
      assert.equal(operator.status, 429)
    },
    { frontDoorSecret: SECRET }
  )
})

test('with no front door, one person failing does not lock out a colleague at the same address', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: 'typo@acme.test', password: 'wrong wrong wrong' } })
      assert.equal(res.status, 401)
    }
    const colleague = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: ADA.password } })
    assert.equal(colleague.status, 200)
  })
})

test('a repeated wrong password for one account is slowed down, and still answered', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: 'wrong wrong wrong' } })
    const started = Date.now()
    const second = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: 'wrong wrong wrong' } })
    assert.equal(second.status, 401)
    assert.ok(Date.now() - started >= 240, 'the second attempt waited for the per-account delay')
  })
})

test('the per-account delay does not depend on whether the account exists', async () => {
  const ctx = buildContext()
  await withNetworkListener(ctx, async (baseUrl) => {
    await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: 'ghost@acme.test', password: 'wrong wrong wrong' } })
    const started = Date.now()
    await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: 'ghost@acme.test', password: 'wrong wrong wrong' } })
    assert.ok(Date.now() - started >= 240)
  })
})

test('LoginThrottle.accountDelayMs grows with failures, is capped at five seconds, and never throws', () => {
  const throttle = new LoginThrottle()
  assert.equal(throttle.accountDelayMs('a@acme.test'), 0)
  const seen: number[] = []
  for (let i = 0; i < 8; i++) {
    throttle.accountFail('a@acme.test')
    seen.push(throttle.accountDelayMs('a@acme.test'))
  }
  assert.deepEqual(seen, [250, 500, 1000, 2000, 4000, 5000, 5000, 5000])
})

test('LoginThrottle account keys ignore case and spaces, and a success clears only that account', () => {
  const throttle = new LoginThrottle()
  throttle.accountFail('A@Acme.test ')
  throttle.accountFail('b@acme.test')
  assert.equal(throttle.accountDelayMs('a@acme.test'), 250)
  throttle.accountSucceed(' a@ACME.test')
  assert.equal(throttle.accountDelayMs('a@acme.test'), 0)
  assert.equal(throttle.accountDelayMs('b@acme.test'), 250)
})

test('account failures never touch the source key, and the other way round', () => {
  const throttle = new LoginThrottle()
  for (let i = 0; i < 10; i++) throttle.accountFail('a@acme.test')
  throttle.check('a@acme.test')
  throttle.fail('203.0.113.5')
  assert.equal(throttle.accountDelayMs('203.0.113.5'), 0)
})
