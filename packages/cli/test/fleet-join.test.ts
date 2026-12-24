// Invites and joins (ADR 0024; F2 of
// docs/fleet/specs/2026-11-23-mesh-and-membership-design.md): `hobby fleet
// invite` on an authority made by `hobby fleet init` against fakes, and
// `hobby fleet join` on a data node whose fake tailscaled joins the
// authority's fake Headscale. The node reaches the authority's join endpoint
// through the same route table and caller checks the fleet listener uses
// (listener.ts dispatchFleetCall), with its mesh address as the caller's;
// the TLS half of that call is tested against real servers at the end and in
// fleet-listener.test.ts.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { X509Certificate, webcrypto } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as x509 from '@peculiar/x509'
import { HobbyError } from '@hobby.sh/core'
import { createAdmin, createOrg, createIdentity } from '@hobby.sh/identity'
import { run, type Io } from '../src/cli/main.js'
import type { DaemonContext } from '../src/daemon/context.js'
import { certPaths } from '../src/daemon/fleet/authority.js'
import { caFiles } from '../src/daemon/fleet/ca-store.js'
import { certificateToPem, createCa, createSigningRequest, generateLeafKeys, issueCertificate, parseCertificate, privateKeyToPem } from '../src/daemon/fleet/ca.js'
import { certificateFingerprint, readLocalFleetDocument, verifyFleetDocument } from '../src/daemon/fleet/document.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import { checkServerCertificate, fleetRequest, type FleetHttpRequest } from '../src/daemon/fleet/fleet-client.js'
import { claimJoin, createInvite, readInvites, sweepMeshNodes } from '../src/daemon/fleet/invites.js'
import { JOIN_STEPS, defaultLabel, isFleetMember, joinFleet, readJoinRecord } from '../src/daemon/fleet/join.js'
import { FLEET_ROUTES, authorityRoutes, dispatchFleetCall, startFleetListenerManager } from '../src/daemon/fleet/listener.js'
import { decodeJoinToken, encodeJoinToken, TOKEN_PREFIX } from '../src/daemon/fleet/token.js'
import { fakeFleet, type FakeFleet } from './fleet-fakes.js'
import { ADA, buildContext, send, withSocketApp, withSocketDaemon } from './identity-helpers.js'

const NODE_IP = '100.64.0.2'

async function hobby(argv: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env, cwd: cwd ?? mkdtempSync(join(tmpdir(), 'hobby-join-cwd-')), isTTY: false, readLine: async () => '' }
  return { code: await run(argv, io), out, err }
}

interface Authority {
  env: NodeJS.ProcessEnv
  ctx: DaemonContext
  fake: FakeFleet
}

// A finished authority, made by `hobby fleet init` against fakes.
async function withAuthority(fn: (a: Authority) => Promise<void>): Promise<void> {
  const fake = fakeFleet()
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    const keyFile = join(mkdtempSync(join(tmpdir(), 'hobby-join-key-')), 'k')
    const init = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', keyFile, '--json'], env)
    assert.equal(init.code, 0, init.err.join('\n'))
    await fn({ env, ctx, fake })
  })
}

function fleetCaPem(ctx: DaemonContext): string {
  return readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate, 'utf8')
}

async function authorityDocument(ctx: DaemonContext) {
  const record = JSON.parse(readFileSync(fleetLayout(ctx.paths.fleetDir).authorityRecord, 'utf8')) as { fleetId: string }
  const doc = await readLocalFleetDocument(fleetLayout(ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(ctx), fleetId: record.fleetId })
  assert.ok(doc)
  return doc
}

interface Wiring {
  // Throw after the authority answered, as if the answer were lost.
  loseAnswerTo?: string
}

// The node's fleet calls, put through the authority's route table with the
// listener's own checks. The TLS half is what fleet-client.ts does against a
// real listener; here it is the same verdict from the fingerprints: a CA
// that is not the authority's fails as the handshake would, before a byte
// of the request is sent.
function wire(authority: Authority, node: FakeFleet, wiring: Wiring = {}): void {
  node.system.fleetHttp = async (req: FleetHttpRequest) => {
    node.events.push(`fleetHttp:${req.path}`)
    if (node.failAt.has(`fleetHttp:${req.path}`)) throw new HobbyError('runtime_unavailable', `I could not reach the fleet listener at ${req.host}:${req.port}: connect ETIMEDOUT (fake)`)
    const caPem = fleetCaPem(authority.ctx)
    if (certificateFingerprint(req.caPem) !== certificateFingerprint(caPem)) {
      throw new HobbyError('conflict', `the server at ${req.host}:${req.port} is not of this fleet: its certificate does not chain to the fleet CA (fake TLS)`)
    }
    const doc = await authorityDocument(authority.ctx)
    if (req.host !== doc.document.members.find((m) => m.id === 'authority')?.meshAddress || req.expect !== 'authority') {
      throw new HobbyError('conflict', `the server at ${req.host}:${req.port} is not ${req.expect} of this fleet (fake TLS)`)
    }
    let peer = { der: null as Uint8Array | null, authorized: false, error: null as string | null }
    if (req.client !== undefined) {
      const cert = parseCertificate(req.client.certPem)
      const authorized = await cert.verify({ publicKey: parseCertificate(caPem).publicKey })
      peer = { der: new Uint8Array(cert.rawData), authorized, error: authorized ? null : 'CERT_SIGNATURE_FAILURE' }
    }
    const result = await dispatchFleetCall(
      [...FLEET_ROUTES, ...authorityRoutes(authority.ctx)],
      { method: req.method, path: req.path, peer, remoteAddress: node.state.meshIp, body: JSON.parse(JSON.stringify(req.body ?? null)) },
      doc,
      'authority'
    )
    if (wiring.loseAnswerTo === req.path) {
      delete wiring.loseAnswerTo
      throw new HobbyError('runtime_unavailable', 'the connection was reset (fake)')
    }
    return { status: result.status, body: JSON.parse(JSON.stringify(result.body)) }
  }
}

function dataNode(authority: Authority, opts: { meshIp?: string; wiring?: Wiring } = {}): { ctx: DaemonContext; fake: FakeFleet } {
  const fake = fakeFleet({ meshIp: opts.meshIp ?? NODE_IP, meshOf: authority.fake, platform: 'darwin' })
  fake.state.installed.delete('headscale')
  wire(authority, fake, opts.wiring)
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-node-')))
  ctx.fleetSystem = fake.system
  return { ctx, fake }
}

async function invite(authority: Authority, opts: { expires?: string; identity?: boolean } = {}, now?: Date): Promise<string> {
  return (await createInvite(authority.ctx, opts, now)).token
}

async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<HobbyError> {
  try {
    await promise
  } catch (err) {
    assert.ok(err instanceof HobbyError, String(err))
    assert.match(err.message, pattern)
    return err
  }
  assert.fail(`expected a refusal matching ${pattern}`)
}

// Two signing requests, as a node makes them.
async function requests(commonName = 'hobby-join'): Promise<{ client: string; listener: string }> {
  return { client: await createSigningRequest(await generateLeafKeys(), commonName), listener: await createSigningRequest(await generateLeafKeys(), commonName) }
}

// A box on the authority's mesh that joined with `token`'s key, without the
// rest of a join: for the join endpoint's own checks.
async function onMesh(authority: Authority, token: string, meshIp: string, hostname = 'box'): Promise<void> {
  const box = fakeFleet({ meshIp, meshOf: authority.fake })
  box.state.running.add('tailscaled')
  await box.system.tailscale.up(['--hostname', hostname], decodeJoinToken(token).authKey)
}

function joinBody(token: string, reqs: { client: string; listener: string }, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { secret: decodeJoinToken(token).secret, label: 'box', requests: reqs, projects: [], org: null, assertionKey: null, ...extra }
}

// --- inviting --------------------------------------------------------------------

test('hobby fleet invite --out: a 0600 token file, the secret kept only as its hash, a single-use key that expires with the invite', async () => {
  await withAuthority(async (a) => {
    const out = join(mkdtempSync(join(tmpdir(), 'hobby-inv-')), 'invite.token')
    const res = await hobby(['fleet', 'invite', '--out', out, '--json'], a.env)
    assert.equal(res.code, 0, res.err.join('\n'))
    const body = JSON.parse(res.out.join(''))
    assert.equal(body.tokenFile, out)
    assert.equal(body.token, undefined)
    assert.equal(statSync(out).mode & 0o777, 0o600)
    const text = readFileSync(out, 'utf8').trim()
    assert.ok(text.startsWith(TOKEN_PREFIX))
    assert.doesNotMatch(res.out.join(''), new RegExp(text.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + 30)))
    const token = decodeJoinToken(text)
    assert.equal(token.host, 'auth.acme.test')
    assert.equal(token.meshIp, '100.64.0.1')
    assert.equal(token.port, 7438)
    assert.equal(token.caSha256, certificateFingerprint(fleetCaPem(a.ctx)))
    assert.ok(a.fake.events.includes('headscale.createPreAuthKey:1:60m'), a.fake.events.join(' '))

    const invites = readInvites(a.ctx.paths)
    assert.equal(invites.length, 1)
    const [inv] = invites
    assert.equal(inv?.state, 'open')
    assert.equal(inv?.noVote, false)
    assert.equal(Date.parse(inv?.expiresAt ?? '') - Date.parse(inv?.createdAt ?? ''), 60 * 60 * 1000)
    const file = readFileSync(fleetLayout(a.ctx.paths.fleetDir).invites, 'utf8')
    assert.equal(statSync(fleetLayout(a.ctx.paths.fleetDir).invites).mode & 0o777, 0o600)
    assert.ok(!file.includes(token.secret), 'the secret is not in invites.json')
    assert.ok(!file.includes(token.authKey), 'the pre-auth key is not in invites.json')

    // Printed once without --out; --json without --out refused.
    const shown = await hobby(['fleet', 'invite', '--expires', '30m', '--no-vote', '--identity'], a.env)
    assert.equal(shown.code, 0, shown.err.join('\n'))
    assert.ok(shown.out.some((l) => l.trim().startsWith(TOKEN_PREFIX)))
    assert.ok(a.fake.events.includes('headscale.createPreAuthKey:1:30m'))
    const second = readInvites(a.ctx.paths)[1]
    assert.equal(second?.noVote, true)
    assert.equal(second?.identity, true)
    const refused = await hobby(['fleet', 'invite', '--json'], a.env)
    assert.equal(refused.code, 2)
    assert.match(refused.err.join('\n'), /with --json, give --out/)
    const badExpiry = await hobby(['fleet', 'invite', '--expires', '2y'], a.env)
    assert.equal(badExpiry.code, 2)
    const tooLong = await hobby(['fleet', 'invite', '--expires', '30d'], a.env)
    assert.match(tooLong.err.join('\n'), /from 5 minutes to 7 days/)
  })
})

test('an invite is made on a finished authority only', async () => {
  const ctx = buildContext()
  ctx.fleetSystem = fakeFleet().system
  await rejects(createInvite(ctx, {}), /not the authority of a fleet/)
})

// --- the token ---------------------------------------------------------------------

test('a token that was changed is refused before anything is sent', async () => {
  await withAuthority(async (a) => {
    const text = await invite(a)
    const token = decodeJoinToken(text)
    const raw = JSON.parse(Buffer.from(text.slice(TOKEN_PREFIX.length), 'base64url').toString('utf8'))
    const reencode = (body: unknown): string => `${TOKEN_PREFIX}${Buffer.from(JSON.stringify(body)).toString('base64url')}`
    assert.throws(() => decodeJoinToken(reencode({ ...raw, caSha256: '0'.repeat(64) })), /does not match its fingerprint, so the token was changed/)
    const stranger = await createCa('fleet', 'acme')
    assert.throws(() => decodeJoinToken(reencode({ ...raw, ca: Buffer.from(stranger.certificate.rawData).toString('base64') })), /does not match its fingerprint/)
    assert.throws(() => decodeJoinToken(text.slice(0, -6)), /not a join token|fingerprint/)
    assert.throws(() => decodeJoinToken('hobby-join-2.abc'), /does not start with hobby-join-1/)
    assert.throws(() => decodeJoinToken(reencode({ ...raw, meshIp: 'auth.acme.test' })), /meshIp is not an IP/)
    assert.throws(() => decodeJoinToken(reencode({ ...raw, v: 2 })), /version is 2/)
    assert.deepEqual(decodeJoinToken(encodeJoinToken(token)), token)

    const node = dataNode(a)
    await rejects(joinFleet(node.ctx, { token: reencode({ ...raw, caSha256: 'f'.repeat(64) }), label: 'box' }), /token was changed/)
    assert.equal(existsSync(node.ctx.paths.fleetDir), false)
    assert.ok(!node.fake.events.includes('tailscale.up'))
  })
})

// --- joining ---------------------------------------------------------------------

test('a data node joins: on the mesh, certificates for its id and mesh IP, a non-voter at epoch 2, its etcd user, the invite joined', async () => {
  await withAuthority(async (a) => {
    const token = await invite(a)
    const node = dataNode(a)
    const result = await joinFleet(node.ctx, { token, label: 'box-b' })
    assert.equal(result.resumed, false)
    assert.equal(result.node.label, 'box-b')
    assert.equal(result.node.meshIp, NODE_IP)
    assert.match(result.node.id, /^node-[0-9a-f-]{36}$/)
    assert.equal(result.fleet.name, 'acme')
    assert.equal(result.authority.listener, 'https://100.64.0.1:7438')
    assert.equal(result.fleetDocument.epoch, 2)
    assert.deepEqual(result.fleetDocument.members.map((m) => `${m.label}:${m.role}`), ['authority:authority', 'box-b:nonvoter'])
    assert.ok(result.notBuilt.length > 0)

    // tailscale up as F2 step 2 says, with the invite's key.
    const up = node.fake.events.find((e) => e.startsWith('tailscale.up.args:'))
    assert.equal(up, `tailscale.up.args:--login-server https://auth.acme.test --hostname box-b --accept-dns=false --accept-routes=false --timeout 60s`)

    // Certificates chained to the fleet CA, for the node's own keys.
    const layout = fleetLayout(node.ctx.paths.fleetDir)
    const ca = new X509Certificate(fleetCaPem(a.ctx))
    const client = new X509Certificate(readFileSync(certPaths(layout, 'node-client').cert))
    const listener = new X509Certificate(readFileSync(certPaths(layout, 'listener').cert))
    for (const cert of [client, listener]) {
      assert.ok(cert.verify(ca.publicKey))
      assert.equal(cert.subject, `CN=${result.node.id}`)
    }
    assert.ok(client.checkPrivateKey(await importKey(readFileSync(certPaths(layout, 'node-client').key, 'utf8'))))
    assert.equal(listener.checkIP(NODE_IP), NODE_IP)
    assert.equal(client.subjectAltName, undefined)
    assert.ok(client.keyUsage?.includes('1.3.6.1.5.5.7.3.2') && !client.keyUsage.includes('1.3.6.1.5.5.7.3.1'))
    assert.equal(statSync(certPaths(layout, 'node-client').key).mode & 0o777, 0o600)
    assert.equal(readFileSync(layout.nodeFleetCa, 'utf8'), fleetCaPem(a.ctx))

    // The document: the node's copy, the authority's and the index agree.
    const record = JSON.parse(readFileSync(fleetLayout(a.ctx.paths.fleetDir).authorityRecord, 'utf8')) as { fleetId: string }
    const nodeDoc = await readLocalFleetDocument(layout.document, { fleetCa: fleetCaPem(a.ctx), fleetId: record.fleetId })
    assert.equal(nodeDoc?.document.epoch, 2)
    const member = nodeDoc?.document.members.find((m) => m.id === result.node.id)
    assert.deepEqual(member?.certFingerprints, [certificateFingerprint(readFileSync(certPaths(layout, 'node-client').cert, 'utf8'))])
    assert.equal(member?.meshAddress, NODE_IP)
    const inIndex = a.fake.state.etcd.kv.get('/hobby/v1/fleet') as string
    assert.equal(inIndex, nodeDoc?.jwt)
    assert.equal((await verifyFleetDocument(inIndex, { fleetCa: fleetCaPem(a.ctx), fleetId: record.fleetId })).accepted, true)

    // F2 step 6: an etcd user and role for the node id, made as root.
    assert.ok(a.fake.state.etcd.users.includes(result.node.id))
    assert.ok(a.fake.state.etcd.roles.includes(result.node.id))
    assert.ok(a.fake.state.connections.some((c) => c.cn === 'root'))

    // Confirmed: the invite is joined, and the node keeps no secret.
    const [inv] = readInvites(a.ctx.paths)
    assert.equal(inv?.state, 'joined')
    assert.equal(inv?.claim?.nodeId, result.node.id)
    const joinRecord = readJoinRecord(layout)
    assert.deepEqual(joinRecord?.done, [...JOIN_STEPS])
    assert.equal(joinRecord?.token, undefined)
    assert.ok(!readFileSync(layout.join, 'utf8').includes(decodeJoinToken(token).secret))
    assert.equal(isFleetMember(node.ctx.paths), true)

    // A second join on the same box is refused.
    await rejects(joinFleet(node.ctx, { token: await invite(a), label: 'again' }), /already a member of the fleet acme, as box-b/)
  })
})

async function importKey(pem: string) {
  const { createPrivateKey } = await import('node:crypto')
  return createPrivateKey(pem)
}

test('an invite works once: its key is spent, and its secret is refused from another box', async () => {
  await withAuthority(async (a) => {
    const token = await invite(a)
    await joinFleet(dataNode(a).ctx, { token, label: 'box-b' })
    const second = dataNode(a, { meshIp: '100.64.0.3' })
    await rejects(joinFleet(second.ctx, { token, label: 'box-c' }), /fleet join stopped at mesh: this box did not come onto the fleet's mesh/)
    // Even on the mesh another way, the used secret is refused.
    await onMesh(a, await invite(a), '100.64.0.4')
    const res = await claimJoin(a.ctx, '100.64.0.4', joinBody(token, await requests(), { label: 'box-d' }))
    assert.equal(res.status, 409)
    assert.match(JSON.stringify(res.body), /this invite has been used already/)
    assert.equal(readInvites(a.ctx.paths)[0]?.state, 'joined')
  })
})

test('a refused join: every reason listed, the invite refused, the box taken off the mesh and its fleet state undone', async () => {
  await withAuthority(async (a) => {
    await joinFleet(dataNode(a).ctx, { token: await invite(a), label: 'box-b' })
    const token = await invite(a)
    const node = dataNode(a, { meshIp: '100.64.0.3' })
    const err = await rejects(joinFleet(node.ctx, { token, label: 'box-b' }), /fleet join refused: the authority refused this join: the label box-b is used by a member already/)
    assert.match(err.hint ?? '', /new invite/)
    const inv = readInvites(a.ctx.paths)[1]
    assert.equal(inv?.state, 'refused')
    assert.deepEqual(inv?.refused?.reasons, ['the label box-b is used by a member already'])
    assert.ok(!a.fake.state.nodes.some((n) => n.ipAddresses.includes('100.64.0.3')), 'its Headscale node is deleted')
    assert.ok(a.fake.state.nodes.some((n) => n.ipAddresses.includes(NODE_IP)), 'the member stays')
    assert.ok(node.fake.events.includes('tailscale.logout'))
    assert.equal(existsSync(node.ctx.paths.fleetDir), false)
    // The document did not change.
    assert.equal((await authorityDocument(a.ctx)).document.epoch, 2)
    // A fresh invite then works for the same box.
    const node2 = dataNode(a, { meshIp: '100.64.0.5' })
    const ok = await joinFleet(node2.ctx, { token: await invite(a), label: 'box-c' })
    assert.equal(ok.fleetDocument.epoch, 3)
  })
})

test('the join endpoint: an expired invite, a taken project name, a reserved label and an org are each refused, and listed together', async () => {
  await withAuthority(async (a) => {
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000)
    const expired = await invite(a, {}, past)
    await onMesh(a, expired, '100.64.0.7')
    a.fake.state.etcd.kv.set('/hobby/v1/names/shop', JSON.stringify({ projectId: 'x', node: 'node-x' }))
    const res = await claimJoin(a.ctx, '100.64.0.7', joinBody(expired, await requests(), { label: 'root', projects: ['shop', 'blog'], org: { name: 'Acme' } }))
    assert.equal(res.status, 409)
    const reasons = (res.body as { error: { reasons: string[] } }).error.reasons
    assert.equal(reasons.length, 4, reasons.join(' | '))
    assert.match(reasons[0] ?? '', /the invite expired at/)
    assert.match(reasons[1] ?? '', /the label root is reserved/)
    assert.equal(reasons[2], 'the project name shop is taken in the fleet')
    assert.match(reasons[3] ?? '', /has an Organization, Acme, and the invite was not made with --identity/)
    assert.ok(a.fake.events.includes('headscale.deleteNode:2') || !a.fake.state.nodes.some((n) => n.ipAddresses.includes('100.64.0.7')))

    // With --identity, an org still needs the assertion key, which is Phase E.
    const identity = await invite(a, { identity: true })
    await onMesh(a, identity, '100.64.0.8')
    const org = await claimJoin(a.ctx, '100.64.0.8', joinBody(identity, await requests(), { label: 'hq', org: { name: 'Acme' } }))
    assert.equal(org.status, 409)
    assert.match(JSON.stringify(org.body), /ADR 0026 Phase E and not built yet/)

    // A refused invite stays refused.
    const again = await claimJoin(a.ctx, '100.64.0.8', joinBody(identity, await requests(), { label: 'hq' }))
    assert.equal(again.status, 409)
    assert.match(JSON.stringify(again.body), /this invite was refused/)
  })
})

test('the join endpoint ties the invite to the box that spent its key, and never takes a member off the mesh', async () => {
  await withAuthority(async (a) => {
    const mine = await invite(a)
    const other = await invite(a)
    await onMesh(a, other, '100.64.0.9')
    // The secret of one invite from a box that joined with another's key.
    const wrongKey = await claimJoin(a.ctx, '100.64.0.9', joinBody(mine, await requests()))
    assert.equal(wrongKey.status, 409)
    assert.match(JSON.stringify(wrongKey.body), /did not join the mesh with this invite's key/)
    // From an address not on the mesh at all.
    const third = await invite(a)
    const offMesh = await claimJoin(a.ctx, '192.0.2.10', joinBody(third, await requests()))
    assert.match(JSON.stringify(offMesh.body), /did not come from a box on the fleet's mesh/)
    // From the authority's own address: refused, and the authority stays.
    const fourth = await invite(a)
    const fromMember = await claimJoin(a.ctx, '::ffff:100.64.0.1', joinBody(fourth, await requests()))
    assert.match(JSON.stringify(fromMember.body), /100\.64\.0\.1 is already a member of the fleet/)
    assert.ok(a.fake.state.nodes.some((n) => n.ipAddresses.includes('100.64.0.1')))
    // A wrong secret changes nothing.
    const fifth = await invite(a)
    const before = readInvites(a.ctx.paths).map((i) => i.state)
    const noSecret = await claimJoin(a.ctx, '100.64.0.9', { ...joinBody(fifth, await requests()), secret: 'A'.repeat(43) })
    assert.equal(noSecret.status, 403)
    assert.deepEqual(readInvites(a.ctx.paths).map((i) => i.state), before)
  })
})

test('a signing request that names another identity gets a certificate for the node id and mesh IP the authority chose', async () => {
  await withAuthority(async (a) => {
    const token = await invite(a)
    await onMesh(a, token, '100.64.0.12')
    // Subjects claiming to be the authority and root; a SAN for another IP.
    const keys = await generateLeafKeys()
    const sneaky = await x509.Pkcs10CertificateRequestGenerator.create({
      name: 'CN=authority',
      keys,
      signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
      extensions: [new x509.SubjectAlternativeNameExtension([{ type: 'ip', value: '100.64.0.1' }, { type: 'dns', value: 'authority' }])],
    })
    const reqs = { client: sneaky.toString('pem'), listener: await createSigningRequest(await generateLeafKeys(), 'root') }
    const res = await claimJoin(a.ctx, '100.64.0.12', joinBody(token, reqs, { label: 'box' }))
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const answer = res.body as { nodeId: string; certificates: { client: string; listener: string } }
    const client = new X509Certificate(answer.certificates.client)
    const listener = new X509Certificate(answer.certificates.listener)
    assert.equal(client.subject, `CN=${answer.nodeId}`)
    assert.equal(client.subjectAltName, undefined)
    assert.equal(listener.subject, `CN=${answer.nodeId}`)
    assert.equal(listener.subjectAltName, 'IP Address:100.64.0.12')
    // A request not signed by its own key is refused outright.
    const forged = sneaky.toString('pem').replace(/.{8}\n-----END/, 'AAAAAAAA\n-----END')
    await rejects(claimJoin(a.ctx, '100.64.0.12', joinBody(token, { client: forged, listener: reqs.listener })), /signing request/)
  })
})

test('a token from another fleet: the authority is refused before the secret is sent, and the join can be carried on', async () => {
  await withAuthority(async (a) => {
    const real = decodeJoinToken(await invite(a))
    const stranger = await createCa('fleet', 'acme')
    const strangerPem = certificateToPem(stranger.certificate)
    const forged = encodeJoinToken({ ...real, caPem: strangerPem, caSha256: certificateFingerprint(strangerPem) })
    const node = dataNode(a)
    await rejects(joinFleet(node.ctx, { token: forged, label: 'box' }), /fleet join stopped at claim: the server at 100\.64\.0\.1:7438 is not of this fleet/)
    assert.deepEqual(readJoinRecord(fleetLayout(node.ctx.paths.fleetDir))?.done, ['keys', 'mesh'])
    assert.equal(readInvites(a.ctx.paths)[0]?.state, 'open')
  })
})

test('a join that stops is carried on by --resume: unreachable, a lost answer, the index down, the confirmation lost', async () => {
  await withAuthority(async (a) => {
    const token = await invite(a)
    const wiring: Wiring = {}
    const node = dataNode(a, { wiring })
    const layout = fleetLayout(node.ctx.paths.fleetDir)

    // The authority unreachable: stops at claim, nothing claimed.
    node.fake.failAt.add('fleetHttp:/v1/fleet/join')
    const unreachable = await rejects(joinFleet(node.ctx, { token, label: 'box-b' }), /fleet join stopped at claim: I could not reach/)
    assert.match(unreachable.hint ?? '', /hobby fleet join --resume/)
    assert.deepEqual(readJoinRecord(layout)?.done, ['keys', 'mesh'])
    assert.equal(readInvites(a.ctx.paths)[0]?.state, 'open')
    node.fake.failAt.clear()

    // Without --resume, a join under way is refused.
    await rejects(joinFleet(node.ctx, { token, label: 'box-b' }), /a join of the fleet acme is under way/)

    // The index down at step 6: claimed, certificates signed, no document.
    const ensure = a.fake.system.openIndex
    let down = true
    a.fake.system.openIndex = (conn) => {
      const admin = ensure(conn)
      return { ...admin, ensureNodeUser: async (id) => (down ? Promise.reject(new HobbyError('runtime_unavailable', `etcd refused making the etcd user ${id}: request timed out (fake)`)) : admin.ensureNodeUser(id)) }
    }
    await rejects(joinFleet(node.ctx, { resume: true }), /fleet join stopped at claim: the authority could not finish the join: etcd refused/)
    const claimed = readInvites(a.ctx.paths)[0]
    assert.equal(claimed?.state, 'claimed')
    assert.ok(claimed?.claim?.certificates)
    assert.equal((await authorityDocument(a.ctx)).document.epoch, 1)
    down = false

    // The answer lost on the way back: the claim is finished on the
    // authority, and the resumed claim gets the same node id, at one epoch.
    wiring.loseAnswerTo = '/v1/fleet/join'
    await rejects(joinFleet(node.ctx, { resume: true }), /stopped at claim: the connection was reset/)
    assert.equal((await authorityDocument(a.ctx)).document.epoch, 2)
    const nodeId = readInvites(a.ctx.paths)[0]?.claim?.nodeId

    // The confirmation lost.
    node.fake.failAt.add('fleetHttp:/v1/fleet/join/confirm')
    await rejects(joinFleet(node.ctx, { resume: true }), /fleet join stopped at confirm/)
    assert.deepEqual(readJoinRecord(layout)?.done, ['keys', 'mesh', 'claim'])
    assert.equal(readInvites(a.ctx.paths)[0]?.state, 'claimed')
    node.fake.failAt.clear()

    const done = await joinFleet(node.ctx, { resume: true })
    assert.equal(done.resumed, true)
    assert.equal(done.node.id, nodeId)
    assert.equal(done.fleetDocument.epoch, 2)
    assert.equal((await authorityDocument(a.ctx)).document.members.length, 2)
    assert.equal(readInvites(a.ctx.paths)[0]?.state, 'joined')
    // tailscale up ran once in all of it.
    assert.equal(node.fake.events.filter((e) => e === 'tailscale.up').length, 1)
  })
})

test('the mesh step: a stale error from tailscale up is ignored, and a box that never reaches Running stops there', async () => {
  await withAuthority(async (a) => {
    const node = dataNode(a)
    node.fake.state.upExitsNonZero = true
    const ok = await joinFleet(node.ctx, { token: await invite(a), label: 'box-b' })
    assert.equal(ok.node.meshIp, NODE_IP)

    const stuck = dataNode(a, { meshIp: '100.64.0.3' })
    const token = await invite(a)
    for (const k of a.fake.state.keys) k.used = true
    await rejects(joinFleet(stuck.ctx, { token, label: 'box-c' }), /fleet join stopped at mesh/)
    assert.deepEqual(readJoinRecord(fleetLayout(stuck.ctx.paths.fleetDir))?.done, ['keys'])
  })
})

test('step 1: another tailnet, an authority, a box with an org, a missing install, no join to resume', async () => {
  await withAuthority(async (a) => {
    const token = await invite(a)
    const node = dataNode(a)
    node.fake.state.running.add('tailscaled')
    node.fake.state.backend = 'Running'
    await rejects(joinFleet(node.ctx, { token, label: 'box-b' }), /logged in to a tailnet, and joining the fleet would move it off it/)
    assert.equal(existsSync(node.ctx.paths.fleetDir), false)
    const replaced = await joinFleet(node.ctx, { token, label: 'box-b', replaceTailnet: true })
    assert.ok(node.fake.events.indexOf('tailscale.logout') < node.fake.events.indexOf('tailscale.up'))
    assert.equal(replaced.node.label, 'box-b')

    await rejects(joinFleet(a.ctx, { token: await invite(a) }), /an authority joins no fleet/)

    const withOrg = dataNode(a, { meshIp: '100.64.0.3' })
    withOrg.ctx.identity = await createIdentity({ paths: withOrg.ctx.paths, baseUrl: 'http://127.0.0.1:7432' })
    await createAdmin(withOrg.ctx.identity, ADA)
    await createOrg(withOrg.ctx.identity, { name: 'Acme' })
    const orgToken = await invite(a)
    await rejects(joinFleet(withOrg.ctx, { token: orgToken, label: 'hq' }), /has an Organization, Acme/)
    assert.ok(!withOrg.fake.events.includes('tailscale.up'), 'the invite is not spent')
    withOrg.ctx.identity.close()

    const bare = dataNode(a, { meshIp: '100.64.0.4' })
    bare.fake.state.installed.delete('etcd')
    await rejects(joinFleet(bare.ctx, { token: orgToken, label: 'bare' }), /etcd is not installed/)
    await rejects(joinFleet(bare.ctx, { resume: true }), /no join to carry on with/)
    await rejects(joinFleet(bare.ctx, { token: orgToken, label: 'authority' }), /reserved/)
  })
})

test('a default label from the host name', () => {
  assert.equal(defaultLabel('Box-B.local'), 'box-b')
  assert.equal(defaultLabel('my_mac mini'), 'my-mac-mini')
  assert.equal(defaultLabel('authority'), null)
  assert.equal(defaultLabel('9'), null)
})

test('the minute sweep: refused, expired and unknown joins leave the mesh; members, claims and open invites stay', async () => {
  await withAuthority(async (a) => {
    await joinFleet(dataNode(a).ctx, { token: await invite(a), label: 'box-b' })
    const open = await invite(a)
    await onMesh(a, open, '100.64.0.20', 'open')
    const expiring = await invite(a, { expires: '5m' })
    await onMesh(a, expiring, '100.64.0.21', 'expiring')
    const refused = await invite(a)
    await onMesh(a, refused, '100.64.0.22', 'refused')
    // Refused, but its node left behind (say the delete failed).
    const invites = readInvites(a.ctx.paths)
    a.fake.state.nodes.push({ id: '99', name: 'stranger', givenName: 'stranger', ipAddresses: ['100.64.0.23'], user: 'fleet', preAuthKeyId: null })
    const target = invites.find((i) => i.preAuthKeyId === String(a.fake.state.keys.findIndex((k) => k.key === decodeJoinToken(refused).authKey) + 1))
    assert.ok(target)
    const res = await claimJoin(a.ctx, '100.64.0.22', joinBody(refused, await requests(), { label: 'root' }))
    assert.equal(res.status, 409)
    a.fake.state.nodes.push({ id: '98', name: 'refused-again', givenName: '', ipAddresses: ['100.64.0.24'], user: 'fleet', preAuthKeyId: target.preAuthKeyId })

    const deleted = await sweepMeshNodes(a.ctx, new Date(Date.now() + 10 * 60 * 1000))
    const left = a.fake.state.nodes.map((n) => n.ipAddresses[0]).sort()
    assert.deepEqual(left, ['100.64.0.1', '100.64.0.2', '100.64.0.20'])
    assert.ok(deleted.includes('99') && deleted.includes('98'))
  })
})

test('hobby fleet join over the socket, then hobby create org is refused on the fleet node', async () => {
  await withAuthority(async (a) => {
    const tokenFile = join(mkdtempSync(join(tmpdir(), 'hobby-tok-')), 't')
    assert.equal((await hobby(['fleet', 'invite', '--out', tokenFile], a.env)).code, 0)
    await withSocketDaemon(async (env, ctx) => {
      const node = fakeFleet({ meshIp: NODE_IP, meshOf: a.fake })
      wire(a, node)
      ctx.fleetSystem = node.system
      const usage = await hobby(['fleet', 'join'], env)
      assert.equal(usage.code, 2)
      const res = await hobby(['fleet', 'join', '--token-file', tokenFile, '--name', 'box-b'], env)
      assert.equal(res.code, 0, res.err.join('\n'))
      assert.match(res.out.join('\n'), /This box is now a member of the fleet acme, as box-b/)
      assert.match(res.out.join('\n'), /epoch 2, with 2 members/)
      const again = await hobby(['fleet', 'join', '--resume', '--json'], env)
      assert.equal(again.code, 4)
      assert.match(again.err.join('\n'), /already a member/)

      // The same box (paths), with accounts, as its own app: withSocketApp
      // closes what it is given.
      const withIdentity: DaemonContext = { ...ctx, store: buildContext().store, identity: await createIdentity({ paths: ctx.paths, baseUrl: 'http://127.0.0.1:7432' }) }
      await withSocketApp(withIdentity, async (base) => {
        const org = await send(base, 'POST', '/v1/org', { body: { name: 'Acme' } })
        assert.equal(org.status, 409, JSON.stringify(org.body))
        assert.match(JSON.stringify(org.body), /never started on a fleet node/)
      })
    })
  })
})

// --- the TLS half, against real servers -----------------------------------------

interface Served {
  port: number
  received: string[]
  close(): Promise<void>
}

async function serve(cert: { cert: string; key: string }, caPem: string): Promise<Served> {
  const received: string[] = []
  const server = https.createServer({ cert: cert.cert, key: cert.key, ca: caPem, requestCert: true, rejectUnauthorized: false }, (req, res) => {
    let body = ''
    req.on('data', (d: Buffer) => (body += d.toString()))
    req.on('end', () => {
      received.push(body)
      const client = (req.socket as import('node:tls').TLSSocket).getPeerCertificate()
      const text = JSON.stringify({ got: body, client: client?.subject?.CN ?? null })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })
      res.end(text)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return {
    port: (server.address() as import('node:net').AddressInfo).port,
    received,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

async function leaf(ca: Awaited<ReturnType<typeof createCa>>, profile: 'listener' | 'node-client', nodeId: string, meshIp?: string): Promise<{ cert: string; key: string }> {
  const keys = (await generateLeafKeys()) as webcrypto.CryptoKeyPair
  const cert = await issueCertificate(ca, { profile, nodeId, ...(meshIp !== undefined ? { meshIp } : {}) }, keys.publicKey)
  return { cert: certificateToPem(cert), key: await privateKeyToPem(keys.privateKey) }
}

test('fleet client: the secret goes only to a server that chains to the pinned CA, names the IP dialled and is the member expected', async () => {
  const ca = await createCa('fleet', 'acme')
  const caPem = certificateToPem(ca.certificate)
  const call = (port: number, expect = 'authority', client?: { certPem: string; keyPem: string }) =>
    fleetRequest({ host: '127.0.0.1', port, method: 'POST', path: '/v1/fleet/join', caPem, expect, body: { secret: 's3cret' }, ...(client ? { client } : {}), timeoutMs: 5000 })

  const good = await serve(await leaf(ca, 'listener', 'authority', '127.0.0.1'), caPem)
  try {
    const res = await call(good.port)
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { got: '{"secret":"s3cret"}', client: null })
    const member = await leaf(ca, 'node-client', 'node-00000000-0000-4000-8000-000000000001')
    const withCert = await call(good.port, 'authority', { certPem: member.cert, keyPem: member.key })
    assert.equal((withCert.body as { client: string }).client, 'node-00000000-0000-4000-8000-000000000001')
  } finally {
    await good.close()
  }

  // Another member's listener certificate, at the right address.
  const otherMember = await serve(await leaf(ca, 'listener', 'node-00000000-0000-4000-8000-000000000002', '127.0.0.1'), caPem)
  try {
    await rejects(call(otherMember.port), /is not authority of this fleet: its certificate names node-0+-0+-4000-8000-0+2, not authority/)
    assert.deepEqual(otherMember.received, [])
  } finally {
    await otherMember.close()
  }

  // The authority's certificate for another mesh IP.
  const elsewhere = await serve(await leaf(ca, 'listener', 'authority', '100.64.0.1'), caPem)
  try {
    await rejects(call(elsewhere.port), /does not name 127\.0\.0\.1/)
    assert.deepEqual(elsewhere.received, [])
  } finally {
    await elsewhere.close()
  }

  // Another CA altogether.
  const stranger = await createCa('fleet', 'acme')
  const foreign = await serve(await leaf(stranger, 'listener', 'authority', '127.0.0.1'), certificateToPem(stranger.certificate))
  try {
    await rejects(call(foreign.port), /is not of this fleet: its certificate does not chain to the fleet CA/)
    assert.deepEqual(foreign.received, [])
  } finally {
    await foreign.close()
  }

  // Nobody listening.
  await rejects(call(1), /I could not reach the fleet listener at 127\.0\.0\.1:1/)
  assert.equal(checkServerCertificate(null, '127.0.0.1', 'authority'), 'it sent no certificate')
})

test('the real fleet listener takes the join endpoint with no client certificate, with the caller\'s address', async () => {
  const fake = fakeFleet()
  fake.state.meshIp = '127.0.0.1'
  fake.state.dns.local = ['127.0.0.1']
  fake.state.dns.resolved = ['127.0.0.1']
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    const manager = startFleetListenerManager(ctx, { port: 0, sweepEveryMs: 60 * 60 * 1000 })
    ctx.fleetListener = manager
    try {
      const keyFile = join(mkdtempSync(join(tmpdir(), 'hobby-fl-key-')), 'k')
      const init = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', keyFile, '--json'], env)
      assert.equal(init.code, 0, init.err.join('\n'))
      const port = Number(new URL(JSON.parse(init.out.join('')).listener.url).port)
      const token = decodeJoinToken((await createInvite(ctx, {})).token)
      const res = await fleetRequest({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/fleet/join',
        caPem: token.caPem,
        expect: 'authority',
        body: { secret: token.secret, label: 'box', requests: await requests(), projects: [], org: null, assertionKey: null },
      })
      // The request reached the join endpoint with no client certificate,
      // and came from 127.0.0.1, which is the authority's own mesh address.
      assert.equal(res.status, 409, JSON.stringify(res.body))
      assert.match(JSON.stringify(res.body), /127\.0\.0\.1 is already a member of the fleet/)
      // The confirmation still needs a member's certificate.
      const confirm = await fleetRequest({ host: '127.0.0.1', port, method: 'POST', path: '/v1/fleet/join/confirm', caPem: token.caPem, expect: 'authority', body: {} })
      assert.equal(confirm.status, 401)
    } finally {
      await manager.close()
    }
  })
})

// Review S1: the pre-auth key went to `tailscale up` as an argument, which
// every local user reads from `ps`, and execFile's error, which is the whole
// command line, went into the join's refusal.
test('the invite\'s pre-auth key is never an argument of tailscale up, and never in the error a failed mesh step gives', async () => {
  await withAuthority(async (a) => {
    const token = await invite(a)
    const authKey = decodeJoinToken(token).authKey
    const node = dataNode(a)
    const seen: string[] = []
    // As execFile fails: with everything it was given in the message.
    node.fake.system.tailscale.up = async (...given: unknown[]) => {
      seen.push(...(given[0] as string[]))
      throw new Error(`Command failed: tailscale up ${given.flat().join(' ')}`)
    }
    const err = await rejects(joinFleet(node.ctx, { token, label: 'box-b' }), /fleet join stopped at mesh: this box did not come onto the fleet's mesh/)
    assert.equal(seen.some((arg) => arg.includes(authKey)), false, 'the key was an argument')
    assert.equal(err.message.includes(authKey), false, 'the key is in the error')
    assert.equal(String(err.hint ?? '').includes(authKey), false)
  })
})

// The review of 2026-12-24, M9.
test('a signing request whose key is not ECDSA P-256 is refused before the invite is claimed, so the invite still works', async () => {
  await withAuthority(async (a) => {
    const token = await invite(a)
    await onMesh(a, token, '100.64.0.21')
    const good = await requests()
    const p384 = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify'])
    const odd = (
      await x509.Pkcs10CertificateRequestGenerator.create({ name: 'CN=odd', keys: p384, signingAlgorithm: { name: 'ECDSA', hash: 'SHA-384' } })
    ).toString('pem')
    await rejects(claimJoin(a.ctx, '100.64.0.21', joinBody(token, { client: odd, listener: good.listener })), /P-256/)
    assert.equal(readInvites(a.ctx.paths)[0]?.state, 'open')
    const res = await claimJoin(a.ctx, '100.64.0.21', joinBody(token, good))
    assert.equal(res.status, 200, JSON.stringify(res.body))
  })
})
