// `hobby fleet authority export` (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F7 "Losing the authority"): the authority's state as one tar archive,
// encrypted to the recovery key's public half with `age-encryption`
// (recovery.ts), so no box of the fleet can read it, this one included.
//
// In the archive:
//
//   manifest.json            what this is, the fleet, the epoch, and the
//                            SHA-256 of every other file
//   authority/ca/            both CAs, their keys and the peer revocation list
//   authority/fleet.json     the authority's record (init.ts)
//   authority/invites.json   the invites, once there is one (F2, invites.ts):
//                            secrets' hashes and pre-auth key ids only
//   certs/                   the authority's own certificates and keys
//   document.json            the newest fleet document
//   headscale/db.sqlite      Headscale's database, copied with SQLite's
//                            `VACUUM INTO` (its WAL may hold writes the main
//                            file does not, so the file is never copied)
//   headscale/*.key          Headscale's noise and relay keys
//   headscale/config.yaml    the config fleet init wrote
//   tailscale/tailscaled.state  the authority's own mesh identity
//   etcd/snapshot.db         `etcdctl snapshot save` as root
//
// The tar is made by the system's `tar`, as basebackup.ts uses it, from a
// staging directory inside fleet/authority/ (mode 0700) that is removed
// whatever happens.
//
// Built: the export, by hand. Not built: an export after every change to
// the fleet document and every hour, pushing it to every data node, `hobby
// fleet authority fetch-export`, and `hobby fleet authority restore`, all of
// which need data nodes (F2) first.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { HobbyError, openDatabaseReadOnly, type Paths } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import { certPaths, requireFinishedAuthority } from './authority.js'
import { caFiles, peerRevocationListPath } from './ca-store.js'
import { readLocalFleetDocument } from './document.js'
import { ETCD_CLIENT_PORT } from './etcd-config.js'
import { encryptToRecipient } from './recovery.js'
import { defaultFleetSystem, type FleetSystem } from './system.js'

export const EXPORT_FORMAT = 'hobby-fleet-authority-export'
export const EXPORT_VERSION = 1

export interface ExportManifest {
  format: typeof EXPORT_FORMAT
  version: typeof EXPORT_VERSION
  fleet: { name: string; host: string; fleetId: string }
  epoch: number
  authorityGeneration: number
  createdAt: string
  recipient: string
  files: Array<{ path: string; bytes: number; sha256: string }>
}

export interface ExportResult {
  out: string
  bytes: number
  sha256: string
  recipient: string
  fleet: { name: string; fleetId: string }
  epoch: number
  createdAt: string
  files: string[]
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

// Headscale's database as one consistent file, through SQLite itself.
// Opened read-only, so the copy never checkpoints or changes the live
// database, and VACUUM INTO writes a new file from one read transaction.
export function vacuumInto(source: string, dest: string): void {
  if (!existsSync(source)) {
    throw new HobbyError('runtime_unavailable', `Headscale's database is not at ${source}`)
  }
  const db = openDatabaseReadOnly(source)
  try {
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
}

function tarDirectory(dir: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Numeric owners, so the archive names none of this box's users. -C
    // keeps every path relative.
    execFile('tar', ['-c', '-f', '-', '--numeric-owner', '-C', dir, '.'], { encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new HobbyError('internal', `tar could not make the export: ${stderr.toString().trim() || err.message}`))
      else resolve(stdout)
    })
  })
}

function listFiles(dir: string, base: string = dir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(path, base))
    else out.push(relative(base, path))
  }
  return out.sort()
}

function copyInto(staging: string, source: string, name: string): void {
  const dest = join(staging, name)
  mkdirSync(join(dest, '..'), { recursive: true, mode: 0o700 })
  copyFileSync(source, dest)
}

// Writes `data` to `path`, which must not exist, mode 0600.
function writeNewFile(path: string, data: Uint8Array): void {
  let fd: number
  try {
    fd = openSync(path, 'wx', 0o600)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    throw new HobbyError('usage', code === 'EEXIST' ? `${path} already exists, and I will not write an export over it` : `I cannot write ${path}: ${String(code ?? err)}`)
  }
  try {
    writeSync(fd, data)
  } finally {
    closeSync(fd)
  }
}

export async function exportAuthority(ctx: DaemonContext, input: { out: string }, now: Date = new Date()): Promise<ExportResult> {
  if (!isAbsolute(input.out)) {
    throw new HobbyError('usage', `the export's path must be absolute, got ${input.out}`)
  }
  if (existsSync(input.out)) {
    throw new HobbyError('usage', `${input.out} already exists, and I will not write an export over it`)
  }
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  return buildExport(ctx.paths, system, input.out, now)
}

async function buildExport(paths: Paths, system: FleetSystem, out: string, now: Date): Promise<ExportResult> {
  const { layout, record } = requireFinishedAuthority(paths)
  const fleetCaPem = readFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, 'utf8')
  const document = await readLocalFleetDocument(layout.document, { fleetCa: fleetCaPem, fleetId: record.fleetId })
  if (document === null) throw new HobbyError('conflict', 'this authority holds no fleet document', `run \`hobby fleet init --name ${record.name} --host ${record.host}\` again to carry on`)

  const staging = mkdtempSync(join(paths.fleetDir, 'authority', '.export-'))
  try {
    for (const kind of ['fleet', 'peer'] as const) {
      const files = caFiles(paths.fleetCaDir, kind)
      copyInto(staging, files.key, `authority/ca/${kind}-ca.key`)
      copyInto(staging, files.certificate, `authority/ca/${kind}-ca.crt`)
    }
    copyInto(staging, peerRevocationListPath(paths.fleetCaDir), 'authority/ca/peer-ca.crl')
    copyInto(staging, layout.authorityRecord, 'authority/fleet.json')
    if (existsSync(layout.invites)) copyInto(staging, layout.invites, 'authority/invites.json')
    for (const file of ['node-client', 'listener', 'etcd-server', 'etcd-peer', 'root']) {
      const pair = certPaths(layout, file)
      copyInto(staging, pair.cert, `certs/${file}.crt`)
      copyInto(staging, pair.key, `certs/${file}.key`)
    }
    copyInto(staging, layout.document, 'document.json')

    mkdirSync(join(staging, 'headscale'), { mode: 0o700 })
    vacuumInto(system.headscaleDbPath, join(staging, 'headscale', 'db.sqlite'))
    for (const key of system.headscaleKeyFiles) {
      if (existsSync(key)) copyInto(staging, key, `headscale/${key.split('/').pop() as string}`)
    }
    if (existsSync(system.headscaleConfigPath)) copyInto(staging, system.headscaleConfigPath, 'headscale/config.yaml')
    if (existsSync(system.tailscaleStatePath)) copyInto(staging, system.tailscaleStatePath, 'tailscale/tailscaled.state')

    // As root: only root can take a snapshot (F0 local results, "etcd
    // permissions"). etcdctl checks the server certificate's IP SAN, so it
    // dials the mesh IP with no name override.
    mkdirSync(join(staging, 'etcd'), { mode: 0o700 })
    const root = certPaths(layout, 'root')
    const snapshot = join(staging, 'etcd', 'snapshot.db')
    try {
      await system.etcdctl([
        '--endpoints',
        `https://${record.meshIp}:${ETCD_CLIENT_PORT}`,
        '--cacert',
        caFiles(paths.fleetCaDir, 'fleet').certificate,
        '--cert',
        root.cert,
        '--key',
        root.key,
        '--dial-timeout',
        '5s',
        '--command-timeout',
        '60s',
        'snapshot',
        'save',
        snapshot,
      ])
    } catch (err) {
      throw new HobbyError('runtime_unavailable', `etcd did not give a snapshot: ${err instanceof Error ? err.message : String(err)}`, 'journalctl -u hobby-etcd says why')
    }
    if (!existsSync(snapshot) || statSync(snapshot).size === 0) {
      throw new HobbyError('runtime_unavailable', 'etcdctl snapshot save wrote no snapshot')
    }

    const files = listFiles(staging).map((path) => {
      const data = readFileSync(join(staging, path))
      return { path, bytes: data.length, sha256: sha256(data) }
    })
    const manifest: ExportManifest = {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      fleet: { name: record.name, host: record.host, fleetId: record.fleetId },
      epoch: document.document.epoch,
      authorityGeneration: document.document.authorityGeneration,
      createdAt: now.toISOString(),
      recipient: record.recoveryRecipient,
      files,
    }
    writeNewFile(join(staging, 'manifest.json'), new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`))
    const tar = await tarDirectory(staging)
    const encrypted = await encryptToRecipient(record.recoveryRecipient, new Uint8Array(tar))
    writeNewFile(out, encrypted)
    return {
      out,
      bytes: encrypted.length,
      sha256: sha256(encrypted),
      recipient: record.recoveryRecipient,
      fleet: { name: record.name, fleetId: record.fleetId },
      epoch: manifest.epoch,
      createdAt: manifest.createdAt,
      files: ['manifest.json', ...files.map((f) => f.path)],
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
