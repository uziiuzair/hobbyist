// `hobby setup`, the first-run wizard, and what bare `hobby` does on a fresh
// install. The wizard asks questions through Io.readLine, so every case here
// feeds it a queue of answers; once the queue is empty readLine returns '',
// which is also what a real terminal gives at end of input (Ctrl+D).
//
// The tailnet detector is injected. The real one shells out to `tailscale`,
// and whether the machine running these tests is on a tailnet must not
// change what they assert.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readBoxConfig, resolvePaths, type BoxConfig } from '@hobby.sh/core'
import { run, type Io } from '../src/cli/main.js'

const NOW = new Date('2026-12-01T10:00:00.000Z')

interface Session {
  code: number
  out: string[]
  err: string[]
  asked: number
  home: string
  config: BoxConfig | null
}

async function hobby(
  argv: string[],
  opts: { answers?: string[]; isTTY?: boolean; tailnet?: string | null; home?: string } = {}
): Promise<Session> {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'hobby-setup-'))
  const answers = [...(opts.answers ?? [])]
  const out: string[] = []
  const err: string[] = []
  let asked = 0
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: { HOBBY_HOME: home },
    cwd: mkdtempSync(join(tmpdir(), 'hobby-setup-cwd-')),
    isTTY: opts.isTTY ?? true,
    readLine: async () => {
      asked++
      return answers.shift() ?? ''
    },
  }
  const code = await run(argv, io, {
    setup: { detectTailnet: async () => opts.tailnet ?? null, now: () => NOW },
  })
  const paths = resolvePaths({ HOBBY_HOME: home })
  // A file the test deliberately wrote in the wrong shape cannot be read
  // back; such a case asserts on the output, and `config` is null for it.
  let config: BoxConfig | null = null
  if (existsSync(paths.boxConfigPath)) {
    try {
      config = readBoxConfig(paths)
    } catch {
      config = null
    }
  }
  return { code, out, err, asked, home, config }
}

function text(session: Session): string {
  return session.out.join('\n')
}

// ---- the questions ---------------------------------------------------------

test('declining an Organization leaves a solo box and says how to come back', async () => {
  const s = await hobby(['setup'], { answers: ['n'] })
  assert.equal(s.code, 0)
  assert.deepEqual(s.config, { version: 1, org: { intent: 'declined' }, addressing: null, setupAt: NOW.toISOString() })
  assert.equal(s.out[0], 'Hello, and welcome to Hobbyist.')
  assert.match(text(s), /No problem\. This box is set up for your own projects\./)
  assert.match(text(s), /Run hobby new <name> to make your first one\./)
  assert.match(text(s), /If you want an Organization later, run hobby setup again\./)
})

test('an Organization on a box with Tailscale records the tailnet name', async () => {
  const s = await hobby(['setup'], { answers: ['y', 'Acme', 'y'], tailnet: 'box.tail1234.ts.net' })
  assert.equal(s.code, 0)
  assert.deepEqual(s.config, {
    version: 1,
    org: { intent: 'wanted', name: 'Acme' },
    addressing: { kind: 'tailnet', hostname: 'box.tail1234.ts.net' },
    setupAt: NOW.toISOString(),
  })
  assert.match(text(s), /I found Tailscale on this machine, signed in as box\.tail1234\.ts\.net\./)
  assert.match(text(s), /I will remember that you want one called Acme\. Setup only writes it down: hobby create org makes it\./)
  assert.equal(s.out.at(-2), 'All set. I have saved your answers.')
  assert.equal(s.out.at(-1), 'When the daemon is running, hobby create org will create Acme.')
})

test('Tailscale declined, custom domain accepted: the pasted address is cleaned and the DNS record shown', async () => {
  const s = await hobby(['setup'], {
    answers: ['y', 'Acme', 'n', 'y', 'https://Hobby.Acme.com/'],
    tailnet: 'box.tail1234.ts.net',
  })
  assert.equal(s.code, 0)
  assert.deepEqual(s.config?.addressing, { kind: 'domain', hostname: 'hobby.acme.com' })
  assert.match(text(s), /Set up this DNS record at your DNS provider\./)
  assert.ok(s.out.some((line) => /^\s+A\s+hobby\.acme\.com\s+this server's public IP address$/.test(line)))
  assert.match(text(s), /I cannot issue the certificate yet\. That part is not built\./)
})

test('no Tailscale and no custom domain gives local names, and says who can reach them', async () => {
  const s = await hobby(['setup'], { answers: ['y', 'Acme', 'n'], tailnet: null })
  assert.equal(s.code, 0)
  assert.deepEqual(s.config?.addressing, { kind: 'local' })
  assert.match(text(s), /I will use local names, such as studio\.localhost\./)
  assert.match(text(s), /Your Organization will be reachable from this machine only\./)
  assert.doesNotMatch(text(s), /Tailscale/, 'with no tailnet found, Tailscale is not mentioned')
})

test('an empty answer takes the default at every yes or no question', async () => {
  const s = await hobby(['setup'], { answers: ['', 'Acme', ''], tailnet: 'box.tail1234.ts.net' })
  assert.equal(s.code, 0)
  assert.deepEqual(s.config?.org, { intent: 'wanted', name: 'Acme' })
  assert.deepEqual(s.config?.addressing, { kind: 'tailnet', hostname: 'box.tail1234.ts.net' })
})

// ---- refusing to write half an answer --------------------------------------

test('an empty Organization name is asked for three times, then nothing is written', async () => {
  const s = await hobby(['setup'], { answers: ['y', '', '', ''] })
  assert.equal(s.code, 2)
  assert.equal(s.out.filter((line) => line === 'I need a name to continue.').length, 3)
  assert.equal(s.config, null)
})

test('end of input at the first prompt writes nothing', async () => {
  const s = await hobby(['setup'], { answers: [] })
  assert.equal(s.code, 2)
  assert.equal(s.config, null)
})

test('three addresses that are not hostnames write nothing', async () => {
  const s = await hobby(['setup'], { answers: ['y', 'Acme', 'y', 'acme', '*.acme.com', '203.0.113.5'], tailnet: null })
  assert.equal(s.code, 2)
  assert.equal(s.config, null)
  assert.match(text(s), /is not a hostname I can use/)
})

// ---- running it again ------------------------------------------------------

test('running setup again shows what is recorded, and changes nothing on a no', async () => {
  const first = await hobby(['setup'], { answers: ['y', 'Acme', 'n'], tailnet: null })
  const before = readFileSync(join(first.home, 'config.json'), 'utf8')
  const again = await hobby(['setup'], { answers: [''], home: first.home })
  assert.equal(again.code, 0)
  assert.match(text(again), /Here is what I have for this box:/)
  assert.match(text(again), /Acme/)
  assert.match(text(again), /Would you like to change it\? \(y\/N\)/)
  assert.equal(readFileSync(join(first.home, 'config.json'), 'utf8'), before)
})

test('running setup again and saying yes replaces the answers', async () => {
  const first = await hobby(['setup'], { answers: ['n'] })
  const again = await hobby(['setup'], { answers: ['y', 'y', 'Acme', 'n'], home: first.home, tailnet: null })
  assert.equal(again.code, 0)
  assert.deepEqual(again.config?.org, { intent: 'wanted', name: 'Acme' })
  assert.deepEqual(again.config?.addressing, { kind: 'local' })
})

// ---- without a terminal ----------------------------------------------------

test('flags answer everything: no prompt, and --json prints what was saved', async () => {
  const s = await hobby(['setup', '--org', 'Acme', '--addressing', 'domain', '--hostname', 'hobby.acme.com', '--json'], {
    isTTY: false,
  })
  assert.equal(s.code, 0)
  assert.equal(s.asked, 0)
  const expected = {
    version: 1,
    org: { intent: 'wanted', name: 'Acme' },
    addressing: { kind: 'domain', hostname: 'hobby.acme.com' },
    setupAt: NOW.toISOString(),
  }
  assert.deepEqual(s.config, expected)
  assert.deepEqual(JSON.parse(text(s)), expected)
})

test('--no-org sets up a solo box with no prompt', async () => {
  const s = await hobby(['setup', '--no-org'], { isTTY: false })
  assert.equal(s.code, 0)
  assert.equal(s.asked, 0)
  assert.deepEqual(s.config?.org, { intent: 'declined' })
  assert.equal(s.config?.addressing, null)
})

test('--addressing tailnet with no tailnet on the machine fails and writes nothing', async () => {
  const s = await hobby(['setup', '--org', 'Acme', '--addressing', 'tailnet'], { isTTY: false, tailnet: null })
  assert.equal(s.code, 2)
  assert.equal(s.config, null)
  assert.match(s.err.join('\n'), /Tailscale/)
})

test('flags that contradict or fall short are usage errors that write nothing', async () => {
  for (const argv of [
    ['setup', '--org', 'Acme', '--no-org'],
    ['setup', '--org', 'Acme', '--addressing', 'domain'],
    ['setup', '--org', 'Acme', '--addressing', 'carrier-pigeon'],
    ['setup', '--org', '   ', '--addressing', 'local'],
  ]) {
    const s = await hobby(argv, { isTTY: false })
    assert.equal(s.code, 2, argv.join(' '))
    assert.equal(s.config, null, argv.join(' '))
  }
})

test('setup with no terminal and no flags says what to pass, and never waits for input', async () => {
  const s = await hobby(['setup'], { isTTY: false })
  assert.equal(s.code, 2)
  assert.equal(s.asked, 0)
  assert.equal(s.config, null)
  assert.deepEqual(s.err, [
    'I need a terminal to ask you questions. Pass --no-org, or --org with --addressing, to run without one.',
  ])
})

// ---- bare `hobby` ----------------------------------------------------------

test('bare hobby on a fresh install at a terminal starts the wizard', async () => {
  const s = await hobby([], { answers: ['n'], isTTY: true })
  assert.equal(s.code, 0)
  assert.equal(s.out[0], 'Hello, and welcome to Hobbyist.')
  assert.deepEqual(s.config?.org, { intent: 'declined' })
})

test('bare hobby in a script or a pipe prints help and exits 2, as it always has', async () => {
  const s = await hobby([], { isTTY: false })
  assert.equal(s.code, 2)
  assert.equal(s.asked, 0)
  assert.equal(s.out[0], 'hobby: your postgres, your box, their convenience')
  assert.equal(s.config, null)
})

test('bare hobby on a box that already has state prints help, never the wizard', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hobby-setup-'))
  writeFileSync(join(home, 'state.db'), '')
  const s = await hobby([], { isTTY: true, home })
  assert.equal(s.code, 2)
  assert.equal(s.asked, 0)
  assert.equal(s.out[0], 'hobby: your postgres, your box, their convenience')
  assert.equal(s.config, null)
})

test('bare hobby after setup has run prints help, never the wizard again', async () => {
  const first = await hobby([], { answers: ['n'], isTTY: true })
  const second = await hobby([], { isTTY: true, home: first.home })
  assert.equal(second.code, 2)
  assert.equal(second.asked, 0)
})

test('bare hobby on a machine that is only a client of another box prints help, never the wizard', async () => {
  // `hobby login` leaves credentials.json and no state.db. That laptop is
  // set up, as a client, and typing `hobby` there must not offer to make it
  // a server.
  const home = mkdtempSync(join(tmpdir(), 'hobby-setup-'))
  writeFileSync(join(home, 'credentials.json'), '{"current":null,"remotes":{}}')
  const s = await hobby([], { isTTY: true, home })
  assert.equal(s.code, 2)
  assert.equal(s.asked, 0)
  assert.equal(s.out[0], 'hobby: your postgres, your box, their convenience')
  assert.equal(s.config, null)
})

test('bare hobby on a home that exists and is empty is still a fresh install', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hobby-setup-'))
  const s = await hobby([], { answers: ['n'], isTTY: true, home })
  assert.equal(s.code, 0)
  assert.equal(s.out[0], 'Hello, and welcome to Hobbyist.')
})

test('three answers that are neither yes nor no end the wizard and write nothing', async () => {
  // The answers after the third are what would be read next if the wizard
  // carried on with the default instead of stopping.
  const s = await hobby(['setup'], { answers: ['maybe', 'what', 'huh', 'Acme', 'n'], tailnet: null })
  assert.equal(s.code, 2)
  assert.equal(s.config, null)
  assert.equal(s.out.filter((line) => line === 'Please answer y or n.').length, 3)
})

test('a config.json edited into the wrong shape is reported by name, not as a crash', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hobby-setup-'))
  writeFileSync(join(home, 'config.json'), '{"version":1}')
  const s = await hobby(['setup'], { isTTY: true, home })
  assert.equal(s.code, 2)
  assert.match(s.err.join('\n'), /config\.json at .* is missing or has the wrong shape/)
  assert.doesNotMatch(s.err.join('\n'), /Cannot read properties/)
})

// ---- voice -----------------------------------------------------------------

test('nothing the wizard says has an emoji or an em-dash in it', async () => {
  const sessions = [
    await hobby(['setup'], { answers: ['n'] }),
    await hobby(['setup'], { answers: ['y', 'Acme', 'y'], tailnet: 'box.tail1234.ts.net' }),
    await hobby(['setup'], { answers: ['y', 'Acme', 'y', 'hobby.acme.com'], tailnet: null }),
    await hobby(['setup'], { answers: ['y', 'Acme', 'n'], tailnet: null }),
    await hobby(['setup'], { answers: ['y', '', '', ''] }),
    await hobby(['setup'], { isTTY: false }),
  ]
  for (const s of sessions) {
    for (const line of [...s.out, ...s.err]) {
      assert.doesNotMatch(line, /[\u{2014}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, line)
    }
  }
})
