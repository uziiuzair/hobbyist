// The new command shape (docs/cli/specs/2026-12-01-new-grammar.md): `create
// org`, `create project`, `init project`, `add`, `auth`. Two things are
// checked for every one of them. A planned command says it is not built and
// exits 7. And every command that existed before behaves exactly as it did,
// because `create` and `init` are verbs people already script against.
//
// The daemon is a recording unix-socket server that answers every request
// with 409 name_taken. That is enough to compare two spellings of one
// command: if they send the same request and print the same thing for the
// same answer, they are the same code path.

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ResourceKind } from '@hobby.sh/core'
import { run, type Io } from '../src/cli/main.js'

interface Captured {
  code: number
  out: string[]
  err: string[]
}

async function hobby(argv: string[], env: NodeJS.ProcessEnv, readLine: () => Promise<string> = async () => ''): Promise<Captured> {
  const out: string[] = []
  const err: string[] = []
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env,
    // A fresh directory, so no hobby.json is found by the upward walk and a
    // linked project can never leak into a test.
    cwd: mkdtempSync(join(tmpdir(), 'hobby-grammar-cwd-')),
    readLine,
  }
  const code = await run(argv, io)
  return { code, out, err }
}

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'hobby-grammar-'))
}

interface Seen {
  method: string
  url: string
  body: string
}

async function withRecordingDaemon<T>(fn: (env: NodeJS.ProcessEnv, seen: Seen[]) => Promise<T>): Promise<T> {
  const home = tempHome()
  const seen: Seen[] = []
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body })
      res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'name_taken', message: 'that name is taken' } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(join(home, 'hobby.sock'), resolve))
  try {
    return await fn({ HOBBY_HOME: home }, seen)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

// ---- planned commands say so and fail --------------------------------------

test('hobby create org is planned: exit 7, and it says what it will do', async () => {
  const result = await hobby(['create', 'org', 'Acme'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 7)
  assert.deepEqual(result.err, [
    'hobby create org is not built yet. It is on the way.',
    'When it is ready, it will create your organization, with you as its first admin.',
  ])
  assert.deepEqual(result.out, [])
})

test('hobby init project is planned: exit 7, before init touches the box', async () => {
  // A HOBBY_HOME too deep for a unix socket makes real `hobby init` fail with
  // a usage error at once (cmdInit's first line). Getting 7 here instead
  // proves `init project` was routed away before cmdInit ran.
  const deep = join(tempHome(), 'x'.repeat(120))
  const result = await hobby(['init', 'project', 'shop'], { HOBBY_HOME: deep })
  assert.equal(result.code, 7)
  assert.match(result.err.join('\n'), /hobby init project is not built yet/)
  assert.match(result.err.join('\n'), /start a project from this folder and write its hobby\.json/)
})

test('hobby add <capability> is planned for each of the four, with --json as an envelope', async () => {
  for (const capability of ['mail', 'drive', 'chat', 'meet']) {
    const result = await hobby(['add', capability], { HOBBY_HOME: tempHome() })
    assert.equal(result.code, 7, capability)
    assert.equal(result.err[0], `hobby add ${capability} is not built yet. It is on the way.`)
    assert.equal(
      result.err[1],
      `When it is ready, it will add ${capability} to your organization and sign your people in to it.`
    )
  }
  const json = await hobby(['add', 'mail', '--json'], { HOBBY_HOME: tempHome() })
  assert.equal(json.code, 7)
  assert.equal((JSON.parse(json.err[0] as string) as { error: { code: string } }).error.code, 'not_built')
  assert.deepEqual(json.out, [])
})

test('hobby add with a name that is not planned is a usage error naming the four', async () => {
  const result = await hobby(['add', 'roundcube'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 2)
  assert.match(result.err.join('\n'), /mail, drive, chat and meet/)
})

// ---- hobby add, the one new command that is real ---------------------------

test('hobby add lists what is planned, says none is built, and exits 0', async () => {
  const result = await hobby(['add'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 0)
  assert.deepEqual(result.out, [
    'Here is what I am planning to offer. None of these is built yet.',
    '',
    '  mail',
    '  drive',
    '  chat',
    '  meet',
    '',
    'I will let you know here when one is ready.',
  ])
})

test('hobby add --json lists the planned names and an empty built list', async () => {
  const result = await hobby(['add', '--json'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 0)
  assert.deepEqual(JSON.parse(result.out.join('\n')), { planned: ['mail', 'drive', 'chat', 'meet'], built: [] })
})

// ---- create project is hobby new, spelled the new way ----------------------

for (const extra of [[], ['--json'], ['--pin'], ['--empty'], ['--extension', 'vector']]) {
  test(`hobby create project shop ${extra.join(' ')} sends and prints exactly what hobby new shop does`, async () => {
    const viaNew = await withRecordingDaemon(async (env, seen) => ({ result: await hobby(['new', 'shop', ...extra], env), seen }))
    const viaCreate = await withRecordingDaemon(async (env, seen) => ({
      result: await hobby(['create', 'project', 'shop', ...extra], env),
      seen,
    }))
    assert.ok(viaNew.seen.length > 0, 'hobby new reached the daemon')
    assert.deepEqual(viaCreate.seen, viaNew.seen)
    assert.deepEqual(viaCreate.result, viaNew.result)
  })
}

test('hobby create project with no name is the usage error hobby new gives', async () => {
  const viaNew = await hobby(['new'], { HOBBY_HOME: tempHome() })
  const viaCreate = await hobby(['create', 'project'], { HOBBY_HOME: tempHome() })
  assert.equal(viaCreate.code, 2)
  assert.deepEqual(viaCreate, viaNew)
})

// ---- what already existed is untouched -------------------------------------

test('hobby create postgres db --project p still creates a resource in p', async () => {
  await withRecordingDaemon(async (env, seen) => {
    await hobby(['create', 'postgres', 'db', '--project', 'p'], env)
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.method, 'POST')
    assert.equal(seen[0]?.url, '/v1/projects/p/resources')
    assert.deepEqual(JSON.parse(seen[0]?.body ?? '{}'), { kind: 'postgres', name: 'db' })
  })
})

test('a project that happens to be called org is still just a project', async () => {
  // `org` is only the new sub-command when it is the first thing after
  // `create`. As the value of --project it is a name like any other.
  await withRecordingDaemon(async (env, seen) => {
    const result = await hobby(['create', '--project', 'org', 'postgres', 'db'], env)
    assert.notEqual(result.code, 7)
    assert.equal(seen[0]?.url, '/v1/projects/org/resources')
  })
})

test('hobby create with an unknown kind still prints the existing usage line', async () => {
  const result = await hobby(['create', 'widget', 'x', '--project', 'p'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 2)
  assert.deepEqual(result.err, ['usage: hobby create <postgres|app|worker> <name> --project <project>'])
})

test('hobby init --json still reaches the real init', async () => {
  const deep = join(tempHome(), 'x'.repeat(120))
  const result = await hobby(['init', '--json'], { HOBBY_HOME: deep })
  assert.equal(result.code, 2)
  assert.match(result.err.join('\n'), /daemon socket path/)
})

test('org and project can never be resource kinds', () => {
  // Record<ResourceKind, true> stops compiling the day a kind is added and
  // this list is not updated, which is the day to check its name: a kind
  // called `org` or `project` would be unreachable from `hobby create`.
  const kinds: Record<ResourceKind, true> = { postgres: true, app: true, worker: true, queue: true }
  assert.equal('org' in kinds, false)
  assert.equal('project' in kinds, false)
})

// ---- auth ------------------------------------------------------------------

test('hobby auth signin is hobby login: same refusal, same words, no prompt', async () => {
  let prompted = 0
  const readLine = async (): Promise<string> => {
    prompted++
    return 'hunter2hunter2'
  }
  const viaLogin = await hobby(['login', 'http://192.0.2.10:7432'], { HOBBY_HOME: tempHome() }, readLine)
  const viaAuth = await hobby(['auth', 'signin', 'http://192.0.2.10:7432'], { HOBBY_HOME: tempHome() }, readLine)
  assert.match(viaLogin.err.join('\n'), /plain http/)
  assert.deepEqual(viaAuth, viaLogin)
  assert.equal(prompted, 0)
})

test('hobby auth signout with nothing signed in is hobby logout with nothing signed in', async () => {
  const viaLogout = await hobby(['logout'], { HOBBY_HOME: tempHome() })
  const viaAuth = await hobby(['auth', 'signout'], { HOBBY_HOME: tempHome() })
  assert.deepEqual(viaAuth, viaLogout)
})

test('hobby auth whoami on a machine with no remote says you are the box operator here', async () => {
  const result = await hobby(['auth', 'whoami'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 0)
  assert.deepEqual(result.out, ['You are the box operator on this machine.'])
})

test('hobby auth whoami --json names the principal and no remote', async () => {
  const result = await hobby(['auth', 'whoami', '--json'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 0)
  assert.deepEqual(JSON.parse(result.out.join('\n')), { principal: 'box-operator', remote: null })
})

test('hobby auth whoami names the remote when HOBBY_REMOTE style credentials are active', async () => {
  const home = tempHome()
  const { saveRemote } = await import('../src/cli/remote.js')
  const { resolvePaths } = await import('@hobby.sh/core')
  saveRemote(resolvePaths({ HOBBY_HOME: home }), {
    url: 'https://box.example.test',
    token: 'hob_test',
    name: 'laptop',
    addedAt: '2026-12-01T00:00:00.000Z',
  })
  const result = await hobby(['auth', 'whoami'], { HOBBY_HOME: home })
  assert.deepEqual(result.out, ['You are the box operator on https://box.example.test.'])
  const json = await hobby(['auth', 'whoami', '--json'], { HOBBY_HOME: home })
  assert.deepEqual(JSON.parse(json.out.join('\n')), { principal: 'box-operator', remote: 'https://box.example.test' })
})

test('hobby auth alone, or with an unknown word, is a usage error listing what there is', async () => {
  for (const argv of [['auth'], ['auth', 'bogus']]) {
    const result = await hobby(argv, { HOBBY_HOME: tempHome() })
    assert.equal(result.code, 2)
    assert.deepEqual(result.err, ['usage: hobby auth <signin|signout|whoami|admin create>'])
  }
})

// ---- help ------------------------------------------------------------------

test('hobby --help lists planned commands once, last, under their own heading', async () => {
  const result = await hobby(['--help'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 0)
  const heading = result.out.indexOf('planned, not built:')
  assert.notEqual(heading, -1)
  assert.equal(result.out.lastIndexOf('planned, not built:'), heading)
  const usageLines = result.out.filter((line) => line.startsWith('  hobby '))
  const planned = usageLines.filter((line) => line.endsWith('(planned, not built)'))
  assert.ok(planned.length >= 3, 'create org, init project and add <capability> are marked planned')
  for (const line of usageLines) {
    const isPlanned = line.endsWith('(planned, not built)')
    const afterHeading = result.out.indexOf(line) > heading
    assert.equal(afterHeading, isPlanned, line)
  }
})

test('hobby help add prints the add rows', async () => {
  const result = await hobby(['help', 'add'], { HOBBY_HOME: tempHome() })
  assert.equal(result.code, 0)
  assert.ok(result.out.some((line) => line.includes('hobby add <capability>')))
})
