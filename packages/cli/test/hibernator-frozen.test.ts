// The second stage of sleep (stopLongFrozen, packages/cli/src/daemon/
// hibernator.ts): an app frozen for freezeStopAfterSeconds is stopped for
// real, which is what closes its connections to its database. Driven
// directly with a clock and a map, so no timer runs and no time passes.

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createFakeRuntime, resolvePaths, type AppConfig, type HobbyConfig } from '@hobby.sh/core'
import { createDaemonContext, stopLongFrozen, type AsleepEntry } from '../src/index.js'
import { holdProjectAsleep } from '../src/daemon/context.js'

function testConfig(overrides: Partial<HobbyConfig> = {}): HobbyConfig {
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
    ...overrides,
  }
}

const NAME = 'hobby-blog-web'
const HOUR_MS = 3600 * 1000

async function setup(config: Partial<HobbyConfig> = {}) {
  const runtime = createFakeRuntime()
  const paths = resolvePaths({ HOBBY_HOME: mkdtempSync(join(tmpdir(), 'hobby-hibernator-frozen-')) })
  const ctx = createDaemonContext({ paths, config: testConfig(config), runtime })
  const project = ctx.store.createProject({ name: 'blog', sleepAfterSeconds: 300 })
  const appConfig: AppConfig = {
    image: 'hobby/blog-web:2',
    containerName: NAME,
    hostPort: 25999,
    containerPort: 3000,
    hostname: 'web.blog.localhost',
    source: null,
    env: {},
    databaseResourceId: null,
  }
  const resource = ctx.store.createResource({ projectId: project.id, kind: 'app', name: 'web', config: appConfig })
  await runtime.ensureCreated({ name: NAME, image: 'hobby/blog-web:2', env: {}, ports: [], binds: [], network: project.networkName })
  await runtime.start(NAME)
  await runtime.freeze(NAME)
  ctx.store.setResourceState(resource.id, 'sleeping')
  let stops = 0
  const realStop = runtime.stop.bind(runtime)
  runtime.stop = async (name, opts) => {
    stops += 1
    return realStop(name, opts)
  }
  return { ctx, runtime, project, id: resource.id, stops: () => stops }
}

test('a frozen app is stopped once it has been asleep an hour, and not before', async () => {
  const { ctx, runtime, id, stops } = await setup()
  const asleep = new Map<string, AsleepEntry>()

  await stopLongFrozen(ctx, 0, asleep)
  await stopLongFrozen(ctx, HOUR_MS - 1, asleep)
  assert.equal(stops(), 0)
  assert.equal((await runtime.inspect(NAME)).paused, true)

  await stopLongFrozen(ctx, HOUR_MS, asleep)

  assert.equal(stops(), 1)
  const status = await runtime.inspect(NAME)
  assert.equal(status.running, false)
  assert.equal(status.paused, false)
  assert.equal(ctx.store.getResource(id)?.state, 'sleeping', 'still asleep, still wakeable')
})

test('the clock starts when this daemon first sees the app asleep, so a restart never stops one early', async () => {
  const { ctx, stops } = await setup()
  const asleep = new Map<string, AsleepEntry>()

  // First seen a day into the daemon's life: an hour from then, not from 0.
  await stopLongFrozen(ctx, 24 * HOUR_MS, asleep)
  assert.equal(stops(), 0)
  await stopLongFrozen(ctx, 25 * HOUR_MS, asleep)
  assert.equal(stops(), 1)
})

test('each sleep is stopped once, however many ticks follow', async () => {
  const { ctx, stops } = await setup()
  const asleep = new Map<string, AsleepEntry>()
  await stopLongFrozen(ctx, 0, asleep)

  for (let i = 1; i <= 5; i++) {
    await stopLongFrozen(ctx, i * HOUR_MS, asleep)
  }

  assert.equal(stops(), 1)
})

test('a wake resets the hour', async () => {
  const { ctx, runtime, id, stops } = await setup()
  const asleep = new Map<string, AsleepEntry>()
  await stopLongFrozen(ctx, 0, asleep)

  // Woken and slept again fifty minutes in.
  await runtime.thaw(NAME)
  ctx.store.setResourceState(id, 'running')
  await stopLongFrozen(ctx, 50 * 60 * 1000, asleep)
  assert.equal(asleep.has(id), false, 'an awake app has no entry')
  await runtime.freeze(NAME)
  ctx.store.setResourceState(id, 'sleeping')
  await stopLongFrozen(ctx, 50 * 60 * 1000, asleep)

  await stopLongFrozen(ctx, HOUR_MS + 1, asleep)
  assert.equal(stops(), 0, 'ten minutes into its second sleep')
  await stopLongFrozen(ctx, 50 * 60 * 1000 + HOUR_MS, asleep)
  assert.equal(stops(), 1)
})

test('freezeStopAfterSeconds null never stops a frozen app, and a number is honoured', async () => {
  const never = await setup({ freezeStopAfterSeconds: null })
  const asleepNever = new Map<string, AsleepEntry>()
  await stopLongFrozen(never.ctx, 0, asleepNever)
  await stopLongFrozen(never.ctx, 1000 * HOUR_MS, asleepNever)
  assert.equal(never.stops(), 0)

  const short = await setup({ freezeStopAfterSeconds: 60 })
  const asleepShort = new Map<string, AsleepEntry>()
  await stopLongFrozen(short.ctx, 0, asleepShort)
  await stopLongFrozen(short.ctx, 59_999, asleepShort)
  assert.equal(short.stops(), 0)
  await stopLongFrozen(short.ctx, 60_000, asleepShort)
  assert.equal(short.stops(), 1)
})

test('a project held by an operation is left alone, and stopped once the hold is gone', async () => {
  const { ctx, project, stops } = await setup()
  const asleep = new Map<string, AsleepEntry>()
  await stopLongFrozen(ctx, 0, asleep)
  const release = holdProjectAsleep(ctx, project.id, project.name)

  await stopLongFrozen(ctx, 2 * HOUR_MS, asleep)
  assert.equal(stops(), 0)

  release()
  await stopLongFrozen(ctx, 2 * HOUR_MS + 1, asleep)
  assert.equal(stops(), 1)
})

test('a kind with no deepSleep is never touched: a sleeping postgres is not stopped again', async () => {
  const { ctx, project, stops } = await setup({ freezeStopAfterSeconds: null })
  const pg = ctx.store.createResource({
    projectId: project.id,
    kind: 'postgres',
    name: 'primary',
    config: {
      image: 'postgres:18-alpine',
      containerName: 'hobby-blog-primary',
      dataDir: '/x/pgdata',
      hostPort: 15999,
      superuser: 'postgres',
      password: 'secret',
      database: 'blog',
    },
  })
  ctx.store.setResourceState(pg.id, 'sleeping')
  ctx.config = testConfig({ freezeStopAfterSeconds: 60 })
  const asleep = new Map<string, AsleepEntry>()

  await stopLongFrozen(ctx, 0, asleep)
  await stopLongFrozen(ctx, HOUR_MS, asleep)

  assert.equal(asleep.has(pg.id), false)
  assert.equal(stops(), 1, 'the app only')
})
