// Written but not executed in this task, see task-1-report.md. Each test
// opens its own in-memory database (':memory:', supported directly by
// node:sqlite) so tests do not share state or touch the filesystem.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openDatabase, openStore, type PostgresConfig, type WorkerConfig } from '../src/index.js'

function samplePostgresConfig(hostPort: number): PostgresConfig {
  return {
    image: 'postgres:18-alpine',
    containerName: 'hobby-blog-primary',
    dataDir: '/home/user/.hobby/projects/blog/primary/pgdata',
    hostPort,
    superuser: 'postgres',
    password: 'secret',
    database: 'blog',
  }
}

function sampleWorkerConfig(ports: { hostPort: number; controlPort: number }): WorkerConfig {
  return {
    image: 'hobby/blog-api-worker:1',
    containerName: 'hobby-blog-api',
    hostPort: ports.hostPort,
    controlPort: ports.controlPort,
    queueToken: 'test-queue-token',
    containerPort: 8787,
    hostname: 'api.blog.localhost',
    durableObjectUniqueKeyModifier: 'placeholder',
    databaseResourceId: null,
    manifest: {
      source: { path: '/src', manifest: 'wrangler.toml' },
      compatibilityDate: '2026-08-01',
      compatibilityFlags: [],
      vars: {},
      kvNamespaces: [],
      r2Buckets: [],
      d1Databases: [],
      queues: { producers: [], consumers: [] },
      durableObjects: [],
    },
  }
}

test('store round-trips a project and a resource', () => {
  const store = openStore(':memory:')
  try {
    const project = store.createProject({ name: 'blog', sleepAfterSeconds: 300 })
    assert.equal(project.name, 'blog')
    assert.equal(project.networkName, 'hobby-blog')
    assert.equal(project.sleepAfterSeconds, 300)
    assert.deepEqual(store.getProject(project.id), project)
    assert.deepEqual(store.getProjectByName('blog'), project)
    assert.deepEqual(store.listProjects(), [project])

    const resource = store.createResource({
      projectId: project.id,
      kind: 'postgres',
      name: 'primary',
      config: samplePostgresConfig(15432),
    })
    assert.equal(resource.state, 'creating')
    assert.equal(resource.lastActiveAt, null)
    assert.deepEqual(store.getResource(resource.id), resource)
    assert.deepEqual(store.getResourceByName(project.id, 'primary'), resource)
    assert.deepEqual(store.listResources(project.id), [resource])

    store.setResourceState(resource.id, 'running')
    assert.equal(store.getResource(resource.id)?.state, 'running')

    const touchedAt = new Date()
    store.touchResource(resource.id, touchedAt)
    assert.equal(
      store.getResource(resource.id)?.lastActiveAt?.toISOString(),
      touchedAt.toISOString()
    )

    const newConfig = samplePostgresConfig(15433)
    store.updateResourceConfig(resource.id, newConfig)
    assert.deepEqual(store.getResource(resource.id)?.config, newConfig)

    store.deleteResource(resource.id)
    assert.equal(store.getResource(resource.id), null)

    store.deleteProject(project.id)
    assert.equal(store.getProject(project.id), null)
  } finally {
    store.close()
  }
})

test('store enforces unique project names', () => {
  const store = openStore(':memory:')
  try {
    store.createProject({ name: 'blog', sleepAfterSeconds: null })
    assert.throws(() => store.createProject({ name: 'blog', sleepAfterSeconds: null }))
  } finally {
    store.close()
  }
})

test('store enforces unique resource names within a project', () => {
  const store = openStore(':memory:')
  try {
    const project = store.createProject({ name: 'blog', sleepAfterSeconds: null })
    store.createResource({
      projectId: project.id,
      kind: 'postgres',
      name: 'primary',
      config: samplePostgresConfig(15432),
    })
    assert.throws(() =>
      store.createResource({
        projectId: project.id,
        kind: 'postgres',
        name: 'primary',
        config: samplePostgresConfig(15433),
      })
    )
  } finally {
    store.close()
  }
})

test('allocatePort skips a taken port', () => {
  const store = openStore(':memory:')
  try {
    const project = store.createProject({ name: 'blog', sleepAfterSeconds: null })
    store.createResource({
      projectId: project.id,
      kind: 'postgres',
      name: 'primary',
      config: samplePostgresConfig(15432),
    })
    assert.equal(store.allocatePort(15432, 15440), 15433)
  } finally {
    store.close()
  }
})

// A worker resource allocates two ports (hostPort and controlPort) from the
// same range, before either is persisted, so the second call cannot see the
// first call's answer through the store. Without `exclude`, both calls would
// return the same free port.
test('allocatePort excludes a port handed out earlier in the same call', () => {
  const store = openStore(':memory:')
  try {
    const first = store.allocatePort(35433, 35440)
    const second = store.allocatePort(35433, 35440, [first])
    assert.notEqual(first, second)
    assert.equal(first, 35433)
    assert.equal(second, 35434)
  } finally {
    store.close()
  }
})

// controlPort is stored under its own field name, not hostPort, so a later
// caller has to know to look for it too or it can hand the same number to
// two different resources.
test('allocatePort will not hand back a stored controlPort either', () => {
  const store = openStore(':memory:')
  try {
    const project = store.createProject({ name: 'blog', sleepAfterSeconds: null })
    const config = sampleWorkerConfig({ hostPort: 35433, controlPort: 35434 })
    store.createResource({ projectId: project.id, kind: 'worker', name: 'api', config })
    assert.equal(store.allocatePort(35433, 35440), 35435)
  } finally {
    store.close()
  }
})

// The one test here that touches the filesystem, because the property under
// test IS a filesystem property. Every resource row's `config` column holds
// that database's superuser password as plaintext JSON, and sqlite creates
// its files 0644 by default, which makes every password on the box readable
// by every local user.
test('openStore restricts the state file, and its WAL sidecars, to the owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-store-mode-'))
  const path = join(dir, 'state.db')
  const store = openStore(path)
  try {
    const project = store.createProject({ name: 'blog', sleepAfterSeconds: null })
    store.createResource({
      projectId: project.id,
      kind: 'postgres',
      name: 'primary',
      config: samplePostgresConfig(15432),
    })

    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      if (!existsSync(file)) continue
      assert.equal(statSync(file).mode & 0o777, 0o600, `${file} must not be readable by other users`)
    }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Branch workflows (2026-11-17): a store written before parent_id and
// expires_at existed opens, gains both columns, and reads every old row as
// "not a branch, never expires". That reading is what makes `hobby reset`
// refuse an old branch with a message rather than guess at its parent.
test('an older store gains parent_id and expires_at, and old rows read as neither', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-store-migrate-'))
  const path = join(dir, 'state.db')
  try {
    const old = openDatabase(path)
    old.exec(`CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, network_name TEXT NOT NULL,
      sleep_after_seconds INTEGER, created_at TEXT NOT NULL, released_at TEXT)`)
    old.prepare('INSERT INTO projects (id, name, network_name, sleep_after_seconds, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'p-old',
      'blog-exp',
      'hobby-blog-exp',
      300,
      new Date().toISOString()
    )
    old.close()

    const store = openStore(path)
    try {
      const project = store.getProjectByName('blog-exp')
      assert.ok(project !== null)
      assert.equal(project.parentId, null)
      assert.equal(project.expiresAt, null)

      // And the new columns are writable afterwards, through every path.
      const child = store.createProject({ name: 'blog-exp-2', sleepAfterSeconds: 300, parentId: project.id })
      assert.equal(store.getProject(child.id)?.parentId, project.id)
      const at = new Date('2026-12-01T00:00:00.000Z')
      store.setProjectExpiresAt(child.id, at)
      assert.deepEqual(store.getProject(child.id)?.expiresAt, at)
      store.setProjectExpiresAt(child.id, null)
      assert.equal(store.getProject(child.id)?.expiresAt, null)
    } finally {
      store.close()
    }
    // Opening twice is a no-op: the migration asks before it alters.
    openStore(path).close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createProject records a parent and an expiry, and round-trips them', () => {
  const store = openStore(':memory:')
  try {
    const parent = store.createProject({ name: 'blog', sleepAfterSeconds: 300 })
    assert.equal(parent.parentId, null)
    assert.equal(parent.expiresAt, null)
    const expiresAt = new Date('2026-11-24T12:00:00.000Z')
    const branch = store.createProject({ name: 'blog-exp', sleepAfterSeconds: 300, parentId: parent.id, expiresAt })
    assert.deepEqual(store.getProject(branch.id), branch)
    assert.equal(branch.parentId, parent.id)
    assert.deepEqual(branch.expiresAt, expiresAt)
  } finally {
    store.close()
  }
})

test('createProject takes an id made beforehand, for a fleet name reservation', () => {
  const store = openStore(':memory:')
  try {
    const project = store.createProject({ name: 'shop', sleepAfterSeconds: null, id: '7e6a6a3e-0b8c-4c0e-9c1d-3f0d4c1c9a11' })
    assert.equal(project.id, '7e6a6a3e-0b8c-4c0e-9c1d-3f0d4c1c9a11')
    assert.equal(store.getProjectByName('shop')?.id, project.id)
  } finally {
    store.close()
  }
})

test('the fleet stamp is one row, and remembered owners are one row per project, on a database made before either existed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-store-fleet-'))
  const path = join(dir, 'state.db')
  try {
    openStore(path).close()
    const db = openDatabase(path)
    db.exec('DROP TABLE fleet_stamp; DROP TABLE fleet_owners;')
    db.close()
    const store = openStore(path)
    try {
      assert.equal(store.getFleetStamp(), null)
      store.setFleetStamp({ fleetId: 'f1', nodeId: 'node-a' })
      store.setFleetStamp({ fleetId: 'f2', nodeId: 'node-b' })
      assert.deepEqual(store.getFleetStamp(), { fleetId: 'f2', nodeId: 'node-b' })
      store.rememberFleetOwner({ projectId: 'p1', nodeId: 'node-a', settledAt: 0 })
      store.rememberFleetOwner({ projectId: 'p1', nodeId: 'node-b', settledAt: 7 })
      assert.deepEqual(store.listFleetOwners(), [{ projectId: 'p1', nodeId: 'node-b', settledAt: 7 }])
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('remembered owners are pruned to the nodes that are still members, or all of them, and the stamp can be cleared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-store-fleet-'))
  try {
    const store = openStore(join(dir, 'state.db'))
    try {
      store.setFleetStamp({ fleetId: 'f1', nodeId: 'node-a' })
      store.rememberFleetOwner({ projectId: 'p1', nodeId: 'node-a', settledAt: 0 })
      store.rememberFleetOwner({ projectId: 'p2', nodeId: 'node-b', settledAt: 0 })
      store.rememberFleetOwner({ projectId: 'p3', nodeId: 'node-gone', settledAt: 3 })
      assert.equal(store.pruneFleetOwners(['node-a', 'node-b']), 1)
      assert.deepEqual(store.listFleetOwners().map((o) => o.projectId), ['p1', 'p2'])
      assert.equal(store.pruneFleetOwners(['node-a', 'node-b']), 0)
      assert.equal(store.pruneFleetOwners([]), 2)
      assert.deepEqual(store.listFleetOwners(), [])
      store.clearFleetStamp()
      assert.equal(store.getFleetStamp(), null)
      store.clearFleetStamp()
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
