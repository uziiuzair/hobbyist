// The project index on real nodes of a fleet made of fakes (ADR 0024; F4 and
// F5 "Before Phase E" of
// docs/fleet/specs/2026-11-23-mesh-and-membership-design.md): creating and
// deleting through it, a crash after each step of both, reconcile, the
// fleet stamp, the liveness lease, names repair, and what each node says
// about a project somewhere else. etcd is the fake in fleet-fakes.ts, with
// revisions, leases, transactions and each user's permissions. The real one
// is in scripts/fleet-f0/90-index-in-docker.sh.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HobbyError, openStore, resolvePgdataPath } from '@hobby.sh/core'
import { createPostgres } from '@hobby.sh/pg'
import { branchProject } from '../src/daemon/branch.js'
import { signFleetDocument, nextFleetDocument, FLEET_DOCUMENT_KEY } from '../src/daemon/fleet/document.js'
import { loadAuthorityCa } from '../src/daemon/fleet/ca-store.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import { createInFleet } from '../src/daemon/fleet/index-node.js'
import { reconcileIndex, startFleetIndex } from '../src/daemon/fleet/index-loop.js'
import { liveKey, nameKey, nameValue, recordKey, recordValue } from '../src/daemon/fleet/index-view.js'
import { adoptStamp, readJoinRecord } from '../src/daemon/fleet/join.js'
import { repairNames } from '../src/daemon/fleet/names-repair.js'
import { fleetStatus } from '../src/daemon/fleet/status.js'
import { runImport } from '../src/daemon/import.js'
import { deleteProject, undoCreate } from '../src/daemon/routes.js'
import { sweepExpiredBranches } from '../src/daemon/expiry.js'
import { restoreSnapshot, takeSnapshot } from '../src/daemon/snapshots.js'
import { createApi, createApp } from '../src/index.js'
import type { Api } from '../src/cli/client.js'
import { expireLease } from './fleet-fakes.js'
import { authorityDocument, hobby, join_, withFleet, type Box, type Fleet } from './fleet-harness.js'
import { ADA, buildContext, buildOrgBox, send, signInAs, withNetworkListener } from './identity-helpers.js'

type Etcd = Fleet['fake']['state']['etcd']

// Runs `fn` against a node's own API on a unix socket, and hands it what to
// give the CLI.
async function on<T>(box: Pick<Box, 'ctx'>, fn: (api: Api, env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  await mkdir(box.ctx.paths.home, { recursive: true })
  // The authority's is already served by the harness.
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

async function twoNodes(fn: (t: { f: Fleet; a: Box; b: Box; etcd: Etcd }) => Promise<void>): Promise<void> {
  await withFleet(async (f) => {
    const a = await join_(f, 'box-a', '100.64.0.2')
    const b = await join_(f, 'box-b', '100.64.0.3')
    await fn({ f, a, b, etcd: f.fake.state.etcd })
  })
}

const make = (box: Box, name: string): Promise<string> => on(box, async (api) => (await api.createProject(name)).project.id)
const refused =
  (code: string, message: RegExp) =>
  (err: unknown): boolean =>
    err instanceof HobbyError && err.code === code && message.test(err.message)

// What the index holds about projects, without the values' formatting.
function indexed(etcd: Etcd): string[] {
  return [...etcd.kv.entries()]
    .filter(([k]) => k.includes('/projects/') || k.startsWith('/hobby/v1/names/'))
    .map(([k, v]) => `${k.replace('/hobby/v1/', '').replace(/node-[0-9a-f-]{36}/, 'N').replace(/projects\/.*/, 'projects')} ${(JSON.parse(v) as { state?: string }).state ?? 'name'}`)
    .sort()
}

const READY = (name: string): string[] => [`names/${name} name`, 'nodes/N/projects ready']

function leasesLeft(etcd: Etcd): number {
  return etcd.leases.size
}

// --- creating --------------------------------------------------------------------

test('hobby new reserves, creates and confirms: both keys, no lease left, the id of the local row', async () => {
  await twoNodes(async ({ a, etcd }) => {
    const id = await make(a, 'shop')
    assert.equal(a.ctx.store.getProjectByName('shop')?.id, id)
    assert.equal(etcd.kv.get(nameKey('shop')), nameValue(id, a.id))
    assert.equal((JSON.parse(etcd.kv.get(recordKey(a.id, id)) ?? '') as { state: string; term: number }).state, 'ready')
    assert.equal(leasesLeft(etcd), 0)
  })
})

test('a name another node has is refused, naming the node, and nothing is created', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    await make(a, 'shop')
    await assert.rejects(make(b, 'shop'), refused('name_taken', /the name shop is already taken: it is on box-a/))
    assert.equal(b.ctx.store.listProjects().length, 0)
    assert.deepEqual(indexed(etcd), READY('shop'))
    // Freed only while its name key is briefly missing: still refused.
    etcd.kv.delete(nameKey('shop'))
    await assert.rejects(make(b, 'shop'), refused('name_taken', /on box-a/))
  })
})

test('two nodes making the same name at once: exactly one does', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    // Both have read a free index before either writes.
    let waiting = 0
    let go: () => void = () => {}
    const both = new Promise<void>((resolve) => (go = resolve))
    etcd.before = async (op) => {
      if (op !== 'transact' || waiting >= 2) return
      if (++waiting === 2) go()
      await both
    }
    const results = await Promise.allSettled([make(a, 'shop'), make(b, 'shop')])
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
    assert.equal(a.ctx.store.listProjects().length + b.ctx.store.listProjects().length, 1)
    assert.deepEqual(indexed(etcd), READY('shop'))
    assert.equal(leasesLeft(etcd), 0)
  })
})

test('a transaction whose answer was lost and retried is still this create, not a taken name', async () => {
  await twoNodes(async ({ a, etcd }) => {
    // etcd3 retries: the first try lands, the second finds the name there.
    const open = a.fake.system.openIndex
    a.fake.system.openIndex = (conn) => {
      const admin = open(conn)
      const transact = admin.transact.bind(admin)
      return { ...admin, transact: async (txn) => (await transact(txn), transact(txn)) }
    }
    await make(a, 'shop')
    assert.deepEqual(indexed(etcd), READY('shop'))
    assert.equal(leasesLeft(etcd), 0)
  })
})

test('a lease lost before the confirmation undoes the project and says the name could not be kept', async () => {
  await twoNodes(async ({ a, etcd }) => {
    let transactions = 0
    etcd.before = (op) => {
      if (op === 'transact' && ++transactions === 2) for (const id of [...etcd.leases]) expireLease(etcd, id)
    }
    await assert.rejects(make(a, 'shop'), refused('runtime_unavailable', /could not keep the name shop/))
    assert.equal(a.ctx.store.getProjectByName('shop'), null)
    assert.deepEqual(indexed(etcd), [])
  })
})

test('a name taken by another node after the lease was lost stays with that node', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    let transactions = 0
    etcd.before = async (op, cn) => {
      if (op !== 'transact' || cn !== a.id || ++transactions !== 2) return
      for (const id of [...etcd.leases]) expireLease(etcd, id)
      await make(b, 'shop')
    }
    await assert.rejects(make(a, 'shop'), refused('runtime_unavailable', /could not keep/))
    assert.equal(a.ctx.store.listProjects().length, 0)
    assert.equal(etcd.kv.get(nameKey('shop')), nameValue(b.ctx.store.getProjectByName('shop')?.id ?? '', b.id))
  })
})

test('local work that fails gives the name back at once', async () => {
  await twoNodes(async ({ a, etcd }) => {
    const work = { make: async () => Promise.reject(new Error('disk full')), undo: async () => assert.fail('nothing was made') }
    await assert.rejects(createInFleet(a.ctx, 'shop', work), /disk full/)
    assert.deepEqual(indexed(etcd), [])
    assert.equal(leasesLeft(etcd), 0)
  })
})

test('with the index out of reach, making and deleting are refused and everything else works', async () => {
  await twoNodes(async ({ a, etcd }) => {
    const id = await make(a, 'shop')
    etcd.down = true
    await assert.rejects(make(a, 'blog'), refused('runtime_unavailable', /I will not make blog while the fleet's index is out of reach/))
    await assert.rejects(deleteProject(a.ctx, 'shop'), refused('runtime_unavailable', /I will not delete shop while/))
    assert.equal(a.ctx.store.getProject(id)?.name, 'shop')
    await on(a, async (api) => {
      assert.equal((await api.getProject('shop')).project.id, id)
      assert.equal((await api.setSleepPolicy('shop', null)).project.sleepAfterSeconds, null)
      assert.deepEqual((await api.listProjects()).projects.map((p) => p.name), ['shop'])
      const wide = await api.listProjects({ fleet: true })
      assert.match(wide.fleet?.error ?? '', /UNAVAILABLE/)
      assert.deepEqual(wide.projects.map((p) => p.name), ['shop'])
    })
    assert.deepEqual(indexed(etcd), READY('shop'))
  })
})

// The daemon dying: work that never returns, on a lease nothing keeps alive.
test('a crash after step 1: the reservation runs out and the name is free', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    void createInFleet(a.ctx, 'shop', { make: () => new Promise(() => {}), undo: async () => {} })
    while (etcd.kv.get(nameKey('shop')) === undefined) await new Promise((r) => setTimeout(r, 1))
    assert.deepEqual(indexed(etcd), ['names/shop name', 'nodes/N/projects creating'])
    await assert.rejects(make(b, 'shop'), refused('name_taken', /on box-a/))
    // Reconcile leaves a reservation alone.
    const pass = await reconcileIndex(a.ctx)
    assert.deepEqual([pass.registered, pass.removed, pass.candidates], [[], [], []])
    for (const id of [...etcd.leases]) expireLease(etcd, id)
    assert.deepEqual(indexed(etcd), [])
    await make(b, 'shop')
  })
})

test('a crash after step 2: the row is there, the reservation runs out, and reconcile registers it under the same id', async () => {
  await twoNodes(async ({ a, etcd }) => {
    void createInFleet(a.ctx, 'shop', {
      make: async (id) => {
        a.ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300, ...(id === undefined ? {} : { id }) })
        return new Promise(() => {})
      },
      undo: async () => {},
    })
    while (a.ctx.store.getProjectByName('shop') === null) await new Promise((r) => setTimeout(r, 1))
    assert.deepEqual((await reconcileIndex(a.ctx)).registered, [], 'its own reservation is not a rival')
    for (const id of [...etcd.leases]) expireLease(etcd, id)
    assert.deepEqual((await reconcileIndex(a.ctx)).registered, ['shop'])
    assert.equal(etcd.kv.get(nameKey('shop')), nameValue(a.ctx.store.getProjectByName('shop')?.id ?? '', a.id))
  })
})

test('a crash after step 3, before the lease is ended: the keys are off it and stay', async () => {
  await twoNodes(async ({ a, etcd }) => {
    a.fake.failAt.add('index.revoke')
    await make(a, 'shop')
    assert.equal(leasesLeft(etcd), 1)
    for (const id of [...etcd.leases]) expireLease(etcd, id)
    assert.deepEqual(indexed(etcd), READY('shop'))
  })
})

test('a confirmation that landed with its answer lost is read back and kept', async () => {
  await twoNodes(async ({ a, etcd }) => {
    const open = a.fake.system.openIndex
    let transactions = 0
    a.fake.system.openIndex = (conn) => {
      const admin = open(conn)
      return {
        ...admin,
        async transact(txn) {
          const result = await admin.transact(txn)
          if (++transactions === 2) throw new HobbyError('runtime_unavailable', 'deadline exceeded')
          return result
        },
      }
    }
    await make(a, 'shop')
    assert.deepEqual(indexed(etcd), READY('shop'))
  })
})

test('the index lost for good at the confirmation: the project is undone, and reconcile clears a record that landed', async () => {
  await twoNodes(async ({ a, etcd }) => {
    const open = a.fake.system.openIndex
    let transactions = 0
    a.fake.system.openIndex = (conn) => {
      const admin = open(conn)
      return {
        ...admin,
        async transact(txn) {
          const result = await admin.transact(txn)
          if (++transactions === 2) etcd.down = true
          if (etcd.down) throw new HobbyError('runtime_unavailable', 'deadline exceeded')
          return result
        },
      }
    }
    await assert.rejects(make(a, 'shop'), refused('runtime_unavailable', /could not keep/))
    assert.equal(a.ctx.store.getProjectByName('shop'), null)
    etcd.down = false
    a.fake.system.openIndex = open
    assert.deepEqual((await reconcileIndex(a.ctx)).removed, ['shop'])
    assert.deepEqual(indexed(etcd), [])
  })
})

// --- the other ways a project is made ----------------------------------------------

async function withDatabase(box: Box, name: string): Promise<void> {
  box.ctx.probeFactory = () => async () => true
  await make(box, name)
  const project = box.ctx.store.getProjectByName(name)
  assert.ok(project)
  const resource = await createPostgres(box.ctx, { project, name: 'primary' })
  const pgdata = resolvePgdataPath(resource.config.dataDir)
  await mkdir(pgdata, { recursive: true })
  await writeFile(join(pgdata, 'PG_VERSION'), '18\n')
}

const copy = async (from: string, to: string): Promise<{ method: 'copy'; bytes: number; durationMs: number }> => {
  await cp(from, to, { recursive: true })
  return { method: 'copy', bytes: 0, durationMs: 0 }
}

test('a branch and a restore to a new name go through the index, and are refused a name the fleet has', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    await withDatabase(a, 'shop')
    await make(b, 'taken')
    const opts = { quiesce: { guard: async () => 'idle' as const }, clone: copy as never }
    await assert.rejects(branchProject(a.ctx, 'shop', 'taken', opts), refused('name_taken', /on box-b/))
    const branch = await branchProject(a.ctx, 'shop', 'shop-try', opts)
    assert.equal(etcd.kv.get(nameKey('shop-try')), nameValue(branch.project.id, a.id))

    const snap = await takeSnapshot(a.ctx, 'shop')
    await assert.rejects(restoreSnapshot(a.ctx, snap.snapshotId, { as: 'taken' }), refused('name_taken', /on box-b/))
    const restored = await restoreSnapshot(a.ctx, snap.snapshotId, { as: 'shop-back', remove: undoCreate })
    assert.equal(etcd.kv.get(nameKey('shop-back')), nameValue(restored.project.id, a.id))

    // Each one's undo, when the name cannot be kept.
    let transactions = 0
    etcd.before = (op) => {
      if (op === 'transact' && ++transactions % 2 === 0) for (const id of [...etcd.leases]) expireLease(etcd, id)
    }
    await assert.rejects(branchProject(a.ctx, 'shop', 'lost-a', opts), refused('runtime_unavailable', /could not keep/))
    await assert.rejects(restoreSnapshot(a.ctx, snap.snapshotId, { as: 'lost-b', remove: undoCreate }), refused('runtime_unavailable', /could not keep/))
    assert.deepEqual(a.ctx.store.listProjects().map((p) => p.name).sort(), ['shop', 'shop-back', 'shop-try'])
  })
})

test('an import into a new project keeps the name before it copies, and a failed import gives it back even with the index gone', async () => {
  await twoNodes(async ({ a, etcd }) => {
    a.ctx.probeFactory = () => async () => true
    let sawReady = false
    const request = { project: 'moved', source: 'postgres://u:p@db.example.test/x', schemas: [], excludeSchemas: [], strict: false }
    // The fake runtime has no pg_dump, so the import fails after its target exists.
    const deps = {
      deleteProject: async (ctx: Box['ctx'], name: string) => {
        sawReady = indexed(etcd).join() === READY('moved').join()
        etcd.down = true
        await undoCreate(ctx, name)
      },
    }
    await assert.rejects(runImport(a.ctx, request as never, deps))
    assert.equal(sawReady, true)
    assert.equal(a.ctx.store.getProjectByName('moved'), null)
    etcd.down = false
    assert.deepEqual((await reconcileIndex(a.ctx)).removed, ['moved'])
  })
})

// --- deleting ----------------------------------------------------------------------

test('a delete takes the project, then its record and its name', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    await make(a, 'shop')
    await on(a, async (api) => assert.deepEqual(await api.deleteProject('shop'), { deleted: true }))
    assert.deepEqual(indexed(etcd), [])
    await make(b, 'shop')
  })
})

test('a delete whose teardown fails still releases the name, since the project row is gone', async () => {
  await twoNodes(async ({ a, etcd }) => {
    await make(a, 'shop')
    a.ctx.runtime.removeNetwork = async () => Promise.reject(new Error('network busy'))
    await assert.rejects(deleteProject(a.ctx, 'shop'), /network busy/)
    assert.deepEqual(indexed(etcd), [])
  })
})

test('a delete leaves a name that points at another node alone', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    const id = await make(a, 'shop')
    etcd.before = (op) => {
      // Between the check and the release.
      if (op === 'transact') etcd.kv.set(nameKey('shop'), nameValue('other', b.id))
    }
    await deleteProject(a.ctx, 'shop')
    assert.equal(etcd.kv.get(nameKey('shop')), nameValue('other', b.id))
    assert.equal(etcd.kv.has(recordKey(a.id, id)), false)
  })
})

test('a crash between the local delete and the release: reconcile finishes it', async () => {
  await twoNodes(async ({ a, etcd }) => {
    const id = await make(a, 'shop')
    await make(a, 'blog')
    a.ctx.store.deleteProject(id)
    const status = await fleetStatus(a.ctx)
    assert.deepEqual(status.index?.candidates.map((c) => c.name), ['shop'])
    assert.deepEqual((await reconcileIndex(a.ctx)).removed, ['shop'])
    assert.equal(etcd.kv.has(nameKey('shop')), false)
    assert.equal(etcd.kv.has(nameKey('blog')), true)
  })
})

test('a crash before the local delete changes nothing', async () => {
  await twoNodes(async ({ a, etcd }) => {
    await make(a, 'shop')
    a.ctx.store.deleteProject = () => {
      throw new Error('killed')
    }
    await assert.rejects(deleteProject(a.ctx, 'shop'), /killed/)
    assert.deepEqual(indexed(etcd), READY('shop'))
  })
})

test('an expired branch is not deleted while the index is out of reach, and is on a later sweep', async () => {
  await twoNodes(async ({ a, etcd }) => {
    const parent = await make(a, 'shop')
    const branch = await createInFleet(a.ctx, 'try', {
      make: async (id) => a.ctx.store.createProject({ name: 'try', sleepAfterSeconds: 300, parentId: parent, expiresAt: new Date(1), id: id as string }),
      undo: async () => {},
    })
    const sweep = () => sweepExpiredBranches(a.ctx, Date.now(), { remove: deleteProject, log: () => {} })
    etcd.down = true
    assert.deepEqual((await sweep()).failed.map((x) => x.name), ['try'])
    assert.notEqual(a.ctx.store.getProject(branch.id), null)
    etcd.down = false
    assert.deepEqual((await sweep()).deleted, ['try'])
    assert.equal(etcd.kv.has(nameKey('try')), false)
  })
})

// --- reconcile ---------------------------------------------------------------------

test('reconcile registers projects made before the join, and one whose name is held keeps serving without it', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    await make(b, 'shop')
    a.ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300 })
    a.ctx.store.createProject({ name: 'blog', sleepAfterSeconds: 300 })
    const pass = await reconcileIndex(a.ctx)
    assert.deepEqual(pass.registered, ['blog'])
    assert.deepEqual(pass.nameless, [{ name: 'shop', node: 'box-b' }])
    assert.equal(leasesLeft(etcd), 0)
    // Its way out: it can be deleted, and box-b's name is untouched.
    await deleteProject(a.ctx, 'shop')
    assert.equal(etcd.kv.has(nameKey('shop')), true)
  })
})

test('a missing name is put back and listed with the time', async () => {
  await twoNodes(async ({ a, etcd }) => {
    const id = await make(a, 'shop')
    etcd.kv.delete(nameKey('shop'))
    assert.deepEqual((await reconcileIndex(a.ctx)).recreated, ['shop'])
    assert.equal(etcd.kv.get(nameKey('shop')), nameValue(id, a.id))
    const status = await fleetStatus(a.ctx)
    assert.equal(status.index?.recreated[0]?.name, 'shop')
    assert.match(status.index?.recreated[0]?.at ?? '', /^20\d\d-/)
  })
})

test('an emptied store does not empty the index: the candidates wait for --apply', async () => {
  await twoNodes(async ({ a, etcd }) => {
    for (const name of ['one', 'two', 'three']) await make(a, name)
    for (const p of a.ctx.store.listProjects()) a.ctx.store.deleteProject(p.id)
    const before = indexed(etcd)
    const pass = await reconcileIndex(a.ctx)
    assert.deepEqual(pass.candidates.map((c) => c.name).sort(), ['one', 'three', 'two'])
    assert.deepEqual(indexed(etcd), before)
    assert.equal((await fleetStatus(a.ctx)).index?.held, true)
    await on(a, async (_api, env) => {
      const said = await hobby(['fleet', 'reconcile'], env)
      assert.match(said.out.join('\n'), /hobby fleet reconcile --apply/)
      const applied = await hobby(['fleet', 'reconcile', '--apply', '--json'], env)
      assert.equal((JSON.parse(applied.out[0] ?? '') as { removed: string[] }).removed.length, 3)
    })
    assert.deepEqual(indexed(etcd), [])
  })
})

test('a node reads a fleet document it missed from the index, and refuses an etcd of another cluster', async () => {
  await twoNodes(async ({ f, a, etcd }) => {
    const current = await authorityDocument(f.ctx)
    const next = nextFleetDocument(current.document, (d) => {
      d.name = 'renamed'
    })
    const ca = await loadAuthorityCa(f.ctx.paths, 'fleet')
    etcd.kv.set(FLEET_DOCUMENT_KEY, await signFleetDocument(ca, next))
    await reconcileIndex(a.ctx)
    assert.match(readFileSync(fleetLayout(a.ctx.paths.fleetDir).document, 'utf8'), /"renamed"/)
    const wrong = nextFleetDocument(next, (d) => {
      d.etcdClusterId = '99'
    })
    etcd.kv.set(FLEET_DOCUMENT_KEY, await signFleetDocument(ca, wrong))
    await assert.rejects(make(a, 'shop'), refused('conflict', /cluster 7, and this fleet's index is cluster 99/))
  })
})

// --- the stamp ---------------------------------------------------------------------

test('the join stamps the store, and a store with no stamp or another one writes nothing and says so', async () => {
  await twoNodes(async ({ f, a, etcd }) => {
    const record = readJoinRecord(fleetLayout(a.ctx.paths.fleetDir))
    assert.deepEqual(a.ctx.store.getFleetStamp(), { fleetId: record?.fleetId, nodeId: a.id })
    const id = await make(a, 'shop')
    const before = indexed(etcd)

    // Another data folder's store under this node's fleet folder.
    for (const [what, stamp] of [
      ['missing', null],
      ['mismatch', { fleetId: record?.fleetId ?? '', nodeId: 'node-other' }],
    ] as const) {
      a.ctx.store = openStore(':memory:')
      if (stamp !== null) a.ctx.store.setFleetStamp(stamp)
      a.ctx.store.createProject({ name: 'here', sleepAfterSeconds: 300 })
      const loop = startFleetIndex(a.ctx, { sleepFor: () => new Promise(() => {}) })
      a.ctx.fleetIndex = loop
      try {
        assert.equal((await loop.refresh()).stamp, what)
        await assert.rejects(make(a, 'blog'), refused('conflict', /data folder does not belong/))
        await assert.rejects(deleteProject(a.ctx, 'here'), refused('conflict', /data folder does not belong/))
        await assert.rejects(reconcileIndex(a.ctx), refused('conflict', /data folder/))
        await on(a, async (api) => {
          assert.equal((await api.getProject('here')).project.name, 'here')
          assert.deepEqual(await api.health(), { status: 'degraded', fleet: 'stamp-mismatch' })
        })
        assert.equal((await fleetStatus(a.ctx)).index?.stamp, what)
        assert.deepEqual(a.ctx.store.listFleetOwners(), [])
      } finally {
        await loop.close()
        delete a.ctx.fleetIndex
      }
    }
    assert.deepEqual(indexed(etcd), before)
    assert.equal(etcd.kv.has(liveKey(a.id)), false)
    assert.ok(id && f)
  })
})

test('a node that joined before the stamp existed is stamped once, and never again', async () => {
  await twoNodes(async ({ a }) => {
    const file = fleetLayout(a.ctx.paths.fleetDir).join
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    delete record['stampedAt']
    writeFileSync(file, JSON.stringify(record))
    a.ctx.store = openStore(':memory:')
    assert.equal(adoptStamp(a.ctx), true)
    assert.equal(a.ctx.store.getFleetStamp()?.nodeId, a.id)
    a.ctx.store = openStore(':memory:')
    assert.equal(adoptStamp(a.ctx), false)
    assert.equal(a.ctx.store.getFleetStamp(), null)
  })
})

// --- the live key ------------------------------------------------------------------

test('the live key is on a 15 s lease, granted again when lost, and gone on a clean stop', async () => {
  await twoNodes(async ({ a, etcd }) => {
    let tick: () => void = () => {}
    a.ctx.store.createProject({ name: 'early', sleepAfterSeconds: 300 })
    const loop = startFleetIndex(a.ctx, { sleepFor: () => new Promise((resolve) => (tick = resolve)) })
    try {
      assert.equal((await loop.refresh()).live, true)
      assert.deepEqual(loop.state().last?.registered, ['early'])
      assert.ok(a.fake.events.includes('index.grantLease:15'))
      assert.equal((JSON.parse(etcd.kv.get(liveKey(a.id)) ?? '') as { meshAddress: string }).meshAddress, '100.64.0.2')
      for (const id of [...etcd.leases]) expireLease(etcd, id)
      assert.equal(etcd.kv.has(liveKey(a.id)), false)
      const status = await fleetStatus(a.ctx)
      assert.equal(status.members.find((m) => m.id === a.id)?.live, false)

      etcd.down = true
      tick()
      await until(() => loop.state().error !== null)
      assert.equal(loop.state().live, false)
      etcd.down = false
      tick()
      await until(() => etcd.kv.has(liveKey(a.id)))
      await until(() => loop.state().error === null)
    } finally {
      await loop.close()
    }
    assert.equal(etcd.kv.has(liveKey(a.id)), false)
  })
})

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 1))
  }
  assert.fail('it never happened')
}

test('a node cannot write another node\'s records or the fleet\'s own keys', async () => {
  await twoNodes(async ({ a, b, etcd }) => {
    // box-a reads the document that lists box-b first: since F6 a box whose
    // own id is in no document it holds takes itself for removed, and stops
    // before etcd is asked at all.
    await reconcileIndex(a.ctx)
    a.ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300 })
    const file = fleetLayout(a.ctx.paths.fleetDir).join
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    // A node that says it is another one: its certificate decides.
    writeFileSync(file, JSON.stringify({ ...record, nodeId: b.id }))
    a.ctx.store.setFleetStamp({ fleetId: String(record['fleetId']), nodeId: b.id })
    await assert.rejects(reconcileIndex(a.ctx), refused('runtime_unavailable', /permission denied/))
    assert.deepEqual(indexed(etcd), [])
  })
})

// --- conflicts and repair ------------------------------------------------------------

test('a dispute: both keep serving, changes and deletes are refused in the spec\'s words, repair settles it everywhere', async () => {
  await twoNodes(async ({ f, a, b, etcd }) => {
    const mine = await make(a, 'shop')
    await reconcileIndex(b.ctx)
    // box-b claims the name with a record of its own, and redirects it.
    const theirs = b.ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300 }).id
    etcd.kv.set(recordKey(b.id, theirs), recordValue('shop', 'ready', ''))
    etcd.kv.set(nameKey('shop'), nameValue(theirs, b.id))

    a.ctx.fleetIndex = startFleetIndex(a.ctx, { sleepFor: () => new Promise(() => {}) })
    try {
      await a.ctx.fleetIndex.refresh()
      const words = refused('conflict', /^ownership of shop is in conflict, see "hobby fleet status"$/)
      await on(a, async (api) => {
        assert.equal((await api.getProject('shop')).project.id, mine)
        await assert.rejects(api.setSleepPolicy('shop', null), words)
        await assert.rejects(api.deleteProject('shop'), words)
      })
      await on(f, (api) => assert.rejects(api.getProject('shop'), words))
      assert.deepEqual((await fleetStatus(f.ctx)).index?.conflicts.map((c) => c.name), ['shop'])

      // On the authority: printed first, and nothing done without the word.
      await on(f, async (_api, env) => {
        const asked = await hobby(['fleet', 'names', 'repair'], env)
        assert.equal(asked.code, 1)
        assert.match(asked.out.join('\n'), /shop: from box-b to box-a/)
        assert.equal(etcd.kv.get(nameKey('shop')), nameValue(theirs, b.id))
        const done = await hobby(['fleet', 'names', 'repair', '--yes'], env)
        assert.equal(done.code, 0, done.err.join('\n'))
        assert.match((await hobby(['fleet', 'names', 'repair'], env)).out.join('\n'), /changed nothing/)
      })
      assert.equal(etcd.kv.get(nameKey('shop')), nameValue(mine, a.id))
      assert.deepEqual((await reconcileIndex(a.ctx)).conflicts, [])
      await a.ctx.fleetIndex.refresh()
      await on(a, (api) => api.setSleepPolicy('shop', null))

      // The loser keeps its project, without a name, and can delete it.
      const pass = await reconcileIndex(b.ctx)
      assert.deepEqual([pass.conflicts, pass.nameless], [[], [{ name: 'shop', node: 'box-a' }]])
      await deleteProject(b.ctx, 'shop')
      assert.equal(etcd.kv.get(nameKey('shop')), nameValue(mine, a.id))
    } finally {
      await a.ctx.fleetIndex.close()
    }
  })
})

test('a rewritten owner is a conflict on a node that remembers the old one, until a repair signed by the authority', async () => {
  await twoNodes(async ({ f, a, b, etcd }) => {
    const c = await join_(f, 'box-c', '100.64.0.4')
    const id = await make(b, 'shop')
    await reconcileIndex(c.ctx)
    // A compromised voter moves box-b's project to box-a.
    etcd.kv.delete(recordKey(b.id, id))
    etcd.kv.set(recordKey(a.id, id), recordValue('shop', 'ready', ''))
    etcd.kv.set(nameKey('shop'), nameValue(id, a.id))
    await on(c, (api) => assert.rejects(api.getProject('shop'), refused('conflict', /in conflict/)))
    // A settlement the fleet CA did not sign is not one.
    etcd.kv.set('/hobby/v1/settled', etcd.kv.get(FLEET_DOCUMENT_KEY) ?? '')
    await on(c, (api) => assert.rejects(api.getProject('shop'), refused('conflict', /in conflict/)))
    const plan = await repairNames(f.ctx)
    await repairNames(f.ctx, plan.changes.map(({ name, from, to, modRevision, lastSeenOn }) => ({ name, from, to, modRevision, lastSeenOn })))
    await on(c, (api) => assert.rejects(api.getProject('shop'), refused('conflict', /^shop is on box-a\./)))
  })
})

test('a repair does nothing when the index changed after the operator looked, or on a data node', async () => {
  await twoNodes(async ({ f, a, etcd }) => {
    await make(a, 'shop')
    etcd.kv.delete(nameKey('shop'))
    const plan = await repairNames(f.ctx)
    const seen = plan.changes.map(({ name, from, to, modRevision, lastSeenOn }) => ({ name, from, to, modRevision, lastSeenOn }))
    assert.equal(seen.length, 1)
    await reconcileIndex(a.ctx)
    await assert.rejects(repairNames(f.ctx, seen), refused('conflict', /changed since you looked/))
    await assert.rejects(repairNames(a.ctx), refused('conflict', /not the authority/))
  })
})

// --- before Phase E ------------------------------------------------------------------

test('a project on another node: the box owner is told where, for reads and changes alike', async () => {
  await twoNodes(async ({ f, a, b, etcd }) => {
    await make(b, 'shop')
    const words = refused('conflict', /^shop is on box-b\. Run this on box-b, or sign in as a person to act on other nodes\.$/)
    for (const box of [a, f]) {
      await on(box, async (api) => {
        await assert.rejects(api.getProject('shop'), words)
        if (box === a) await assert.rejects(api.deleteProject('shop'), words)
        await assert.rejects(api.getProject('nosuch'), refused('project_not_found', /nosuch/))
      })
    }
    etcd.down = true
    await on(a, (api) => assert.rejects(api.getProject('shop'), (err: unknown) => err instanceof HobbyError && err.code === 'project_not_found' && /could not ask/.test(err.hint ?? '')))
  })
})

test('hobby projects, connect and new --on from a node', async () => {
  await twoNodes(async ({ a, b }) => {
    await make(a, 'blog')
    await make(b, 'shop')
    await on(a, async (api, env) => {
      const list = await hobby(['projects'], env)
      assert.equal(list.code, 0)
      assert.match(list.out.join('\n'), /blog +box-a[\s\S]*shop +box-b/)
      assert.deepEqual((await hobby(['ls', '--json'], env)).code, 0, 'hobby ls still lists this box')

      const connect = await hobby(['connect', 'shop'], env)
      assert.equal(connect.code, 1)
      assert.deepEqual(connect.out, ['shop is on box-b, at 100.64.0.3.'])
      const json = JSON.parse((await hobby(['connect', 'shop', '--json'], env)).out[0] ?? '') as { connectionString: null; node: { label: string } }
      assert.deepEqual([json.connectionString, json.node.label], [null, 'box-b'])

      await assert.rejects(api.createProject('new', undefined, 'box-b'), refused('conflict', /^new is on box-b\. Run this on box-b/))
      await assert.rejects(api.createProject('new', undefined, 'box-x'), refused('usage', /no node in this fleet is called box-x/))
      assert.equal((await hobby(['new', 'here', '--empty', '--on', 'box-a'], env)).code, 0)
      assert.equal((await hobby(['new', 'here2', '--empty', '--on', a.id], env)).code, 0)
    })
  })
})

test('a signed-in person is refused the fleet-wide list and keeps the plain one', async () => {
  const { ctx } = await buildOrgBox()
  await withNetworkListener(ctx, async (baseUrl) => {
    const cookie = await signInAs(baseUrl, ADA)
    assert.equal((await send(baseUrl, 'GET', '/v1/projects', { cookie })).status, 200)
    const wide = await send(baseUrl, 'GET', '/v1/projects?fleet=true', { cookie })
    assert.equal(wide.status, 403)
    assert.match(JSON.stringify(wide.body), /only the box owner can list projects across the fleet/)
  })
})

test('a box in no fleet opens no index, whatever it does', async () => {
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-solo-')))
  ctx.fleetSystem = {
    openIndex: () => assert.fail('a solo box opened the index'),
  } as never
  const loop = startFleetIndex(ctx, { sleepFor: () => assert.fail('a solo box runs no loop') })
  ctx.fleetIndex = loop
  assert.equal((await loop.refresh()).stamp, null)
  await on({ ctx }, async (api, env) => {
    await api.createProject('shop')
    await assert.rejects(api.createProject('shop'), refused('name_taken', /^project name already taken: shop$/))
    await assert.rejects(api.createProject('x1', undefined, 'box-a'), refused('usage', /in no fleet/))
    await assert.rejects(api.getProject('nosuch'), refused('project_not_found', /nosuch/))
    assert.deepEqual(await api.health(), { status: 'ok' })
    assert.equal((await api.listProjects({ fleet: true })).fleet, null)
    assert.deepEqual((await hobby(['projects'], env)).out, ['shop'])
    await api.deleteProject('shop')
  })
  assert.equal(ctx.store.getFleetStamp(), null)
  await loop.close()
})

// The review of 2026-12-24, M8.
test('work that outlives its reservation, with reconcile registering the project meanwhile, keeps the project', async () => {
  await twoNodes(async ({ a, etcd }) => {
    let undone = false
    const made = await createInFleet(a.ctx, 'shop', {
      make: async (id) => {
        // A long branch, restore or import: the row is there early, the
        // work goes on past the 60 seconds of the reservation, and the
        // minute's reconcile registers the project under its own id.
        const project = a.ctx.store.createProject({ name: 'shop', sleepAfterSeconds: 300, ...(id === undefined ? {} : { id }) })
        for (const lease of [...etcd.leases]) expireLease(etcd, lease)
        assert.deepEqual((await reconcileIndex(a.ctx)).registered, ['shop'])
        return project.id
      },
      undo: async () => {
        undone = true
      },
    })
    assert.equal(undone, false, 'the finished copy is not taken down')
    assert.equal(a.ctx.store.getProjectByName('shop')?.id, made)
    assert.deepEqual(indexed(etcd), READY('shop'))
  })
})
