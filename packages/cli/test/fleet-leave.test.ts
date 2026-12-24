// Leaving and removing (ADR 0024; F6 of
// docs/fleet/specs/2026-11-23-mesh-and-membership-design.md): `hobby fleet
// leave` and `--force` on a data node (leave.ts), `hobby fleet remove` and
// `forget-projects` on the authority (removal.ts), each walked as a story
// and stopped part way, on the fleet of fakes in fleet-harness.ts. Headscale
// deleting a node closes the mesh on it there, as the real one does. The
// real binaries are in scripts/fleet-f0/95-leave-in-docker.sh.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { HobbyError } from '@hobby.sh/core'
import { updateFleetDocument } from '../src/daemon/fleet/authority.js'
import { readPeerRevocationList } from '../src/daemon/fleet/ca-store.js'
import { FLEET_DOCUMENT_KEY, readLocalFleetDocument, type FleetDocument } from '../src/daemon/fleet/document.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import { reconcileIndex, refreshDocumentFromVoters, startFleetIndex } from '../src/daemon/fleet/index-loop.js'
import { fleetSelf } from '../src/daemon/fleet/index-node.js'
import { liveKey, nameKey, nameValue, recordKey } from '../src/daemon/fleet/index-view.js'
import { createInvite, sweepMeshNodes } from '../src/daemon/fleet/invites.js'
import { joinFleet } from '../src/daemon/fleet/join.js'
import { isLeaving, leaveFleet, readLeaveRecord } from '../src/daemon/fleet/leave.js'
import { FLEET_ROUTES, authorityRoutes, dispatchFleetCall } from '../src/daemon/fleet/listener.js'
import { finishRemovals, forgetProjects, readRemovals, removeNode, setAfterLeave } from '../src/daemon/fleet/removal.js'
import { fleetStatus } from '../src/daemon/fleet/status.js'
import { demoteVoter, promoteVoters, readVoterState } from '../src/daemon/fleet/voters.js'
import { createApi, createApp } from '../src/index.js'
import type { Api } from '../src/cli/client.js'
import { AUTHORITY_IP, authorityDocument, fleetCaPem, fleetIdOf, hobby, join_, onMesh, peerOf, withFleet, type Box, type Fleet } from './fleet-harness.js'

// The mesh step of a leave runs when a test says, not on a timer.
setAfterLeave(() => {})

type Etcd = Fleet['fake']['state']['etcd']

async function on<T>(box: Pick<Box, 'ctx'>, fn: (api: Api, env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  await mkdir(box.ctx.paths.home, { recursive: true })
  if (existsSync(box.ctx.paths.socketPath)) return fn(createApi(box.ctx.paths.socketPath), { HOBBY_HOME: box.ctx.paths.home })
  const server = createServer(createApp(box.ctx))
  await new Promise<void>((resolve) => server.listen(box.ctx.paths.socketPath, () => resolve()))
  try {
    return await fn(createApi(box.ctx.paths.socketPath), { HOBBY_HOME: box.ctx.paths.home })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const make = (box: Box, name: string): Promise<string> => on(box, async (api) => (await api.createProject(name)).project.id)
const refused =
  (code: string, message: RegExp) =>
  (err: unknown): boolean =>
    err instanceof HobbyError && err.code === code && message.test(err.message)

// What the index holds, by key, with node ids made short.
function keys(f: Fleet, etcd: Etcd): string[] {
  const short = (text: string): string => {
    let out = text
    for (const box of f.boxes.values()) out = out.replaceAll(box.id, box.label)
    return out.replace(/projects\/[0-9a-f-]{36}/, 'projects/P')
  }
  return [...etcd.kv.keys()].filter((k) => k !== FLEET_DOCUMENT_KEY && !k.endsWith('/settlement')).map((k) => short(k.replace('/hobby/v1/', ''))).sort()
}

function roles(doc: FleetDocument): string[] {
  return doc.members.map((m) => `${m.label}:${m.role}`)
}

function etcdMembers(f: Fleet): string[] {
  return f.fake.state.cluster.members.map((m) => `${m.peerUrl.replace('https://', '').replace(':2380', '')}:${m.isLearner ? 'learner' : 'voter'}`)
}

async function nodeDocument(f: Fleet, box: Box) {
  return readLocalFleetDocument(fleetLayout(box.ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(f.ctx), fleetId: fleetIdOf(f.ctx) })
}

// One log of what the authority did, in order: its own calls and the ones
// it made to nodes.
function watch(f: Fleet): string[] {
  const log = f.fake.events
  const http = f.fake.system.fleetHttp
  f.fake.system.fleetHttp = async (req) => {
    log.push(`http:${req.host}:${req.port}${req.path}`)
    return http(req)
  }
  return log
}

const firstIndex = (log: readonly string[], pattern: RegExp): number => log.findIndex((e) => pattern.test(e))

async function threeNodes(fn: (t: { f: Fleet; a: Box; b: Box; c: Box; etcd: Etcd }) => Promise<void>): Promise<void> {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    const c = await join_(f, 'box-c', '100.64.0.4')
    await fn({ f, a, b, c, etcd: f.fake.state.etcd })
  })
}

// --- hobby fleet leave -------------------------------------------------------------

test('a node leaves: its records and names go, the authority takes it out and revokes it, and the box is a single box with its projects', async () => {
  await threeNodes(async ({ f, a, b, etcd }) => {
    const shop = await make(a, 'shop')
    await make(b, 'blog')
    b.ctx.store.rememberFleetOwner({ projectId: shop, nodeId: a.id, settledAt: 0 })
    const before = await authorityDocument(f.ctx)
    const fingerprint = before.document.members.find((m) => m.id === b.id)?.certFingerprints[0] as string
    const log = watch(f)
    const from = log.length

    const result = await leaveFleet(b.ctx)
    assert.equal(result.forced, false)
    assert.deepEqual(result.released, ['blog'])
    assert.equal(result.removeCommand, null)
    assert.equal(result.projects, 1)

    // The index: box-b's prefix and name are gone, box-a's untouched.
    assert.deepEqual(keys(f, etcd), ['names/shop', 'nodes/box-a/projects/P'])
    assert.ok(!etcd.users.includes(b.id) && !etcd.roles.includes(b.id))
    assert.ok(etcd.users.includes(a.id))

    // The document: out of the members, its certificate revoked until it expires.
    const doc = (await authorityDocument(f.ctx)).document
    assert.deepEqual(roles(doc), ['authority:authority', 'box-a:nonvoter', 'box-c:nonvoter'])
    assert.deepEqual(doc.revoked.map((r) => r.fingerprint), [fingerprint])
    assert.ok(Date.parse(doc.revoked[0]?.notAfter ?? '') > Date.now() + 300 * 24 * 3600 * 1000)
    assert.deepEqual(doc.removed, [])
    // The others were told.
    assert.equal((await nodeDocument(f, a))?.jwt, (await authorityDocument(f.ctx)).jwt)

    // The order on the authority: etcd user, then the document. The mesh is
    // last, after the answer, so the answer reaches the node.
    const did = log.slice(from)
    assert.ok(firstIndex(did, /^index\.removeNodeUser:/) < firstIndex(did, /^index\.putKey:\/hobby\/v1\/fleet$/))
    assert.equal(firstIndex(did, /^headscale\.deleteNode/), -1)
    assert.ok(onMesh(f, b.ip))
    assert.deepEqual(await finishRemovals(f.ctx), ['finished the leave of box-b'])
    assert.ok(!onMesh(f, b.ip))
    assert.deepEqual(readRemovals(f.ctx.paths).map((r) => [r.label, r.kind, r.finishedAt !== undefined]), [['box-b', 'leave', true]])
    assert.deepEqual(await finishRemovals(f.ctx), [])

    // The box: no fleet folder, no stamp, no remembered owners, logged out,
    // etcd stopped, and the project still there.
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
    assert.equal(b.ctx.store.getFleetStamp(), null)
    assert.deepEqual(b.ctx.store.listFleetOwners(), [])
    assert.equal(b.fake.state.backend, 'NeedsLogin')
    assert.ok(b.fake.events.includes('services.stop:etcd') && b.fake.events.includes('tailscale.logout'))
    assert.deepEqual(b.ctx.store.listProjects().map((p) => p.name), ['blog'])
    assert.equal((await fleetStatus(b.ctx)).member, false)
    assert.equal(await fleetSelf(b.ctx), null)

  })
})

test('a box that left makes projects by itself again, and can join again as a new node', async () => {
  await threeNodes(async ({ f, b, etcd }) => {
    await make(b, 'blog')
    await leaveFleet(b.ctx)
    await finishRemovals(f.ctx)
    // A single box: no index asked.
    await make(b, 'notes')
    assert.deepEqual(keys(f, etcd), [])
    // Joining again: a new invite, a new node id, its projects registered.
    const { token } = await createInvite(f.ctx, {})
    const again = await joinFleet(b.ctx, { token, label: 'box-b' })
    assert.notEqual(again.node.id, b.id)
    b.id = again.node.id
    await reconcileIndex(b.ctx)
    assert.deepEqual(keys(f, etcd), ['names/blog', 'names/notes', 'nodes/box-b/projects/P', 'nodes/box-b/projects/P'])
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:nonvoter', 'box-c:nonvoter', 'box-b:nonvoter'])
  })
})

test('a voter leaves with a non-voter ready: the replacement is promoted first, so three voters stay three', async () => {
  await threeNodes(async ({ f, a, b, c }) => {
    f.fake.state.relayed.add(c.ip)
    await promoteVoters(f.ctx)
    f.fake.state.relayed.clear()
    assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.3:voter'])
    const serial = readVoterState(f.ctx.paths).issued[b.id]?.[0]?.serial as string
    const log = watch(f)
    const from = log.length

    const result = await leaveFleet(b.ctx)
    assert.equal(result.replacedBy, c.id)
    assert.deepEqual(result.alsoDemoted, [])
    const did = log.slice(from)
    // Four voters before three: the promotion, then the member remove.
    assert.ok(firstIndex(did, /^index\.promoteMember:/) >= 0)
    assert.ok(firstIndex(did, /^index\.promoteMember:/) < firstIndex(did, /^index\.removeMember:/))
    assert.ok(firstIndex(did, /^index\.removeMember:/) < firstIndex(did, /^index\.removeNodeUser:/))
    assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.4:voter'])
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:voter', 'box-c:voter'])
    // Its peer certificate is on the list every voter that is left holds.
    assert.ok(readPeerRevocationList(f.ctx.paths).entries.some((e) => e.serialNumber === serial))
    assert.ok(did.includes(`http:${a.ip}:7438/v1/fleet/voter/peer-crl`) && did.includes(`http:${c.ip}:7438/v1/fleet/voter/peer-crl`))
    assert.equal(readVoterState(f.ctx.paths).issued[b.id], undefined)
    assert.ok(!existsSync(fleetLayout(b.ctx.paths.fleetDir).etcdDir))
  })
})

test('one of three voters leaves with no one to take its place: one more data voter stops voting, three become one, and it is not held', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const result = await leaveFleet(b.ctx)
    assert.equal(result.replacedBy, null)
    assert.deepEqual(result.alsoDemoted, [a.id])
    assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter'])
    assert.deepEqual(roles((await authorityDocument(f.ctx)).document), ['authority:authority', 'box-a:nonvoter'])
    const state = readVoterState(f.ctx.paths)
    assert.deepEqual(state.held, [])
    assert.deepEqual(Object.keys(state.issued), [])
    assert.equal(readPeerRevocationList(f.ctx.paths).entries.length, 2)
    // box-a's etcd was stopped and wiped by the authority, as any demotion.
    assert.ok(f.calls.includes(`${a.ip}/v1/fleet/voter/stop`))
  })
})

test('the leaving voter leads etcd: the member remove is retried through the election', async () => {
  await withFleet(async (f) => {
    await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    // What etcd answers while the others elect a new leader.
    f.fake.state.cluster.unhealthy.remove = 3
    await leaveFleet(b.ctx)
    assert.equal(f.fake.events.filter((e) => e.startsWith('index.removeMember:')).length >= 4, true)
    assert.ok(!etcdMembers(f).some((m) => m.startsWith(b.ip)))
  })
})

test('the authority cannot leave, forced or not', async () => {
  await withFleet(async (f) => {
    await assert.rejects(leaveFleet(f.ctx), refused('conflict', /the authority cannot leave its own fleet/))
    await assert.rejects(leaveFleet(f.ctx, { force: true }), refused('conflict', /the authority cannot leave/))
    assert.ok(existsSync(fleetLayout(f.ctx.paths.fleetDir).authorityRecord))
    const cli = await hobby(['fleet', 'leave'], f.env)
    assert.notEqual(cli.code, 0)
    assert.match(cli.err.join('\n'), /authority cannot leave/)
  })
})

test('a box in no fleet has nothing to leave', async () => {
  await withFleet(async (f) => {
    const b = await join_(f, 'box-b', '100.64.0.3')
    await leaveFleet(b.ctx)
    await assert.rejects(leaveFleet(b.ctx), refused('conflict', /not in a fleet/))
    await assert.rejects(leaveFleet(b.ctx, { force: true }), refused('conflict', /not in a fleet/))
  })
})

test('with the index or the authority out of reach nothing is changed, and the leave does not begin', async () => {
  await threeNodes(async ({ f, b, etcd }) => {
    await make(b, 'blog')
    etcd.cutOff.add(b.ip)
    await assert.rejects(leaveFleet(b.ctx), refused('runtime_unavailable', /could not reach the fleet's index, so this box has not left/))
    etcd.cutOff.delete(b.ip)
    const http = b.fake.system.fleetHttp
    b.fake.system.fleetHttp = async () => {
      throw new HobbyError('runtime_unavailable', 'connect ETIMEDOUT (fake)')
    }
    await assert.rejects(leaveFleet(b.ctx), (err: unknown) => refused('runtime_unavailable', /could not reach the authority/)(err) && /leave --force/.test((err as HobbyError).hint ?? ''))
    assert.ok(!isLeaving(b.ctx.paths))
    assert.deepEqual(keys(f, etcd), ['names/blog', 'nodes/box-b/projects/P'])
    b.fake.system.fleetHttp = http
    await leaveFleet(b.ctx)
    assert.deepEqual(keys(f, etcd), [])
  })
})

test('stopped after its records are out: nothing is registered again, making a project waits, and running it again finishes', async () => {
  await threeNodes(async ({ f, b, etcd }) => {
    await make(b, 'blog')
    b.ctx.fleetIndex = startFleetIndex(b.ctx, { tickMs: 3_600_000 })
    try {
      await b.ctx.fleetIndex.refresh()
      assert.ok(etcd.kv.has(liveKey(b.id)))
      // The authority's listener dies under the leave's own request.
      const http = b.fake.system.fleetHttp
      b.fake.system.fleetHttp = async (req) => {
        if (req.path === '/v1/fleet/leave') throw new HobbyError('runtime_unavailable', 'socket hang up (fake)')
        return http(req)
      }
      await assert.rejects(leaveFleet(b.ctx), refused('runtime_unavailable', /out of the fleet's index, and I could not ask the authority/))
      assert.deepEqual(readLeaveRecord(fleetLayout(b.ctx.paths.fleetDir))?.done, ['release'])
      assert.deepEqual(keys(f, etcd), [])
      // What the box does meanwhile: a daemon restart's first pass, the
      // minute's pass and a create all leave the index alone.
      const state = await b.ctx.fleetIndex.refresh()
      assert.equal(state.live, false)
      assert.match(state.error ?? '', /leaving its fleet/)
      await assert.rejects(reconcileIndex(b.ctx), refused('conflict', /leaving its fleet/))
      await assert.rejects(make(b, 'notes'), refused('conflict', /I will not make notes: this box is leaving its fleet/))
      assert.deepEqual(keys(f, etcd), [])
      const status = await fleetStatus(b.ctx)
      assert.deepEqual(status.leaving?.done, ['release'])
      assert.equal(status.removed, null)
      // Still a member to the authority.
      assert.ok((await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id))

      b.fake.system.fleetHttp = http
      const result = await leaveFleet(b.ctx)
      assert.deepEqual(result.released, ['blog'])
      assert.ok(!existsSync(b.ctx.paths.fleetDir))
      assert.ok(!(await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id))
      assert.equal(b.ctx.fleetIndex.state().stamp, null)
    } finally {
      await b.ctx.fleetIndex.close()
    }
  })
})

test('the answer is lost after the authority took the box out: run again, the authority refuses the revoked certificate, and the leave finishes', async () => {
  await threeNodes(async ({ f, b }) => {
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
    await assert.rejects(leaveFleet(b.ctx), refused('runtime_unavailable', /could not ask the authority/))
    assert.ok(!(await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id))
    assert.ok(existsSync(b.ctx.paths.fleetDir))
    // Before the authority has deleted it from Headscale, it still reaches
    // the listener, which now refuses it.
    const result = await leaveFleet(b.ctx)
    assert.deepEqual(result.notes, ['the authority had taken this box out already'])
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
  })
})

test('the answer is lost and the mesh is closed already: the box says to finish with --force, which prints the remove command because it holds no proof', async () => {
  await threeNodes(async ({ f, b }) => {
    const http = b.fake.system.fleetHttp
    b.fake.system.fleetHttp = async (req) => {
      const response = await http(req)
      if (req.path === '/v1/fleet/leave') {
        await finishRemovals(f.ctx)
        throw new HobbyError('runtime_unavailable', 'socket hang up (fake)')
      }
      return response
    }
    await assert.rejects(leaveFleet(b.ctx), refused('runtime_unavailable', /could not ask the authority/))
    await assert.rejects(leaveFleet(b.ctx), (err: unknown) => err instanceof HobbyError && /leave --force` finishes here/.test(err.hint ?? ''))
    const status = await fleetStatus(b.ctx)
    assert.match(status.removed ?? '', /mesh no longer knows this box/)
    const forced = await leaveFleet(b.ctx, { force: true })
    assert.equal(forced.forced, true)
    // It cannot know the authority finished, so it says what to check.
    assert.equal(forced.removeCommand, 'hobby fleet remove box-b')
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
    // And that command, run on the authority, says it is done.
    assert.equal((await removeNode(f.ctx, 'box-b')).already, true)
  })
})

test('the last local step fails part way: what could not be done is said, the box is still out, and nothing is left to run again', async () => {
  await threeNodes(async ({ f, b }) => {
    b.fake.failAt.add('tailscale.logout')
    b.fake.failAt.add('services.stop:etcd')
    const result = await leaveFleet(b.ctx)
    assert.equal(result.notes.length, 2)
    assert.match(result.notes.join('\n'), /etcd was not stopped/)
    assert.match(result.notes.join('\n'), /tailscale logout said/)
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
    assert.equal(b.ctx.store.getFleetStamp(), null)
    await finishRemovals(f.ctx)
    assert.ok(!onMesh(f, b.ip))
  })
})

test('leave --force on a box that cannot reach its fleet: only the box changes, it prints the remove command, and that command finishes the job', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    await make(b, 'blog')
    const etcd = f.fake.state.etcd
    etcd.cutOff.add(b.ip)
    b.fake.system.fleetHttp = async () => {
      throw new HobbyError('runtime_unavailable', 'connect ETIMEDOUT (fake)')
    }
    const before = (await authorityDocument(f.ctx)).jwt
    const forced = await on(b, (_api, env) => hobby(['fleet', 'leave', '--force'], env))
    assert.equal(forced.code, 0, forced.err.join('\n'))
    assert.match(forced.err.join('\n'), /hobby fleet remove box-b/)
    assert.match(forced.out.join('\n'), /Its project keeps running, and it is a single box again/)
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
    assert.equal(b.ctx.store.getFleetStamp(), null)
    // The fleet knows nothing of it: a voter that disappeared this way is
    // still an etcd member, and its records are still there.
    assert.equal((await authorityDocument(f.ctx)).jwt, before)
    assert.equal(etcdMembers(f).length, 3)
    assert.deepEqual(keys(f, etcd), ['names/blog', 'nodes/box-b/projects/P'])

    const removed = await removeNode(f.ctx, 'box-b')
    assert.equal(removed.wasVoter, true)
    assert.deepEqual(removed.alsoDemoted, [a.id])
    assert.deepEqual(removed.ownerGone, ['blog'])
    assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter'])
  })
})

test('leave --force on a join that never finished drops it, with no remove command', async () => {
  await withFleet(async (f) => {
    const b = await join_(f, 'box-b', '100.64.0.3')
    const file = fleetLayout(b.ctx.paths.fleetDir).join
    const record = JSON.parse(readFileSync(file, 'utf8')) as { done: string[] }
    writeFileSync(file, JSON.stringify({ ...record, done: ['keys', 'mesh'] }))
    await assert.rejects(leaveFleet(b.ctx), refused('conflict', /started joining the fleet acme and did not finish/))
    const forced = await leaveFleet(b.ctx, { force: true })
    assert.equal(forced.removeCommand, null)
    assert.ok(!existsSync(b.ctx.paths.fleetDir))
  })
})

test('the identity node is refused unless --drop-identity, which clears it in the new document', async () => {
  await threeNodes(async ({ f, a, b }) => {
    // No join makes an identity node yet (ADR 0026 Phase E): the document
    // is given one here, as the authority will write it.
    const pushed = await updateFleetDocument(f.fake.system, f.ctx.paths, AUTHORITY_IP, fleetIdOf(f.ctx), (draft) => {
      draft.identity = { node: b.id, assertionKey: 'key-of-box-b' }
    })
    await reconcileIndex(b.ctx)
    assert.equal((await nodeDocument(f, b))?.jwt, pushed.jwt)
    await assert.rejects(leaveFleet(b.ctx), (err: unknown) => refused('conflict', /this box is the fleet's identity node/)(err) && /--drop-identity/.test((err as HobbyError).hint ?? ''))
    assert.ok(!isLeaving(b.ctx.paths))
    // The authority refuses too, whatever the box says of itself.
    const doc = await authorityDocument(f.ctx)
    const client = fleetLayout(b.ctx.paths.fleetDir).certsDir
    const asked = await dispatchFleetCall(
      [...FLEET_ROUTES, ...authorityRoutes(f.ctx)],
      { method: 'POST', path: '/v1/fleet/leave', peer: await peerOf({ client: { certPem: readFileSync(`${client}/node-client.crt`, 'utf8'), keyPem: '' } } as never, fleetCaPem(f.ctx)), remoteAddress: b.ip, body: {} },
      doc,
      'authority'
    )
    assert.equal(asked.status, 409)
    assert.equal((await authorityDocument(f.ctx)).document.identity?.node, b.id)

    await leaveFleet(b.ctx, { dropIdentity: true })
    const after = (await authorityDocument(f.ctx)).document
    assert.equal(after.identity, null)
    assert.ok(!after.members.some((m) => m.id === b.id))
    // A node that is not the identity node leaves it alone.
    void a
  })
})

test('one node can only ask to leave for itself, and a node that left is refused by the listener', async () => {
  await threeNodes(async ({ f, a, b }) => {
    const certOf = (box: Box): string => readFileSync(`${fleetLayout(box.ctx.paths.fleetDir).certsDir}/node-client.crt`, 'utf8')
    const bCert = certOf(b)
    await leaveFleet(b.ctx)
    const doc = await authorityDocument(f.ctx)
    const call = async (certPem: string, path: string, method: 'GET' | 'POST' = 'POST') =>
      dispatchFleetCall([...FLEET_ROUTES, ...authorityRoutes(f.ctx)], { method, path, peer: await peerOf({ client: { certPem, keyPem: '' } } as never, fleetCaPem(f.ctx)), remoteAddress: b.ip, body: {} }, doc, 'authority')
    const gone = await call(bCert, '/v1/fleet/health', 'GET')
    assert.equal(gone.status, 403)
    assert.match(JSON.stringify(gone.body), /revoked/)
    assert.equal((await call(bCert, '/v1/fleet/leave')).status, 403)
    // The route takes no node id: the caller's certificate is the node.
    assert.equal((await call(certOf(a), '/v1/fleet/leave/' + b.id)).status, 404)
  })
})

// --- hobby fleet remove ------------------------------------------------------------

test('removing a voter that is online: off the mesh first, then member remove, then its user and the document, then the peer list, then the voters rebalanced', async () => {
  await threeNodes(async ({ f, a, b, c, etcd }) => {
    f.fake.state.relayed.add(c.ip)
    await promoteVoters(f.ctx)
    f.fake.state.relayed.clear()
    await make(b, 'blog')
    const serial = readVoterState(f.ctx.paths).issued[b.id]?.[0]?.serial as string
    const fingerprint = (await authorityDocument(f.ctx)).document.members.find((m) => m.id === b.id)?.certFingerprints[0] as string
    const log = watch(f)
    const from = log.length

    const result = await removeNode(f.ctx, 'box-b')
    assert.deepEqual(result.done, ['mesh', 'member', 'index', 'document', 'crl', 'rebalance'])
    assert.equal(result.finished, true)
    assert.equal(result.replacedBy, c.id)
    assert.deepEqual(result.ownerGone, ['blog'])

    const did = log.slice(from)
    const at = {
      mesh: firstIndex(did, /^headscale\.deleteNode:/),
      member: firstIndex(did, /^index\.removeMember:/),
      user: firstIndex(did, /^index\.removeNodeUser:/),
      document: firstIndex(did, /^index\.putKey:\/hobby\/v1\/fleet$/),
      crl: firstIndex(did, /\/v1\/fleet\/voter\/peer-crl$/),
      rebalance: firstIndex(did, /^index\.addLearner:/),
    }
    assert.ok(Object.values(at).every((i) => i >= 0), JSON.stringify(at))
    assert.deepEqual(Object.values(at), [...Object.values(at)].sort((x, y) => x - y), JSON.stringify(at))
    // Nothing reached the node after the first step: not even a stop.
    assert.ok(!did.slice(at.mesh).some((e) => e.startsWith(`http:${b.ip}:`)))
    assert.ok(!onMesh(f, b.ip))

    assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.4:voter'])
    const doc = (await authorityDocument(f.ctx)).document
    assert.deepEqual(roles(doc), ['authority:authority', 'box-a:voter', 'box-c:voter'])
    assert.deepEqual(doc.revoked.map((r) => r.fingerprint), [fingerprint])
    assert.deepEqual(doc.removed.map((r) => [r.id, r.label]), [[b.id, 'box-b']])
    assert.ok(readPeerRevocationList(f.ctx.paths).entries.some((e) => e.serialNumber === serial))
    assert.ok(!etcd.users.includes(b.id) && !etcd.roles.includes(b.id))
    // Its records and names stay.
    assert.deepEqual(keys(f, etcd), ['names/blog', 'nodes/box-b/projects/P'])
    void a
  })
})

test('removing one of three voters with no one to take its place: the other data voter stops voting too', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const result = await removeNode(f.ctx, 'box-b')
    assert.deepEqual(result.alsoDemoted, [a.id])
    assert.deepEqual(result.voters, ['authority'])
    assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter'])
    assert.deepEqual(readVoterState(f.ctx.paths).held, [])
  })
})

test('no majority: the removal stops after the mesh step, points at hobby fleet recover, and running it again carries on', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await promoteVoters(f.ctx)
    const before = (await authorityDocument(f.ctx)).jwt
    // The other voters do not answer: the member list cannot be read, and
    // box-a's etcd, asked by itself, is silent (the F6 review, S9: "no
    // majority" is decided by who answers, so the test has to take a voter
    // away and not only fail the call).
    f.fake.failAt.add('index.memberList')
    const silent = f.fake.state.cluster.members.find((m) => m.peerUrl.includes(a.ip))
    assert.ok(silent)
    silent.started = false
    const stopped = (err: unknown): boolean =>
      err instanceof HobbyError && err.code === 'runtime_unavailable' && /box-b is off the mesh, and I could not take it out of etcd, because the voters that are left do not hold a majority/.test(err.message) && /hobby fleet recover/.test(err.hint ?? '') && /hobby fleet remove box-b` again/.test(err.hint ?? '')
    await assert.rejects(removeNode(f.ctx, b.id), stopped)
    assert.ok(!onMesh(f, b.ip))
    assert.equal((await authorityDocument(f.ctx)).jwt, before)
    assert.equal(etcdMembers(f).length, 3)
    assert.deepEqual(readRemovals(f.ctx.paths).map((r) => r.done), [['mesh']])
    const status = await fleetStatus(f.ctx)
    assert.deepEqual(status.removals.map((r) => [r.label, r.kind, r.done]), [['box-b', 'remove', ['mesh']]])
    assert.match(status.removals[0]?.waiting ?? '', /^member: .*majority/)
    // The sweep tries, says so once, and not again while nothing changes.
    assert.equal((await finishRemovals(f.ctx)).length, 0)
    await assert.rejects(removeNode(f.ctx, 'box-b'), stopped)
    assert.equal(f.fake.events.filter((e) => e.startsWith('headscale.deleteNode')).length, 1)

    // etcd refusing the change itself is the same stop.
    f.fake.failAt.delete('index.memberList')
    silent.started = true
    f.fake.system.timing.membershipRetryMs = 0
    f.fake.state.cluster.unhealthy.remove = 1
    await assert.rejects(removeNode(f.ctx, 'box-b'), stopped)

    // The majority is back (F7 will do this by a new cluster).
    f.fake.system.timing.membershipRetryMs = 10_000
    const result = await removeNode(f.ctx, 'box-b')
    assert.equal(result.finished, true)
    assert.ok(!(await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id))
    assert.deepEqual((await fleetStatus(f.ctx)).removals, [])
  })
})

test('stopped after each step in turn, a removal run again does each step once and ends the same', async () => {
  for (const failAt of ['index.removeNodeUser', 'index.putKey:/hobby/v1/fleet', 'fleetHttp-crl']) {
    await threeNodes(async ({ f, a, b, c }) => {
      f.fake.state.relayed.add(c.ip)
      await promoteVoters(f.ctx)
      f.fake.state.relayed.clear()
      const fail = failAt.startsWith('index.putKey') ? failAt : `${failAt}:${b.id}`
      if (failAt === 'fleetHttp-crl') a.peerRefuses = true
      else f.fake.failAt.add(fail)
      await assert.rejects(removeNode(f.ctx, 'box-b'), failAt)
      const half = readRemovals(f.ctx.paths)[0]
      assert.equal(half?.finishedAt, undefined, failAt)
      assert.ok(half?.done.includes('mesh'), failAt)
      a.peerRefuses = false
      f.fake.failAt.delete(fail)
      // By the minute sweep this time, not by the operator.
      assert.deepEqual(await finishRemovals(f.ctx), ['finished removing box-b'], failAt)
      assert.equal(f.fake.events.filter((e) => e.startsWith('headscale.deleteNode')).length, 1, failAt)
      assert.equal(f.fake.events.filter((e) => e.startsWith('index.removeMember:')).length, 1, failAt)
      const doc = (await authorityDocument(f.ctx)).document
      assert.deepEqual(roles(doc), ['authority:authority', 'box-a:voter', 'box-c:voter'], failAt)
      assert.equal(doc.revoked.length, 1, failAt)
      assert.deepEqual(etcdMembers(f), ['100.64.0.1:voter', '100.64.0.2:voter', '100.64.0.4:voter'], failAt)
      assert.equal(readPeerRevocationList(f.ctx.paths).entries.length, 1, failAt)
      assert.equal((await removeNode(f.ctx, 'box-b')).already, true, failAt)
    })
  }
})

test('Headscale down: nothing else is tried, since the mesh comes first', async () => {
  await threeNodes(async ({ f, b }) => {
    await promoteVoters(f.ctx)
    const before = (await authorityDocument(f.ctx)).jwt
    f.fake.failAt.add('headscale.listNodes')
    await assert.rejects(removeNode(f.ctx, 'box-b'), /headscale\.listNodes failed/)
    assert.equal((await authorityDocument(f.ctx)).jwt, before)
    assert.ok(!f.fake.events.some((e) => e.startsWith('index.removeMember:')))
    f.fake.failAt.delete('headscale.listNodes')
    assert.equal((await removeNode(f.ctx, b.id)).finished, true)
  })
})

test('the authority is never removed, an unknown node is not found, and a node being promoted is taken out of the promotion', async () => {
  await threeNodes(async ({ f, a, b }) => {
    await assert.rejects(removeNode(f.ctx, 'authority'), refused('conflict', /the authority is not removed/))
    await assert.rejects(removeNode(f.ctx, 'box-z'), refused('not_found', /no member of the fleet is called box-z/))
    // A promotion of box-a and box-b stopped with both as learners.
    f.fake.state.cluster.catchUpPolls = Infinity
    f.fake.system.timing.catchUpMs = 0
    f.fake.failAt.add('index.removeMember:never')
    await promoteVoters(f.ctx).catch(() => {})
    f.fake.state.cluster.catchUpPolls = 1
    const result = await removeNode(f.ctx, 'box-b')
    assert.equal(result.finished, true)
    assert.equal(readVoterState(f.ctx.paths).change, undefined)
    assert.ok(!etcdMembers(f).some((m) => m.startsWith(b.ip)))
    void a
  })
})

// --- ownerGone and forget-projects ------------------------------------------------

test('a removed node\'s projects are ownerGone on every node, their names stay taken, and forget-projects frees them once confirmed', async () => {
  await threeNodes(async ({ f, a, b, etcd }) => {
    const blog = await make(b, 'blog')
    await make(b, 'wiki')
    await make(a, 'shop')
    a.ctx.store.rememberFleetOwner({ projectId: blog, nodeId: b.id, settledAt: 0 })
    const removed = await removeNode(f.ctx, 'box-b')
    assert.deepEqual(removed.ownerGone, ['blog', 'wiki'])

    // On the authority and on a node: listed apart, never as a conflict.
    for (const box of [f, a]) {
      const status = await fleetStatus(box.ctx)
      assert.deepEqual(status.index?.ownerGone.map((p) => `${p.name}@${p.node.label}`), ['blog@box-b', 'wiki@box-b'])
      assert.deepEqual(status.index?.projects.map((p) => p.name), ['shop'])
      assert.deepEqual(status.index?.conflicts, [])
    }
    const listed = await on(a, (_api, env) => hobby(['projects'], env))
    assert.match(listed.out.join('\n'), /blog\s+box-b {2}\(ownerGone/)
    const said = await hobby(['fleet', 'status'], f.env)
    assert.match(said.out.join('\n'), /wiki\s+box-b {2}ownerGone/)
    assert.match(said.out.join('\n'), /hobby fleet forget-projects box-b/)
    // M9: what box-a remembered of the removed node is pruned at its next read.
    assert.deepEqual(a.ctx.store.listFleetOwners().map((o) => o.nodeId), [a.id])

    // The name is not free, and the refusal says how to free it.
    await assert.rejects(make(a, 'blog'), (err: unknown) => refused('name_taken', /blog is still held for box-b, which was removed/)(err) && /forget-projects box-b/.test((err as HobbyError).hint ?? ''))

    // A member cannot be forgotten, and nothing goes without the list seen.
    await assert.rejects(forgetProjects(f.ctx, 'box-a'), refused('conflict', /box-a is a member of the fleet/))
    await assert.rejects(forgetProjects(f.ctx, 'box-q'), refused('not_found', /no removed node/))
    const plan = await forgetProjects(f.ctx, 'box-b')
    assert.deepEqual([plan.applied, plan.projects, plan.names, plan.keys], [false, ['blog', 'wiki'], ['blog', 'wiki'], 4])
    assert.equal(keys(f, etcd).length, 6)
    // The index changed since: refused.
    etcd.kv.delete(nameKey('wiki'))
    await assert.rejects(forgetProjects(f.ctx, 'box-b', plan), refused('conflict', /the index changed since you looked/))
    etcd.kv.set(nameKey('wiki'), nameValue('x', b.id))

    const cli = await hobby(['fleet', 'forget-projects', 'box-b'], f.env)
    assert.equal(cli.code, 1, 'no confirmation typed')
    assert.match(cli.out.join('\n'), /project records: blog, wiki/)
    assert.equal(keys(f, etcd).length, 6)
    const yes = await hobby(['fleet', 'forget-projects', 'box-b', '--yes'], f.env)
    assert.equal(yes.code, 0, yes.err.join('\n'))
    assert.deepEqual(keys(f, etcd), ['names/shop', 'nodes/box-a/projects/P'])
    assert.deepEqual((await authorityDocument(f.ctx)).document.removed, [])
    assert.deepEqual((await fleetStatus(a.ctx)).index?.ownerGone, [])
    await make(a, 'blog')
    // Nothing left: said, and nothing asked.
    await assert.rejects(forgetProjects(f.ctx, 'box-b'), refused('not_found', /no removed node/))
    assert.equal((await forgetProjects(f.ctx, b.id)).keys, 0)
  })
})

test('a removed node with nothing in the index is not listed as removed', async () => {
  await threeNodes(async ({ f, b }) => {
    const result = await removeNode(f.ctx, 'box-b')
    assert.deepEqual(result.ownerGone, [])
    assert.deepEqual((await authorityDocument(f.ctx)).document.removed, [])
    void b
  })
})

// --- a removed node that comes back ------------------------------------------------

test('a removed node finds the fleet closed, says "removed from fleet", keeps its projects, and comes back by forget-projects, leave --force and a new join', async () => {
  await threeNodes(async ({ f, b, etcd }) => {
    await make(b, 'blog')
    b.ctx.fleetIndex = startFleetIndex(b.ctx, { tickMs: 3_600_000 })
    try {
      await b.ctx.fleetIndex.refresh()
      await removeNode(f.ctx, 'box-b')

      // The index and the mesh are closed to it.
      const state = await b.ctx.fleetIndex.refresh()
      assert.ok(state.error !== null)
      const status = await fleetStatus(b.ctx)
      assert.match(status.removed ?? '', /the fleet's mesh no longer knows this box/)
      const said = await on(b, (_api, env) => hobby(['fleet', 'status'], env))
      assert.match(said.err.join('\n'), /This box was removed from the fleet acme/)
      assert.match(said.err.join('\n'), /hobby fleet leave --force/)
      // It keeps serving what it has, and says why it will not make more.
      assert.deepEqual(await on(b, async (api) => (await api.listProjects()).projects.map((p) => p.name)), ['blog'])
      await assert.rejects(make(b, 'notes'), /index is out of reach/)
      // A plain leave cannot reach anyone, and says what will.
      await assert.rejects(leaveFleet(b.ctx), (err: unknown) => err instanceof HobbyError && /leave --force/.test(err.hint ?? ''))

      // Back in: its old names are in the way until they are forgotten.
      const forced = await leaveFleet(b.ctx, { force: true })
      assert.equal(forced.removeCommand, 'hobby fleet remove box-b')
      // As the real tailscaled does once Headscale has deleted its node: it
      // cannot log out, and is left holding the login. The join takes that
      // login for the fleet's own, and no other.
      assert.equal(b.fake.state.backend, 'Stopped')
      assert.match(forced.notes.join('\n'), /tailscale logout said: .*authkey already used.*`hobby fleet join` will take over that login/)
      const first = await createInvite(f.ctx, {})
      await assert.rejects(joinFleet(b.ctx, { token: first.token, label: 'box-b' }), /the project name blog is taken in the fleet/)
      await forgetProjects(f.ctx, 'box-b', await forgetProjects(f.ctx, 'box-b'))
      const second = await createInvite(f.ctx, {})
      const again = await joinFleet(b.ctx, { token: second.token, label: 'box-b' })
      assert.notEqual(again.node.id, b.id)
      const old = b.id
      b.id = again.node.id
      await b.ctx.fleetIndex.refresh()
      assert.deepEqual(keys(f, etcd), ['names/blog', 'nodes/box-b/live', 'nodes/box-b/projects/P'])
      assert.ok(!etcd.kv.has(recordKey(old, b.ctx.store.getProjectByName('blog')?.id ?? '')))
      assert.equal((await fleetStatus(b.ctx)).removed, null)

      // The same state with any other node key is somebody's tailnet, and
      // is not taken without being asked.
      await leaveFleet(b.ctx)
      await finishRemovals(f.ctx)
      b.fake.state.backend = 'Stopped'
      b.fake.state.nodeKey = 'nodekey:the-operators-own'
      const third = await createInvite(f.ctx, {})
      await assert.rejects(joinFleet(b.ctx, { token: third.token, label: 'box-b' }), refused('conflict', /logged in to a tailnet/))
    } finally {
      await b.ctx.fleetIndex.close()
    }
  })
})

test('a removed node that is shown the new document knows for certain, and its own listener answers nobody', async () => {
  await threeNodes(async ({ f, b }) => {
    await removeNode(f.ctx, 'box-b')
    // Somebody hands it the document (a push that got through, a copy).
    const { acceptPushedDocument } = await import('../src/daemon/fleet/voter-node.js')
    assert.equal((await acceptPushedDocument(b.ctx.paths, { document: (await authorityDocument(f.ctx)).jwt })).status, 200)
    assert.equal((await fleetSelf(b.ctx))?.removed, true)
    assert.equal((await fleetStatus(b.ctx)).removed, 'the fleet document no longer lists this box')
    await assert.rejects(reconcileIndex(b.ctx), refused('conflict', /removed from its fleet/))
    await assert.rejects(leaveFleet(b.ctx), refused('conflict', /this box was removed from the fleet acme/))
    assert.equal((await leaveFleet(b.ctx, { force: true })).removeCommand, null)
  })
})

test('the mesh sweep does not put a half-removed node back, and takes a left node off the mesh by itself', async () => {
  await threeNodes(async ({ f, b, c }) => {
    f.fake.failAt.add('index.memberList')
    await promoteVoters(f.ctx).catch(() => {})
    f.fake.failAt.delete('index.memberList')
    await leaveFleet(c.ctx)
    // The leave's own mesh step never ran: the sweep finds a node no member has.
    assert.ok(onMesh(f, c.ip))
    assert.equal((await sweepMeshNodes(f.ctx)).length, 1)
    assert.ok(!onMesh(f, c.ip))
    assert.deepEqual(await finishRemovals(f.ctx), ['finished the leave of box-c'])
    void b
  })
})

// --- the review's M7 ---------------------------------------------------------------

test('a node with an old document asks each voter by itself, so one demoted voter answering for all cannot keep it old', async () => {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    const c = await join_(f, 'box-c', '100.64.0.4')
    f.fake.state.relayed.add(c.ip)
    await promoteVoters(f.ctx)
    await reconcileIndex(c.ctx)
    const old = await nodeDocument(f, c)
    assert.deepEqual(roles(old?.document as FleetDocument), ['authority:authority', 'box-a:voter', 'box-b:voter', 'box-c:nonvoter'])
    // box-c misses the push that says box-a and box-b stopped voting.
    c.down = true
    await demoteVoter(f.ctx, 'box-a')
    c.down = false
    assert.equal((await nodeDocument(f, c))?.jwt, old?.jwt)
    // box-a still holds an etcd server certificate every client accepts,
    // and answers box-c's reads with the index as it was: any call that
    // goes to more than one voter lands on it.
    const stale = new Map(f.fake.state.etcd.kv)
    stale.set(FLEET_DOCUMENT_KEY, old?.jwt as string)
    const open = c.fake.system.openIndex
    c.fake.system.openIndex = (conn) => {
      const admin = open(conn)
      const impostor = conn.endpoints.length > 1 || conn.endpoints[0]?.includes(a.ip) === true
      if (!impostor) return admin
      return { ...admin, readPrefix: async (prefix) => ({ clusterId: '7', entries: [...stale].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value, createRevision: '1', modRevision: '1', leased: false })) }) }
    }
    await reconcileIndex(c.ctx)
    assert.equal((await nodeDocument(f, c))?.jwt, old?.jwt, 'the many-voter read was answered by the demoted one')

    const self = await fleetSelf(c.ctx)
    assert.ok(self)
    assert.equal(await refreshDocumentFromVoters(c.ctx, self), 1)
    const now = await nodeDocument(f, c)
    assert.equal(now?.jwt, (await authorityDocument(f.ctx)).jwt)
    // From here it dials the authority alone.
    c.fake.state.connections.length = 0
    await reconcileIndex(c.ctx)
    assert.deepEqual([...new Set(c.fake.state.connections.flatMap((x) => x.endpoints))], ['https://100.64.0.1:2379'])
    void b
  })
})

// --- the CLI -----------------------------------------------------------------------

test('hobby fleet remove asks for the node\'s name, and hobby fleet leave says what happened', async () => {
  await threeNodes(async ({ f, a, b }) => {
    await make(b, 'blog')
    const unsure = await hobby(['fleet', 'remove', 'box-b'], f.env)
    assert.equal(unsure.code, 1)
    assert.match(unsure.err.join('\n'), /confirmation did not match, so I removed nothing/)
    assert.ok((await authorityDocument(f.ctx)).document.members.some((m) => m.id === b.id))
    assert.equal((await hobby(['fleet', 'remove', 'box-b', '--json'], f.env)).code, 2)
    const done = await hobby(['fleet', 'remove', 'box-b', '--yes'], f.env)
    assert.equal(done.code, 0, done.err.join('\n'))
    assert.match(done.out.join('\n'), /box-b is out of the fleet: off the mesh first, then out of the fleet document/)
    assert.match(done.out.join('\n'), /marked ownerGone: blog/)
    const again = await hobby(['fleet', 'remove', 'box-b', '--yes'], f.env)
    assert.match(again.out.join('\n'), /was removed from the fleet already/)

    const left = await on(a, (_api, env) => hobby(['fleet', 'leave'], env))
    assert.equal(left.code, 0, left.err.join('\n'))
    assert.match(left.out.join('\n'), /This box has left the fleet acme/)
    assert.match(left.out.join('\n'), /It is a single box again\./)
    assert.equal((await hobby(['fleet', 'leave', 'now'], f.env)).code, 2)
  })
})
