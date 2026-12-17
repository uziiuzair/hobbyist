// The DNS check of `hobby fleet init` (dns-check.ts) and the recovery key's
// checks (recovery.ts). The check only warns; these pin what it says.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkDns, defaultDnsProbe, type DnsProbe } from '../src/daemon/fleet/dns-check.js'
import { checkRecoveryRecipient, generateRecoveryKey, readRecoveryKeyFile, recoveryKeyFile } from '../src/daemon/fleet/recovery.js'

function probe(resolved: string[], local: string[], reachable: string[] = []): DnsProbe & { tried: string[] } {
  const tried: string[] = []
  return {
    tried,
    resolve: async () => resolved,
    localAddresses: () => local,
    reachesThisBox: async (address) => {
      tried.push(address)
      return reachable.includes(address)
    },
  }
}

test('a name on one of this box\'s addresses is here, with no reach-back tried', async () => {
  const p = probe(['::ffff:203.0.113.7'], ['127.0.0.1', '203.0.113.7'])
  const result = await checkDns('auth.acme.test', p)
  assert.equal(result.verdict, 'here')
  assert.deepEqual(result.confirmedBy, { address: '203.0.113.7', how: 'bound' })
  assert.equal(result.warning, null)
  assert.deepEqual(p.tried, [])
})

test('behind NAT, a resolved address that reaches back to this box is here', async () => {
  const result = await checkDns('auth.acme.test', probe(['198.51.100.1', '198.51.100.2'], ['10.0.0.5'], ['198.51.100.2']))
  assert.equal(result.verdict, 'here')
  assert.deepEqual(result.confirmedBy, { address: '198.51.100.2', how: 'reached-back' })
})

test('an address that neither is bound nor reaches back is a warning, not a refusal', async () => {
  const result = await checkDns('auth.acme.test', probe(['198.51.100.1'], ['10.0.0.5']))
  assert.equal(result.verdict, 'not-confirmed')
  assert.match(result.warning ?? '', /resolves to 198\.51\.100\.1, which I could not confirm is this box/)
  assert.match(result.warning ?? '', /provider's NAT or firewall that can still be right/)
})

test('a name that does not resolve, or whose lookup throws, is unresolved', async () => {
  assert.equal((await checkDns('auth.acme.test', probe([], ['10.0.0.5']))).verdict, 'unresolved')
  const throwing: DnsProbe = { ...probe([], []), resolve: async () => Promise.reject(new Error('ENOTFOUND')) }
  const result = await checkDns('auth.acme.test', throwing)
  assert.equal(result.verdict, 'unresolved')
  assert.match(result.warning ?? '', /does not resolve/)
})

test('the real reach-back: loopback reaches this box, a closed address does not', async () => {
  const real = defaultDnsProbe()
  assert.equal(await real.reachesThisBox('127.0.0.1'), true)
  // TEST-NET-1 routes nowhere: a timeout or a refusal, either way false.
  assert.equal(await real.reachesThisBox('192.0.2.1'), false)
  assert.ok(real.localAddresses().includes('127.0.0.1'))
  assert.ok((await real.resolve('localhost')).length > 0)
})

test('the recovery key: X25519 only, in age-keygen\'s file format', async () => {
  const key = await generateRecoveryKey()
  assert.match(key.identity, /^AGE-SECRET-KEY-1[0-9A-Z]{58}$/)
  assert.equal(checkRecoveryRecipient(key.recipient), key.recipient)
  assert.throws(() => checkRecoveryRecipient('age1pq1' + 'q'.repeat(60)), /one age X25519 recipient/)
  assert.throws(() => checkRecoveryRecipient(key.identity), /one age X25519 recipient/)
  assert.throws(() => checkRecoveryRecipient(undefined), /one age X25519 recipient/)
  const file = recoveryKeyFile(key, 'acme', new Date('2026-12-15T00:00:00Z'))
  assert.match(file, /^# public key: age1/m)
  assert.equal(readRecoveryKeyFile(file), key.identity)
  assert.throws(() => readRecoveryKeyFile('# nothing\n'), /one age identity/)
})
