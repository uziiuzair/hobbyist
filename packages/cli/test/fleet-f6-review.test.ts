// The independent review of F6, leaving and removing (2026-12-24): each
// finding that was real, reproduced here first on the fleet of fakes in
// fleet-harness.ts and then fixed. S1 to S9 are the review's should-fix
// findings and M1 to M9 its minor ones. What changed and why is in the
// spec's "After the F6 review" items.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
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
import type { FleetDocument } from '../src/daemon/fleet/document.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import { nameKey, nameValue } from '../src/daemon/fleet/index-view.js'
import { claimJoin, createInvite, sweepMeshNodes } from '../src/daemon/fleet/invites.js'
import { joinFleet } from '../src/daemon/fleet/join.js'
import { leaveFleet } from '../src/daemon/fleet/leave.js'
import { FLEET_ROUTES, authorityRoutes, dispatchFleetCall } from '../src/daemon/fleet/listener.js'
import { repairNames } from '../src/daemon/fleet/names-repair.js'
import { finishRemovals, forgetProjects, leaveMember, readRemovals, removeNode, setAfterLeave } from '../src/daemon/fleet/removal.js'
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


void hobby
