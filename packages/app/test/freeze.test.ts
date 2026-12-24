// Freeze and thaw: what putting an app to sleep and waking it does to its
// container (restContainer and thawIfFrozen, packages/app/src/app.ts).
// Against the fake runtime, which refuses to start a frozen container the
// way docker does, so a wake that forgot to thaw fails here too.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createFakeRuntime,
  HobbyError,
  openStore,
  resolvePaths,
  type AppResource,
  type HobbyConfig,
  type Store,
} from '@hobby.sh/core'
import { createAppResource, deepSleepApp, deployApp, destroyApp, startApp, stopApp, type AppDeps } from '../src/app.js'

type FakeRuntime = ReturnType<typeof createFakeRuntime>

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
    wakeTimeoutMs: 100,
    readinessPollMs: 10,
    queuePort: 0,
    caddyEnabled: false,
    caddyAdminPort: 2019,
    caddyStudioHost: null,
    project: null,
    ...overrides,
  }
}

function buildDeps(
  overrides: Partial<AppDeps> = {},
  config: Partial<HobbyConfig> = {}
): AppDeps & { store: Store; runtime: FakeRuntime } {
  const runtime = createFakeRuntime()
  return {
    store: openStore(':memory:'),
    runtime,
    paths: resolvePaths({ HOBBY_HOME: join(tmpdir(), `hobby-freeze-test-${randomUUID()}`) }),
    config: testConfig(config),
    appProbeFactory: () => async () => true,
    now: () => 1_754_870_400_000,
    ...overrides,
  } as AppDeps & { store: Store; runtime: FakeRuntime }
}

async function makeApp(deps: AppDeps & { store: Store }): Promise<AppResource> {
  const project = deps.store.createProject({ name: 'blog', sleepAfterSeconds: 300 })
  return createAppResource(deps, {
    project,
    name: 'web',
    source: null,
    image: 'nginx:alpine',
    containerPort: 3000,
    env: {},
    databaseResourceId: null,
  })
}

function fresh(deps: { store: Store }, app: AppResource): AppResource {
  const resource = deps.store.getResource(app.id)
  if (resource === null || resource.kind !== 'app') {
    throw new Error('the app vanished')
  }
  return resource
}

const NAME = 'hobby-blog-web'

test('sleeping an app freezes its container by default, and the process is never stopped', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  await startApp(deps, fresh(deps, app))
  deps.runtime._freezes.length = 0

  await stopApp(deps, fresh(deps, app))

  assert.equal(deps.store.getResource(app.id)?.state, 'sleeping')
  const status = await deps.runtime.inspect(NAME)
  assert.equal(status.running, true, 'a frozen container is still a live process tree')
  assert.equal(status.paused, true)
  assert.equal(status.exitCode, null, 'nothing exited')
  assert.deepEqual(deps.runtime._freezes.map((f) => f.op), ['freeze'])
})

// The reclaim runs its image privileged, with the host's cgroup tree mounted
// (reclaimFrozen, packages/core/src/docker.ts). The app's image is somebody
// else's code and has only ever run unprivileged, so it is never offered,
// not even on a box with no database image to use instead.
test('a freeze offers only hobby\'s own image for the reclaim, never the app\'s', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  await startApp(deps, fresh(deps, app))
  deps.runtime._freezes.length = 0

  await stopApp(deps, fresh(deps, app))

  assert.deepEqual(deps.runtime._freezes[0]?.reclaimImages, ['postgres:18-alpine'])
})

test('waking a frozen app thaws it and starts nothing', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  await startApp(deps, fresh(deps, app))
  await stopApp(deps, fresh(deps, app))
  deps.runtime._freezes.length = 0
  let starts = 0
  const realStart = deps.runtime.start.bind(deps.runtime)
  deps.runtime.start = async (name: string) => {
    starts += 1
    return realStart(name)
  }

  await startApp(deps, fresh(deps, app))

  assert.equal(deps.store.getResource(app.id)?.state, 'running')
  assert.deepEqual(deps.runtime._freezes.map((f) => f.op), ['thaw'])
  assert.equal(starts, 0, 'a thaw is not a start: the process that was serving is the one that serves')
  const status = await deps.runtime.inspect(NAME)
  assert.equal(status.running, true)
  assert.equal(status.paused, false)
})

test('a create ends frozen, so the first wake after a deploy is a thaw too', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)

  assert.equal(app.state, 'sleeping')
  assert.equal((await deps.runtime.inspect(NAME)).paused, true)
})

test('sleepMode stop ends the process, as it did before freezing existed', async () => {
  const deps = buildDeps({}, { sleepMode: 'stop' })
  const app = await makeApp(deps)
  await startApp(deps, fresh(deps, app))

  await stopApp(deps, fresh(deps, app))

  const status = await deps.runtime.inspect(NAME)
  assert.equal(status.running, false)
  assert.equal(status.exitCode, 0)
  assert.equal(deps.runtime._freezes.length, 0)
})

test('a box switched to stop still thaws the containers it froze before', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  assert.equal((await deps.runtime.inspect(NAME)).paused, true)

  deps.config = testConfig({ sleepMode: 'stop' })
  await startApp(deps, fresh(deps, app))

  assert.equal(deps.store.getResource(app.id)?.state, 'running')
  assert.equal((await deps.runtime.inspect(NAME)).paused, false)
})

test('a freeze that fails falls back to a stop, and the app is still asleep', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  await startApp(deps, fresh(deps, app))
  deps.runtime.freeze = async () => {
    throw new HobbyError('runtime_unavailable', 'docker pause failed', 'the freezer is not available')
  }

  await stopApp(deps, fresh(deps, app))

  assert.equal(deps.store.getResource(app.id)?.state, 'sleeping')
  const status = await deps.runtime.inspect(NAME)
  assert.equal(status.running, false)
  assert.equal(status.paused, false)
})

test('a runtime with no freeze stops instead', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as Partial<FakeRuntime>
  delete runtime.freeze
  delete runtime.thaw
  const app = await makeApp(deps)
  await startApp(deps, fresh(deps, app))

  await stopApp(deps, fresh(deps, app))

  assert.equal(deps.store.getResource(app.id)?.state, 'sleeping')
  assert.equal((await deps.runtime.inspect(NAME)).running, false)
})

test('a thaw that fails stops the container and wakes it cold', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  await startApp(deps, fresh(deps, app))
  await stopApp(deps, fresh(deps, app))
  deps.runtime.thaw = async () => {
    throw new HobbyError('runtime_unavailable', 'docker unpause failed', 'the freezer is stuck')
  }
  const order: string[] = []
  const realStop = deps.runtime.stop.bind(deps.runtime)
  const realStart = deps.runtime.start.bind(deps.runtime)
  deps.runtime.stop = async (name, opts) => {
    order.push('stop')
    return realStop(name, opts)
  }
  deps.runtime.start = async (name) => {
    order.push('start')
    return realStart(name)
  }

  await startApp(deps, fresh(deps, app))

  assert.deepEqual(order, ['stop', 'start'])
  assert.equal(deps.store.getResource(app.id)?.state, 'running')
  const status = await deps.runtime.inspect(NAME)
  assert.equal(status.running, true)
  assert.equal(status.paused, false)
})

test('a container that exited while frozen, as after a host reboot, is started cold', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  // What a reboot leaves: the frozen process tree is gone and docker reports
  // the container as exited.
  deps.runtime._state.set(NAME, { exists: true, running: false, paused: false, exitCode: 255 })
  deps.runtime._freezes.length = 0

  await startApp(deps, fresh(deps, app))

  assert.equal(deps.store.getResource(app.id)?.state, 'running')
  assert.equal(deps.runtime._freezes.length, 0, 'nothing to thaw')
  assert.equal((await deps.runtime.inspect(NAME)).running, true)
})

test('redeploying a frozen app replaces its container and leaves the new one frozen', async () => {
  const deps = buildDeps()
  const project = deps.store.createProject({ name: 'blog', sleepAfterSeconds: 300 })
  const dir = mkdtempSync(join(tmpdir(), 'hobby-freeze-src-'))
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n')
  const app = await createAppResource(deps, {
    project,
    name: 'web',
    source: { path: dir, dockerfile: 'Dockerfile' },
    image: null,
    containerPort: 3000,
    env: { MODE: 'one' },
    databaseResourceId: null,
  })
  assert.equal((await deps.runtime.inspect(NAME)).paused, true)

  await deployApp(deps, fresh(deps, app), { env: { MODE: 'two' } })

  assert.equal(deps.store.getResource(app.id)?.state, 'sleeping')
  assert.equal(deps.runtime._specs.get(NAME)?.env.MODE, 'two')
  assert.equal((await deps.runtime.inspect(NAME)).paused, true)
})

test('deepSleepApp stops a frozen container, leaves the app sleeping, and the next wake is a cold start', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  assert.equal((await deps.runtime.inspect(NAME)).paused, true)

  assert.equal(await deepSleepApp(deps, fresh(deps, app)), true)

  assert.equal(deps.store.getResource(app.id)?.state, 'sleeping')
  const stopped = await deps.runtime.inspect(NAME)
  assert.equal(stopped.running, false)
  assert.equal(stopped.paused, false)
  assert.equal(stopped.exitCode, 0, 'a clean stop, not a kill')

  deps.runtime._freezes.length = 0
  await startApp(deps, fresh(deps, app))
  assert.equal(deps.store.getResource(app.id)?.state, 'running')
  assert.equal(deps.runtime._freezes.length, 0, 'nothing to thaw: it was started')
})

test('deepSleepApp does nothing to an app that is already stopped, awake, or waking', async () => {
  const deps = buildDeps({}, { sleepMode: 'stop' })
  const app = await makeApp(deps)
  let stops = 0
  const realStop = deps.runtime.stop.bind(deps.runtime)
  deps.runtime.stop = async (name, opts) => {
    stops += 1
    return realStop(name, opts)
  }

  assert.equal(await deepSleepApp(deps, fresh(deps, app)), false, 'asleep and already stopped')
  assert.equal(deps.store.getResource(app.id)?.state, 'sleeping')

  await startApp(deps, fresh(deps, app))
  assert.equal(await deepSleepApp(deps, fresh(deps, app)), false, 'awake')
  assert.equal(deps.store.getResource(app.id)?.state, 'running')

  deps.store.setResourceState(app.id, 'starting')
  assert.equal(await deepSleepApp(deps, fresh(deps, app)), false, 'a wake is in progress')
  assert.equal(deps.store.getResource(app.id)?.state, 'starting')
  assert.equal(stops, 0)
})

test('deepSleepApp reads the state fresh, so a wake that landed since the caller looked is left alone', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  const stale = fresh(deps, app)
  await startApp(deps, stale)

  assert.equal(await deepSleepApp(deps, stale), false)

  assert.equal(deps.store.getResource(app.id)?.state, 'running')
  assert.equal((await deps.runtime.inspect(NAME)).running, true)
})

test('a stop that fails in deepSleepApp leaves the app sleeping and still frozen, not failed', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  deps.runtime.stop = async () => {
    throw new HobbyError('runtime_unavailable', 'docker stop failed', 'the daemon went away')
  }

  await assert.rejects(deepSleepApp(deps, fresh(deps, app)), /docker stop failed/)

  assert.equal(deps.store.getResource(app.id)?.state, 'sleeping')
  assert.equal((await deps.runtime.inspect(NAME)).paused, true)
})

test('destroying a frozen app removes its container', async () => {
  const deps = buildDeps()
  const app = await makeApp(deps)
  assert.equal((await deps.runtime.inspect(NAME)).paused, true)

  await destroyApp(deps, fresh(deps, app))

  assert.equal((await deps.runtime.inspect(NAME)).exists, false)
  assert.equal(deps.store.getResource(app.id), null)
})
