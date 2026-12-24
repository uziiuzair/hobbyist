// The fleet document (ADR 0024; F4 "The fleet document" in
// docs/fleet/specs/2026-11-23-mesh-and-membership-design.md), signed and
// checked with jose: the spec's unit cases, a lower epoch, a bad signature,
// another fleet's `aud` and a deleted key, and the shape of the token.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { fileStamp, writeFileAtomic } from '../src/daemon/fleet/ca-store.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SignJWT, UnsecuredJWT, decodeJwt, decodeProtectedHeader } from 'jose'
import { createCa } from '../src/daemon/fleet/ca.js'
import {
  FLEET_DOCUMENT_ALG,
  isNewerFleetDocument,
  keepFleetDocument,
  nextFleetDocument,
  parseFleetDocument,
  readLocalFleetDocument,
  signFleetDocument,
  verifyFleetDocument,
  type FleetDocument,
} from '../src/daemon/fleet/document.js'

const FLEET_ID = '6f1c3c1e-2b8f-4a55-9d1e-0c8a4f1e2b3d'
const FP = 'a'.repeat(64)

function doc(over: Partial<FleetDocument> = {}): FleetDocument {
  return {
    epoch: 1,
    authorityGeneration: 1,
    fleetId: FLEET_ID,
    name: 'acme',
    authorityHost: 'auth.acme.test',
    protocol: 1,
    etcdClusterId: '7',
    members: [{ id: 'authority', label: 'authority', meshAddress: '100.64.0.1', role: 'authority', certFingerprints: [FP], joinedAt: '2026-12-15T00:00:00.000Z' }],
    revoked: [],
    identity: null,
    removed: [],
    ...over,
  }
}

const fleetCa = await createCa('fleet', 'acme')
const otherCa = await createCa('fleet', 'acme')

test('signed as a JWT with EdDSA: aud is the fleet, iat and jti are set, and there is no exp', async () => {
  const jwt = await signFleetDocument(fleetCa, doc(), new Date('2026-12-15T10:00:00Z'))
  assert.equal(jwt.split('.').length, 3)
  assert.deepEqual(decodeProtectedHeader(jwt), { alg: FLEET_DOCUMENT_ALG, typ: 'JWT' })
  const claims = decodeJwt(jwt)
  assert.equal(claims.aud, FLEET_ID)
  assert.equal(claims.iat, Date.parse('2026-12-15T10:00:00Z') / 1000)
  assert.match(String(claims.jti), /^[0-9a-f-]{36}$/)
  assert.equal(claims.exp, undefined)
  assert.equal(claims.epoch, 1)
  const verdict = await verifyFleetDocument(jwt, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID })
  assert.ok(verdict.accepted)
  assert.deepEqual(verdict.verified.document, doc())
  // Two signings of one document are two tokens.
  assert.notEqual(decodeJwt(await signFleetDocument(fleetCa, doc())).jti, claims.jti)
})

test('only the fleet CA signs it', async () => {
  const peer = await createCa('peer', 'acme')
  await assert.rejects(signFleetDocument(peer, doc()), /signed by the fleet CA, not the peer CA/)
})

test('a bad signature, another fleet, a lower epoch, an older generation and an unsigned token are all refused', async () => {
  const one = await signFleetDocument(fleetCa, doc())
  const forged = await signFleetDocument(otherCa, doc({ epoch: 9 }))
  let verdict = await verifyFleetDocument(forged, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'signature')

  verdict = await verifyFleetDocument(one, { fleetCa: fleetCa.certificate, fleetId: 'another-fleet' })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'audience')

  // The payload's own fleetId must match `aud` as well.
  const mismatched = await new SignJWT({ ...doc(), fleetId: 'another-fleet' })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .setAudience(FLEET_ID)
    .setIssuedAt()
    .setJti('x')
    .sign(fleetCa.privateKey)
  verdict = await verifyFleetDocument(mismatched, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'audience')

  const three = await signFleetDocument(fleetCa, doc({ epoch: 3 }))
  verdict = await verifyFleetDocument(one, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID, current: doc({ epoch: 3 }) })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'not-newer')
  verdict = await verifyFleetDocument(three, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID, current: doc({ epoch: 3 }) })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'not-newer')

  // F7: a restored authority raises the generation, and an old authority's
  // document is ignored whatever its epoch.
  const oldAuthority = await signFleetDocument(fleetCa, doc({ epoch: 50, authorityGeneration: 1 }))
  verdict = await verifyFleetDocument(oldAuthority, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID, current: doc({ epoch: 4, authorityGeneration: 2 }) })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'older-generation')
  const restored = await signFleetDocument(fleetCa, doc({ epoch: 2, authorityGeneration: 2 }))
  assert.ok((await verifyFleetDocument(restored, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID, current: doc({ epoch: 50 }) })).accepted)

  const unsecured = new UnsecuredJWT({ ...doc() }).setAudience(FLEET_ID).setIssuedAt().setJti('x').encode()
  verdict = await verifyFleetDocument(unsecured, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'malformed')

  verdict = await verifyFleetDocument('not a token', { fleetCa: fleetCa.certificate, fleetId: FLEET_ID })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'malformed')
})

test('a payload the parser refuses is never signed, and never accepted', async () => {
  await assert.rejects(signFleetDocument(fleetCa, doc({ members: [] })), /members is empty/)
  assert.throws(() => parseFleetDocument({ ...doc(), members: [{ ...doc().members[0], id: 'mallory' }] }), /not a node id/)
  assert.throws(() => parseFleetDocument({ ...doc(), members: [{ ...doc().members[0], role: 'voter' }] }), /exactly one authority/)
  assert.throws(() => parseFleetDocument({ ...doc(), members: [{ ...doc().members[0], certFingerprints: ['abc'] }] }), /fingerprints/)
  assert.throws(() => parseFleetDocument({ ...doc(), epoch: 0 }), /epoch/)
  const sneaky = await new SignJWT({ ...doc(), epoch: 'two' })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .setAudience(FLEET_ID)
    .setIssuedAt()
    .setJti('x')
    .sign(fleetCa.privateKey)
  const verdict = await verifyFleetDocument(sneaky, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID })
  assert.deepEqual(verdict.accepted ? null : verdict.reason, 'malformed')
})

test('document.json keeps the highest valid epoch: a lower one, a forged one and another fleet\'s are ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-fleet-doc-'))
  const path = join(dir, 'document.json')
  try {
    const opts = { fleetCa: fleetCa.certificate, fleetId: FLEET_ID }
    assert.equal(await readLocalFleetDocument(path, opts), null)
    assert.ok((await keepFleetDocument(path, await signFleetDocument(fleetCa, doc({ epoch: 2 })), opts)).accepted)
    assert.equal((await keepFleetDocument(path, await signFleetDocument(fleetCa, doc({ epoch: 1 })), opts)).accepted, false)
    assert.equal((await keepFleetDocument(path, await signFleetDocument(otherCa, doc({ epoch: 5 })), opts)).accepted, false)
    // A node pointed at another fleet's id refuses the file it holds, loudly.
    await assert.rejects(keepFleetDocument(path, await signFleetDocument(fleetCa, doc({ epoch: 6 })), { ...opts, fleetId: 'x' }), /does not verify: it is for another fleet/)
    assert.equal((await readLocalFleetDocument(path, opts))?.document.epoch, 2)
    const next = nextFleetDocument(doc({ epoch: 2 }), (d) => d.revoked.push({ fingerprint: FP, notAfter: '2027-01-01T00:00:00.000Z' }))
    assert.equal(next.epoch, 3)
    assert.ok((await keepFleetDocument(path, await signFleetDocument(fleetCa, next), opts)).accepted)
    assert.equal((await readLocalFleetDocument(path, opts))?.document.revoked.length, 1)
    // The file's decoded copy is for people; the JWT is what is trusted.
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(stored.document.epoch, 3)
    assert.equal(isNewerFleetDocument(doc({ epoch: 3 }), stored.document).newer, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The review of 2026-12-24, M1.
test('two documents pushed at once: the higher epoch is the one kept, whichever is written last', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-fleet-doc-'))
  const path = join(dir, 'document.json')
  try {
    const opts = { fleetCa: fleetCa.certificate, fleetId: FLEET_ID }
    await keepFleetDocument(path, await signFleetDocument(fleetCa, doc({ epoch: 1 })), opts)
    const three = await signFleetDocument(fleetCa, doc({ epoch: 3 }))
    const two = await signFleetDocument(fleetCa, doc({ epoch: 2 }))
    for (let round = 0; round < 5; round++) {
      const [a, b] = await Promise.all([keepFleetDocument(path, three, opts), keepFleetDocument(path, two, opts)])
      assert.equal((await readLocalFleetDocument(path, opts))?.document.epoch, 3)
      if (round === 0) assert.deepEqual([a.accepted, b.accepted], [true, false])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The review of 2026-12-24, M2.
test('a file replaced inside one clock tick, at the same size, has another stamp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-fleet-doc-'))
  const path = join(dir, 'document.json')
  try {
    // The same modification time, as a coarse clock gives two quick writes.
    const tick = new Date(1_700_000_000_000)
    writeFileAtomic(path, 'aaaa', 0o600)
    utimesSync(path, tick, tick)
    const first = fileStamp(path)
    assert.equal(fileStamp(path), first)
    writeFileAtomic(path, 'bbbb', 0o600)
    utimesSync(path, tick, tick)
    // What the listeners keyed their copy of the document by before.
    assert.equal(statSync(path).mtimeMs, tick.getTime())
    assert.notEqual(fileStamp(path), first)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// F6: the nodes removed with their projects still in the index.
test('the removed list: none in a document from before F6, signed and read back, and never a member, the authority or the same node twice', async () => {
  const { removed: _none, ...before } = doc()
  assert.deepEqual(parseFleetDocument(JSON.parse(JSON.stringify(before))).removed, [])
  const gone = { id: 'node-11111111-2222-3333-4444-555555555555', label: 'box-b', removedAt: '2026-12-24T00:00:00.000Z' }
  const jwt = await signFleetDocument(fleetCa, doc({ removed: [gone] }))
  const verdict = await verifyFleetDocument(jwt, { fleetCa: fleetCa.certificate, fleetId: FLEET_ID })
  assert.ok(verdict.accepted)
  assert.deepEqual(verdict.verified.document.removed, [gone])
  const member = { id: gone.id, label: 'box-b', meshAddress: '100.64.0.2', role: 'nonvoter' as const, certFingerprints: [FP], joinedAt: 'x' }
  const bad: Array<[RegExp, Partial<FleetDocument>]> = [
    [/also a member/, { members: [...doc().members, member], removed: [gone] }],
    [/not a data node's id/, { removed: [{ ...gone, id: 'authority' }] }],
    [/not a data node's id/, { removed: [{ ...gone, id: '../names' }] }],
    [/listed twice/, { removed: [gone, gone] }],
    [/removed is not a list/, { removed: 'box-b' as unknown as FleetDocument['removed'] }],
  ]
  for (const [message, over] of bad) await assert.rejects(signFleetDocument(fleetCa, doc(over)), message)
})
