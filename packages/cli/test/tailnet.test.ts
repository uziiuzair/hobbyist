// All fake: parsing is pure, and the detector takes an injected runner, so
// nothing here executes a real `tailscale` binary. The one production
// caller that does is createDaemonContext, which tests never call (see the
// comment on it in src/daemon/context.ts).

import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { createTailnetDetector, parseTailscaleStatus, runTailscale, runTailscaleStatus, runTailscaleUp } from '../src/daemon/tailnet.js'

test('parseTailscaleStatus returns the DNS name without its trailing dot when running', () => {
  const stdout = JSON.stringify({
    BackendState: 'Running',
    Self: { DNSName: 'box.tail1234.ts.net.' },
  })
  assert.equal(parseTailscaleStatus(stdout), 'box.tail1234.ts.net')
})

test('parseTailscaleStatus returns null when the backend is not running', () => {
  const stdout = JSON.stringify({
    BackendState: 'NeedsLogin',
    Self: { DNSName: 'box.tail1234.ts.net.' },
  })
  assert.equal(parseTailscaleStatus(stdout), null)
})

test('parseTailscaleStatus returns null when Self is missing', () => {
  assert.equal(parseTailscaleStatus(JSON.stringify({ BackendState: 'Running' })), null)
})

test('parseTailscaleStatus returns null when the DNS name is empty', () => {
  const stdout = JSON.stringify({ BackendState: 'Running', Self: { DNSName: '' } })
  assert.equal(parseTailscaleStatus(stdout), null)
})

test('parseTailscaleStatus returns null on output that is not JSON', () => {
  assert.equal(parseTailscaleStatus('tailscale: command not found'), null)
})

test('detector resolves the name through the injected runner', async () => {
  const detect = createTailnetDetector({
    run: async () =>
      JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail1234.ts.net.' } }),
  })
  assert.equal(await detect(), 'box.tail1234.ts.net')
})

test('detector returns null when the runner throws (no tailscale binary)', async () => {
  const detect = createTailnetDetector({
    run: async () => {
      throw new Error('spawn tailscale ENOENT')
    },
  })
  assert.equal(await detect(), null)
})

test('detector caches the result within the ttl and re-runs after it', async () => {
  let calls = 0
  let clock = 0
  const detect = createTailnetDetector({
    run: async () => {
      calls++
      return JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.ts.net.' } })
    },
    ttlMs: 1000,
    now: () => clock,
  })
  assert.equal(await detect(), 'box.ts.net')
  assert.equal(await detect(), 'box.ts.net')
  assert.equal(calls, 1)
  clock = 1001
  assert.equal(await detect(), 'box.ts.net')
  assert.equal(calls, 2)
})

test('detector caches a null result too, not just success', async () => {
  let calls = 0
  const detect = createTailnetDetector({
    run: async () => {
      calls++
      throw new Error('ENOENT')
    },
    ttlMs: 1000,
    now: () => 0,
  })
  assert.equal(await detect(), null)
  assert.equal(await detect(), null)
  assert.equal(calls, 1)
})

// The macOS app (App Store and standalone) does not put `tailscale` on the
// PATH unless the person asks it to. The CLI is the app's own executable.
// Found on the bench Mac on 2026-12-02: Tailscale running, wizard blind to it.
test('runTailscaleStatus finds the CLI inside the macOS app bundle when nothing is on the PATH', async () => {
  const tried: string[] = []
  const stdout = await runTailscaleStatus((file, _args, _opts, done) => {
    tried.push(file)
    if (file === '/Applications/Tailscale.app/Contents/MacOS/Tailscale') done(null, '{"BackendState":"Running"}')
    else done(new Error('ENOENT'), '')
  })
  assert.equal(stdout, '{"BackendState":"Running"}')
  assert.equal(tried[0], 'tailscale', 'the PATH is still tried first')
})

test('runTailscaleStatus rejects when no candidate answers', async () => {
  await assert.rejects(runTailscaleStatus((_file, _args, _opts, done) => done(new Error('ENOENT'), '')))
})

// Review S1: execFile's error message is the whole command line, so a
// pre-auth key given as an argument came back in the rejection.
test('a tailscale command that fails never repeats its arguments in the error', async () => {
  const failure = runTailscale(['up', '--login-server', 'https://auth.acme.test', '--authkey', 'hskey-secret-1'], {
    exec: (file, args, _opts, done) => done(Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}`), { code: 1, cmd: `${file} ${args.join(' ')}` }), ''),
  })
  await assert.rejects(failure, (err: Error) => {
    assert.doesNotMatch(err.message, /hskey-secret-1/)
    assert.doesNotMatch(String((err as { cmd?: unknown }).cmd ?? ''), /hskey-secret-1/)
    assert.match(err.message, /^tailscale up failed/)
    return true
  })
})

test('runTailscaleUp gives the key as a 0600 file, never as an argument, and removes the file', async () => {
  let seenArgs: string[] = []
  let fileMode = 0
  let dirMode = 0
  let fileText = ''
  let path = ''
  await runTailscaleUp(['--login-server', 'https://auth.acme.test'], 'hskey-secret-2', {
    exec: (_file, args, _opts, done) => {
      seenArgs = args
      path = (args.find((a) => a.startsWith('--auth-key=file:')) ?? '').slice('--auth-key=file:'.length)
      fileMode = statSync(path).mode & 0o777
      dirMode = statSync(dirname(path)).mode & 0o777
      fileText = readFileSync(path, 'utf8')
      done(null, '')
    },
  })
  assert.deepEqual(seenArgs.slice(0, 3), ['up', '--login-server', 'https://auth.acme.test'])
  assert.equal(seenArgs.some((a) => a.includes('hskey-secret-2')), false)
  assert.equal(fileMode, 0o600)
  assert.equal(dirMode, 0o700)
  assert.equal(fileText.trim(), 'hskey-secret-2')
  assert.equal(existsSync(path), false, 'the key file is removed')
  assert.equal(existsSync(dirname(path)), false)
})

test('runTailscaleUp removes the key file when the command fails, and scrubs the key from what tailscale said', async () => {
  let path = ''
  const failure = runTailscaleUp(['--timeout', '60s'], 'hskey-secret-3', {
    exec: (_file, args, _opts, done) => {
      path = (args.find((a) => a.startsWith('--auth-key=file:')) ?? '').slice('--auth-key=file:'.length)
      done(Object.assign(new Error(`Command failed: tailscale ${args.join(' ')}`), { code: 1 }), '', 'backend error: invalid key "hskey-secret-3": not found\n')
    },
  })
  await assert.rejects(failure, (err: Error) => {
    assert.equal(err.message, 'tailscale up failed: backend error: invalid key "[redacted]": not found')
    assert.equal(err.message.includes(path), false)
    return true
  })
  assert.equal(existsSync(path), false)
})
