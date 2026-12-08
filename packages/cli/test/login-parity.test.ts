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

// --- bounded, not merely slowed (review of Phase B, finding 1) --------------

function tally(statuses: number[]): Record<number, number> {
  const counts: Record<number, number> = {}
  for (const status of statuses) counts[status] = (counts[status] ?? 0) + 1
  return counts
}

test('sixty parallel guesses at one account are refused, all but a few', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const guesses = Array.from({ length: 60 }, (_, i) =>
      send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: `wrong wrong wrong ${i}` } })
    )
    const counts = tally((await Promise.all(guesses)).map((res) => res.status))
    // One attempt per email at a time, so only guesses that arrive after
    // an earlier one has finished get checked. On a quiet machine that is
    // one. Under a loaded test run a few more can arrive late, so this
    // holds the line well short of "all sixty", which is what happened
    // before, and LoginThrottle.accountBegin's own test pins the exact rule.
    assert.equal((counts[401] ?? 0) + (counts[429] ?? 0), 60, JSON.stringify(counts))
    assert.ok((counts[401] ?? 0) >= 1 && (counts[401] ?? 0) <= 8, JSON.stringify(counts))
  })
})

test('a flood of different emails with no front door is refused past a small burst, on a box with accounts or without', async () => {
  for (const make of [async () => buildContext(), async () => (await buildContextWithAdmin()).ctx]) {
    const ctx = await make()
    await withNetworkListener(ctx, async (baseUrl) => {
      const flood = Array.from({ length: 80 }, (_, i) =>
        send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: `spray${i}@acme.test`, password: 'wrong wrong wrong' } })
      )
      const counts = tally((await Promise.all(flood)).map((res) => res.status))
      assert.ok((counts[401] ?? 0) <= 10, JSON.stringify(counts))
      assert.ok((counts[429] ?? 0) >= 70, JSON.stringify(counts))
    })
  }
})

test('a refused attempt is answered in the same words as a throttled box login', async () => {
  const { ctx } = await buildContextWithAdmin()
  await withNetworkListener(ctx, async (baseUrl) => {
    const [first, second] = await Promise.all([
      send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: 'wrong wrong wrong' } }),
      send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: ADA.email, password: 'wrong wrong wrong' } }),
    ])
    const refused = first.status === 429 ? first : second
    assert.equal(refused.status, 429)
    assert.equal((refused.body as { error: { code: string } }).error.code, 'too_many_attempts')
  })
})

test('spraying thousands of other emails does not reset one account\'s delay', () => {
  const throttle = new LoginThrottle()
  for (let i = 0; i < 6; i++) throttle.accountFail('target@acme.test')
  const before = throttle.accountDelayMs('target@acme.test')
  for (let i = 0; i < 12_000; i++) throttle.accountFail(`spray${i}@acme.test`)
  assert.equal(throttle.accountDelayMs('target@acme.test'), before)
})

test('an account\'s failures are forgotten after a quiet quarter of an hour', () => {
  const throttle = new LoginThrottle()
  throttle.accountFail('a@acme.test', 0)
  throttle.accountFail('a@acme.test', 1000)
  assert.equal(throttle.accountDelayMs('a@acme.test', 2000), 500)
  assert.equal(throttle.accountDelayMs('a@acme.test', 1000 + 15 * 60_000 + 1), 0)
})

test('one attempt per account at a time: the second is refused until the first is done', () => {
  const throttle = new LoginThrottle()
  const done = throttle.accountBegin('a@acme.test', false)
  assert.throws(() => throttle.accountBegin('A@acme.test ', false), /too many attempts/)
  done()
  throttle.accountBegin('a@acme.test', false)()
})

test('shared-source attempts are capped in flight and by a refilling budget', () => {
  const throttle = new LoginThrottle()
  let now = 0
  const open: Array<() => void> = []
  open.push(throttle.accountBegin('a@acme.test', true, now))
  open.push(throttle.accountBegin('b@acme.test', true, now))
  assert.throws(() => throttle.accountBegin('c@acme.test', true, now), /too many attempts/)
  for (const done of open) done()
  // The budget: ten to start with, two already spent, so eight more now.
  for (let i = 0; i < 8; i++) throttle.accountBegin(`d${i}@acme.test`, true, now)()
  assert.throws(() => throttle.accountBegin('e@acme.test', true, now), /too many attempts/)
  now += 1000
  throttle.accountBegin('e@acme.test', true, now)()
  // Attempts that came through the front door have their own source key and
  // do not draw on the shared budget.
  for (let i = 0; i < 20; i++) throttle.accountBegin(`f${i}@acme.test`, false, now)()
})
