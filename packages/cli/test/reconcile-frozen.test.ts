// Reconcile and a frozen container (the `frozen` bucket,
// packages/cli/src/daemon/reconcile.ts). Docker reports a paused container
// as running, and its published port still accepts a connection, so before
// the bucket existed every frozen app was relabeled awake when the daemon
// restarted.

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createFakeRuntime, resolvePaths, type AppConfig, type HobbyConfig, type ResourceState } from '@hobby.sh/core'
import { correctedState, createDaemonContext, reconcile } from '../src/index.js'

function testConfig(): HobbyConfig {
  return {
    image: 'postgres:18-alpine',
    proxyPort: 5432,
    proxyHost: '127.0.0.1',
    proxyTls: null,
    studioPort: 8443,
    apiPort: 7432,
    httpPort: 7433,
    domain: 'localhost',
    sleepAfterSeconds: 300,
    wakeTimeoutMs: 150,
    readinessPollMs: 20,
    queuePort: 0,
    caddyEnabled: false,
    caddyAdminPort: 2019,
    caddyStudioHost: null,
    project: null,
  }
}

const NAME = 'hobby-blog-web'

async function setup(recorded: ResourceState) {
  const runtime = createFakeRuntime()
  const paths = resolvePaths({ HOBBY_HOME: mkdtempSync(join(tmpdir(), 'hobby-reconcile-frozen-')) })
  let probes = 0
  const ctx = createDaemonContext({ paths, config: testConfig(), runtime })
  // The probe a frozen app would pass: docker's port proxy accepts the
  // connection whether or not the process behind it is scheduled.
  Object.assign(ctx, {
    appProbeFactory: () => async () => {
      probes += 1
      return true
    },
  })
  const project = ctx.store.createProject({ name: 'blog', sleepAfterSeconds: 300 })
  const config: AppConfig = {
    image: 'hobby/blog-web:2',
    containerName: NAME,
    hostPort: 25999,
    containerPort: 3000,
    hostname: 'web.blog.localhost',
    source: null,
    env: {},
    databaseResourceId: null,
  }
  const resource = ctx.store.createResource({ projectId: project.id, kind: 'app', name: 'web', config })
  ctx.store.setResourceState(resource.id, recorded)
  await runtime.ensureCreated({ name: NAME, image: config.image ?? '', env: {}, ports: [], binds: [], network: project.networkName })
  await runtime.start(NAME)
  await runtime.freeze(NAME)
  return { ctx, runtime, id: resource.id, probes: () => probes }
}

test('a frozen app recorded sleeping stays sleeping across a daemon restart, and is not probed', async () => {
  const { ctx, runtime, id, probes } = await setup('sleeping')

  await reconcile(ctx)

  assert.equal(ctx.store.getResource(id)?.state, 'sleeping')
  assert.equal(probes(), 0, 'a frozen container is never asked whether it is ready')
  assert.equal((await runtime.inspect(NAME)).paused, true, 'reconcile does not thaw it')
  assert.equal(ctx.activity.idleSeconds(id, Date.now()), null, 'and gives it no idle clock')
})

test('a daemon that died beside a freeze or a thaw leaves a frozen app that reconcile calls sleeping', async () => {
  for (const recorded of ['running', 'stopping', 'starting'] as const) {
    const { ctx, id } = await setup(recorded)

    await reconcile(ctx)

    assert.equal(ctx.store.getResource(id)?.state, 'sleeping', `recorded ${recorded}`)
  }
})

test('the frozen bucket maps every recorded state', () => {
  const expected: Array<[ResourceState, ResourceState]> = [
    ['sleeping', 'sleeping'],
    ['stopping', 'sleeping'],
    ['running', 'sleeping'],
    ['starting', 'sleeping'],
    ['creating', 'failed'],
    ['failed', 'failed'],
  ]
  for (const [recorded, corrected] of expected) {
    assert.equal(correctedState(recorded, 'frozen'), corrected, `recorded ${recorded}`)
  }
})
