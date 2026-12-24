// The box configuration file, $HOBBY_HOME/config.json: what `hobby setup`
// records about this machine. Every case uses its own temp HOBBY_HOME, so
// nothing here touches a real install.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  HobbyError,
  normalizeHostname,
  readBoxConfig,
  resolvePaths,
  writeBoxConfig,
  type BoxConfig,
  type Paths,
} from '../src/index.js'

function freshPaths(): Paths {
  return resolvePaths({ HOBBY_HOME: mkdtempSync(join(tmpdir(), 'hobby-box-config-test-')) })
}

const SETUP_AT = '2026-12-01T10:00:00.000Z'

test('the box config lives at config.json in HOBBY_HOME', () => {
  const paths = freshPaths()
  assert.equal(paths.boxConfigPath, join(paths.home, 'config.json'))
})

test('readBoxConfig returns null when the file is absent', () => {
  assert.equal(readBoxConfig(freshPaths()), null)
})

test('writeBoxConfig then readBoxConfig round-trips every kind of addressing, and none', () => {
  const cases: BoxConfig[] = [
    { version: 1, org: { intent: 'wanted', name: 'Acme' }, addressing: { kind: 'tailnet', hostname: 'box.tail1234.ts.net' }, setupAt: SETUP_AT },
    { version: 1, org: { intent: 'wanted', name: 'Acme' }, addressing: { kind: 'domain', hostname: 'hobby.acme.com' }, setupAt: SETUP_AT },
    { version: 1, org: { intent: 'wanted', name: 'Acme' }, addressing: { kind: 'local' }, setupAt: SETUP_AT },
    { version: 1, org: { intent: 'declined' }, addressing: null, setupAt: SETUP_AT },
  ]
  for (const config of cases) {
    const paths = freshPaths()
    writeBoxConfig(paths, config)
    assert.deepEqual(readBoxConfig(paths), config)
  }
})

test('writeBoxConfig creates the file with mode 0600', () => {
  const paths = freshPaths()
  writeBoxConfig(paths, { version: 1, org: { intent: 'declined' }, addressing: null, setupAt: SETUP_AT })
  assert.equal(statSync(paths.boxConfigPath).mode & 0o777, 0o600)
})

test('writeBoxConfig tightens a file that was world-readable before', () => {
  const paths = freshPaths()
  writeFileSync(paths.boxConfigPath, '{}', { mode: 0o644 })
  writeBoxConfig(paths, { version: 1, org: { intent: 'declined' }, addressing: null, setupAt: SETUP_AT })
  assert.equal(statSync(paths.boxConfigPath).mode & 0o777, 0o600)
})

test('writeBoxConfig leaves no partial file behind', () => {
  const paths = freshPaths()
  writeBoxConfig(paths, { version: 1, org: { intent: 'declined' }, addressing: null, setupAt: SETUP_AT })
  assert.deepEqual(readdirSync(paths.home), ['config.json'])
})

test('writeBoxConfig creates HOBBY_HOME when it does not exist yet', () => {
  const paths = resolvePaths({ HOBBY_HOME: join(mkdtempSync(join(tmpdir(), 'hobby-box-config-test-')), 'not-yet') })
  writeBoxConfig(paths, { version: 1, org: { intent: 'declined' }, addressing: null, setupAt: SETUP_AT })
  assert.equal(existsSync(paths.boxConfigPath), true)
})

test('readBoxConfig names the file when it is not valid JSON', () => {
  const paths = freshPaths()
  writeFileSync(paths.boxConfigPath, '{ not json')
  assert.throws(
    () => readBoxConfig(paths),
    (err: unknown) => err instanceof HobbyError && err.code === 'usage' && err.message.includes(paths.boxConfigPath)
  )
})

test('readBoxConfig refuses a version it does not know', () => {
  const paths = freshPaths()
  writeFileSync(paths.boxConfigPath, JSON.stringify({ version: 2, org: { intent: 'declined' }, addressing: null, setupAt: SETUP_AT }))
  assert.throws(
    () => readBoxConfig(paths),
    (err: unknown) => err instanceof HobbyError && err.code === 'usage' && err.message.includes(paths.boxConfigPath)
  )
})

test('readBoxConfig refuses a version 1 file whose fields are missing or the wrong shape', () => {
  const bad: unknown[] = [
    { version: 1 },
    { version: 1, org: { intent: 'declined' }, setupAt: SETUP_AT },
    { version: 1, org: { intent: 'wanted' }, addressing: null, setupAt: SETUP_AT },
    { version: 1, org: { intent: 'maybe' }, addressing: null, setupAt: SETUP_AT },
    { version: 1, org: { intent: 'declined' }, addressing: { kind: 'pigeon' }, setupAt: SETUP_AT },
    { version: 1, org: { intent: 'declined' }, addressing: { kind: 'domain' }, setupAt: SETUP_AT },
    { version: 1, org: { intent: 'declined' }, addressing: null },
  ]
  for (const value of bad) {
    const paths = freshPaths()
    writeFileSync(paths.boxConfigPath, JSON.stringify(value))
    assert.throws(
      () => readBoxConfig(paths),
      (err: unknown) => err instanceof HobbyError && err.code === 'usage' && err.message.includes(paths.boxConfigPath),
      `expected ${JSON.stringify(value)} to be refused`
    )
  }
})

test('normalizeHostname accepts what a person would paste and stores the bare name', () => {
  assert.equal(normalizeHostname('https://Hobby.Acme.com/'), 'hobby.acme.com')
  assert.equal(normalizeHostname('hobby.acme.com.'), 'hobby.acme.com')
  assert.equal(normalizeHostname('  hobby.acme.com  '), 'hobby.acme.com')
  assert.equal(normalizeHostname('http://hobby.acme.com'), 'hobby.acme.com')
})

test('normalizeHostname refuses anything that is not a plain hostname', () => {
  for (const bad of ['', 'acme', 'hobby acme.com', 'hobby.acme.com/studio', '-bad.acme.com', 'bad-.acme.com', '*.acme.com', '203.0.113.5', 'hobby..acme.com', 'hobby.acme.com:8443']) {
    assert.throws(
      () => normalizeHostname(bad),
      (err: unknown) => err instanceof HobbyError && err.code === 'usage',
      `expected ${JSON.stringify(bad)} to be refused`
    )
  }
})
