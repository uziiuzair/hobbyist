// The independent review of F6, leaving and removing (2026-12-24): each
// finding that was real, reproduced here first on the fleet of fakes in
// fleet-harness.ts and then fixed. S1 to S9 are the review's should-fix
// findings and M1 to M9 its minor ones. What changed and why is in the
// spec's "After the F6 review" items.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { HobbyError } from '@hobby.sh/core'
import type { Api } from '../src/cli/client.js'
import type { DaemonContext } from '../src/daemon/context.js'
import { updateFleetDocument } from '../src/daemon/fleet/authority.js'
import { readPeerRevocationList } from '../src/daemon/fleet/ca-store.js'
import { readLocalFleetDocument, type FleetDocument } from '../src/daemon/fleet/document.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import { reconcileIndex, refreshDocumentFromVoters } from '../src/daemon/fleet/index-loop.js'
import { fleetSelf } from '../src/daemon/fleet/index-node.js'
import { nameKey, nameValue } from '../src/daemon/fleet/index-view.js'
import { claimJoin, createInvite, sweepMeshNodes } from '../src/daemon/fleet/invites.js'
import { joinFleet } from '../src/daemon/fleet/join.js'
import { isLeaving, leaveFleet } from '../src/daemon/fleet/leave.js'
import { FLEET_ROUTES, authorityRoutes, dispatchFleetCall } from '../src/daemon/fleet/listener.js'
import { repairNames } from '../src/daemon/fleet/names-repair.js'
import { finishRemovals, forgetProjects, leaveMember, leaveMeshDue, readRemovals, removeNode, setAfterLeave, type RemovalRecord } from '../src/daemon/fleet/removal.js'
import { fleetStatus } from '../src/daemon/fleet/status.js'
import { decodeJoinToken } from '../src/daemon/fleet/token.js'
import { promoteVoters, readVoterState, saveVoterState } from '../src/daemon/fleet/voters.js'
import { createApi, createApp } from '../src/index.js'
import { fakeFleet } from './fleet-fakes.js'
import { AUTHORITY_IP, authorityDocument, fleetCaPem, fleetIdOf, hobby, join_, onMesh, peerOf, wireNode, withFleet, type Box, type Fleet } from './fleet-harness.js'
import { buildContext } from './identity-helpers.js'

// The mesh step of a leave runs when a test says, not on a timer. The one
// test of the timer itself puts it back.
setAfterLeave(() => {})

async function on<T>(box: { ctx: DaemonContext }, fn: (api: Api, env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  await mkdir(box.ctx.paths.home, { recursive: true })
  const server = createServer(createApp(box.ctx))
  await new Promise<void>((resolve) => server.listen(box.ctx.paths.socketPath, () => resolve()))
  try {
    return await fn(createApi(box.ctx.paths.socketPath), { HOBBY_HOME: box.ctx.paths.home })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const make = (box: { ctx: DaemonContext }, name: string): Promise<string> => on(box, async (api) => (await api.createProject(name)).project.id)

const roles = (doc: FleetDocument): string[] => doc.members.map((m) => `${m.label}:${m.role}`)

function etcdMembers(f: Fleet): string[] {
  return f.fake.state.cluster.members.map((m) => `${m.peerUrl.replace('https://', '').replace(':2380', '')}:${m.isLearner ? 'learner' : 'voter'}`)
}

// The authority's own calls and the ones it made to nodes, in one log.
function watch(f: Fleet): string[] {
  const log = f.fake.events
  const http = f.fake.system.fleetHttp
  f.fake.system.fleetHttp = async (req) => {
    log.push(`http:${req.host}:${req.port}${req.path}`)
    return http(req)
  }
  return log
}

const later = (ms: number): Date => new Date(Date.now() + ms)

function stuckFile(box: Box): string {
  return join(dirname(box.ctx.paths.fleetDir), 'fleet-tailnet-left.json')
}

// --- S1 ---------------------------------------------------------------------------

for (const how of ['remove', 'leave'] as const) {
  test(`S1: with no one to take its place, a ${how} takes the second voter out of etcd back to back, before any other step`, async () => {
    await withFleet(async (f) => {
      const a = await join_(f, 'box-a', '100.64.0.2')
      const b = await join_(f, 'box-b', '100.64.0.3')
      await promoteVoters(f.ctx)
      assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.3:voter'])
      const log = watch(f)
      const from = log.length
      // Everything after the member step fails for now.
      f.fake.failAt.add(`index.removeNodeUser:${b.id}`)
      await assert.rejects(how === 'remove' ? removeNode(f.ctx, 'box-b') : leaveFleet(b.ctx))
      // Stopped there, the fleet is at one voter, not at two.
      assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter'])
      const did = log.slice(from)
      const removes = did.flatMap((e, i) => (e.startsWith('index.removeMember:') ? [i] : []))
      assert.equal(removes.length, 2, did.join('\n'))
      // Back to back: nothing but a connection closing and opening between.
      assert.deepEqual(did.slice((removes[0] as number) + 1, removes[1]).filter((e) => e !== 'index.open' && e !== 'index.close'), [])
      assert.ok((removes[1] as number) < did.findIndex((e) => e.startsWith('index.removeNodeUser:')))

      f.fake.failAt.delete(`index.removeNodeUser:${b.id}`)
      if (how === 'leave') await leaveFleet(b.ctx)
      else assert.deepEqual(await finishRemovals(f.ctx), ['finished removing box-b'])
      assert.equal(f.fake.events.filter((e) => e.startsWith('index.removeMember:')).length, 2)
      assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:nonvoter'])
      const record = readRemovals(f.ctx.paths)[0]
      assert.deepEqual(record?.alsoDemoted, [a.id])
      const state = readVoterState(f.ctx.paths)
      assert.deepEqual([state.held, Object.keys(state.issued)], [[], []])
      assert.equal(readPeerRevocationList(f.ctx.paths).entries.length, 2)
    })
  })
}

test('S1: five voters become three the same way, and the one that goes with it is the last data voter', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    const c = await join_(f, 'box-c', '100.64.0.4')
    const d = await join_(f, 'box-d', '100.64.0.5')
    await promoteVoters(f.ctx)
    await promoteVoters(f.ctx)
    assert.equal(etcdMembers(f).filter((m) => m.endsWith(':voter')).length, 5)
    const log = watch(f)
    const from = log.length
    const result = await removeNode(f.ctx, 'box-b')
    assert.deepEqual(result.alsoDemoted, [d.id])
    assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.4:voter'])
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:voter', 'box-c:voter', 'box-d:nonvoter'])
    const did = log.slice(from)
    const removes = did.flatMap((e, i) => (e.startsWith('index.removeMember:') ? [i] : []))
    assert.equal(removes.length, 2)
    assert.deepEqual(did.slice((removes[0] as number) + 1, removes[1]).filter((e) => e !== 'index.open' && e !== 'index.close'), [])
    // The peer list reached the voters that are left, and not the node cut off.
    assert.ok(did.includes(`http:${a.ip}:7438/v1/fleet/voter/peer-crl`) && did.includes(`http:${c.ip}:7438/v1/fleet/voter/peer-crl`))
    assert.ok(!did.includes(`http:${b.ip}:7438/v1/fleet/voter/peer-crl`) && !did.includes(`http:${b.ip}:7438/v1/fleet/voter/stop`))
    assert.equal(readPeerRevocationList(f.ctx.paths).entries.length, 2)
  })
})

// --- S2 ---------------------------------------------------------------------------

test('S2: removing a node whose promotion was committed in etcd and not yet in the document does not end with two voters', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    // The state a daemon killed between the two promotes and the document left.
    await updateFleetDocument(f.fake.system, f.ctx.paths, AUTHORITY_IP, fleetIdOf(f.ctx), (d) => {
      for (const m of d.members) if (m.role === 'voter') m.role = 'nonvoter'
      return true
    })
    const state = readVoterState(f.ctx.paths)
    state.change = { kind: 'add', nodes: [a.id, b.id], stage: 'promoting', startedAt: new Date().toISOString() }
    saveVoterState(f.ctx.paths, state)
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:nonvoter', 'box-b:nonvoter'])

    const result = await removeNode(f.ctx, 'box-b')
    assert.equal(result.finished, true)
    assert.equal(result.wasVoter, true)
    assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter'])
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:nonvoter'])
    assert.deepEqual(result.alsoDemoted, [a.id])
  })
})

// --- S3 ---------------------------------------------------------------------------

test('S3: leave --force leaves a tailscaled that is on somebody else\'s tailnet alone, and notes no login as the fleet\'s', async () => {
  await withFleet(async (f) => {
    const b = await join_(f, 'box-b', '100.64.0.3')
    await removeNode(f.ctx, 'box-b')
    // The operator logged tailscaled in to their own tailnet to reach the box.
    b.fake.state.backend = 'Running'
    b.fake.state.nodeKey = 'nodekey:the-operators-own'
    b.fake.state.meshIp = '100.99.0.9'
    // And were it asked to log out, it would fail for a reason of its own.
    b.fake.failAt.add('tailscale.logout')
    const forced = await leaveFleet(b.ctx, { force: true })
    assert.ok(!b.fake.events.includes('tailscale.logout'), 'it logged out of a tailnet that is not the fleet\'s')
    assert.equal(b.fake.state.backend, 'Running')
    assert.match(forced.notes.join('\n'), /tailscaled is logged in to a tailnet that is not this fleet's, so I left it as it is/)
    assert.ok(!existsSync(stuckFile(b)))
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
    // The next join asks before it replaces that login.
    b.fake.failAt.delete('tailscale.logout')
    const { token } = await createInvite(f.ctx, {})
    await assert.rejects(joinFleet(b.ctx, { token, label: 'box-b' }), /logged in to a tailnet/)
  })
})

test('S3: the note of a login this box could not give back is taken only while tailscaled is stopped, and goes once a join is on the mesh', async () => {
  await withFleet(async (f) => {
    const b = await join_(f, 'box-b', '100.64.0.3')
    await removeNode(f.ctx, 'box-b')
    const forced = await leaveFleet(b.ctx, { force: true })
    assert.match(forced.notes.join('\n'), /authkey already used/)
    assert.equal(b.fake.state.backend, 'Stopped')
    assert.ok(existsSync(stuckFile(b)))
    // The same key in any other state is asked about.
    ;(b.fake.state as { backend: string }).backend = 'Starting'
    const first = await createInvite(f.ctx, {})
    await assert.rejects(joinFleet(b.ctx, { token: first.token, label: 'box-b' }), /logged in to a tailnet/)
    b.fake.state.backend = 'Stopped'
    const second = await createInvite(f.ctx, {})
    await joinFleet(b.ctx, { token: second.token, label: 'box-b' })
    assert.ok(!existsSync(stuckFile(b)), 'the note outlived the join that used it')
  })
})

// --- S4 ---------------------------------------------------------------------------

test('S4: a sweep queued behind a leave does not take the node off the mesh before it has the answer', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    f.fake.system.timing.leaveGraceMs = 30_000
    // The minute sweep fires while the authority is working on the leave.
    let sweep: Promise<string[]> | null = null
    const push = f.fake.events.push.bind(f.fake.events)
    f.fake.events.push = (...x: string[]) => {
      if (sweep === null && x.some((e) => e.startsWith('index.removeNodeUser'))) sweep = finishRemovals(f.ctx)
      return push(...x)
    }
    const result = await leaveFleet(b.ctx)
    assert.ok(sweep !== null)
    assert.deepEqual(await sweep, [])
    assert.deepEqual(result.notes, [])
    assert.ok(b.fake.events.includes('tailscale.logout'))
    // The node logged out by itself; Headscale's node waits out the grace.
    assert.ok(onMesh(f, b.ip))
    assert.ok(!f.fake.events.some((e) => e.startsWith('headscale.deleteNode')))
    assert.deepEqual(await sweepMeshNodes(f.ctx), [])
    assert.deepEqual(await finishRemovals(f.ctx, later(29_000)), [])
    assert.deepEqual(await finishRemovals(f.ctx, later(31_000)), ['finished the leave of box-b'])
    assert.ok(!onMesh(f, b.ip))
  })
})

test('S4: the mesh sweep leaves a leaving node alone while the authority is still working on its leave', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    f.fake.system.timing.leaveGraceMs = 30_000
    // A sweep tick lands after the document step, before the answer.
    let swept: string[] | null = null
    const http = f.fake.system.fleetHttp
    f.fake.system.fleetHttp = async (req) => {
      if (swept === null && req.path === '/v1/fleet/document' && !(await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id)) swept = await sweepMeshNodes(f.ctx)
      return http(req)
    }
    const result = await leaveFleet(b.ctx)
    assert.deepEqual(swept, [])
    assert.deepEqual(result.notes, [])
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
    // Once the grace is over the mesh sweep is behind the leave's own step,
    // as before.
    assert.deepEqual(await sweepMeshNodes(f.ctx, later(29_000)), [])
    assert.equal((await sweepMeshNodes(f.ctx, later(31_000))).length, 1)
    assert.ok(!onMesh(f, b.ip))
    assert.deepEqual(await finishRemovals(f.ctx, later(31_000)), ['finished the leave of box-b'])
  })
})

test('S4: the real timer takes the node off the mesh after the grace, with nothing stubbed', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    f.fake.system.timing.leaveGraceMs = 150
    setAfterLeave(null)
    try {
      const at: { answered?: number; loggedOut?: number; deleted?: number } = {}
      const logout = b.fake.system.tailscale.logout.bind(b.fake.system.tailscale)
      b.fake.system.tailscale.logout = async () => {
        at.loggedOut = Date.now()
        await logout()
      }
      const deleteNode = f.fake.system.headscale.deleteNode.bind(f.fake.system.headscale)
      f.fake.system.headscale.deleteNode = async (id) => {
        at.deleted = Date.now()
        await deleteNode(id)
      }
      const result = await leaveFleet(b.ctx)
      at.answered = Date.now()
      assert.deepEqual(result.notes, [])
      assert.ok(onMesh(f, b.ip))
      for (let i = 0; i < 100 && onMesh(f, b.ip); i++) await new Promise((resolve) => setTimeout(resolve, 25))
      assert.ok(!onMesh(f, b.ip), 'the timer never ran the mesh step')
      assert.ok((at.loggedOut ?? Infinity) <= (at.deleted ?? 0))
      assert.ok((at.deleted ?? 0) - (at.loggedOut ?? 0) >= 100, JSON.stringify(at))
      assert.deepEqual(readRemovals(f.ctx.paths).map((r) => r.finishedAt !== undefined), [true])
    } finally {
      setAfterLeave(() => {})
    }
  })
})

test('S4: a leave that was never answered keeps its node on the mesh for fifteen minutes, not for ever, and a remove waits for nothing', () => {
  const at = '2026-12-24T10:00:00.000Z'
  const record: RemovalRecord = { id: 'node-x', label: 'box-x', meshAddress: '100.64.0.9', kind: 'leave', wasVoter: false, fingerprints: [], headscaleNodes: null, dropIdentity: false, startedAt: at, done: ['replacement', 'member', 'index', 'document'], outAt: at }
  const after = (minutes: number): Date => new Date(Date.parse(at) + minutes * 60_000)
  assert.equal(leaveMeshDue(record, 30_000, after(14)), false)
  assert.equal(leaveMeshDue(record, 30_000, after(15)), true)
  assert.equal(leaveMeshDue({ ...record, answeredAt: after(2).toISOString() }, 30_000, after(2.4)), false)
  assert.equal(leaveMeshDue({ ...record, answeredAt: after(2).toISOString() }, 30_000, after(2.5)), true)
  assert.equal(leaveMeshDue({ ...record, kind: 'remove' }, 30_000, after(0)), true)
})

// --- S5 and S6 --------------------------------------------------------------------

test('S5: a name pointed at a removed node with no record behind it is a conflict that names repair clears, not ownerGone', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await make(b, 'blog')
    await removeNode(f.ctx, 'box-b')
    // Any member's etcd role can write any name.
    f.fake.state.etcd.kv.set(nameKey('payroll'), nameValue('made-up', b.id))
    const status = await fleetStatus(f.ctx)
    assert.deepEqual(status.index?.ownerGone.map((p) => p.name), ['blog'])
    assert.deepEqual(status.index?.conflicts.map((c) => c.name), ['payroll'])
    assert.match(status.index?.conflicts[0]?.reason ?? '', /box-b, which was removed from the fleet and left no record of it/)
    const plan = await repairNames(f.ctx)
    assert.deepEqual(plan.changes.map((c) => [c.name, c.to]), [['payroll', null]])
    await repairNames(f.ctx, plan.changes.map(({ fromLabel: _f, toLabel: _t, lastSeenLabel: _l, ...change }) => change))
    assert.deepEqual((await fleetStatus(f.ctx)).index?.conflicts, [])
    await make(a, 'payroll')
    // The real one is untouched by the repair.
    assert.deepEqual((await fleetStatus(f.ctx)).index?.ownerGone.map((p) => p.name), ['blog'])
  })
})

test('S6: a removed node\'s record holds its name with the name key gone, for a create and for a join', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await make(b, 'blog')
    await removeNode(f.ctx, 'box-b')
    // Any member's etcd role can delete any name.
    f.fake.state.etcd.kv.delete(nameKey('blog'))
    assert.deepEqual((await fleetStatus(a.ctx)).index?.ownerGone.map((p) => p.name), ['blog'])
    await assert.rejects(make(a, 'blog'), (err: unknown) => err instanceof HobbyError && err.code === 'name_taken' && /blog is still held for box-b, which was removed/.test(err.message) && /forget-projects box-b/.test(err.hint ?? ''))
    assert.deepEqual((await fleetStatus(a.ctx)).index?.ownerGone.map((p) => p.name), ['blog'])

    // A box that brings a project of that name is refused the same way.
    const { token } = await createInvite(f.ctx, {})
    const fake = fakeFleet({ meshIp: '100.64.0.5', meshOf: f.fake, clusterOf: f.fake })
    fake.state.installed.delete('headscale')
    wireNode(f, fake)
    const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-f6-')))
    ctx.fleetSystem = fake.system
    await make({ ctx }, 'blog')
    await assert.rejects(joinFleet(ctx, { token, label: 'box-e' }), /the project name blog is taken in the fleet/)

    // Forgotten, it is free.
    await forgetProjects(f.ctx, 'box-b', await forgetProjects(f.ctx, 'box-b'))
    await make(a, 'blog')
  })
})

// --- S7 ---------------------------------------------------------------------------

for (const how of ['remove', 'leave'] as const) {
  test(`S7: after a ${how}, the node's spent invite cannot be resumed to put it back`, async () => {
    await withFleet(async (f) => {
      await join_(f, 'box-a', '100.64.0.2')
      const { token } = await createInvite(f.ctx, {})
      const fake = fakeFleet({ meshIp: '100.64.0.3', meshOf: f.fake, clusterOf: f.fake })
      fake.state.installed.delete('headscale')
      wireNode(f, fake)
      const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-f6-')))
      ctx.fleetSystem = fake.system
      const joined = await joinFleet(ctx, { token, label: 'box-b' })
      const b: Box = { ctx, fake, ip: '100.64.0.3', label: 'box-b', id: joined.node.id }
      f.boxes.set(b.ip, b)
      // What the box still holds: the secret it joined with and its requests.
      const kept = JSON.parse(readFileSync(fleetLayout(ctx.paths.fleetDir).join, 'utf8')) as { requests: { client: string; listener: string } }
      const resume = { secret: decodeJoinToken(token).secret, label: 'box-b', requests: kept.requests, projects: [], org: null, assertionKey: null }

      if (how === 'remove') await removeNode(f.ctx, 'box-b')
      else await leaveFleet(b.ctx)
      const etcd = f.fake.state.etcd
      assert.ok(!etcd.users.includes(b.id))

      // From its old mesh address, on the route that asks for no certificate.
      const answer = await claimJoin(f.ctx, b.ip, resume)
      assert.equal(answer.status, 409, JSON.stringify(answer.body))
      assert.match(JSON.stringify(answer.body), /was taken out of the fleet/)
      assert.ok(!(await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id))
      assert.ok(!etcd.users.includes(b.id) && !etcd.roles.includes(b.id))

      // And were the invite's state lost, its revoked certificate says the same.
      const file = fleetLayout(f.ctx.paths.fleetDir).invites
      const invites = JSON.parse(readFileSync(file, 'utf8')) as { invites: Array<{ state: string; claim?: { nodeId: string } }> }
      const own = invites.invites.find((i) => i.claim?.nodeId === b.id)
      assert.equal(own?.state, 'removed')
      if (own !== undefined) own.state = 'joined'
      writeFileSync(file, JSON.stringify(invites))
      const second = await claimJoin(f.ctx, b.ip, resume)
      assert.equal(second.status, 409, JSON.stringify(second.body))
      assert.match(JSON.stringify(second.body), /its certificate is revoked/)
      assert.ok(!(await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id))
      assert.ok(!etcd.users.includes(b.id))
    })
  })
}

// --- S8 ---------------------------------------------------------------------------

test('S8: a leave that fails after the document step still answers that the node is out, and the sweep finishes the rest', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    const c = await join_(f, 'box-c', '100.64.0.4')
    f.fake.state.relayed.add(c.ip)
    await promoteVoters(f.ctx)
    f.fake.state.relayed.clear()
    // box-a's etcd refuses its peers with the new list: the crl step throws.
    a.peerRefuses = true
    const result = await leaveFleet(b.ctx)
    assert.equal(result.authorityKnows, true)
    assert.match(result.notes.join('\n'), /the authority has taken this box out and still has to finish: crl: /)
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
    assert.ok(!(await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id))
    const open = readRemovals(f.ctx.paths)[0]
    assert.equal(open?.finishedAt, undefined)
    assert.match(open?.waiting ?? '', /^crl: /)
    a.peerRefuses = false
    assert.deepEqual(await finishRemovals(f.ctx), ['finished the leave of box-b'])
    assert.ok(!onMesh(f, b.ip))
  })
})

test('S8: asked again by a request that was already past the certificate check, the authority answers the same', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    // The first answer is lost.
    const http = b.fake.system.fleetHttp
    let lost = false
    b.fake.system.fleetHttp = async (req) => {
      const response = await http(req)
      if (req.path === '/v1/fleet/leave' && !lost) {
        lost = true
        throw new HobbyError('runtime_unavailable', 'socket hang up (fake)')
      }
      return response
    }
    await assert.rejects(leaveFleet(b.ctx), /could not ask the authority/)
    // A second request that queued behind the first on the voter lock: its
    // certificate was checked against the document that still listed it.
    const again = await leaveMember(f.ctx, b.id, {})
    assert.equal(again.status, 200)
    assert.deepEqual([(again.body as { left: boolean }).left, (again.body as { node: string }).node], [true, b.id])
    assert.equal((again.body as { document: string }).document, (await authorityDocument(f.ctx)).jwt)
    // A node that never left gets no such answer.
    await assert.rejects(leaveMember(f.ctx, 'node-00000000-0000-4000-8000-000000000000', {}), /is not a data node of this fleet/)
    // And once the leave is finished and the mesh closed, it is the same.
    await finishRemovals(f.ctx)
    assert.equal((await leaveMember(f.ctx, b.id, {})).status, 200)
  })
})

test('S8: "already out" is read from what the listener says of the certificate, not from the words of a message', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    const layout = fleetLayout(b.ctx.paths.fleetDir)
    const client = { certPem: readFileSync(join(layout.certsDir, 'node-client.crt'), 'utf8'), keyPem: '' }
    // Some other 403 whose words happen to say "revoked".
    const http = b.fake.system.fleetHttp
    b.fake.system.fleetHttp = async (req) => (req.path === '/v1/fleet/leave' ? { status: 403, body: { error: { code: 'forbidden', message: 'the proxy in front revoked this request' } } } : http(req))
    await assert.rejects(leaveFleet(b.ctx), /the authority did not take this box out/)
    assert.ok(existsSync(b.ctx.paths.fleetDir))
    b.fake.system.fleetHttp = http

    // The listener's own refusal of a revoked certificate says which it is.
    await removeNode(f.ctx, 'box-b')
    const refused = await dispatchFleetCall(
      [...FLEET_ROUTES, ...authorityRoutes(f.ctx)],
      { method: 'POST', path: '/v1/fleet/leave', peer: await peerOf({ host: AUTHORITY_IP, port: 7438, method: 'POST', path: '/v1/fleet/leave', caPem: fleetCaPem(f.ctx), expect: 'authority', client }, fleetCaPem(f.ctx)), remoteAddress: b.ip, body: {} },
      await authorityDocument(f.ctx),
      'authority'
    )
    assert.equal(refused.status, 403)
    assert.equal((refused.body as { error: { certificate?: string } }).error.certificate, 'revoked')
  })
})

// --- S9 ---------------------------------------------------------------------------

const majorityStop = (err: unknown): boolean => err instanceof HobbyError && (/do not hold a majority/.test(err.message) || /hobby fleet recover/.test(err.hint ?? ''))

test('S9: a label that reads like an etcd error does not turn a failed member remove into "no majority"', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'connection-1', '100.64.0.3')
    await promoteVoters(f.ctx)
    const member = f.fake.state.cluster.members.find((m) => m.peerUrl.includes(b.ip))
    f.fake.failAt.add(`index.removeMember:${member?.id ?? ''}`)
    const err = await removeNode(f.ctx, 'connection-1').then(
      () => null,
      (e: unknown) => e
    )
    assert.ok(err instanceof HobbyError)
    assert.ok(!majorityStop(err), `${err.message} / ${err.hint ?? ''}`)
    assert.match(err.message, /removing connection-1 failed/)
  })
})

test('S9: a member remove that times out while the other voters answer is not "no majority", and nothing says to recover', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    f.fake.system.timing.membershipRetryMs = 0
    // What a leader that drops its own removal looks like from outside.
    const open = f.fake.system.openIndex
    f.fake.system.openIndex = (conn) => ({
      ...open(conn),
      removeMember: async () => {
        throw new Error('etcdserver: request timed out')
      },
    })
    const err = await removeNode(f.ctx, 'box-b').then(
      () => null,
      (e: unknown) => e
    )
    assert.ok(err instanceof HobbyError)
    assert.ok(!majorityStop(err), `${err.message} / ${err.hint ?? ''}`)
    assert.match(err.message, /request timed out/)
    assert.match(readRemovals(f.ctx.paths)[0]?.waiting ?? '', /^member: /)
    f.fake.system.openIndex = open
    assert.equal((await removeNode(f.ctx, 'box-b')).finished, true)
  })
})

test('S9: the authority\'s own etcd being down is said as that, not as "no majority"', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    f.fake.state.running.delete('etcd')
    const err = await removeNode(f.ctx, 'box-b').then(
      () => null,
      (e: unknown) => e
    )
    assert.ok(err instanceof HobbyError)
    assert.ok(!majorityStop(err), `${err.message} / ${err.hint ?? ''}`)
    assert.match(err.message, /this authority's own etcd does not answer/)
    f.fake.state.running.add('etcd')
    assert.equal((await removeNode(f.ctx, 'box-b')).finished, true)
  })
})

test('S9: with the other voters really silent it is "no majority", and the message counts who answered', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    f.fake.system.timing.membershipRetryMs = 0
    const member = f.fake.state.cluster.members.find((m) => m.peerUrl.includes(a.ip))
    assert.ok(member)
    member.started = false
    const open = f.fake.system.openIndex
    f.fake.system.openIndex = (conn) => ({
      ...open(conn),
      removeMember: async () => {
        throw new Error('etcdserver: request timed out')
      },
    })
    const err = await removeNode(f.ctx, 'box-b').then(
      () => null,
      (e: unknown) => e
    )
    assert.ok(err instanceof HobbyError)
    assert.ok(majorityStop(err))
    assert.match(err.message, /1 of the 3 voters answers/)
    assert.match(err.message, /box-a/)
  })
})

// --- M1 ---------------------------------------------------------------------------

test('M1: forget-projects still takes a node off the removed list when the index holds nothing of it any more', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await make(b, 'blog')
    await removeNode(f.ctx, 'box-b')
    // Its keys went some other way: a run that stopped between deleting
    // them and the document, or another node deleting its names.
    const etcd = f.fake.state.etcd
    for (const key of [...etcd.kv.keys()]) if (key.includes(b.id) || key === nameKey('blog')) etcd.kv.delete(key)
    assert.deepEqual((await authorityDocument(f.ctx)).document.removed.map((r) => r.label), ['box-b'])
    const plan = await forgetProjects(f.ctx, 'box-b')
    assert.deepEqual([plan.keys, plan.listed], [0, true])
    // Asked, not waved through as "nothing to do".
    const unsure = await hobby(['fleet', 'forget-projects', 'box-b'], f.env)
    assert.equal(unsure.code, 1, unsure.out.join('\n'))
    assert.match(unsure.out.join('\n'), /The index holds nothing of box-b any more, and the fleet document still lists it as removed/)
    const yes = await hobby(['fleet', 'forget-projects', 'box-b', '--yes'], f.env)
    assert.equal(yes.code, 0, yes.err.join('\n'))
    assert.deepEqual((await authorityDocument(f.ctx)).document.removed, [])
    // And with nothing listed and nothing held, nothing is asked.
    const nothing = await hobby(['fleet', 'forget-projects', b.id], f.env)
    assert.equal(nothing.code, 0)
    assert.match(nothing.out.join('\n'), /I changed nothing/)
  })
})

// --- M2 ---------------------------------------------------------------------------

test('M2: a box cannot join under the label of a removed node whose projects are still in the index', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await make(b, 'blog')
    await removeNode(f.ctx, 'box-b')
    await assert.rejects(join_(f, 'box-b', '100.64.0.5'), /the label box-b is still listed for a node that was removed from the fleet/)
    await forgetProjects(f.ctx, 'box-b', await forgetProjects(f.ctx, 'box-b'))
    await join_(f, 'box-b', '100.64.0.6')
  })
})

// --- M4 ---------------------------------------------------------------------------

test('M4: the authority is asked whether it will take the leave before anything is released', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await make(b, 'blog')
    // The authority's document names box-b the identity node; the one
    // box-b holds is older and does not.
    await updateFleetDocument(f.fake.system, f.ctx.paths, AUTHORITY_IP, fleetIdOf(f.ctx), (draft) => {
      draft.identity = { node: b.id, assertionKey: 'key-of-box-b' }
    })
    const etcd = f.fake.state.etcd
    await assert.rejects(leaveFleet(b.ctx), (err: unknown) => err instanceof HobbyError && err.code === 'conflict' && /identity node/.test(err.message) && /nothing on this box or in the index was changed/.test(err.hint ?? ''))
    assert.ok(!isLeaving(b.ctx.paths))
    assert.ok(etcd.kv.has(nameKey('blog')), 'its names were released before the authority agreed')
    assert.deepEqual(readRemovals(f.ctx.paths), [])
    // An authority that does not know the question is asked nothing more.
    const http = b.fake.system.fleetHttp
    b.fake.system.fleetHttp = async (req) => (req.path === '/v1/fleet/leave/check' ? { status: 404, body: { error: { code: 'not_found', message: 'unknown route' } } } : http(req))
    await leaveFleet(b.ctx, { dropIdentity: true })
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
  })
})

// --- M5 ---------------------------------------------------------------------------

test('M5: a logged-out tailscaled is said as "removed, or logged out some other way", with what to check first', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    // Logged out by something other than a removal: the authority lists it still.
    b.fake.state.backend = 'NeedsLogin'
    const mesh = await on(b, (_api, env) => hobby(['fleet', 'status'], env))
    assert.match(mesh.err.join('\n'), /This box was removed from the fleet acme, or its tailscaled was logged out of the fleet's mesh some other way/)
    assert.match(mesh.err.join('\n'), /`hobby fleet status` on the authority says whether it still lists this box/)
    // Shown the document that no longer lists it, there is no "or".
    await removeNode(f.ctx, 'box-b')
    const { acceptPushedDocument } = await import('../src/daemon/fleet/voter-node.js')
    await acceptPushedDocument(b.ctx.paths, { document: (await authorityDocument(f.ctx)).jwt })
    const sure = await on(b, (_api, env) => hobby(['fleet', 'status'], env))
    assert.match(sure.err.join('\n'), /This box was removed from the fleet acme: the fleet document no longer lists this box\./)
    assert.doesNotMatch(sure.err.join('\n'), /some other way/)
  })
})

// --- M6 ---------------------------------------------------------------------------

test('M6: the member step does not take out an etcd member whose address another member holds now', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    // Stopped after the mesh step, as a removal with no majority is.
    f.fake.failAt.add('index.memberList')
    await assert.rejects(removeNode(f.ctx, 'box-b'))
    f.fake.failAt.delete('index.memberList')
    assert.deepEqual(readRemovals(f.ctx.paths)[0]?.done, ['mesh'])
    // Days later Headscale has handed the address on, and the box that got
    // it is a member and a voter at it.
    await updateFleetDocument(f.fake.system, f.ctx.paths, AUTHORITY_IP, fleetIdOf(f.ctx), (draft) => {
      draft.members.push({ id: 'node-00000000-0000-4000-8000-00000000000d', label: 'box-d', meshAddress: b.ip, role: 'voter', certFingerprints: ['d'.repeat(64)], joinedAt: new Date().toISOString() })
    })
    const before = f.fake.events.length
    const result = await removeNode(f.ctx, 'box-b')
    assert.equal(result.finished, true)
    assert.deepEqual(f.fake.events.slice(before).filter((e) => e.startsWith('index.removeMember:')), [])
    assert.match(result.notes.join('\n'), /the etcd member at 100\.64\.0\.3 is box-d's now, so I left it/)
    assert.equal(etcdMembers(f).length, 3)
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:voter', 'box-d:voter'])
    void a
  })
})

// --- M7 ---------------------------------------------------------------------------

test('M7: a leave deletes only the Headscale nodes that were the node\'s when it began', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    f.fake.system.timing.leaveGraceMs = 30_000
    await leaveFleet(b.ctx)
    const own = f.fake.state.nodes.find((n) => n.ipAddresses.includes(b.ip))
    assert.ok(own)
    assert.deepEqual(readRemovals(f.ctx.paths)[0]?.headscaleNodes, [own.id])
    // Within the grace the box logged out, Headscale dropped its node, and
    // the next box to join was given the address. It is not a member yet.
    const invite = await createInvite(f.ctx, {})
    const key = f.fake.state.keys.find((k) => k.key === decodeJoinToken(invite.token).authKey)
    f.fake.state.nodes = f.fake.state.nodes.filter((n) => n.id !== own.id)
    f.fake.state.nodes.push({ id: '99', name: 'box-e', givenName: 'box-e', ipAddresses: [b.ip], user: 'fleet', preAuthKeyId: key?.id ?? null })
    assert.deepEqual(await finishRemovals(f.ctx, later(31_000)), ['finished the leave of box-b'])
    assert.ok(f.fake.state.nodes.some((n) => n.id === '99'), 'the joiner that got the address was deleted')
    assert.ok(!f.fake.events.some((e) => e.startsWith('headscale.deleteNode')))
  })
})

// --- M9 ---------------------------------------------------------------------------

test('M9: a node asks its voters for the fleet document at the same time, and still keeps the newest', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    const c = await join_(f, 'box-c', '100.64.0.4')
    f.fake.state.relayed.add(c.ip)
    await promoteVoters(f.ctx)
    await reconcileIndex(c.ctx)
    // box-c misses a new document.
    c.down = true
    const newer = await updateFleetDocument(f.fake.system, f.ctx.paths, AUTHORITY_IP, fleetIdOf(f.ctx), () => true)
    c.down = false
    // Every voter's read is held until all three have been asked: asked one
    // after another, the first would wait for ever.
    const open = c.fake.system.openIndex
    let asked = 0
    let waited = false
    let release: () => void = () => {}
    const all = new Promise<void>((resolve) => (release = resolve))
    c.fake.system.openIndex = (conn) => {
      const admin = open(conn)
      return {
        ...admin,
        readPrefix: async (prefix) => {
          if (++asked === 3) release()
          await Promise.race([all, new Promise<void>((resolve) => setTimeout(() => ((waited = true), resolve()), 1_000))])
          return admin.readPrefix(prefix)
        },
      }
    }
    const self = await fleetSelf(c.ctx)
    assert.ok(self)
    assert.ok((await refreshDocumentFromVoters(c.ctx, self)) >= 1)
    assert.equal(asked, 3)
    assert.equal(waited, false, 'the voters were asked one after another')
    const held = await readLocalFleetDocument(fleetLayout(c.ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(f.ctx), fleetId: fleetIdOf(f.ctx) })
    assert.equal(held?.jwt, newer.jwt)
    void a
    void b
  })
})

// --- D1 ---------------------------------------------------------------------------
// Found by scripts/fleet-f0/95-leave-in-docker.sh once the second voter went
// out in the member step: an address Headscale has deleted is a black hole,
// not a refusal, and an etcd call that dials it first spends its whole
// deadline there.

test('D1: after the mesh step the authority dials no etcd at the address it has just cut off', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const open = f.fake.system.openIndex
    let cut = false
    const dialled: string[] = []
    f.fake.system.openIndex = (conn) => {
      if (cut) dialled.push(...conn.endpoints)
      return open(conn)
    }
    const remove = f.fake.system.headscale.deleteNode
    f.fake.system.headscale.deleteNode = async (id) => {
      await remove(id)
      cut = true
    }
    await removeNode(f.ctx, 'box-b')
    assert.ok(dialled.length > 0)
    assert.deepEqual(dialled.filter((e) => e.includes(b.ip)), [])
    // And with the removal finished, nothing is held back.
    assert.deepEqual(readRemovals(f.ctx.paths).filter((r) => r.finishedAt === undefined), [])
  })
})
