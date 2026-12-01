// The box configuration file: $HOBBY_HOME/config.json.
//
// `hobby setup` asks how this machine is set up (is there an Organization,
// and how is the box addressed) and the answers are recorded here. It is
// deliberately JSON and not a table in state.db: it is small, a person should
// be able to read it and fix it by hand, and state.db is for state the daemon
// owns. It is also deliberately not hobby.json, which is a project file found
// by walking up from a working directory and committed to a repository.
//
// No secret ever goes in this file. It is still written 0600, because it says
// how the box is reachable and nothing else on the machine needs to read it.
//
// The design is docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md,
// section 11.6. In the phase this file arrived in, nothing reads the answers
// back except `hobby setup` itself: the Organization and the addressing are
// recorded, not yet acted on.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Paths } from './config.js'
import { HobbyError } from './errors.js'

// How the box, and later each product on it, gets a name people can reach.
// `local` carries no hostname: the names are fixed (studio.localhost and so
// on) and only resolve on this machine.
export type Addressing =
  | { kind: 'tailnet'; hostname: string }
  | { kind: 'domain'; hostname: string }
  | { kind: 'local' }

export interface BoxConfig {
  version: 1
  // `wanted` is what setup records while the Organization itself is not
  // built yet: the person said yes and gave a name, and nothing was created.
  org: { intent: 'declined' } | { intent: 'wanted'; name: string }
  // Null on a solo box, which needs no addressing beyond what it has today.
  addressing: Addressing | null
  // ISO 8601, when setup last wrote this file.
  setupAt: string
}

const FILE_MODE = 0o600

export function readBoxConfig(paths: Paths): BoxConfig | null {
  const path = paths.boxConfigPath
  if (!existsSync(path)) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    throw new HobbyError(
      'usage',
      `config.json at ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      'fix the file, or delete it and run `hobby setup` again'
    )
  }
  if (typeof parsed !== 'object' || parsed === null || (parsed as { version?: unknown }).version !== 1) {
    throw new HobbyError(
      'usage',
      `config.json at ${path} is not a version this hobby understands`,
      'it was written by a newer hobby, or edited by hand; update hobby, or delete the file and run `hobby setup` again'
    )
  }
  if (!hasBoxConfigShape(parsed)) {
    throw new HobbyError(
      'usage',
      `config.json at ${path} is missing or has the wrong shape for one of its fields`,
      'it was probably edited by hand; fix it, or delete it and run `hobby setup` again'
    )
  }
  return parsed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// The file is meant to be readable and fixable by hand, which means it will
// be edited by hand, which means a cast is not good enough: every reader
// after this one trusts the type. Checked field by field, so a missing `org`
// is a named complaint about this file and not a TypeError three calls away.
function hasBoxConfigShape(value: unknown): value is BoxConfig {
  if (!isRecord(value) || value['version'] !== 1 || typeof value['setupAt'] !== 'string') {
    return false
  }
  const org = value['org']
  if (!isRecord(org)) return false
  if (org['intent'] === 'wanted') {
    if (typeof org['name'] !== 'string' || org['name'].length === 0) return false
  } else if (org['intent'] !== 'declined') {
    return false
  }
  const addressing = value['addressing']
  if (addressing === null) return true
  if (!isRecord(addressing)) return false
  if (addressing['kind'] === 'local') return true
  if (addressing['kind'] === 'tailnet' || addressing['kind'] === 'domain') {
    return typeof addressing['hostname'] === 'string' && addressing['hostname'].length > 0
  }
  return false
}

// Written to a sibling temp file and renamed into place, so a crash or a full
// disk mid-write leaves either the old file or the new one, never half of
// one. The mode is set on every write, not only at creation: writeFileSync's
// `mode` is ignored for a file that already exists, and a config.json that
// was once created 0644 must not stay that way.
export function writeBoxConfig(paths: Paths, config: BoxConfig): void {
  const path = paths.boxConfigPath
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: FILE_MODE })
  chmodSync(tmp, FILE_MODE)
  renameSync(tmp, path)
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/

// Turns what a person pastes at a prompt into a bare hostname, or refuses it
// with the reason. A scheme, one trailing slash, one trailing dot, capitals
// and surrounding spaces are all things people paste without meaning
// anything by them. A path, a port, a wildcard or an IP address means they
// meant something this field cannot hold, so those are refused rather than
// quietly trimmed.
export function normalizeHostname(input: string): string {
  let host = input.trim().toLowerCase()
  host = host.replace(/^https?:\/\//, '')
  if (host.endsWith('/')) host = host.slice(0, -1)
  if (host.endsWith('.')) host = host.slice(0, -1)

  const refuse = (why: string): never => {
    throw new HobbyError('usage', `"${input.trim()}" is not a hostname I can use: ${why}`, 'give a name such as hobby.acme.com')
  }

  if (host.length === 0) return refuse('it is empty')
  if (host.includes('/')) return refuse('it has a path, and I only need the name')
  if (host.includes(':')) return refuse('it has a port, and I only need the name')
  if (host.includes('*')) return refuse('a wildcard is not a single name')
  if (/\s/.test(host)) return refuse('it has a space in it')
  if (IPV4.test(host)) return refuse('it is an IP address, not a name')
  if (host.length > 253) return refuse('it is too long')

  const labels = host.split('.')
  if (labels.length < 2) return refuse('it needs at least one dot, as in hobby.acme.com')
  for (const label of labels) {
    if (label.length === 0) return refuse('it has two dots in a row')
    if (label.length > 63 || !LABEL.test(label)) {
      return refuse(`"${label}" is not a valid part of a name (letters, digits and hyphens, not starting or ending with a hyphen)`)
    }
  }
  return host
}
