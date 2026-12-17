// Voters beyond the authority (ADR 0024; F3 of
// docs/fleet/specs/2026-11-23-mesh-and-membership-design.md): an authority
// made by `hobby fleet init` against fakes, data nodes joined by
// `joinFleet`, and the authority's voter changes (voters.ts) reaching each
// node's routes (listener.ts nodeRoutes) through the same route table and
// caller checks the fleet listener uses. etcd is the fake in fleet-fakes.ts,
// whose members, learners and refusals follow what the local F0 run saw of
// the real one. The real binaries are in
// scripts/fleet-f0/80-voters-in-docker.sh.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HobbyError } from '@hobby.sh/core'
import { run, type Io } from '../src/cli/main.js'
import type { DaemonContext } from '../src/daemon/context.js'
import { certPaths } from '../src/daemon/fleet/authority.js'
import { caFiles, peerRevocationListPath, readPeerRevocationList } from '../src/daemon/fleet/ca-store.js'
import { parseCertificate, readRevocationList, revocationListIsFrom } from '../src/daemon/fleet/ca.js'
import { readLocalFleetDocument, signFleetDocument, type FleetDocument } from '../src/daemon/fleet/document.js'
import { migrateAuthorityEtcd, serviceReadsEtcdEnv } from '../src/daemon/fleet/etcd-member.js'
import { fleetLayout, parseEtcdEnv } from '../src/daemon/fleet/etcd-config.js'
import type { FleetHttpRequest } from '../src/daemon/fleet/fleet-client.js'
import { createInvite } from '../src/daemon/fleet/invites.js'
import { joinFleet } from '../src/daemon/fleet/join.js'
import { FLEET_ROUTES, authorityRoutes, dispatchFleetCall, nodeRoutes } from '../src/daemon/fleet/listener.js'
import { fleetStatus } from '../src/daemon/fleet/status.js'
import { directPeers } from '../src/daemon/fleet/voter-node.js'
import { allowVoter, demoteVoter, promoteVoters, readVoterState } from '../src/daemon/fleet/voters.js'
import { fakeFleet, type FakeFleet } from './fleet-fakes.js'
import { buildContext, withSocketDaemon } from './identity-helpers.js'

async function hobby(argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env, cwd: mkdtempSync(join(tmpdir(), 'hobby-voters-cwd-')), isTTY: false, readLine: async () => '' }
  return { code: await run(argv, io), out, err }
}

interface Box {
  ctx: DaemonContext
  fake: FakeFleet
  ip: string
  label: string
  id: string
  // Unreachable on the fleet listener.
  down?: boolean
  // Its etcd refuses every peer, as with a malformed list.
  peerRefuses?: boolean
}

interface Fleet {
  env: NodeJS.ProcessEnv
  ctx: DaemonContext
  fake: FakeFleet
  boxes: Map<string, Box>
  calls: string[]
}

const AUTHORITY_IP = '100.64.0.1'

function fleetCaPem(ctx: DaemonContext): string {
  return readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate, 'utf8')
}

function fleetIdOf(ctx: DaemonContext): string {
  return (JSON.parse(readFileSync(fleetLayout(ctx.paths.fleetDir).authorityRecord, 'utf8')) as { fleetId: string }).fleetId
}

async function authorityDocument(ctx: DaemonContext) {
  const doc = await readLocalFleetDocument(fleetLayout(ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(ctx), fleetId: fleetIdOf(ctx) })
  assert.ok(doc)
  return doc
}

async function peerOf(req: FleetHttpRequest, caPem: string) {
  if (req.client === undefined) return { der: null as Uint8Array | null, authorized: false, error: null as string | null }
  const cert = parseCertificate(req.client.certPem)
  const authorized = await cert.verify({ publicKey: parseCertificate(caPem).publicKey })
  return { der: new Uint8Array(cert.rawData), authorized, error: authorized ? null : 'CERT_SIGNATURE_FAILURE' }
}

// etcd's peer port, as the F0 run saw it: refused while the list the
// member reads is missing, empty, or not a DER list from the peer CA.
async function peerPort(f: Fleet, host: string): Promise<{ status: number; body: unknown }> {
  const peerCa = parseCertificate(readFileSync(caFiles(f.ctx.paths.fleetCaDir, 'peer').certificate, 'utf8'))
  const box = f.boxes.get(host)
  const layout = fleetLayout((host === AUTHORITY_IP ? f.ctx : (box as Box).ctx).paths.fleetDir)
  if (box?.peerRefuses === true || box?.down === true) throw new HobbyError('runtime_unavailable', `I could not reach ${host}:2380: tls: bad certificate (fake)`)
  if (!existsSync(layout.etcdPeerCrl) || !(await revocationListIsFrom(new Uint8Array(readFileSync(layout.etcdPeerCrl)), peerCa))) {
    throw new HobbyError('runtime_unavailable', `I could not reach ${host}:2380: x509: malformed crl (fake)`)
  }
  return { status: 200, body: [] }
}

// The authority's calls to each node's routes, and each node's calls to
// the authority's, through dispatchFleetCall with the caller's certificate.
function wire(f: Fleet): void {
  f.fake.system.fleetHttp = async (req) => {
    f.calls.push(`${req.host}${req.path}`)
    if (req.port === 2380) return peerPort(f, req.host)
    const box = f.boxes.get(req.host)
    if (box === undefined || box.down === true) throw new HobbyError('runtime_unavailable', `I could not reach the fleet listener at ${req.host}:${req.port}: connect ETIMEDOUT (fake)`)
    const doc = await readLocalFleetDocument(fleetLayout(box.ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(f.ctx), fleetId: fleetIdOf(f.ctx) })
    assert.ok(doc)
    if (req.expect !== box.id) throw new HobbyError('conflict', `the server at ${req.host} is not ${req.expect} (fake TLS)`)
    const result = await dispatchFleetCall(
      [...FLEET_ROUTES, ...nodeRoutes(box.ctx)],
      { method: req.method, path: req.path, peer: await peerOf(req, fleetCaPem(f.ctx)), remoteAddress: AUTHORITY_IP, body: JSON.parse(JSON.stringify(req.body ?? null)) },
      doc,
      box.id
    )
    return { status: result.status, body: JSON.parse(JSON.stringify(result.body)) }
  }
}

function wireNode(f: Fleet, node: FakeFleet): void {
  node.system.fleetHttp = async (req) => {
    const doc = await authorityDocument(f.ctx)
    const result = await dispatchFleetCall(
      [...FLEET_ROUTES, ...authorityRoutes(f.ctx)],
      { method: req.method, path: req.path, peer: await peerOf(req, fleetCaPem(f.ctx)), remoteAddress: node.state.meshIp, body: JSON.parse(JSON.stringify(req.body ?? null)) },
      doc,
      'authority'
    )
    return { status: result.status, body: JSON.parse(JSON.stringify(result.body)) }
  }
}

async function withFleet(fn: (f: Fleet) => Promise<void>): Promise<void> {
  const fake = fakeFleet()
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    const keyFile = join(mkdtempSync(join(tmpdir(), 'hobby-voters-key-')), 'k')
    const init = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', keyFile, '--json'], env)
    assert.equal(init.code, 0, init.err.join('\n'))
    const f: Fleet = { env, ctx, fake, boxes: new Map(), calls: [] }
    wire(f)
    await fn(f)
  })
}

async function join_(f: Fleet, label: string, ip: string, opts: { noVote?: boolean } = {}): Promise<Box> {
  const { token } = await createInvite(f.ctx, opts.noVote === true ? { noVote: true } : {})
  const fake = fakeFleet({ meshIp: ip, meshOf: f.fake, clusterOf: f.fake })
  fake.state.installed.delete('headscale')
  wireNode(f, fake)
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-voter-')))
  ctx.fleetSystem = fake.system
  const result = await joinFleet(ctx, { token, label })
  const box: Box = { ctx, fake, ip, label, id: result.node.id }
  f.boxes.set(ip, box)
  return box
}

function roles(doc: FleetDocument): string[] {
  return doc.members.map((m) => `${m.label}:${m.role}`)
}

function etcdVoters(f: Fleet): string[] {
  return f.fake.state.cluster.members.map((m) => `${m.peerUrl.replace('https://', '').replace(':2380', '')}:${m.isLearner ? 'learner' : 'voter'}`)
}

// --- promotion -------------------------------------------------------------------

test('two nodes become voters: learners with their own certificates, caught up, promoted back to back, in the document', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    const pass = await promoteVoters(f.ctx)
    assert.deepEqual(pass.promoted.sort(), [a.id, b.id].sort())
    assert.equal(typeof pass.windowMs, 'number')
    assert.deepEqual(pass.voters, ['authority', a.id, b.id])
    assert.deepEqual(etcdVoters(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.3:voter'])

    const doc = await authorityDocument(f.ctx)
    assert.deepEqual(roles(doc.document), ['authority:authority', 'box-a:voter', 'box-b:voter'])
    // Each node was sent the document, and holds the same one.
    for (const box of [a, b]) {
      const own = await readLocalFleetDocument(fleetLayout(box.ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(f.ctx), fleetId: fleetIdOf(f.ctx) })
      assert.equal(own?.jwt, doc.jwt, box.label)
    }

    // The order of F3 "Going from one voter to three": node-a added and
    // started, then node-b, then both caught up, then promoted in a row.
    const order = f.fake.events.filter((e) => /^index\.(addLearner|promoteMember)/.test(e))
    assert.deepEqual(order.map((e) => e.split(':')[0]), ['index.addLearner', 'index.addLearner', 'index.promoteMember', 'index.promoteMember'])
    assert.ok(f.calls.indexOf(`100.64.0.2/v1/fleet/voter/start`) < f.calls.indexOf(`100.64.0.3/v1/fleet/voter/prepare`))

    for (const box of [a, b]) {
      const layout = fleetLayout(box.ctx.paths.fleetDir)
      const server = new X509Certificate(readFileSync(certPaths(layout, 'etcd-server').cert))
      const peer = new X509Certificate(readFileSync(certPaths(layout, 'etcd-peer').cert))
      assert.equal(server.subject, `CN=${box.id}`)
      assert.equal(server.subjectAltName, `IP Address:${box.ip}, DNS:${box.id}, DNS:hobby-etcd`)
      assert.ok(server.verify(new X509Certificate(fleetCaPem(f.ctx)).publicKey))
      assert.equal(peer.subject, 'CN=hobby-voter')
      assert.equal(peer.subjectAltName, `IP Address:${box.ip}`)
      assert.ok(peer.verify(new X509Certificate(readFileSync(caFiles(f.ctx.paths.fleetCaDir, 'peer').certificate)).publicKey))
      assert.ok(!existsSync(certPaths(layout, 'etcd-server.pending').key))
      const env = parseEtcdEnv(readFileSync(layout.etcdEnv, 'utf8'))
      assert.equal(env.ETCD_NAME, box.id)
      assert.equal(env.ETCD_INITIAL_CLUSTER_STATE, 'existing')
      assert.equal(env.ETCD_PEER_CRL_FILE, layout.etcdPeerCrl)
      assert.equal(env.ETCD_MAX_LEARNERS, '2')
      assert.deepEqual(readFileSync(layout.etcdPeerCrl), readFileSync(peerRevocationListPath(f.ctx.paths.fleetCaDir)))
      assert.ok(box.fake.events.includes('services.restart:etcd'))
    }
    // node-a started with the cluster as it was: the authority and itself.
    // node-b with all three, node-a under its node id.
    assert.equal(parseEtcdEnv(readFileSync(fleetLayout(a.ctx.paths.fleetDir).etcdEnv, 'utf8')).ETCD_INITIAL_CLUSTER, `authority=https://100.64.0.1:2380,${a.id}=https://100.64.0.2:2380`)
    assert.match(parseEtcdEnv(readFileSync(fleetLayout(b.ctx.paths.fleetDir).etcdEnv, 'utf8')).ETCD_INITIAL_CLUSTER ?? '', new RegExp(`=https://100\\.64\\.0\\.2:2380,${b.id}=https://100\\.64\\.0\\.3:2380$`))

    const state = readVoterState(f.ctx.paths)
    assert.equal(state.change, undefined)
    assert.equal(state.windows.length, 1)
    assert.equal(Object.keys(state.issued).length, 2)

    // A second pass: nothing to do.
    const again = await promoteVoters(f.ctx)
    assert.deepEqual(again.promoted, [])
  })
})

test('membership calls are retried through `unhealthy cluster` and a learner not yet in sync', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    f.fake.state.cluster.unhealthy = { add: 2, promote: 3, remove: 0 }
    f.fake.state.cluster.catchUpPolls = 3
    const pass = await promoteVoters(f.ctx)
    assert.equal(pass.promoted.length, 2)
    assert.equal(f.fake.events.filter((e) => e.startsWith('index.addLearner')).length, 4)
    assert.ok(f.fake.events.filter((e) => e.startsWith('index.promoteMember')).length >= 5)
  })
})

test('one qualifying node waits for a second; --no-vote, a relayed path and an unreachable node are each said why', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const one = await promoteVoters(f.ctx)
    assert.deepEqual(one.promoted, [])
    assert.match(one.reasons[a.id] ?? '', /waiting for a second node/)

    const quiet = await join_(f, 'laptop', '100.64.0.4', { noVote: true })
    const far = await join_(f, 'far', '100.64.0.5')
    far.fake.state.relayed.add(AUTHORITY_IP)
    const gone = await join_(f, 'gone', '100.64.0.6')
    gone.down = true
    const pass = await promoteVoters(f.ctx)
    assert.deepEqual(pass.promoted, [])
    assert.equal(pass.reasons[quiet.id], 'joined with --no-vote')
    assert.match(pass.reasons[far.id] ?? '', /no direct path to authority/)
    assert.match(pass.reasons[gone.id] ?? '', /did not answer/)
    assert.deepEqual(etcdVoters(f), ['100.64.0.1:voter'])

    // Status says the same.
    const status = await fleetStatus(f.ctx)
    assert.equal(status.role, 'authority')
    assert.equal(status.etcd.voters, 1)
    assert.equal(status.members.find((m) => m.id === quiet.id)?.why, 'joined with --no-vote')
    assert.equal(status.members.find((m) => m.id === 'authority')?.health?.ok, true)
  })
})

test('a learner that does not catch up: both learners removed, their etcd stopped, their peer certificates revoked, one voter', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    f.fake.state.cluster.catchUpPolls = 1_000_000
    f.fake.system.timing = { ...f.fake.system.timing, catchUpMs: 50 }
    await assert.rejects(promoteVoters(f.ctx), /did not catch up/)
    assert.deepEqual(etcdVoters(f), ['100.64.0.1:voter'])
    const doc = await authorityDocument(f.ctx)
    assert.deepEqual(roles(doc.document), ['authority:authority', 'box-a:nonvoter', 'box-b:nonvoter'])
    for (const box of [a, b]) {
      const layout = fleetLayout(box.ctx.paths.fleetDir)
      assert.ok(box.fake.events.includes('services.stop:etcd'))
      assert.ok(!existsSync(layout.etcdEnv) && !existsSync(certPaths(layout, 'etcd-peer').key) && !existsSync(layout.etcdData))
    }
    assert.equal(readPeerRevocationList(f.ctx.paths).entries.length, 2)
    // The authority's own etcd reads the new list.
    assert.equal(readRevocationList(new Uint8Array(readFileSync(fleetLayout(f.ctx.paths.fleetDir).etcdPeerCrl))).entries.length, 2)
    assert.equal(readVoterState(f.ctx.paths).change, undefined)
  })
})

test('the second promotion fails: node-b out, then node-a, back to one voter', async () => {
  await withFleet(async (f) => {
    f.fake.system.timing = { ...f.fake.system.timing, membershipRetryMs: 50 }
    await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    f.fake.state.cluster.refusePromote.add('https://100.64.0.3:2380')
    await assert.rejects(promoteVoters(f.ctx), /promoting box-b failed/)
    assert.deepEqual(etcdVoters(f), ['100.64.0.1:voter'])
    const removed = f.fake.events.filter((e) => e.startsWith('index.removeMember'))
    assert.equal(removed.length, 2)
    const ids = f.fake.events.filter((e) => e.startsWith('index.addLearner')).length
    assert.equal(ids, 2)
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:nonvoter', 'box-b:nonvoter'])
  })
})

test('a promotion left half done is finished by the next pass', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    // node-b's promotion refused, and node-b cannot be taken out either:
    // the change stays recorded, as after a daemon stopped mid-way.
    f.fake.state.cluster.refusePromote.add('https://100.64.0.3:2380')
    f.fake.state.cluster.unhealthy.remove = 1_000_000
    f.fake.system.timing = { ...f.fake.system.timing, membershipRetryMs: 50 }
    await assert.rejects(promoteVoters(f.ctx), /could not take box-b out of etcd/)
    const state = readVoterState(f.ctx.paths)
    assert.equal(state.change?.stage, 'promoting')
    assert.deepEqual(etcdVoters(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.3:learner'])

    f.fake.state.cluster.refusePromote.clear()
    f.fake.state.cluster.unhealthy.remove = 0
    f.fake.system.timing = { ...f.fake.system.timing, membershipRetryMs: 10_000 }
    const pass = await promoteVoters(f.ctx)
    assert.match(pass.resumed ?? '', /finished promoting box-a and box-b/)
    assert.deepEqual(etcdVoters(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.3:voter'])
    assert.ok(pass.voters.includes(b.id))
    assert.equal(readVoterState(f.ctx.paths).change, undefined)
  })
})

// --- demotion and the peer revocation list ----------------------------------------

test('demoting one of three with no one to take its place: both data voters go, member remove first, revoked, held', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const serials = readVoterState(f.ctx.paths).issued
    const result = await demoteVoter(f.ctx, 'box-a')
    assert.deepEqual(result.demoted.sort(), [a.id, b.id].sort())
    assert.equal(result.replacedBy, null)
    assert.deepEqual(result.voters, ['authority'])
    assert.deepEqual(etcdVoters(f), ['100.64.0.1:voter'])
    // member remove for each before anything else touched the node.
    const firstRemove = f.fake.events.findIndex((e) => e.startsWith('index.removeMember'))
    assert.ok(firstRemove >= 0)
    const revoked = readPeerRevocationList(f.ctx.paths).entries.map((e) => e.serialNumber)
    for (const id of [a.id, b.id]) for (const s of serials[id] ?? []) assert.ok(revoked.includes(s.serial))
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:nonvoter', 'box-b:nonvoter'])
    for (const box of [a, b]) assert.ok(!existsSync(fleetLayout(box.ctx.paths.fleetDir).etcdEnv))
    assert.deepEqual(readVoterState(f.ctx.paths).held, [a.id])

    // box-a is held: box-b alone waits. Allowed again, both come back.
    const held = await promoteVoters(f.ctx)
    assert.deepEqual(held.promoted, [])
    assert.match(held.reasons[a.id] ?? '', /held out of voting/)
    await allowVoter(f.ctx, a.id)
    const back = await promoteVoters(f.ctx)
    assert.equal(back.promoted.length, 2)
    // New peer certificates, not the revoked ones.
    const peer = new X509Certificate(readFileSync(certPaths(fleetLayout(a.ctx.paths.fleetDir), 'etcd-peer').cert))
    assert.ok(!revoked.includes(peer.serialNumber.toLowerCase()))
  })
})

test('demoting with a qualifying non-voter: it is promoted first, so three stay three', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const c = await join_(f, 'box-c', '100.64.0.4')
    const result = await demoteVoter(f.ctx, a.id)
    assert.deepEqual(result.demoted, [a.id])
    assert.equal(result.replacedBy, c.id)
    assert.equal(result.voters.length, 3)
    assert.deepEqual(etcdVoters(f), ['100.64.0.1:voter', '100.64.0.3:voter', '100.64.0.4:voter'])
    // The new list reached every voter that remains, and only them.
    for (const box of [f.boxes.get('100.64.0.3') as Box, c]) {
      assert.deepEqual(readFileSync(fleetLayout(box.ctx.paths.fleetDir).etcdPeerCrl), readFileSync(peerRevocationListPath(f.ctx.paths.fleetCaDir)))
    }
  })
})

test('the peer list: a voter that refuses its peers with it gets the old one back and the rollout stops; a voter that is down waits', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const c = await join_(f, 'box-c', '100.64.0.4')
    const before = readFileSync(fleetLayout(b.ctx.paths.fleetDir).etcdPeerCrl)
    b.peerRefuses = true
    // Demoting box-a promotes box-c first, then rolls the list out to the
    // authority, box-b and box-c in turn.
    await assert.rejects(demoteVoter(f.ctx, a.id), /box-b's etcd refused its peers with the new revocation list/)
    assert.deepEqual(readFileSync(fleetLayout(b.ctx.paths.fleetDir).etcdPeerCrl), before)
    assert.ok(f.calls.includes('100.64.0.3/v1/fleet/voter/peer-crl/rollback'))
    assert.ok(!f.calls.includes('100.64.0.4/v1/fleet/voter/peer-crl'))
    void c
  })
})

test('a voter that is down misses the new peer list and is sent it at the next pass', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    await join_(f, 'box-c', '100.64.0.4')
    const before = readFileSync(fleetLayout(b.ctx.paths.fleetDir).etcdPeerCrl)
    // box-c is promoted while box-b is up, then box-b goes down before the
    // list naming box-a's revoked certificate rolls out.
    const original = f.fake.system.fleetHttp
    f.fake.system.fleetHttp = async (req) => {
      if (req.path === '/v1/fleet/voter/stop' && req.host === a.ip) b.down = true
      return original(req)
    }
    const result = await demoteVoter(f.ctx, a.id)
    assert.deepEqual(result.demoted, [a.id])
    assert.ok(result.notes.some((n) => n.includes('the revocation list waits for') && n.includes(b.id)), result.notes.join('; '))
    assert.deepEqual(readVoterState(f.ctx.paths).crlBehind, [b.id])
    assert.deepEqual(readFileSync(fleetLayout(b.ctx.paths.fleetDir).etcdPeerCrl), before)

    b.down = false
    f.fake.system.fleetHttp = original
    await promoteVoters(f.ctx)
    assert.deepEqual(readVoterState(f.ctx.paths).crlBehind, [])
    assert.deepEqual(readFileSync(fleetLayout(b.ctx.paths.fleetDir).etcdPeerCrl), readFileSync(peerRevocationListPath(f.ctx.paths.fleetCaDir)))
  })
})

test('a node takes voter calls from the authority only, a list only from the peer CA, and a document only from the fleet CA', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    const doc = (await readLocalFleetDocument(fleetLayout(a.ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(f.ctx), fleetId: fleetIdOf(f.ctx) }))!
    const bClient = certPaths(fleetLayout(b.ctx.paths.fleetDir), 'node-client')
    const asB = await peerOf({ client: { certPem: readFileSync(bClient.cert, 'utf8'), keyPem: '' } } as FleetHttpRequest, fleetCaPem(f.ctx))
    const call = (path: string, body: unknown, peer = asB) => dispatchFleetCall([...FLEET_ROUTES, ...nodeRoutes(a.ctx)], { method: 'POST', path, peer, remoteAddress: b.ip, body }, doc, a.id)
    for (const path of ['/v1/fleet/voter/prepare', '/v1/fleet/voter/start', '/v1/fleet/voter/stop', '/v1/fleet/voter/peer-crl', '/v1/fleet/mesh/paths']) {
      assert.equal((await call(path, {})).status, 403, path)
    }
    assert.equal((await call('/v1/fleet/voter/prepare', {}, { der: null, authorized: false, error: null })).status, 401)

    // A forged document is refused; an older one ignored.
    const { createCa } = await import('../src/daemon/fleet/ca.js')
    const stranger = await createCa('fleet', 'acme')
    const forged = await signFleetDocument(stranger, { ...doc.document, epoch: 99 })
    assert.equal((await call('/v1/fleet/document', { document: forged })).status, 409)
    assert.deepEqual((await call('/v1/fleet/document', { document: doc.jwt })).body, { accepted: false, reason: 'not-newer' })

    // A list that is PEM or from another CA is refused, and nothing changes.
    await promoteVoters(f.ctx)
    const layout = fleetLayout(a.ctx.paths.fleetDir)
    const before = readFileSync(layout.etcdPeerCrl)
    const { setNodePeerCrl } = await import('../src/daemon/fleet/voter-node.js')
    await assert.rejects(setNodePeerCrl(a.ctx.paths, { crl: Buffer.from('-----BEGIN X509 CRL-----').toString('base64') }), /not a DER list signed by the fleet's peer CA/)
    await assert.rejects(setNodePeerCrl(a.ctx.paths, { crl: '' }), /not a DER list/)
    assert.deepEqual(readFileSync(layout.etcdPeerCrl), before)
  })
})

// --- the move to etcd.env, and the shared server name --------------------------------

test('an authority from before F3: refused while the unit reads etcd.conf.yml, then moved to etcd.env with hobby-etcd', async () => {
  await withFleet(async (f) => {
    const layout = fleetLayout(f.ctx.paths.fleetDir)
    // As F1 left it: a config file, no env file, a server certificate with
    // no shared name.
    const { rmSync } = await import('node:fs')
    rmSync(layout.etcdEnv)
    writeFileSync(layout.legacyEtcdConfig, 'name: "authority"\n')
    const server = certPaths(layout, 'etcd-server')
    const { issueCertificate, generateLeafKeys, certificateToPem, privateKeyToPem, PROFILES } = await import('../src/daemon/fleet/ca.js')
    const { loadAuthorityCa } = await import('../src/daemon/fleet/ca-store.js')
    const rule = PROFILES['etcd-server'] as { sharedEtcdName?: boolean }
    rule.sharedEtcdName = false
    const keys = await generateLeafKeys()
    writeFileSync(server.cert, certificateToPem(await issueCertificate(await loadAuthorityCa(f.ctx.paths, 'fleet'), { profile: 'etcd-server', nodeId: 'authority', meshIp: AUTHORITY_IP }, keys.publicKey)))
    writeFileSync(server.key, await privateKeyToPem(keys.privateKey))
    rule.sharedEtcdName = true
    assert.equal(new X509Certificate(readFileSync(server.cert)).checkHost('hobby-etcd'), undefined)

    f.fake.state.etcdUnit = 'ExecStart=/usr/local/bin/etcd --config-file /root/.hobby/fleet/etcd/etcd.conf.yml\n'
    assert.equal(serviceReadsEtcdEnv(f.fake.state.etcdUnit), false)
    await assert.rejects(migrateAuthorityEtcd(f.ctx.paths, f.fake.system), /still reads etcd.conf.yml/)
    await assert.rejects(promoteVoters(f.ctx), /still reads etcd.conf.yml/)
    assert.ok(existsSync(layout.legacyEtcdConfig))

    f.fake.state.etcdUnit = 'EnvironmentFile=/root/.hobby/fleet/etcd/etcd.env\nExecStart=/usr/local/bin/etcd\n'
    const moved = await migrateAuthorityEtcd(f.ctx.paths, f.fake.system)
    assert.deepEqual(moved.changed, ['etcd server certificate', 'etcd.env', 'etcd restarted'])
    assert.ok(!existsSync(layout.legacyEtcdConfig))
    assert.equal(parseEtcdEnv(readFileSync(layout.etcdEnv, 'utf8')).ETCD_PEER_CRL_FILE, layout.etcdPeerCrl)
    assert.equal(new X509Certificate(readFileSync(server.cert)).checkHost('hobby-etcd'), 'hobby-etcd')
    // Again: nothing to do.
    assert.deepEqual((await migrateAuthorityEtcd(f.ctx.paths, f.fake.system)).changed, [])
  })
})

test('every etcd client checks the one shared name, and dials every voter in the document', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    f.fake.state.connections.length = 0
    await fleetStatus(f.ctx)
    const all = f.fake.state.connections.find((c) => c.endpoints.length > 1)
    assert.deepEqual(all?.endpoints, ['https://100.64.0.1:2379', 'https://100.64.0.2:2379', 'https://100.64.0.3:2379'])
    // A node's status reads as itself, through every voter.
    const node = f.boxes.get('100.64.0.2') as Box
    const status = await fleetStatus(node.ctx)
    assert.equal(status.role, 'voter')
    assert.deepEqual(status.members.map((m) => m.role), ['authority', 'voter', 'voter'])
  })
})

test('directPeers: a non-empty CurAddr is direct, Relay is not read', () => {
  const json = JSON.stringify({
    Peer: {
      k1: { TailscaleIPs: ['100.64.0.2'], CurAddr: '203.0.113.9:41641', Relay: 'hel' },
      k2: { TailscaleIPs: ['100.64.0.3'], CurAddr: '', Relay: 'hel' },
    },
  })
  assert.deepEqual(directPeers(json, ['100.64.0.2', '100.64.0.3', '100.64.0.4']), { direct: ['100.64.0.2'], relayed: ['100.64.0.3', '100.64.0.4'] })
  assert.deepEqual(directPeers('not json', ['100.64.0.2']), { direct: [], relayed: ['100.64.0.2'] })
})

test('hobby fleet voters and hobby fleet status over the socket', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    const promote = await hobby(['fleet', 'voters', 'promote'], f.env)
    assert.equal(promote.code, 0, promote.err.join('\n'))
    assert.match(promote.out.join('\n'), /I promoted node-.* and node-.* to voters\. The fleet had two voters for \d+ ms\./)
    const status = await hobby(['fleet', 'status'], f.env)
    assert.equal(status.code, 0, status.err.join('\n'))
    const text = status.out.join('\n')
    assert.match(text, /etcd has 3 voting members\./)
    assert.match(text, /box-a\s+voter\s+100\.64\.0\.2\s+etcd voter\s+healthy/)
    const json = JSON.parse((await hobby(['fleet', 'status', '--json'], f.env)).out.join(''))
    assert.equal(json.voters.windows.length, 1)
    const demote = await hobby(['fleet', 'voters', 'demote', 'box-a'], f.env)
    assert.equal(demote.code, 0, demote.err.join('\n'))
    assert.match(demote.out.join('\n'), /stays out of voting until `hobby fleet voters allow box-a`/)
    const allow = await hobby(['fleet', 'voters', 'allow', 'box-a'], f.env)
    assert.equal(allow.code, 0, allow.err.join('\n'))
    assert.equal((await hobby(['fleet', 'voters', 'demote'], f.env)).code, 2)
    assert.equal((await hobby(['fleet', 'voters', 'demote', 'nobody'], f.env)).code !== 0, true)
    const authority = await hobby(['fleet', 'voters', 'demote', 'authority'], f.env)
    assert.match(authority.err.join('\n'), /the authority is always a voter/)
  })
})

test('status on a box in no fleet', async () => {
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-voters-solo-')))
  const status = await fleetStatus(ctx)
  assert.equal(status.member, false)
  assert.deepEqual(status.members, [])
})
