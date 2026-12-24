// The worker kind without Docker: manifest reading, the runner manifest we
// hand the container, and the lifecycle against a fake runtime. The one
// thing these cannot cover is whether workerd actually boots inside the
// image, which is what the real-Docker run in the milestone report is for.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createFakeRuntime,
  HobbyError,
  openStore,
  resolvePaths,
  type HobbyConfig,
  type PostgresConfig,
  type Project,
  type Store,
  type WorkerConfig,
  type WorkerManifest,
  type WorkerResource,
} from '@hobby.sh/core'
import {
  describeIgnored,
  ignoredEntries,
  findWranglerManifest,
  IGNORED_WITH_REASON,
  parseWranglerManifest,
  stripJsonComments,
} from '../src/manifest.js'
import { withBuildLock } from '@hobby.sh/core'
import {
  nodeBuiltinExternals,
  renderWorkerDockerfile,
  BUN_IMAGE,
  BUN_VERSION,
  MINIFLARE_VERSION,
  RUNNER_SOURCE,
  WORKER_CONTEXT_EXCLUDES,
} from '../src/runtime-image.js'
import {
  buildRunnerManifest,
  createWorkerResource,
  deployWorker,
  destroyWorker,
  probeWorker,
  startWorker,
  stopWorker,
  uniqueKeyFor,
  workerTag,
  type WorkerDeps,
} from '../src/worker.js'

const SAMPLE_TOML = `
name = "api"
main = "src/index.ts"
compatibility_date = "2026-08-01"
compatibility_flags = ["nodejs_compat"]
account_id = "abc123"
workers_dev = true

[vars]
GREETING = "hello"
RETRIES = 3

[[kv_namespaces]]
binding = "CACHE"
id = "abc"

[[r2_buckets]]
binding = "MEDIA"
bucket_name = "media"

[[d1_databases]]
binding = "ANALYTICS"
database_name = "analytics"

[[durable_objects.bindings]]
name = "COUNTER"
class_name = "Counter"

[[queues.producers]]
queue = "jobs"
binding = "JOBS"

[[queues.consumers]]
queue = "jobs"

[[routes]]
pattern = "example.com/*"
`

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
    wakeTimeoutMs: 100,
    readinessPollMs: 10,
    queuePort: 7434,
    caddyEnabled: false,
    caddyAdminPort: 2019,
    caddyStudioHost: null,
    project: null,
  }
}

function buildDeps(overrides: Partial<WorkerDeps> = {}): WorkerDeps & { store: Store } {
  const store = openStore(':memory:')
  return {
    store,
    runtime: createFakeRuntime(),
    paths: resolvePaths({ HOBBY_HOME: mkdtempSync(join(tmpdir(), 'hobby-worker-home-')) }),
    config: testConfig(),
    workerProbeFactory: () => async () => true,
    now: () => 1_754_870_400_000,
    ...overrides,
  }
}

function makeProject(store: Store): Project {
  return store.createProject({ name: 'blog', sleepAfterSeconds: 300 })
}

function workerSource(manifest = SAMPLE_TOML, file = 'wrangler.toml'): string {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-worker-src-'))
  writeFileSync(join(dir, file), manifest)
  writeFileSync(join(dir, 'index.ts'), 'export default { fetch: () => new Response("ok") }\n')
  return dir
}

test('a wrangler.toml is read into the subset we honour', () => {
  const manifest = parseWranglerManifest(SAMPLE_TOML, 'toml')

  assert.equal(manifest.name, 'api')
  assert.equal(manifest.main, 'src/index.ts')
  assert.equal(manifest.compatibilityDate, '2026-08-01')
  assert.deepEqual(manifest.compatibilityFlags, ['nodejs_compat'])
  // Numbers become strings, which is what a Worker actually sees in env.
  assert.deepEqual(manifest.vars, { GREETING: 'hello', RETRIES: '3' })
  assert.deepEqual(manifest.kvNamespaces, ['CACHE'])
  assert.deepEqual(manifest.r2Buckets, ['MEDIA'])
  assert.deepEqual(manifest.d1Databases, ['ANALYTICS'])
  assert.deepEqual(manifest.durableObjects, [{ binding: 'COUNTER', className: 'Counter' }])
  assert.deepEqual(manifest.queues, {
    producers: [{ queue: 'jobs', binding: 'JOBS' }],
    consumers: [
      {
        queue: 'jobs',
        maxBatchSize: null,
        maxBatchTimeoutSeconds: null,
        maxRetries: null,
        retryDelaySeconds: null,
        deadLetterQueue: null,
      },
    ],
  })
})

test('a producer keeps its binding name, which is what the queue binding needs', () => {
  const manifest = parseWranglerManifest(
    `
name = "embedder"
main = "src/index.ts"
compatibility_date = "2026-08-01"

[[queues.producers]]
queue = "vault-embed"
binding = "VAULT_EMBED_QUEUE"
`,
    'toml'
  )
  assert.deepEqual(manifest.queues.producers, [{ queue: 'vault-embed', binding: 'VAULT_EMBED_QUEUE' }])
})

test('a consumer keeps every tuning key wrangler documents', () => {
  const manifest = parseWranglerManifest(
    `
name = "embedder"
main = "src/index.ts"
compatibility_date = "2026-08-01"

[[queues.consumers]]
queue = "vault-embed"
max_batch_size = 10
max_batch_timeout = 5
max_retries = 3
retry_delay = 30
dead_letter_queue = "vault-embed-dlq"
`,
    'toml'
  )
  assert.deepEqual(manifest.queues.consumers, [
    {
      queue: 'vault-embed',
      maxBatchSize: 10,
      maxBatchTimeoutSeconds: 5,
      maxRetries: 3,
      retryDelaySeconds: 30,
      deadLetterQueue: 'vault-embed-dlq',
    },
  ])
})

test('an absent tuning key stays null rather than guessing a default', () => {
  const manifest = parseWranglerManifest(
    `
name = "embedder"
main = "src/index.ts"
compatibility_date = "2026-08-01"

[[queues.consumers]]
queue = "vault-embed"
`,
    'toml'
  )
  assert.equal(manifest.queues.consumers[0]?.maxBatchSize, null)
})

// max_concurrency lives nested inside queues.consumers, so the ordinary
// top-level ignored-key scan can never see it. Both halves matter: the
// reason has to exist in the map, and parsing a manifest containing the key
// has to actually surface it through `ignored`, or the map entry sits next
// to machinery nothing calls.
test('max_concurrency is reported as honoured at one, not silently dropped', () => {
  assert.match(IGNORED_WITH_REASON['queues.consumers.max_concurrency'] ?? '', /one box/)

  const manifest = parseWranglerManifest(
    `
name = "embedder"
main = "src/index.ts"
compatibility_date = "2026-08-01"

[[queues.consumers]]
queue = "vault-embed"
max_concurrency = 4
`,
    'toml'
  )
  assert.ok(manifest.ignored.includes('queues.consumers.max_concurrency'))
})

// A producer with no binding has nothing for env.WHATEVER.send() to call:
// the TypeError shows up far from the manifest that caused it, so silence
// here is exactly the "dropped binding means a runtime crash blamed on us"
// case this file's own top comment warns about.
test('a producer with no binding is dropped and reported, not silently discarded', () => {
  assert.match(IGNORED_WITH_REASON['queues.producers.binding'] ?? '', /send\(\)/)

  const manifest = parseWranglerManifest(
    `
name = "embedder"
main = "src/index.ts"
compatibility_date = "2026-08-01"

[[queues.producers]]
queue = "vault-embed"
`,
    'toml'
  )
  assert.deepEqual(manifest.queues.producers, [])
  assert.ok(manifest.ignored.includes('queues.producers.binding'))
})

// A wrong-typed tuning key is the worse silence: an absent key gets the
// broker's default and the deploy output never has to mention it, but a
// quoted number here looks like it took effect while the parser quietly
// dropped it and the same default applied underneath.
test('a tuning key of the wrong type is dropped and reported, not silently defaulted', () => {
  assert.match(IGNORED_WITH_REASON['queues.consumers.max_batch_size'] ?? '', /default/)

  const manifest = parseWranglerManifest(
    `
name = "embedder"
main = "src/index.ts"
compatibility_date = "2026-08-01"

[[queues.consumers]]
queue = "vault-embed"
max_batch_size = "10"
`,
    'toml'
  )
  assert.equal(manifest.queues.consumers[0]?.maxBatchSize, null)
  assert.ok(manifest.ignored.includes('queues.consumers.max_batch_size'))
})

// Silence about a dropped key in a config file the user believes is
// authoritative is how a platform earns a reputation for lying.
test('keys we do not act on are reported, with a reason where we have one', () => {
  const manifest = parseWranglerManifest(SAMPLE_TOML, 'toml')
  assert.deepEqual(manifest.ignored, ['account_id', 'routes', 'workers_dev'])

  const described = describeIgnored(manifest.ignored)
  assert.match(described.join('\n'), /routes: hostnames come from hobby/)
  assert.match(described.join('\n'), /account_id: has no meaning outside Cloudflare/)
})

test('an unrecognised key is reported as unrecognised, not silently explained away', () => {
  assert.deepEqual(describeIgnored(['some_future_key']), ['some_future_key: not recognised by hobby'])
  assert.deepEqual(ignoredEntries(['some_future_key', 'routes']), [
    { key: 'some_future_key', reason: 'not recognised by hobby' },
    { key: 'routes', reason: 'hostnames come from hobby: <resource>.<project>.<domain>' },
  ])
})

// Issues #149 and #152: the keys a real production monorepo (sixteen
// manifests) actually used, each with a named reason rather than the
// alarming-sounding "not recognised". `ai` in particular is the binding a
// worker finds undefined at runtime if nobody said so at deploy time.
test('ai, services, env, assets, hyperdrive and migrations all carry a named reason', () => {
  const entries = ignoredEntries(['ai', 'services', 'env', 'assets', 'hyperdrive', 'migrations'])
  for (const entry of entries) {
    assert.notEqual(entry.reason, 'not recognised by hobby', `${entry.key} has no reason`)
  }
  assert.match(entries[0]?.reason ?? '', /Workers AI is not provided by hobby/)
  assert.match(entries[5]?.reason ?? '', /nothing to migrate/)
})

test('a manifest with [ai], [[services]], [env.staging], [assets] and [[hyperdrive]] lists each as ignored', () => {
  const toml = `
name = "indexer"
main = "src/index.ts"
compatibility_date = "2024-09-23"
[ai]
binding = "AI"
[[services]]
binding = "AUTH"
service = "auth"
[env.staging]
name = "indexer-staging"
[assets]
directory = "./public"
[[hyperdrive]]
binding = "HYPERDRIVE"
id = "abc"
`
  const manifest = parseWranglerManifest(toml, 'toml')
  assert.deepEqual(manifest.ignored, ['ai', 'assets', 'env', 'hyperdrive', 'services'])
})

test('a manifest with no main or no compatibility_date is refused with a reason', () => {
  assert.throws(
    () => parseWranglerManifest('name = "api"\ncompatibility_date = "2026-08-01"\n', 'toml'),
    (err: unknown) => {
      assert.ok(err instanceof HobbyError)
      assert.match(err.message, /no `main`/)
      return true
    }
  )
  assert.throws(
    () => parseWranglerManifest('main = "src/index.ts"\n', 'toml'),
    /no `compatibility_date`/
  )
})

test('wrangler.jsonc is read too, comments and all', () => {
  const jsonc = `{
  // the entry point
  "main": "src/index.ts",
  "compatibility_date": "2026-08-01", /* required by workerd */
  "vars": { "URL": "https://example.com//path" }
}`
  const manifest = parseWranglerManifest(jsonc, 'json')
  assert.equal(manifest.main, 'src/index.ts')
  // A `//` inside a string is not a comment. Stripping it would corrupt the
  // value, and a corrupted URL is a bug the user would blame on their code.
  assert.equal(manifest.vars['URL'], 'https://example.com//path')
})

test('stripJsonComments leaves string contents alone', () => {
  assert.equal(stripJsonComments('{"a":"x//y"}'), '{"a":"x//y"}')
  assert.equal(stripJsonComments('{"a":"x/*y*/z"}'), '{"a":"x/*y*/z"}')
  assert.equal(stripJsonComments('{"a":1} // trailing'), '{"a":1} ')
  assert.equal(stripJsonComments('{"a":"esc\\\\"} // x'), '{"a":"esc\\\\"} ')
})

test('findWranglerManifest prefers jsonc, then json, then toml', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-worker-order-'))
  writeFileSync(join(dir, 'wrangler.toml'), 'main = "t.ts"\ncompatibility_date = "2026-01-01"\n')
  assert.equal(findWranglerManifest(dir).file, 'wrangler.toml')

  writeFileSync(join(dir, 'wrangler.jsonc'), '{"main":"j.ts","compatibility_date":"2026-01-01"}')
  assert.equal(findWranglerManifest(dir).file, 'wrangler.jsonc')
})

test('a directory with no manifest says what it looked for', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-worker-empty-'))
  assert.throws(
    () => findWranglerManifest(dir),
    (err: unknown) => {
      assert.ok(err instanceof HobbyError)
      assert.match(err.message, /no wrangler manifest/)
      // The hint is where the useful part lives: "no manifest" alone does
      // not tell anyone what filenames were tried.
      assert.match(err.hint ?? '', /wrangler\.jsonc, wrangler\.json or wrangler\.toml/)
      return true
    }
  )
})

// Record-before-code for the worker kind. This is the sharper of the two
// (app has the same test in packages/app/test/app.test.ts): a sourceless
// worker still writes durableObjectUniqueKeyModifier through the same
// two-step create-then-update the built path uses, and a regression that
// left the '' placeholder in place would orphan every Durable Object sqlite
// file this worker will ever own, silently, on its first real deploy.
test('a worker created without a source is undeployed, has its own id as its unique key modifier, and builds nothing', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)

  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: null,
    databaseResourceId: null,
  })
  const resource = result.resource

  assert.equal(resource.kind, 'worker')
  assert.equal(resource.state, 'undeployed')
  assert.equal(resource.config.image, null)
  assert.equal(resource.config.manifest, null)
  assert.equal(resource.config.hostname, 'api.blog.localhost')

  // The specific regression this guards against: a broken two-step write
  // leaves exactly the '' placeholder rather than the row's own id.
  assert.notEqual(resource.config.durableObjectUniqueKeyModifier, '')
  assert.equal(resource.config.durableObjectUniqueKeyModifier, resource.id)

  // The returned object must match what the store actually holds, not a
  // stale pre-write snapshot: this is the exact bug the brief's own sample
  // code (spreading the pre-setResourceState `created`) would have shipped.
  const stored = deps.store.getResource(resource.id)
  assert.equal(stored?.state, resource.state)
  assert.equal(stored?.kind, 'worker')
  if (stored?.kind === 'worker') {
    assert.equal(stored.config.durableObjectUniqueKeyModifier, resource.id)
  }

  // No build, no container: a record is a row, not a container.
  assert.deepEqual(runtime._builds, [])
  assert.equal(runtime._specs.has(resource.config.containerName), false)
  assert.equal((await runtime.inspect(resource.config.containerName)).exists, false)
})

// The sharpest data-loss edge in the whole kind: workerd derives every
// Durable Object's storage identity from this, so a value that changes
// orphans every object silently.
test('the durable object unique key is derived from the resource id, not from names', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })

  const key = uniqueKeyFor(result.resource.id, 'Counter')
  assert.equal(key, `${result.resource.id}-Counter`)

  const manifest = buildRunnerManifest(deps, result.resource)
  assert.equal(manifest.durableObjects['COUNTER']?.unsafeUniqueKey, key)
  assert.equal(manifest.durableObjects['COUNTER']?.useSQLite, true)
})

test('a redeploy does not change the durable object unique key', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const source = workerSource()
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: source,
    databaseResourceId: null,
  })
  const before = buildRunnerManifest(deps, created.resource).durableObjects['COUNTER']?.unsafeUniqueKey

  deps.now = () => 1_754_870_500_000
  const deployed = await deployWorker(deps, created.resource)
  const after = buildRunnerManifest(deps, deployed.resource).durableObjects['COUNTER']?.unsafeUniqueKey

  assert.equal(after, before)
  assert.notEqual(deployed.image, created.resource.config.image, 'the image should have changed even though the key did not')
})

// The other two fields that sit above the manifest split, and the reason
// they sit there. deployWorker rebuilds `manifest` wholesale from the
// wrangler file on every deploy, so anything inside it is re-derived; these
// two must not be. A moved controlPort delivers every queue batch to a port
// nothing is listening on, and a rotated queueToken 401s every container
// that is already running with the old one, which reads as the broker being
// down rather than as a credential that changed. Neither failure produces an
// error at deploy time, which is why it is asserted here rather than trusted
// to the spread in deployWorker's config literal.
test('a redeploy changes neither the control port nor the queue token', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })
  const before = created.resource.config

  deps.now = () => 1_754_870_500_000
  const deployed = await deployWorker(deps, created.resource)

  assert.equal(deployed.resource.config.controlPort, before.controlPort)
  assert.equal(deployed.resource.config.queueToken, before.queueToken)
  assert.notEqual(deployed.image, before.image, 'the image should have changed even though these did not')
})

// The same guarantee across the other boundary: a worker created from Studio
// with no code gets both fields at row creation (createWorkerResource's
// sourceless path), and the FIRST deploy must not mint new ones either. That
// is the whole reason they are allocated there rather than at deploy time.
test('a first deploy changes neither the control port nor the queue token', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: null,
    databaseResourceId: null,
  })
  const before = created.resource.config
  assert.ok(before.controlPort > 0, 'an undeployed worker already has a control port')
  assert.ok(before.queueToken.length > 0, 'an undeployed worker already has a queue token')
  assert.notEqual(before.controlPort, before.hostPort, 'the two ports must not collide')

  const deployed = await deployWorker(deps, created.resource, { sourcePath: workerSource() })

  assert.equal(deployed.resource.config.controlPort, before.controlPort)
  assert.equal(deployed.resource.config.queueToken, before.queueToken)
})

// Record-before-code's actual acceptance criterion for the worker kind: a
// worker created with sourcePath: null (see the sourceless test above) is
// deployed into, not recreated. This is the sharper of the two mirrored
// tests (app's equivalent lives in packages/app/test/app.test.ts): a worker
// carries a durable-object identity from the moment its row exists, and a
// first deploy must not disturb it.
test('a first deploy on an undeployed worker succeeds and preserves identity', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: null,
    databaseResourceId: null,
  })
  assert.equal(created.resource.state, 'undeployed')

  const deployed = await deployWorker(deps, created.resource, { sourcePath: workerSource() })

  assert.equal(deployed.resource.state, 'sleeping')
  assert.notEqual(deployed.resource.config.image, null)
  assert.notEqual(deployed.resource.config.manifest, null)
  // The identity allocated at creation survives the deploy. A hostname that
  // moved on first deploy would invalidate anything the user had already
  // written down or pointed DNS at.
  assert.equal(deployed.resource.config.hostname, created.resource.config.hostname)
  assert.equal(deployed.resource.config.hostPort, created.resource.config.hostPort)
  // The load-bearing assertion: workerd derives Durable Object storage
  // identity from this value, and it must still be the id assigned at
  // creation, not something regenerated at deploy time. A change here
  // orphans every Durable Object sqlite file this worker will ever own.
  assert.equal(deployed.resource.config.durableObjectUniqueKeyModifier, created.resource.id)

  // The returned object must match what the store actually holds, not a
  // stale snapshot from mid-deploy.
  const stored = deps.store.getResource(created.resource.id)
  assert.equal(stored?.state, deployed.resource.state)
})

test('a failed first deploy on a worker returns it to undeployed, not failed', async () => {
  // `failed` means "there is code here and it broke". `undeployed` means
  // "there is no code here". Collapsing the two leaves Studio unable to say
  // which command fixes it, which is the whole reason the state exists. Same
  // rule, same test shape, as deployApp's equivalent in
  // packages/app/test/app.test.ts.
  const runtime = createFakeRuntime()
  runtime.build = async (): Promise<string> => {
    throw new HobbyError('build_failed', 'docker build failed', 'step 3 of 7')
  }
  const deps = buildDeps({ runtime })
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: null,
    databaseResourceId: null,
  })

  await assert.rejects(
    () => deployWorker(deps, created.resource, { sourcePath: workerSource() }),
    /docker build failed/
  )

  assert.equal(deps.store.getResource(created.resource.id)?.state, 'undeployed')
})

// I4: unlike the build-failure test above, this fails AFTER startWorker
// already created and started a real container (the build and the replace
// both succeed, only the readiness probe fails), which is the shape that
// used to leak a container nothing would ever stop: rolling `state` back to
// `undeployed` hides it from reconcile.ts (skipReconcile) and from the
// hibernator (its `state !== 'running'` gate), so a container left running
// here would run forever. Same shape as deployApp's equivalent test in
// packages/app/test/app.test.ts.
test('a failed first deploy on the readiness probe leaves no running container', async () => {
  const deps = buildDeps({ workerProbeFactory: () => async () => false })
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: null,
    databaseResourceId: null,
  })

  await assert.rejects(
    () => deployWorker(deps, created.resource, { sourcePath: workerSource() }),
    /did not start serving/
  )

  assert.equal(deps.store.getResource(created.resource.id)?.state, 'undeployed')
  const status = await runtime.inspect(created.resource.config.containerName)
  assert.equal(status.exists, false)
})

// I5: assertWorkerConfig had no production call site despite its own file
// comment and ADR 0014 both claiming it runs on every read of a stored
// worker config. buildRunnerManifest is where it is now wired in, since that
// is the one function both the start path (containerSpec) and the eject path
// (routes.ts's renderCompose) flow through to actually dereference
// config.manifest. Constructs the legacy row the same way
// unique-key-stability.test.ts already does for assertWorkerConfig directly:
// a config missing the `manifest` key entirely, which is the shape a
// pre-split row parses into through store.ts's unchecked cast, and which the
// `config.manifest === null` check just below assertWorkerConfig cannot
// catch on its own since `undefined !== null`.
test('buildRunnerManifest rejects a worker row that predates the manifest split', () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const legacyConfig = {
    image: 'hobby-blog-legacy:old',
    containerName: 'hobby-blog-legacy',
    hostPort: 35500,
    containerPort: 8787,
    hostname: 'legacy.blog.hobby.local',
    durableObjectUniqueKeyModifier: 'legacy-id',
    databaseResourceId: null,
  } as unknown as WorkerConfig
  const legacyResource = {
    id: 'legacy-id',
    projectId: project.id,
    kind: 'worker',
    name: 'legacy',
    state: 'sleeping',
    config: legacyConfig,
    lastActiveAt: null,
    createdAt: new Date(),
  } as unknown as WorkerResource

  assert.throws(() => buildRunnerManifest(deps, legacyResource), /predates the manifest split/)
})

test('a bound database becomes a hyperdrive binding against the container name', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const pgConfig: PostgresConfig = {
    image: 'postgres:18-alpine',
    containerName: 'hobby-blog-primary',
    hostPort: 15432,
    dataDir: '/tmp/pgdata',
    superuser: 'postgres',
    password: 'secret-password',
    database: 'blog',
  }
  const db = deps.store.createResource({ projectId: project.id, kind: 'postgres', name: 'primary', config: pgConfig })

  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: db.id,
  })

  const manifest = buildRunnerManifest(deps, result.resource)
  // Through the proxy, by the host's container-facing name (issue #53, the
  // same shape as the app kind's DATABASE_URL), never straight at the
  // database container.
  assert.equal(manifest.hyperdrives?.['DB'], 'postgres://postgres:secret-password@host.docker.internal:5432/blog')
})

test('the container mounts state and durable object storage separately', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })

  const spec = runtime._specs.get(result.resource.config.containerName)
  assert.ok(spec !== undefined)
  const targets = spec.binds.map((b) => b.container).sort()
  assert.deepEqual(targets, ['/hobby/do', '/hobby/state'])
  // The do/ mount is its own directory precisely so the daemon's alarm
  // mirror can scan it and find nothing but durable object storage.
  const doBind = spec.binds.find((b) => b.container === '/hobby/do')
  assert.match(doBind?.host ?? '', /projects\/blog\/api\/do$/)
  assert.equal(spec.ports[0]?.container, 8787)
  assert.equal(spec.ports[0]?.bind, '127.0.0.1')
})

// The control channel is a second published port, not a proxy in front of
// the worker's own: see docs/queues/specs/2026-08-13-queues-design.md,
// "Delivery over a second port, not a proxy".
test('the container publishes a second port for the control channel', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })

  const spec = runtime._specs.get(result.resource.config.containerName)
  assert.ok(spec !== undefined)
  assert.equal(spec.ports.length, 2)
  assert.equal(spec.ports[1]?.host, result.resource.config.controlPort)
  assert.equal(spec.ports[1]?.container, 8788)
  assert.equal(spec.ports[1]?.bind, '127.0.0.1')
  // Allocated from the same range as hostPort, and distinct from it: two
  // sequential allocatePort calls before either is persisted must not
  // collide (packages/core/test/store.test.ts pins the mechanism this
  // depends on).
  assert.notEqual(result.resource.config.controlPort, result.resource.config.hostPort)
})

// SAMPLE_TOML declares one producer, binding JOBS on queue jobs, which is
// what makes this manifest worth reading: the shim needs both the binding
// name and the queue name, and the runner needs the daemon's future enqueue
// listener URL and a token, none of which existed before this task.
test('the runner manifest carries the control port and the queue endpoint', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })

  const manifest = buildRunnerManifest(deps, result.resource)
  assert.equal(manifest.controlPort, result.resource.config.controlPort)
  assert.equal(manifest.queueEndpoint, 'http://host.docker.internal:7434/enqueue')
  // The token comes from config, generated once at creation, NOT from
  // resource.id: the id is published by every daemon route that lists or
  // reads a resource (see the wire.ts redaction test), so using it as a
  // bearer credential would defeat the scoping the token exists to provide.
  assert.equal(manifest.queueToken, result.resource.config.queueToken)
  assert.notEqual(manifest.queueToken, result.resource.id)
  assert.ok(manifest.queueToken !== null && manifest.queueToken.length > 0)
  assert.deepEqual(manifest.queueBindings, [{ binding: 'JOBS', queue: 'jobs' }])
})

// A resource created before queueToken existed has none: the stored JSON
// simply lacks the key. startWorker backfills it once rather than leaving a
// producer silently disabled until a redeploy.
test('a worker with no stored queueToken gets one backfilled on start, and never "undefined"', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })

  // Simulate a resource created before this field existed: strip it from
  // the stored config directly, bypassing the type.
  const stale = { ...result.resource.config } as Record<string, unknown>
  delete stale['queueToken']
  deps.store.updateResourceConfig(result.resource.id, stale as never)
  const before = deps.store.getResource(result.resource.id)
  assert.ok(before !== null && before.kind === 'worker')
  assert.equal(before.config.queueToken, undefined)

  await startWorker(deps, before)

  const after = deps.store.getResource(result.resource.id)
  assert.ok(after !== null && after.kind === 'worker')
  assert.equal(typeof after.config.queueToken, 'string')
  assert.ok(after.config.queueToken.length > 0)

  const manifest = buildRunnerManifest(deps, after)
  assert.equal(manifest.queueToken, after.config.queueToken)
})

// A minimal, hand-built WorkerConfig for the readiness tests below, which
// need real ports pointing at real local servers rather than anything
// createWorkerResource's own wrangler.toml flow would build, since the whole
// point is to exercise defaultProbeFactory itself, not a fake one.
// Split out from sampleWorkerConfig for the reason the same pair is split in
// packages/cli/test/kind-dispatch.test.ts: a test that only wants to change
// `queues` cannot spread a `WorkerManifest | null` field without TypeScript's
// spread rules widening every property to optional.
function sampleWorkerManifest(overrides: Partial<WorkerManifest> = {}): WorkerManifest {
  return {
    source: { path: '/src/api', manifest: 'wrangler.toml' },
    compatibilityDate: '2026-08-01',
    compatibilityFlags: [],
    vars: {},
    kvNamespaces: [],
    r2Buckets: [],
    d1Databases: [],
    queues: { producers: [], consumers: [] },
    durableObjects: [],
    ...overrides,
  }
}

function sampleWorkerConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    image: 'hobby/workerd:1',
    containerName: 'hobby-blog-api-readiness',
    hostPort: 0,
    controlPort: 0,
    queueToken: 'test-queue-token',
    containerPort: 8787,
    hostname: 'api.blog.localhost',
    durableObjectUniqueKeyModifier: 'stable-modifier',
    databaseResourceId: null,
    manifest: sampleWorkerManifest(),
    ...overrides,
  }
}

// A tiny stand-in for "a real HTTP server is listening here", used instead
// of a bare TCP listener because the whole point of these tests is that a
// TCP connect is not enough (worker.ts's own httpProbe comment says why).
function realHttpServer(status: number): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end('{}')
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({ server, port })
    })
  })
}

// A port nothing is listening on, obtained by having the OS allocate one and
// then releasing it, rather than by assuming some other port plus one is free.
//
// The assume-plus-one version was flaky: it took an ephemeral port for the main
// server and used port + 1 for the control port, which another concurrently
// running test suite can perfectly well be holding. Under six parallel runs of
// this suite it failed with "the main port answers but nothing is listening on
// the control port yet", because something was.
//
// This still has a theoretical window between close and use, but the port was
// allocated to this process rather than guessed, which is the difference that
// matters.
async function reservedFreePort(): Promise<number> {
  const { server, port } = await realHttpServer(200)
  await closeServer(server)
  return port
}

// A real HTTP server that records every request line it receives, so a
// test can assert that readiness sent it nothing.
function countingHttpServer(): Promise<{ server: Server; port: number; requests: string[] }> {
  const requests: string[] = []
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      requests.push(`${req.method ?? ''} ${req.url ?? ''}`)
      res.writeHead(200)
      res.end()
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({ server, port, requests })
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

// The regression this task exists to prevent, but arriving through the
// readiness probe instead of the broker: if the control port's HTTP server
// never came up (its listen() failed, or the runner crashed moments after
// the main port started), a worker that only probes the main port would be
// recorded running anyway, and every batch the daemon later delivers goes to
// a port with nothing behind it, while the worker looks entirely healthy.
//
// Real sockets throughout, no workerProbeFactory override: a mocked probe
// cannot demonstrate this, since the whole bug is in what the real one does.
test('readiness requires the control port too, once the worker declares a queue binding', async () => {
  const deps = buildDeps({ workerProbeFactory: undefined })
  const project = makeProject(deps.store)
  const { server: mainServer, port: hostPort } = await realHttpServer(200)

  try {
    // Named for the phase it belongs to: the test later starts a real control
    // server and rebinds the config to that one, so two different ports are in
    // play and calling both controlPort is what collided.
    const quietControlPort = await reservedFreePort()
    const config = sampleWorkerConfig({
      hostPort,
      // Nothing is listening here yet, which is the first assertion below.
      // Reserved rather than hostPort + 1: see reservedFreePort.
      controlPort: quietControlPort,
      manifest: sampleWorkerManifest({
        queues: {
          producers: [],
          consumers: [
            {
              queue: 'jobs',
              maxBatchSize: null,
              maxBatchTimeoutSeconds: null,
              maxRetries: null,
              retryDelaySeconds: null,
              deadLetterQueue: null,
            },
          ],
        },
      }),
    })
    const created = deps.store.createResource({ projectId: project.id, kind: 'worker', name: 'api', config })
    const resource = deps.store.getResource(created.id)
    assert.ok(resource !== null && resource.kind === 'worker')

    assert.equal(
      await probeWorker(deps, resource),
      false,
      'the main port answers but nothing is listening on the control port yet'
    )

    const { server: controlServer, port: controlPort } = await realHttpServer(400)
    // Same object, new controlPort: createResource already fixed the config
    // this resource holds, so the probe (which reads resource.config) needs
    // a resource that actually points at the server just opened.
    deps.store.updateResourceConfig(resource.id, { ...resource.config, controlPort })
    const updated = deps.store.getResource(resource.id)
    assert.ok(updated !== null && updated.kind === 'worker')

    try {
      assert.equal(await probeWorker(deps, updated), true, 'both ports answer a real HTTP request now')
    } finally {
      await closeServer(controlServer)
    }
  } finally {
    await closeServer(mainServer)
  }
})

// Issue #161: the probe used to send `GET /` to the worker's own port, which
// ran the user's fetch handler on every start, queue and alarm wakes
// included. Readiness is now the control port alone, which the runner only
// starts once workerd is listening, so the worker port is never asked.
test('readiness never sends a request to the worker port, for a worker with no queue binding at all', async () => {
  const deps = buildDeps({ workerProbeFactory: undefined })
  const project = makeProject(deps.store)
  const { server: mainServer, port: hostPort, requests } = await countingHttpServer()
  const { server: controlServer, port: controlPort } = await realHttpServer(404)

  try {
    const config = sampleWorkerConfig({
      hostPort,
      controlPort,
      manifest: sampleWorkerManifest({ queues: { producers: [], consumers: [] } }),
    })
    const created = deps.store.createResource({ projectId: project.id, kind: 'worker', name: 'api', config })
    const resource = deps.store.getResource(created.id)
    assert.ok(resource !== null && resource.kind === 'worker')

    assert.equal(await probeWorker(deps, resource), true, 'the control port answering is readiness')
    assert.equal(requests.length, 0, 'nothing reached the user worker')
  } finally {
    await closeServer(mainServer)
    await closeServer(controlServer)
  }
})

// The whole point of ADR 0013: Miniflare's own queue broker keeps its
// backlog in memory, so if it is ever constructed here it will accept sends
// and never deliver them. This has to hold even for a worker that DOES
// declare producers and consumers in its wrangler manifest.
test('miniflare is never given queueProducers or queueConsumers, so its in-memory broker is not built', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })

  const manifest = buildRunnerManifest(deps, result.resource)
  assert.deepEqual(manifest.queueProducers, [])
  assert.deepEqual(manifest.queueConsumers, [])
})

// A worker with no producer binding has nothing for the shim to reach: a
// live URL and a real token with no binding pointed at them would just be
// an unused credential sitting in the manifest.
test('a producer container maps host.docker.internal, because Linux does not resolve it', async () => {
  // Half one of the Linux producer break. The runner manifest hands producers
  // http://host.docker.internal/enqueue, and nothing inside a container on
  // Linux resolves that name unless it is mapped. Before this, nothing emitted
  // --add-host, so every send failed DNS on exactly the hardware this project
  // is aimed at.
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(
      `
name = "api"
main = "src/index.ts"
compatibility_date = "2026-08-01"

[[queues.producers]]
binding = "JOBS"
queue = "jobs"
`,
      'wrangler.toml'
    ),
    databaseResourceId: null,
  })

  const spec = runtime._specs.get(result.resource.config.containerName)
  assert.ok(spec !== undefined)
  assert.deepEqual(
    spec.extraHosts,
    [{ name: 'host.docker.internal', address: 'host-gateway' }],
    'host-gateway, not a literal address: the gateway differs per project network'
  )
})

test('a worker with no producers is given no extra hosts', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  // Explicitly manifest-free: the default SAMPLE_TOML fixture declares a
  // producer, so using it here would have asserted the opposite of the
  // intent and passed for the wrong reason.
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(
      `
name = "api"
main = "src/index.ts"
compatibility_date = "2026-08-01"
`,
      'wrangler.toml'
    ),
    databaseResourceId: null,
  })

  const spec = runtime._specs.get(result.resource.config.containerName)
  assert.ok(spec !== undefined)
  assert.deepEqual(spec.extraHosts, [], 'nothing to reach, nothing to map')
})

test('a worker with no queue producer gets no queue endpoint or token', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(
      `
name = "api"
main = "src/index.ts"
compatibility_date = "2026-08-01"
`,
      'wrangler.toml'
    ),
    databaseResourceId: null,
  })

  const manifest = buildRunnerManifest(deps, result.resource)
  assert.equal(manifest.queueEndpoint, null)
  assert.equal(manifest.queueToken, null)
  assert.deepEqual(manifest.queueBindings, [])
})

test('a worker is created asleep, having been proven to serve', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const result = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })
  assert.equal(result.resource.state, 'sleeping')
  assert.deepEqual(result.ignored, ['account_id', 'routes', 'workers_dev'])
})

test('a worker that never serves fails with a hint about what to read', async () => {
  const deps = buildDeps({ workerProbeFactory: () => async () => false })
  const project = makeProject(deps.store)
  await assert.rejects(
    () =>
      createWorkerResource(deps, {
        project,
        name: 'api',
        sourcePath: workerSource(),
        databaseResourceId: null,
      }),
    (err: unknown) => {
      assert.ok(err instanceof HobbyError)
      assert.equal(err.code, 'wake_timeout')
      assert.match(err.hint ?? '', /compatibility_date/)
      return true
    }
  )
})

test('start and stop move a worker between running and sleeping', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const { resource } = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })

  await startWorker(deps, resource)
  assert.equal(deps.store.getResource(resource.id)?.state, 'running')
  await stopWorker(deps, resource)
  assert.equal(deps.store.getResource(resource.id)?.state, 'sleeping')
})

// Destroying a worker removes the thing that serves requests. It is not an
// instruction to delete data, and a Durable Object's sqlite file is user data
// in the way a postgres data directory is.
test('the generated Dockerfile pins miniflare and bundles for workerd', () => {
  const dockerfile = renderWorkerDockerfile({ main: 'src/index.ts' })
  assert.match(dockerfile, new RegExp(`npm install .*miniflare@${MINIFLARE_VERSION.replace(/\./g, '\\.')}`))
  assert.match(dockerfile, /--conditions=workerd,worker,browser/)
  assert.match(dockerfile, /--target=browser/)
  assert.match(dockerfile, /"src\/index\.ts"/)
  // The runner is embedded rather than COPYed, because the build context is
  // the user's own directory and hobby must not write files into it.
  assert.match(dockerfile, /base64 -d > \/hobby\/runner\.mjs/)
  assert.equal(dockerfile.includes('COPY runner.mjs'), false)
})

// Both of these cost a real Docker run to find, and both are the kind of
// thing that silently reverts under a "simplify the Dockerfile" edit.
test('bun builds and node runs, because miniflare does not work under bun', () => {
  const dockerfile = renderWorkerDockerfile({ main: 'src/index.ts' })
  assert.match(dockerfile, /^FROM oven\/bun:1\.3\.14-alpine AS build$/m)
  assert.match(dockerfile, /^CMD \["node", "\/hobby\/runner\.mjs"\]$/m)
  assert.equal(dockerfile.includes('CMD ["bun"'), false, 'miniflare asserts on a control pipe bun does not provide')
})

// This file runs compiled, from packages/worker/dist/test.
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

// Issue #239. Production runs under the Bun install.sh installs, CI runs the
// unit suite under Node, and the worker build stage pulls a Bun image. Three
// places name a Bun version, and each one floating separately is how a box
// ends up on a Bun nothing was tested against.
test('one Bun version: the build image, install.sh and CI all name the same one', () => {
  assert.match(BUN_VERSION, /^\d+\.\d+\.\d+$/, 'an exact version, not a floating tag')
  assert.equal(BUN_IMAGE, `oven/bun:${BUN_VERSION}-alpine`)

  const installScript = readFileSync(join(REPO_ROOT, 'install.sh'), 'utf8')
  const pin = /^BUN_PIN="\$\{HOBBY_BUN_VERSION:-([^}]+)\}"$/m.exec(installScript)
  assert.ok(pin, 'install.sh pins the Bun it installs (BUN_PIN)')
  assert.equal(pin[1], BUN_VERSION, 'install.sh BUN_PIN and BUN_VERSION (runtime-image.ts) must be raised together')

  const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')
  const images = workflow.match(/oven\/bun:[^\s"']+/g) ?? []
  assert.ok(images.length > 0, 'ci.yml names the Bun image it pulls')
  for (const image of images) assert.equal(image, BUN_IMAGE, 'ci.yml must name the same Bun image')
})

test('the runtime stage is glibc, because workerd ships no musl binary', () => {
  const dockerfile = renderWorkerDockerfile({ main: 'src/index.ts' })
  assert.match(dockerfile, /^FROM node:22-bookworm-slim$/m)
  assert.equal(
    /^FROM node:.*-alpine$/m.test(dockerfile),
    false,
    'on alpine, spawning workerd fails with ENOENT that reads like a missing file and is a missing platform'
  )
})

// The third thing a real Docker run found, and the one with the worst failure
// mode: a build error that blames the user's imports for a platform gap.
test('cloudflare: modules are external, because workerd provides them at runtime', () => {
  const dockerfile = renderWorkerDockerfile({ main: 'src/index.ts' })
  assert.match(dockerfile, /--external "cloudflare:\*"/)
  // Without this, `import { DurableObject } from 'cloudflare:workers'`, the
  // documented way to write a Durable Object, fails with
  // `Could not resolve: "cloudflare:workers". Maybe you need to "bun install"?`
  // and no Durable Object written the modern way can be deployed at all.
})

test('a worker entry path with a space or a quote cannot break out of the build command', () => {
  const dockerfile = renderWorkerDockerfile({ main: 'src/my worker".ts' })
  assert.match(dockerfile, /"src\/my worker\\"\.ts"/)
})

// Issue #78, the worker half: a redeploy that fails readiness puts the
// previous image back rather than leaving a broken one where a working one
// was.
test('a redeploy that fails readiness rolls the worker back to the previous image', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  const source = workerSource()
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: source,
    databaseResourceId: null,
  })
  const firstImage = created.resource.config.image
  assert.ok(firstImage !== null)

  deps.now = () => 1_754_870_500_000
  deps.workerProbeFactory = () => async () => false
  await assert.rejects(
    () => deployWorker(deps, created.resource),
    (err: unknown) => {
      assert.ok(err instanceof HobbyError)
      assert.match(err.hint ?? '', new RegExp(`previous image ${firstImage} was put back`))
      return true
    }
  )

  const after = deps.store.getResource(created.resource.id)
  assert.ok(after !== null && after.kind === 'worker')
  assert.equal(after.state, 'sleeping')
  assert.equal(after.config.image, firstImage)
  assert.equal(runtime._specs.get(created.resource.config.containerName)?.image, firstImage)
  assert.equal((await runtime.inspect(created.resource.config.containerName)).running, false)
})

// Issue #74: secrets set outside the manifest (WorkerConfig.env) reach the
// runner as vars, over the manifest's own, and survive a redeploy that
// does not mention them.
test('config.env is merged over the manifest vars at start and kept across a redeploy', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const source = workerSource(
    'name = "api"\nmain = "src/index.ts"\ncompatibility_date = "2026-08-01"\n[vars]\nMODE = "file"\nSHARED = "file"\n'
  )
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: source,
    databaseResourceId: null,
    env: { SHARED: 'secret', TOKEN: 't' },
  })
  const vars = buildRunnerManifest(deps, created.resource).vars
  assert.deepEqual(vars, { MODE: 'file', SHARED: 'secret', TOKEN: 't' })

  const redeployed = await deployWorker(deps, created.resource, {})
  assert.deepEqual(redeployed.resource.config.env, { SHARED: 'secret', TOKEN: 't' })

  const replaced = await deployWorker(deps, redeployed.resource, { env: { ONLY: '1' } })
  assert.deepEqual(replaced.resource.config.env, { ONLY: '1' })
  assert.deepEqual(buildRunnerManifest(deps, replaced.resource).vars, { MODE: 'file', SHARED: 'file', ONLY: '1' })
})

// Issues #147, #148 and #151: the generated Dockerfile for a worker in a
// workspace, with nodejs_compat on, with install errors visible.
test('nodejs_compat leaves node:* and the bare builtin names external; without the flag they are not', () => {
  const on = renderWorkerDockerfile({ main: 'src/index.ts', compatibilityFlags: ['nodejs_compat'] })
  assert.match(on, /--external "node:\*"/)
  assert.match(on, /--external "dns"/)
  assert.match(on, /--external "tls"/)
  assert.match(on, /--external "util\/types"/)
  assert.match(on, /--external "cloudflare:\*"/)
  assert.equal(on.includes('--external "_http_common"'), false, 'internal modules are not listed')

  const off = renderWorkerDockerfile({ main: 'src/index.ts', compatibilityFlags: [] })
  assert.equal(off.includes('--external "node:*"'), false)
  assert.equal(off.includes('--external "dns"'), false)
  assert.deepEqual(nodeBuiltinExternals(['nodejs_compat_v2']).slice(0, 1), ['node:*'])
})

test('the install step shows its errors, skips only when there is no package.json, and uses pnpm for a pnpm workspace', () => {
  const dockerfile = renderWorkerDockerfile({ main: 'src/index.ts' })
  assert.equal(dockerfile.includes('2>/dev/null'), false, 'install errors were swallowed (issue #151)')
  assert.equal(dockerfile.includes('|| true'), false)
  assert.match(dockerfile, /if \[ -f pnpm-lock\.yaml \]; then bunx pnpm install --frozen-lockfile; elif \[ -f package\.json \]; then bun install; fi/)
})

test('a worker inside a workspace bundles from its own directory within the root context', () => {
  const dockerfile = renderWorkerDockerfile({ main: 'src/index.ts', dir: 'apps/workers/indexer' })
  assert.match(dockerfile, /^RUN cd "apps\/workers\/indexer" && bun build "src\/index\.ts"/m)
  const flat = renderWorkerDockerfile({ main: 'src/index.ts', dir: '.' })
  assert.match(flat, /^RUN bun build "src\/index\.ts"/m)
})

test('a worker build excludes node_modules and .git from the context and names the generated Dockerfile', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  await createWorkerResource(deps, { project, name: 'api', sourcePath: workerSource(), databaseResourceId: null })
  assert.deepEqual(runtime._builds[0]?.exclude, WORKER_CONTEXT_EXCLUDES)
  assert.ok(runtime._builds[0]?.dockerfile.endsWith('/.hobby.Dockerfile'))
})

test('--context builds from the workspace root, persists it, and a redeploy keeps it', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  const root = mkdtempSync(join(tmpdir(), 'hobby-workspace-'))
  const dir = join(root, 'apps', 'indexer')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'wrangler.toml'), SAMPLE_TOML)
  writeFileSync(join(dir, 'index.ts'), 'export default { fetch: () => new Response("ok") }\n')

  const created = await createWorkerResource(deps, { project, name: 'indexer', sourcePath: dir, databaseResourceId: null, context: root })
  assert.equal(runtime._builds[0]?.contextPath, root)
  assert.equal(created.resource.config.manifest?.source.context, root)
  assert.equal(created.resource.config.manifest?.source.path, dir)
  const dockerfile = readFileSync(runtime._builds[0]?.dockerfile ?? '', 'utf8')
  assert.match(dockerfile, /^RUN cd "apps\/indexer" && bun build/m)

  const redeployed = await deployWorker(deps, created.resource, {})
  assert.equal(runtime._builds[1]?.contextPath, root)
  assert.equal(redeployed.resource.config.manifest?.source.context, root)

  const cleared = await deployWorker(deps, redeployed.resource, { context: null })
  assert.equal(runtime._builds[2]?.contextPath, dir)
  assert.equal(cleared.resource.config.manifest?.source.context, undefined)
})

test('a context that does not contain the worker directory is refused before any build', async () => {
  const deps = buildDeps()
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  const elsewhere = mkdtempSync(join(tmpdir(), 'hobby-elsewhere-'))
  await assert.rejects(
    createWorkerResource(deps, { project, name: 'api', sourcePath: workerSource(), databaseResourceId: null, context: elsewhere }),
    (err: unknown) => err instanceof HobbyError && err.code === 'usage' && /does not contain/.test(err.message)
  )
  assert.deepEqual(runtime._builds, [])
})

// Issue #75: [triggers] crons are read, validated and persisted, and the
// runner's control channel can call scheduled().
test('[triggers] crons are honoured: parsed, validated at deploy time, and no longer reported as ignored', async () => {
  const manifest = parseWranglerManifest(
    'name = "n"\nmain = "src/index.ts"\ncompatibility_date = "2026-08-01"\n[triggers]\ncrons = ["0 3 * * *", "*/15 * * * *"]\n',
    'toml'
  )
  assert.deepEqual(manifest.crons, ['0 3 * * *', '*/15 * * * *'])
  assert.deepEqual(manifest.ignored, [])
  assert.equal(IGNORED_WITH_REASON['triggers'], undefined)

  assert.throws(
    () =>
      parseWranglerManifest(
        'name = "n"\nmain = "src/index.ts"\ncompatibility_date = "2026-08-01"\n[triggers]\ncrons = ["0 25 * * *"]\n',
        'toml'
      ),
    (err: unknown) => err instanceof HobbyError && err.code === 'usage' && /invalid cron expression "0 25 \* \* \*"/.test(err.message)
  )

  const notStrings = parseWranglerManifest(
    'name = "n"\nmain = "src/index.ts"\ncompatibility_date = "2026-08-01"\n[triggers]\ncrons = [1, 2]\n',
    'toml'
  )
  assert.deepEqual(notStrings.crons, [])
  assert.deepEqual(notStrings.ignored, ['triggers.crons'])

  const deps = buildDeps()
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, {
    project,
    name: 'nightly',
    sourcePath: workerSource(`${SAMPLE_TOML}\n[triggers]\ncrons = ["0 3 * * *"]\n`),
    databaseResourceId: null,
  })
  assert.deepEqual(created.resource.config.manifest?.crons, ['0 3 * * *'])
})

test('the runner accepts POST /scheduled and the control worker calls scheduled() on the user worker', () => {
  assert.match(RUNNER_SOURCE, /req\.url !== '\/queue' && req\.url !== '\/scheduled'/)
  assert.match(RUNNER_SOURCE, /'http:\/\/hobby-control' \+ req\.url/)
  assert.match(RUNNER_SOURCE, /env\.USER\.scheduled\(/)
  assert.match(RUNNER_SOURCE, /scheduledTime: payload\.scheduledTime/)
})

// A missing workerd binary (npm silently skipping a platform-specific optional
// dependency it could not download) used to produce an image that built, was
// cached, and died at every wake. The build now proves the runtime loads.
test('the generated Dockerfile proves miniflare loads before the image is tagged', () => {
  const dockerfile = renderWorkerDockerfile({ main: 'src/index.ts' })
  const install = dockerfile.indexOf('npm install --omit=dev')
  const check = dockerfile.indexOf(`RUN node -e "require('miniflare')"`)
  assert.ok(install !== -1 && check > install, 'the load check follows the install')
  assert.ok(check < dockerfile.indexOf('COPY --from=build'), 'and precedes the bundle copy, so a code change does not re-run it')
})

// Issue #80: same as the app kind. A first deploy whose readiness probe
// fails must not leave its container behind, since a `failed` row is
// outside everything that would ever stop it.
test('a worker create that fails readiness removes the container it started', async () => {
  const deps = buildDeps({ workerProbeFactory: () => async () => false })
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)

  await assert.rejects(() =>
    createWorkerResource(deps, { project, name: 'api', sourcePath: workerSource(), databaseResourceId: null })
  )

  const row = deps.store.listResources(project.id)[0]
  assert.ok(row !== undefined && row.kind === 'worker')
  assert.equal(row.state, 'failed')
  assert.equal((await runtime.inspect(row.config.containerName)).exists, false, 'no container is left behind')
})

// Issue #84: every tag the worker ever built goes with it, and a deploy
// keeps only the newest three.
test('destroy removes every tag under the worker repository, and deploy prunes to the newest three', async () => {
  let at = 1_754_870_400_000
  const deps = buildDeps({ now: () => at })
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const project = makeProject(deps.store)
  const source = workerSource()

  let worker = (await createWorkerResource(deps, { project, name: 'api', sourcePath: source, databaseResourceId: null })).resource
  for (let i = 0; i < 4; i++) {
    at += 1000
    worker = (await deployWorker(deps, worker)).resource
  }
  const tags = [...runtime._images].filter((tag) => tag.startsWith('hobby/blog-api-worker:')).sort()
  assert.deepEqual(tags, [
    workerTag('blog', 'api', at - 2000),
    workerTag('blog', 'api', at - 1000),
    workerTag('blog', 'api', at),
  ])

  await destroyWorker(deps, worker)
  assert.deepEqual([...runtime._images].filter((tag) => tag.startsWith('hobby/blog-api-worker:')), [])
})

// Issue #81: a redeploy can rebind the database, and keeps it when the
// field is absent.
test('deployWorker applies databaseResourceId and keeps it when absent', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const created = (await createWorkerResource(deps, { project, name: 'api', sourcePath: workerSource(), databaseResourceId: null })).resource

  const bound = await deployWorker(deps, created, { databaseResourceId: 'db-1' as never })
  assert.equal(bound.resource.config.databaseResourceId, 'db-1')
  const kept = await deployWorker(deps, bound.resource, {})
  assert.equal(kept.resource.config.databaseResourceId, 'db-1')
  const unbound = await deployWorker(deps, kept.resource, { databaseResourceId: null })
  assert.equal(unbound.resource.config.databaseResourceId, null)
})

// Issue #55: a runner that exits at init is reported after one poll with
// its exit code and what it printed, not as a readiness timeout.
test('a worker whose container exits on boot fails fast with the exit code and its last log lines', async () => {
  const runtime = createFakeRuntime()
  runtime.logs = async (): Promise<string> => 'Error: Cannot find module "./missing.js"\n'
  let probes = 0
  const deps = buildDeps({
    runtime,
    config: { ...testConfig(), wakeTimeoutMs: 10_000, readinessPollMs: 5 },
    workerProbeFactory: (config) => async () => {
      probes++
      runtime._state.set(config.containerName, { exists: true, running: false, exitCode: 1 })
      return false
    },
  })
  const project = makeProject(deps.store)
  await assert.rejects(
    () =>
      createWorkerResource(deps, {
        project,
        name: 'api',
        sourcePath: workerSource(),
        databaseResourceId: null,
      }),
    (err: unknown) => {
      assert.ok(err instanceof HobbyError)
      assert.equal(err.code, 'wake_failed')
      assert.match(err.message, /exited with code 1/)
      assert.match(err.hint ?? '', /Cannot find module/)
      return true
    }
  )
  assert.equal(probes, 1)
})

// --- the runner's shutdown (issue #95) --------------------------------------

// The runner is a JS string inside a TS template literal, so a syntax error
// in it only ever surfaced inside the container, at the first wake. This
// hands the exact bytes the Dockerfile embeds to node's own parser.
test('RUNNER_SOURCE parses as an ES module', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-runner-check-'))
  const file = join(dir, 'runner.mjs')
  writeFileSync(file, RUNNER_SOURCE)
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
})

test('the runner replaces the SIGTERM and SIGINT listeners miniflare registers, and exits 0 after dispose', () => {
  // Miniflare's bundle installs `onSignalTerm() { runCallbacks(); process.exit(128 + 15) }`
  // at import time; appended behind it, our handler never ran and every
  // sleep was Exited (143). Reproduced in docker against the pinned
  // miniflare; see docs/compute/CLAUDE.md.
  assert.match(RUNNER_SOURCE, /for \(const signal of \['SIGTERM', 'SIGINT'\]\) \{\s*process\.removeAllListeners\(signal\)\s*process\.on\(signal, shutdown\)/)
  assert.match(RUNNER_SOURCE, /await mf\.dispose\(\)\s*process\.exit\(0\)/)
  // And a deadline under worker.ts's STOP_TIMEOUT_SEC (10s), so a hung
  // dispose still ends as an exit this process chose rather than a SIGKILL.
  assert.match(RUNNER_SOURCE, /SHUTDOWN_DEADLINE_MS = 8000/)
})

// --- worker builds take the global build lock (issue #83) --------------------

test('a worker build waits for a build already holding the global lock, and says so in its logs', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const order: string[] = []

  // Something else (an app deploy, in the report) holds the lock.
  const held = withBuildLock(async () => {
    order.push('start:app')
    await new Promise((resolve) => setTimeout(resolve, 30))
    order.push('end:app')
  })
  const runtime = deps.runtime as ReturnType<typeof createFakeRuntime>
  const realBuild = runtime.build!.bind(runtime)
  runtime.build = async (spec) => {
    order.push('start:worker')
    return realBuild(spec)
  }

  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })
  await held

  assert.deepEqual(order, ['start:app', 'end:app', 'start:worker'], 'the worker build must not start until the lock is free')
  assert.match(created.logs ?? '', /^hobby: build queued behind another build; one image builds at a time on this box\n/)
})

test('a worker build with nothing ahead of it is not told it queued', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, {
    project,
    name: 'api',
    sourcePath: workerSource(),
    databaseResourceId: null,
  })
  assert.doesNotMatch(created.logs ?? '', /queued behind/)
})

// Phase A, workers: a running worker is redeployed by drain, hold, swap
// (swapWorker). The end-to-end tests with real sockets, the real router and
// the real wake hold are in packages/cli/test/worker-swap.test.ts; these pin
// the kind's own half against the fake runtime.

function recordSwap(deps: WorkerDeps & { store: Store }): { events: string[] } {
  const events: string[] = []
  const runtime = deps.runtime
  for (const key of ['start', 'stop', 'remove'] as const) {
    const original = runtime[key].bind(runtime) as (...args: unknown[]) => Promise<void>
    ;(runtime as unknown as Record<string, unknown>)[key] = async (...args: unknown[]) => {
      events.push(key)
      return original(...args)
    }
  }
  const setState = deps.store.setResourceState.bind(deps.store)
  deps.store.setResourceState = ((id: string, state: string) => {
    events.push(`state ${state}`)
    return setState(id as never, state as never)
  }) as typeof deps.store.setResourceState
  deps.holdResourceWakes = () => {
    events.push('hold')
    return (failure?: string) => events.push(failure === undefined ? 'release' : `release failed: ${failure}`)
  }
  return { events }
}

async function runningWorker(deps: WorkerDeps & { store: Store }): Promise<WorkerResource> {
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, { project, name: 'api', sourcePath: workerSource(), databaseResourceId: null })
  await startWorker(deps, created.resource)
  const running = deps.store.getResource(created.resource.id)
  assert.ok(running !== null && running.kind === 'worker' && running.state === 'running')
  return running
}

test('a running worker redeploy holds, drains, stops the old container, starts the new one, then releases', async () => {
  const deps = buildDeps({ config: { ...testConfig(), deployDrainMs: 1000 } })
  const before = await runningWorker(deps)
  const { events } = recordSwap(deps)
  deps.now = () => 1_754_870_500_000

  const result = await deployWorker(deps, before)

  assert.deepEqual(events, ['hold', 'state starting', 'stop', 'remove', 'state starting', 'start', 'state running', 'release'])
  assert.equal(result.resource.state, 'running')
  assert.notEqual(result.image, before.config.image)
  assert.equal(result.resource.config.image, result.image)
})

test('the drain waits for in-flight requests, and stops waiting at the drain period', async () => {
  let open = 2
  const deps = buildDeps({
    config: { ...testConfig(), deployDrainMs: 150 },
    activity: { touch: () => {}, reset: () => {}, count: () => open },
  })
  const before = await runningWorker(deps)
  const { events } = recordSwap(deps)
  deps.now = () => 1_754_870_500_000

  // Finishes in flight after 60 ms: the stop follows it, not the drain period.
  setTimeout(() => (open = 0), 60)
  let started = Date.now()
  await deployWorker(deps, before)
  let waited = Date.now() - started
  assert.ok(waited >= 55 && waited < 150, `drained in ${waited}ms`)
  assert.equal(events.filter((e) => e === 'stop').length, 1)

  // A connection that never closes (an open WebSocket) is waited for only
  // up to deployDrainMs, then the old container is stopped under it.
  open = 1
  const current = deps.store.getResource(before.id) as WorkerResource
  deps.now = () => 1_754_870_600_000
  started = Date.now()
  await deployWorker(deps, current)
  waited = Date.now() - started
  assert.ok(waited >= 145 && waited < 1000, `drained in ${waited}ms`)
})

test('a sleeping worker redeploy takes no hold and is left asleep, as before', async () => {
  const deps = buildDeps()
  const project = makeProject(deps.store)
  const created = await createWorkerResource(deps, { project, name: 'api', sourcePath: workerSource(), databaseResourceId: null })
  assert.equal(created.resource.state, 'sleeping')
  const { events } = recordSwap(deps)
  deps.now = () => 1_754_870_500_000

  const result = await deployWorker(deps, created.resource)

  assert.ok(!events.includes('hold'))
  assert.equal(result.resource.state, 'sleeping')
})

test('with no wake hold to take, a running worker is redeployed in place and left asleep', async () => {
  const deps = buildDeps()
  const before = await runningWorker(deps)
  deps.now = () => 1_754_870_500_000
  const result = await deployWorker(deps, before)
  assert.equal(result.resource.state, 'sleeping')
})

test('a swap whose new version and previous version both fail leaves the worker failed and tells the held wakes', async () => {
  const deps = buildDeps()
  const before = await runningWorker(deps)
  const { events } = recordSwap(deps)
  deps.now = () => 1_754_870_500_000
  deps.workerProbeFactory = () => async () => false

  await assert.rejects(deployWorker(deps, before), (err: unknown) => {
    assert.ok(err instanceof HobbyError)
    assert.match(err.hint ?? '', /could not be started again either/)
    return true
  })
  assert.match(events.at(-1) ?? '', /^release failed: .*did not start serving.*starting the previous image .* again failed too/)
  const after = deps.store.getResource(before.id)
  assert.ok(after !== null && after.kind === 'worker')
  assert.equal(after.state, 'failed')
  assert.equal(after.config.image, before.config.image)
})
