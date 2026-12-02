// Written but not executed in this task, see task-2-report.md. The fake
// ExecFn is the entire testability strategy for the Docker runtime: it lets
// these tests assert the exact argv docker.ts emits without Docker present.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import {
  commonAncestor,
  createContainerTreeOps,
  createDockerRuntime,
  createFakeRuntime,
  mergeTimestampedLogs,
  parseCloneOutput,
  pruneImageTags,
  removeImageTags,
  type ExecFn,
  type SpawnedProcess,
} from '../src/index.js'
import type { ContainerSpec } from '../src/index.js'

interface RecordedCall {
  cmd: string
  args: string[]
}

function notFoundError(stderr: string): Error {
  return Object.assign(new Error('Command failed'), { stderr, stdout: '' })
}

function inUseError(stderr: string): Error {
  return Object.assign(new Error('Command failed'), { stderr, stdout: '' })
}

function sampleSpec(): ContainerSpec {
  return {
    name: 'hobby-blog-primary',
    image: 'postgres:18-alpine',
    env: { POSTGRES_PASSWORD: 'secret' },
    ports: [{ host: 15432, container: 5432 }],
    binds: [{ host: '/data/blog/pgdata', container: '/var/lib/postgresql' }],
    network: 'hobby-blog',
  }
}

test('ensureCreated issues docker create with the exact expected argv when absent', async () => {
  const calls: RecordedCall[] = []
  let createEnv: Record<string, string> | undefined
  const exec: ExecFn = async (cmd, args, opts) => {
    calls.push({ cmd, args })
    if (args[0] === 'create') createEnv = opts?.env
    if (args[0] === 'inspect') {
      throw notFoundError('Error: No such object: hobby-blog-primary')
    }
    if (args[0] === 'image') {
      // `docker image inspect`: the image is already on the box (issue #138).
      return { stdout: '[{}]\n', stderr: '' }
    }
    if (args[0] === 'create') {
      return { stdout: 'hobby-blog-primary\n', stderr: '' }
    }
    throw new Error(`unexpected call: ${args.join(' ')}`)
  }

  const runtime = createDockerRuntime(exec)
  const id = await runtime.ensureCreated(sampleSpec())

  assert.equal(id, 'hobby-blog-primary')
  assert.equal(calls.length, 3, 'container inspect, image inspect, create')
  assert.deepEqual(calls[2], {
    cmd: 'docker',
    args: [
      'create',
      '--name',
      'hobby-blog-primary',
      // By name only. The value travels in the docker client's environment
      // (asserted below), never on argv, where `ps` would show the superuser
      // password to every local user.
      '-e',
      'POSTGRES_PASSWORD',
      // With an explicit loopback bind address, never a bare
      // "15432:5432": that shorthand means 0.0.0.0 and publishes the
      // database on every interface, reachable by anyone who can route to
      // the box using the superuser password from the store, with the
      // wake-on-connect proxy bypassed entirely. Docker's own iptables
      // rules sit ahead of the host firewall, so `ufw` does not close it
      // either. This assertion is the regression test for that.
      '-p',
      '127.0.0.1:15432:5432',
      '-v',
      '/data/blog/pgdata:/var/lib/postgresql',
      '--network',
      'hobby-blog',
      'postgres:18-alpine',
    ],
  })
  assert.deepEqual(createEnv, { POSTGRES_PASSWORD: 'secret' })
  assert.ok(!calls.some((call) => call.args.some((arg) => arg.includes('secret'))), 'no secret on any argv')
})

test('a container variable the docker client reads for itself stays on argv', async () => {
  let createArgs: string[] = []
  let createEnv: Record<string, string> | undefined
  const exec: ExecFn = async (_cmd, args, opts) => {
    if (args[0] === 'inspect') {
      throw notFoundError('Error: No such object: hobby-blog-primary')
    }
    if (args[0] === 'create') {
      createArgs = args
      createEnv = opts?.env
    }
    return { stdout: '[{}]\n', stderr: '' }
  }

  const runtime = createDockerRuntime(exec)
  await runtime.ensureCreated({
    ...sampleSpec(),
    env: { PATH: '/app/bin', DOCKER_HOST: 'tcp://elsewhere:2375', API_KEY: 'k' },
  })

  // Putting these in the client's environment would repoint the client.
  assert.ok(createArgs.includes('PATH=/app/bin'))
  assert.ok(createArgs.includes('DOCKER_HOST=tcp://elsewhere:2375'))
  assert.ok(createArgs.includes('API_KEY') && !createArgs.includes('API_KEY=k'))
  assert.deepEqual(createEnv, { API_KEY: 'k' })
})

test('ensureCreated publishes every port on loopback unless the spec names an address', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'inspect') {
      throw notFoundError('Error: No such object: hobby-blog-primary')
    }
    return { stdout: '', stderr: '' }
  }

  const runtime = createDockerRuntime(exec)
  await runtime.ensureCreated({
    ...sampleSpec(),
    ports: [
      { host: 15432, container: 5432 },
      // The escape hatch, for a port genuinely meant to be public. Nothing
      // in the product sets this today; it exists so that the loopback
      // default is a default rather than a hard-coded value someone later
      // rips out wholesale when they need one public port.
      { host: 8080, container: 80, bind: '0.0.0.0' },
    ],
  })

  const createArgs = calls.find((call) => call.args[0] === 'create')?.args ?? []
  const published = createArgs.filter((_arg, index) => createArgs[index - 1] === '-p')
  assert.deepEqual(published, ['127.0.0.1:15432:5432', '0.0.0.0:8080:80'])
})

// Issue #138: a missing image is pulled explicitly before `docker create`,
// so the first `hobby new` on a fresh box logs what it is waiting on, and a
// failed pull is a bounded error rather than the whole pull log.
test('ensureCreated pulls a missing image before creating, and a failed pull is a bounded error', async () => {
  const calls: RecordedCall[] = []
  let pullFails = false
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'inspect') throw notFoundError('Error: No such object: hobby-blog-primary')
    if (args[0] === 'image') throw notFoundError('Error: No such image: postgres:18-alpine')
    if (args[0] === 'pull') {
      if (pullFails) {
        const err = new Error('pull failed') as Error & { stderr?: string }
        err.stderr = 'line one\nline two\nline three\nError response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io: no such host\n'
        throw err
      }
      return { stdout: '', stderr: '' }
    }
    return { stdout: 'hobby-blog-primary\n', stderr: '' }
  }

  const runtime = createDockerRuntime(exec)
  await runtime.ensureCreated(sampleSpec())
  assert.deepEqual(
    calls.map((call) => call.args.slice(0, 2).join(' ')),
    ['inspect hobby-blog-primary', 'image inspect', 'pull --quiet', 'create --name']
  )

  pullFails = true
  calls.length = 0
  await assert.rejects(runtime.ensureCreated({ ...sampleSpec(), name: 'hobby-blog-other' }), (err: unknown) => {
    const e = err as { code?: string; message?: string; hint?: string }
    assert.equal(e.code, 'runtime_unavailable')
    assert.match(e.message ?? '', /could not pull postgres:18-alpine/)
    assert.match(e.hint ?? '', /no such host/)
    assert.doesNotMatch(e.hint ?? '', /line one/, 'only the tail of the pull output')
    return true
  })
})

test('the fake runtime records the same loopback default the real adapter emits', async () => {
  const runtime = createFakeRuntime()
  await runtime.ensureCreated(sampleSpec())
  assert.deepEqual(runtime._specs.get('hobby-blog-primary')?.ports, [
    { host: 15432, container: 5432, bind: '127.0.0.1' },
  ])
})

test('ensureCreated issues no create when the container already exists', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'inspect') {
      return {
        stdout: JSON.stringify([{ State: { Running: false, ExitCode: 0 } }]),
        stderr: '',
      }
    }
    throw new Error(`unexpected call: ${args.join(' ')}`)
  }

  const runtime = createDockerRuntime(exec)
  const id = await runtime.ensureCreated(sampleSpec())

  assert.equal(id, 'hobby-blog-primary')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.args[0], 'inspect')
})

test('inspect maps a "No such object" failure to exists: false', async () => {
  const exec: ExecFn = async () => {
    throw notFoundError('Error: No such object: ghost')
  }

  const runtime = createDockerRuntime(exec)
  const status = await runtime.inspect('ghost')

  assert.deepEqual(status, { exists: false, running: false, exitCode: null })
})

test('stop passes the timeout to docker stop -t', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    return { stdout: '', stderr: '' }
  }

  const runtime = createDockerRuntime(exec)
  await runtime.stop('hobby-blog-primary', { timeoutSec: 30 })

  assert.deepEqual(calls, [{ cmd: 'docker', args: ['stop', '-t', '30', 'hobby-blog-primary'] }])
})

test('stop resolves rather than throws when the container does not exist', async () => {
  const exec: ExecFn = async () => {
    throw notFoundError('Error: No such container: hobby-blog-primary')
  }

  const runtime = createDockerRuntime(exec)
  await assert.doesNotReject(() => runtime.stop('hobby-blog-primary', { timeoutSec: 30 }))
})

test('remove resolves rather than throws when the container does not exist', async () => {
  const exec: ExecFn = async () => {
    throw notFoundError('Error: No such container: hobby-blog-primary')
  }

  const runtime = createDockerRuntime(exec)
  await assert.doesNotReject(() => runtime.remove('hobby-blog-primary'))
})

test('stop surfaces an unexpected failure as a runtime_unavailable HobbyError', async () => {
  const exec: ExecFn = async () => {
    throw Object.assign(new Error('Command failed'), {
      stderr: 'Cannot connect to the Docker daemon',
      stdout: '',
    })
  }

  const runtime = createDockerRuntime(exec)
  await assert.rejects(
    () => runtime.stop('hobby-blog-primary', { timeoutSec: 30 }),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal((err as { code?: string }).code, 'runtime_unavailable')
      return true
    }
  )
})

test('ensureNetwork creates the network only when absent', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'network' && args[1] === 'inspect') {
      throw notFoundError('Error: No such network: hobby-blog')
    }
    return { stdout: '', stderr: '' }
  }

  const runtime = createDockerRuntime(exec)
  await runtime.ensureNetwork('hobby-blog')

  assert.deepEqual(calls, [
    { cmd: 'docker', args: ['network', 'inspect', 'hobby-blog'] },
    { cmd: 'docker', args: ['network', 'create', 'hobby-blog'] },
  ])
})

// The wording below is copied verbatim from real Docker 29.4.0, not invented.
// The test above asserts against "No such network", which real Docker does not
// say for this subcommand, so it passed while `hobby new` failed on a clean
// host: the inspect failure was rethrown instead of triggering the create.
test('ensureNetwork creates the network given real Docker not-found wording', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'network' && args[1] === 'inspect') {
      throw notFoundError('Error response from daemon: network hobby-blog not found')
    }
    return { stdout: '', stderr: '' }
  }

  const runtime = createDockerRuntime(exec)
  await runtime.ensureNetwork('hobby-blog')

  assert.deepEqual(calls, [
    { cmd: 'docker', args: ['network', 'inspect', 'hobby-blog'] },
    { cmd: 'docker', args: ['network', 'create', 'hobby-blog'] },
  ])
})

test('ensureNetwork is a no-op when the network already exists', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    return { stdout: '[]', stderr: '' }
  }

  const runtime = createDockerRuntime(exec)
  await runtime.ensureNetwork('hobby-blog')

  assert.equal(calls.length, 1)
})

test('removeNetwork swallows the absent case', async () => {
  const exec: ExecFn = async () => {
    throw notFoundError('Error: No such network: hobby-blog')
  }

  const runtime = createDockerRuntime(exec)
  await assert.doesNotReject(() => runtime.removeNetwork('hobby-blog'))
})

test('removeNetwork surfaces the in-use case as a conflict HobbyError', async () => {
  const exec: ExecFn = async () => {
    throw inUseError(
      'Error response from daemon: error while removing network: network hobby-blog id abc123 has active endpoints'
    )
  }

  const runtime = createDockerRuntime(exec)
  await assert.rejects(
    () => runtime.removeNetwork('hobby-blog'),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal((err as { code?: string }).code, 'conflict')
      return true
    }
  )
})

test('available reflects whether docker version succeeds', async () => {
  const okRuntime = createDockerRuntime(async () => ({ stdout: 'Docker version 27.0.0', stderr: '' }))
  assert.equal(await okRuntime.available(), true)

  const failingRuntime = createDockerRuntime(async () => {
    throw new Error('command not found: docker')
  })
  assert.equal(await failingRuntime.available(), false)
})

test('unexpected inspect failures become a runtime_unavailable HobbyError', async () => {
  const exec: ExecFn = async () => {
    throw Object.assign(new Error('Command failed'), {
      stderr: 'Cannot connect to the Docker daemon',
      stdout: '',
    })
  }

  const runtime = createDockerRuntime(exec)
  await assert.rejects(
    () => runtime.inspect('hobby-blog-primary'),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal((err as { code?: string }).code, 'runtime_unavailable')
      assert.equal((err as { hint?: string }).hint, 'Cannot connect to the Docker daemon')
      return true
    }
  )
})

// execStream's contract against the real adapter, through the injectable
// SpawnFn: the argv docker exec gets (no -t, no shell, the command as
// separate arguments), stdout handed through untouched, and a non-zero exit
// turned into a rejection that carries stderr.
function fakeSpawned(): { process: SpawnedProcess; stdout: PassThrough; stderr: PassThrough; emitter: EventEmitter; killed: () => boolean } {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const emitter = new EventEmitter()
  let killed = false
  const process: SpawnedProcess = {
    stdout,
    stderr,
    kill: () => {
      killed = true
    },
    once(event: 'close' | 'error', listener: ((code: number | null) => void) | ((err: Error) => void)): unknown {
      return emitter.once(event, listener)
    },
  }
  return { process, stdout, stderr, emitter, killed: () => killed }
}

test('execStream runs docker exec with the command as separate arguments and streams stdout', async () => {
  const calls: RecordedCall[] = []
  const spawned = fakeSpawned()
  const runtime = createDockerRuntime(
    async () => ({ stdout: '', stderr: '' }),
    (cmd, args) => {
      calls.push({ cmd, args })
      return spawned.process
    }
  )
  assert.ok(runtime.execStream)
  const exec = runtime.execStream('hobby-blog-primary', ['pg_basebackup', '--username=a b; c'])

  assert.deepEqual(calls, [{ cmd: 'docker', args: ['exec', 'hobby-blog-primary', 'pg_basebackup', '--username=a b; c'] }])
  const chunks: Buffer[] = []
  exec.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  spawned.stdout.end(Buffer.from([0, 1, 2, 255]))
  await new Promise((resolve) => exec.stdout.once('end', resolve))
  spawned.emitter.emit('close', 0)
  await exec.done
  assert.deepEqual([...Buffer.concat(chunks)], [0, 1, 2, 255])
})

test('execStream rejects a non-zero exit with stderr, and cancel kills the process', async () => {
  const spawned = fakeSpawned()
  const runtime = createDockerRuntime(async () => ({ stdout: '', stderr: '' }), () => spawned.process)
  assert.ok(runtime.execStream)
  const exec = runtime.execStream('hobby-blog-primary', ['pg_basebackup'])
  spawned.stderr.write('Error response from daemon: container abc is not running\n')
  await new Promise((resolve) => setImmediate(resolve))
  exec.cancel()
  assert.equal(spawned.killed(), true)
  spawned.emitter.emit('close', 1)
  await assert.rejects(exec.done, (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'runtime_unavailable')
    assert.match((err as { hint?: string }).hint ?? '', /is not running/)
    return true
  })
})

test('the fake runtime refuses to exec into a container that is not running, as docker exec does', async () => {
  const runtime = createFakeRuntime()
  runtime._exec.handler = () => ({ stdout: Buffer.from('never read') })
  const exec = runtime.execStream('hobby-blog-primary', ['true'])
  await assert.rejects(exec.done, /docker exec failed/)
  assert.equal(runtime._exec.calls.length, 1)
})

// Issue #61: Postgres logs to stderr, and `docker logs` replays the
// container's stderr on its own stderr. Only stdout ever reached
// `hobby logs`.
test('logs asks docker for both streams with timestamps and merges them in order', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    return {
      stdout: '2026-10-16T10:00:00.000000001Z entrypoint: starting\n2026-10-16T10:00:02.000000000Z entrypoint: done\n',
      stderr:
        '2026-10-16T10:00:01.000000000Z LOG:  database system was shut down\n2026-10-16T10:00:01.500000000Z FATAL:  the database system is starting up\n',
    }
  }
  const runtime = createDockerRuntime(exec)
  const text = await runtime.logs('hobby-blog-primary', { tail: 30 })
  assert.deepEqual(calls[0]?.args, ['logs', '--tail', '30', '--timestamps', 'hobby-blog-primary'])
  assert.equal(
    text,
    [
      'entrypoint: starting',
      'LOG:  database system was shut down',
      'FATAL:  the database system is starting up',
      'entrypoint: done',
      '',
    ].join('\n')
  )
})

test('mergeTimestampedLogs keeps a continuation line with the line before it and handles an empty stream', () => {
  assert.equal(mergeTimestampedLogs('', ''), '')
  assert.equal(
    mergeTimestampedLogs('2026-01-01T00:00:00Z one\n', '2026-01-01T00:00:01Z Error: boom\n    at main.js:1\n'),
    'one\nError: boom\n    at main.js:1\n'
  )
})

// Issues #146 and #151: build args reach docker as --build-arg, and a build
// with `exclude` streams a tar of the context (patterns left out, generated
// Dockerfile added) to `docker build -` instead of pointing docker at the
// directory.
test('build passes --build-arg per entry and the context directory when nothing is excluded', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    return { stdout: 'sha256:abc\n', stderr: 'step 1/3\n' }
  }
  const runtime = createDockerRuntime(exec)
  const logs = await runtime.build!({
    contextPath: '/repo',
    dockerfile: '/repo/deploy/web.Dockerfile',
    tag: 'hobby/blog-web:1',
    buildArgs: { NEXT_PUBLIC_URL: 'https://x', A: 'b=c' },
  })
  assert.equal(logs, 'step 1/3\nsha256:abc\n')
  assert.deepEqual(calls[0]?.args, [
    'build',
    '-f',
    '/repo/deploy/web.Dockerfile',
    '-t',
    'hobby/blog-web:1',
    '--build-arg',
    'NEXT_PUBLIC_URL=https://x',
    '--build-arg',
    'A=b=c',
    '/repo',
  ])
})

test('build with exclude streams a tar with the patterns left out and the Dockerfile appended', async () => {
  const calls: Array<RecordedCall & { stdin?: unknown }> = []
  const spawned = fakeSpawned()
  const spawnCalls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args, opts) => {
    calls.push({ cmd, args, stdin: opts?.stdin })
    // docker finished reading: the tar process closes cleanly afterwards.
    spawned.emitter.emit('close', 0)
    return { stdout: '', stderr: 'ok\n' }
  }
  const runtime = createDockerRuntime(exec, (cmd, args) => {
    spawnCalls.push({ cmd, args })
    return spawned.process
  })
  await runtime.build!({
    contextPath: '/work/api',
    dockerfile: '/home/.hobby/projects/blog/api/bundle/.hobby.Dockerfile',
    tag: 'hobby/blog-api-worker:1',
    exclude: ['node_modules', '.git'],
  })
  assert.deepEqual(spawnCalls, [
    {
      cmd: 'tar',
      args: [
        '-cf',
        '-',
        '--exclude',
        'node_modules',
        '--exclude',
        '.git',
        '-C',
        '/work/api',
        '.',
        '-C',
        '/home/.hobby/projects/blog/api/bundle',
        '.hobby.Dockerfile',
      ],
    },
  ])
  assert.deepEqual(calls[0]?.args, ['build', '-f', '.hobby.Dockerfile', '-t', 'hobby/blog-api-worker:1', '-'])
  assert.equal(calls[0]?.stdin, spawned.stdout, 'the tar stream is docker\'s stdin')
})

test('a tar that fails fails the build with tar\'s own words, not docker\'s', async () => {
  const spawned = fakeSpawned()
  const exec: ExecFn = async () => {
    spawned.stderr.write('tar: ./secret: Cannot open: Permission denied\n')
    spawned.emitter.emit('close', 1)
    return { stdout: '', stderr: '' }
  }
  const runtime = createDockerRuntime(exec, () => spawned.process)
  await assert.rejects(
    runtime.build!({ contextPath: '/work', dockerfile: '/gen/.hobby.Dockerfile', tag: 't', exclude: ['node_modules'] }),
    (err: unknown) => err instanceof Error && /assemble the build context/.test(err.message) && /Permission denied/.test(String((err as { hint?: string }).hint))
  )
})

// Issue #84: every tag under a resource's repository, for rm and for the
// post-deploy prune.
test('listImages asks docker for one repository and drops dangling <none> rows', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    return { stdout: 'hobby/blog-web:1700000002\nhobby/blog-web:1700000001\nhobby/blog-web:<none>\n', stderr: '' }
  }
  const runtime = createDockerRuntime(exec)
  const tags = await runtime.listImages!('hobby/blog-web')
  assert.deepEqual(calls[0]?.args, ['images', '--format', '{{.Repository}}:{{.Tag}}', 'hobby/blog-web'])
  assert.deepEqual(tags, ['hobby/blog-web:1700000002', 'hobby/blog-web:1700000001'])
})

test('pruneImageTags keeps the newest three by timestamp and never the current image', async () => {
  const runtime = createFakeRuntime()
  for (const at of [1, 2, 3, 4, 5]) runtime._images.add(`hobby/blog-web:${at}`)
  runtime._images.add('hobby/blog-web-worker:1')
  runtime._images.add('hobby/blog-web:latest')

  const failures = await pruneImageTags(runtime, 'hobby/blog-web', 'hobby/blog-web:5')
  assert.deepEqual(failures, [])
  assert.deepEqual(
    [...runtime._images].sort(),
    ['hobby/blog-web-worker:1', 'hobby/blog-web:3', 'hobby/blog-web:4', 'hobby/blog-web:5', 'hobby/blog-web:latest'].sort()
  )

  // The current image is kept even when it is not among the newest.
  const again = createFakeRuntime()
  for (const at of [1, 2, 3, 4, 5]) again._images.add(`hobby/blog-web:${at}`)
  await pruneImageTags(again, 'hobby/blog-web', 'hobby/blog-web:1')
  assert.equal(again._images.has('hobby/blog-web:1'), true)
  assert.equal(again._images.has('hobby/blog-web:2'), false)
})

test('removeImageTags removes every tag under the repository, and only the named one without listImages', async () => {
  const runtime = createFakeRuntime()
  for (const at of [1, 2, 3]) runtime._images.add(`hobby/blog-web:${at}`)
  runtime._images.add('hobby/blog-api:1')
  assert.deepEqual(await removeImageTags(runtime, 'hobby/blog-web', 'hobby/blog-web:3'), [])
  assert.deepEqual([...runtime._images], ['hobby/blog-api:1'])

  const older = createFakeRuntime()
  for (const at of [1, 2, 3]) older._images.add(`hobby/blog-web:${at}`)
  delete (older as { listImages?: unknown }).listImages
  assert.deepEqual(await removeImageTags(older, 'hobby/blog-web', 'hobby/blog-web:3'), [])
  assert.deepEqual([...older._images].sort(), ['hobby/blog-web:1', 'hobby/blog-web:2'])

  // A failing removal is reported, not thrown.
  const failing = createFakeRuntime()
  failing._images.add('hobby/blog-web:1')
  failing.removeImage = async () => {
    throw new Error('image is in use')
  }
  const failures = await removeImageTags(failing, 'hobby/blog-web', null)
  assert.deepEqual(failures, ['remove image hobby/blog-web:1: image is in use'])
})

// ---------------------------------------------------------------------------
// createContainerTreeOps: the root-container fallback copyTree and removeTree
// use. Asserted on argv through an injected exec; the commands themselves
// were run against real Docker (the comment above CLONE_SCRIPT in docker.ts).

interface Call {
  cmd: string
  args: string[]
}

function treeExec(opts: { local: string[]; stdout?: string; runFails?: string }): { exec: ExecFn; calls: Call[] } {
  const calls: Call[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'image' && args[1] === 'inspect') {
      const image = args[args.length - 1] as string
      if (opts.local.includes(image)) return { stdout: 'sha256:abc\n', stderr: '' }
      throw Object.assign(new Error('exit 1'), { stdout: '', stderr: `Error: No such image: ${image}` })
    }
    if (opts.runFails !== undefined) {
      throw Object.assign(new Error('exit 1'), { stdout: '', stderr: opts.runFails })
    }
    return { stdout: opts.stdout ?? '', stderr: '' }
  }
  return { exec, calls }
}

test('commonAncestor finds the deepest directory holding both paths', () => {
  assert.equal(commonAncestor('/h/projects/a/primary/pgdata', '/h/projects/b/primary'), '/h/projects')
  assert.equal(commonAncestor('/h/projects/a', '/h/snapshots/a/x.partial'), '/h')
  assert.equal(commonAncestor('/h/projects/a', '/h/projects/a/inner'), '/h/projects/a')
  // A sibling whose name merely starts with ".." is still inside.
  assert.equal(commonAncestor('/h', '/h/..data'), '/h')
  assert.equal(commonAncestor('/x/a', '/y/b'), '/')
})

test('parseCloneOutput reads the report line and refuses anything else', () => {
  assert.deepEqual(parseCloneOutput('noise\nhobby-clone reflink 12 3456\n'), { mechanism: 'reflink', files: 12, bytes: 3456 })
  assert.deepEqual(parseCloneOutput('hobby-clone copy 0 0'), { mechanism: 'copy', files: 0, bytes: 0 })
  assert.throws(() => parseCloneOutput(''), /did not report what it copied/)
  assert.throws(() => parseCloneOutput('hobby-clone maybe 1 2'), /did not report/)
})

test('the container clone uses the first local image, mounts one common ancestor, and never pulls', async () => {
  const { exec, calls } = treeExec({ local: ['postgres:18-alpine', 'caddy:2-alpine'], stdout: 'hobby-clone copy 3 42\n' })
  const ops = createContainerTreeOps({ images: ['hobby/gone:1', 'postgres:18-alpine', 'caddy:2-alpine'], exec })

  const result = await ops.clone('/h/projects/a/primary/pgdata', '/h/projects/b/primary/pgdata')

  assert.deepEqual(result, { mechanism: 'copy', files: 3, bytes: 42 })
  const inspected = calls.filter((c) => c.args[0] === 'image').map((c) => c.args[c.args.length - 1])
  assert.deepEqual(inspected, ['hobby/gone:1', 'postgres:18-alpine'])
  const run = calls.find((c) => c.args[0] === 'run')
  assert.ok(run)
  assert.equal(run.cmd, 'docker')
  assert.deepEqual(run.args.slice(0, 11), [
    'run', '--rm', '--pull', 'never', '--user', '0:0', '--entrypoint', 'sh', '-v', '/h/projects:/hobby', 'postgres:18-alpine',
  ])
  assert.equal(run.args[11], '-c')
  assert.match(run.args[12] as string, /cp -a --reflink=always "\$src" "\$dst"/)
  assert.match(run.args[12] as string, /cp -a "\$src" "\$dst"/)
  assert.deepEqual(run.args.slice(13), ['sh', '/hobby/a/primary/pgdata', '/hobby/b/primary/pgdata'])
})

test('the container remove mounts the parent and removes one entry', async () => {
  const { exec, calls } = treeExec({ local: ['postgres:18-alpine'] })
  const ops = createContainerTreeOps({ images: ['postgres:18-alpine'], exec })

  await ops.remove('/h/projects/blog')
  await ops.remove('/h/projects/shop')

  const runs = calls.filter((c) => c.args[0] === 'run')
  assert.deepEqual(runs[0]?.args, [
    'run', '--rm', '--pull', 'never', '--user', '0:0', '--entrypoint', 'rm', '-v', '/h/projects:/hobby', 'postgres:18-alpine', '-rf', '/hobby/blog',
  ])
  // The image is resolved once per instance, not per call.
  assert.equal(calls.filter((c) => c.args[0] === 'image').length, 1)
  assert.equal(runs.length, 2)
})

test('with no candidate image local, nothing runs and the error lists what was tried', async () => {
  const { exec, calls } = treeExec({ local: [] })
  const ops = createContainerTreeOps({ images: ['postgres:18-alpine', 'caddy:2-alpine'], exec })

  await assert.rejects(ops.remove('/h/projects/blog'), /no local image to run it in \(tried postgres:18-alpine, caddy:2-alpine\); nothing is pulled/)
  assert.equal(calls.filter((c) => c.args[0] === 'run').length, 0)
})

test('a failing container run surfaces docker stderr', async () => {
  const { exec } = treeExec({ local: ['postgres:18-alpine'], runFails: 'rm: cannot remove: Device or resource busy' })
  const ops = createContainerTreeOps({ images: ['postgres:18-alpine'], exec })

  await assert.rejects(ops.remove('/h/projects/blog'), /docker run exited with an error: rm: cannot remove: Device or resource busy/)
})

test('ensureCreated passes spec.command after the image, one argv entry each, and nothing when absent', async () => {
  const creates: string[][] = []
  const exec: ExecFn = async (_cmd, args) => {
    if (args[0] === 'inspect') throw notFoundError('Error: No such object: x')
    if (args[0] === 'image') return { stdout: '[{}]\n', stderr: '' }
    if (args[0] === 'create') {
      creates.push(args)
      return { stdout: 'x\n', stderr: '' }
    }
    throw new Error(`unexpected call: ${args.join(' ')}`)
  }
  const runtime = createDockerRuntime(exec)
  await runtime.ensureCreated({ ...sampleSpec(), command: ['postgres', '-c', 'shared_buffers=256MB'] })
  await runtime.ensureCreated(sampleSpec())
  const withCommand = creates[0]!
  assert.deepEqual(withCommand.slice(withCommand.indexOf('postgres:18-alpine')), [
    'postgres:18-alpine',
    'postgres',
    '-c',
    'shared_buffers=256MB',
  ])
  assert.equal(creates[1]!.at(-1), 'postgres:18-alpine')
})

// Freeze and thaw. The messages docker returns below were read off a real
// daemon (Docker 29.4.0, 2026-12-02), not written from memory.

const CONTAINER_ID = '9a5f81a0106dad504b11de0540a850acaf31056035189ebdc97072929e49ab26'

test('inspect reports a paused container as running and paused', async () => {
  const exec: ExecFn = async () => ({
    stdout: JSON.stringify([{ State: { Status: 'paused', Running: true, Paused: true, ExitCode: 0 } }]),
    stderr: '',
  })
  const status = await createDockerRuntime(exec).inspect('hobby-blog-web')
  assert.deepEqual(status, { exists: true, running: true, paused: true, exitCode: 0 })
})

test('freeze pauses, then reclaims from the first image already on the box, never pulling', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'image') {
      if (args.at(-1) === 'postgres:18-alpine') throw notFoundError('Error response from daemon: No such image: postgres:18-alpine')
      return { stdout: 'sha256:abc\n', stderr: '' }
    }
    if (args[0] === 'inspect') return { stdout: `${CONTAINER_ID}\n`, stderr: '' }
    if (args[0] === 'run') return { stdout: 'hobby-reclaim 147746816 1609728\n', stderr: '' }
    return { stdout: '', stderr: '' }
  }
  const result = await createDockerRuntime(exec).freeze!('hobby-blog-web', {
    reclaimImages: ['postgres:18-alpine', 'hobby/blog-web:1'],
  })

  assert.deepEqual(calls[0]?.args, ['pause', 'hobby-blog-web'])
  const run = calls.find((c) => c.args[0] === 'run')!.args
  assert.deepEqual(run.slice(0, 12), [
    'run',
    '--rm',
    '--pull',
    'never',
    '--privileged',
    '--cgroupns=host',
    '--network',
    'none',
    '-v',
    '/sys/fs/cgroup:/sys/fs/cgroup',
    '--entrypoint',
    'sh',
  ])
  assert.equal(run[12], 'hobby/blog-web:1', 'the image that is on the box, not the one that is not')
  assert.equal(run.at(-1), CONTAINER_ID, 'the container id is an argument, never part of the script')
  assert.equal(result.reclaimed, true)
  assert.match(result.detail ?? '', /147746816 bytes resident before, 1609728 after/)
})

test('freeze with no reclaim image on the box still freezes, and says the memory stayed', async () => {
  const calls: RecordedCall[] = []
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'image') throw notFoundError('Error response from daemon: No such image')
    return { stdout: '', stderr: '' }
  }
  const result = await createDockerRuntime(exec).freeze!('hobby-blog-web', { reclaimImages: ['postgres:18-alpine'] })

  assert.deepEqual(calls[0]?.args, ['pause', 'hobby-blog-web'])
  assert.equal(calls.some((c) => c.args[0] === 'run'), false)
  assert.deepEqual(result, { reclaimed: false, detail: 'no reclaim image is present on this box' })
})

test('a reclaim that fails does not fail the freeze', async () => {
  const exec: ExecFn = async (_cmd, args) => {
    if (args[0] === 'image') return { stdout: 'sha256:abc\n', stderr: '' }
    if (args[0] === 'inspect') return { stdout: `${CONTAINER_ID}\n`, stderr: '' }
    if (args[0] === 'run') throw notFoundError('docker: Error response from daemon: privileged mode is not allowed')
    return { stdout: '', stderr: '' }
  }
  const result = await createDockerRuntime(exec).freeze!('hobby-blog-web', { reclaimImages: ['postgres:18-alpine'] })

  assert.equal(result.reclaimed, false)
  assert.match(result.detail ?? '', /privileged mode is not allowed/)
})

test('a host with no memory.reclaim is reported, not treated as reclaimed', async () => {
  const exec: ExecFn = async (_cmd, args) => {
    if (args[0] === 'image') return { stdout: 'sha256:abc\n', stderr: '' }
    if (args[0] === 'inspect') return { stdout: `${CONTAINER_ID}\n`, stderr: '' }
    if (args[0] === 'run') return { stdout: 'hobby-reclaim unsupported\n', stderr: '' }
    return { stdout: '', stderr: '' }
  }
  const result = await createDockerRuntime(exec).freeze!('hobby-blog-web', { reclaimImages: ['postgres:18-alpine'] })

  assert.equal(result.reclaimed, false)
  assert.match(result.detail ?? '', /no memory\.reclaim/)
})

test('freezing an already frozen container is a success, and one that cannot be paused is not', async () => {
  const already: ExecFn = async (_cmd, args) => {
    if (args[0] === 'pause') throw notFoundError(`Error response from daemon: Container ${CONTAINER_ID} is already paused`)
    return { stdout: '', stderr: '' }
  }
  assert.equal((await createDockerRuntime(already).freeze!('hobby-blog-web')).reclaimed, false)

  const stopped: ExecFn = async () => {
    throw notFoundError(`Error response from daemon: Container ${CONTAINER_ID} is not running`)
  }
  await assert.rejects(createDockerRuntime(stopped).freeze!('hobby-blog-web'), /docker pause failed/)
})

test('thaw unpauses, treats a container that is not paused as thawed, and refuses one that is not running', async () => {
  const calls: RecordedCall[] = []
  const ok: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    return { stdout: '', stderr: '' }
  }
  await createDockerRuntime(ok).thaw!('hobby-blog-web')
  assert.deepEqual(calls.map((c) => c.args), [['unpause', 'hobby-blog-web']])

  const notPaused = (running: boolean): ExecFn => async (_cmd, args) => {
    if (args[0] === 'unpause') throw notFoundError(`Error response from daemon: Container ${CONTAINER_ID} is not paused`)
    return { stdout: JSON.stringify([{ State: { Running: running, Paused: false, ExitCode: 0 } }]), stderr: '' }
  }
  await createDockerRuntime(notPaused(true)).thaw!('hobby-blog-web')
  await assert.rejects(createDockerRuntime(notPaused(false)).thaw!('hobby-blog-web'), /docker unpause failed/)
})

test('remove stops a paused container and removes it again, since docker refuses to remove one', async () => {
  const calls: RecordedCall[] = []
  let refused = false
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'rm' && !refused) {
      refused = true
      throw notFoundError(
        'Error response from daemon: cannot remove container "hobby-blog-web": container is paused and must be unpaused first'
      )
    }
    return { stdout: '', stderr: '' }
  }
  await createDockerRuntime(exec).remove('hobby-blog-web')

  assert.deepEqual(calls.map((c) => c.args), [
    ['rm', 'hobby-blog-web'],
    ['stop', '-t', '10', 'hobby-blog-web'],
    ['rm', 'hobby-blog-web'],
  ])
})

test('the fake runtime refuses to start a frozen container, as docker does', async () => {
  const runtime = createFakeRuntime()
  await runtime.ensureCreated(sampleSpec())
  await runtime.start('hobby-blog-primary')
  await runtime.freeze('hobby-blog-primary')

  await assert.rejects(runtime.start('hobby-blog-primary'), /docker start failed/)
  await runtime.thaw('hobby-blog-primary')
  assert.deepEqual(await runtime.inspect('hobby-blog-primary'), { exists: true, running: true, paused: false, exitCode: null })
})
