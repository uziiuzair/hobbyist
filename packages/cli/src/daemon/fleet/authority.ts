// The authority's own state, shared by `hobby fleet init` (init.ts), the
// export (export.ts), certificate renewal (renewal.ts) and the fleet
// listener (listener.ts): its record in fleet/authority/fleet.json, the
// certificates it holds for itself, its connection to etcd, and writing a
// new fleet document.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HobbyError, type Paths } from '@hobby.sh/core'
import { caFiles, loadAuthorityCa, readFleetJson, writeFileAtomic } from './ca-store.js'
import { AUTHORITY_NODE_ID, ETCD_SERVER_NAME, type LeafProfile } from './ca.js'
import {
  FLEET_DOCUMENT_KEY,
  keepFleetDocument,
  nextFleetDocument,
  readLocalFleetDocument,
  signFleetDocument,
  verifyFleetDocument,
  type FleetDocument,
  type VerifiedFleetDocument,
} from './document.js'
import { ETCD_CLIENT_PORT, fleetLayout, type FleetLayout } from './etcd-config.js'
import type { IndexAdmin, IndexConnection } from './index-client.js'
import { checkRecoveryRecipient } from './recovery.js'
import { readRemovals } from './removal-records.js'
import type { FleetSystem } from './system.js'

// The fleet listener's port on the mesh address (F5, HOBBY_FLEET_PORT).
export const DEFAULT_FLEET_PORT = 7438

// The steps of `hobby fleet init`, in order (init.ts).
export const INIT_STEPS = ['ca', 'headscale', 'mesh', 'certificates', 'etcd', 'etcd-users', 'fleet-document', 'recovery-key'] as const
export type InitStep = (typeof INIT_STEPS)[number]

// fleet/authority/fleet.json. Version 1 from F1a had name, host and
// createdAt only; `done` and the rest were added later, and a record without
// `done` is a fleet whose CA step finished.
export interface AuthorityRecord {
  version: 1
  name: string
  host: string
  createdAt: string
  done?: InitStep[]
  tls?: 'acme' | 'files'
  // Set just before `tailscale up`, so a run that stopped after it knows the
  // tailnet tailscaled is on is the fleet's own.
  meshJoining?: boolean
  meshIp?: string
  // The fleet document's `aud` and `fleetId` (F4). Made at the
  // fleet-document step.
  fleetId?: string
  // The recovery key's public half (F1 step 6). The private half is never
  // on any box.
  recoveryRecipient?: string
  // A recipient `hobby fleet init` was given whose private half its caller
  // has not yet said it showed (init.ts, the recovery-key step). Never
  // encrypted to.
  pendingRecoveryRecipient?: string
}

// Null on a box that is no authority. A file that is there and is not an
// authority's record is a FleetStateFault, never a crash (the review of
// 2026-12-24, S4).
export function readAuthorityRecord(layout: FleetLayout): AuthorityRecord | null {
  return readFleetJson<AuthorityRecord>(layout.authorityRecord, (value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'it is not an authority record'
    const record = value as Partial<AuthorityRecord>
    if (typeof record.name !== 'string' || typeof record.host !== 'string' || typeof record.createdAt !== 'string') return 'it names no fleet, host or date'
    if (record.done !== undefined && (!Array.isArray(record.done) || !record.done.every((s) => typeof s === 'string'))) return 'its list of finished steps is not a list'
    return null
  })
}

export function saveAuthorityRecord(layout: FleetLayout, record: AuthorityRecord): void {
  writeFileAtomic(layout.authorityRecord, `${JSON.stringify(record, null, 2)}\n`, 0o600)
}

export function doneSteps(record: AuthorityRecord): InitStep[] {
  return record.done ?? ['ca']
}

export function isFinished(record: AuthorityRecord): boolean {
  return INIT_STEPS.every((step) => doneSteps(record).includes(step))
}

// A finished authority's record, or a refusal saying what is missing.
export function requireFinishedAuthority(paths: Paths): { layout: FleetLayout; record: AuthorityRecord & { meshIp: string; fleetId: string; recoveryRecipient: string } } {
  const layout = fleetLayout(paths.fleetDir)
  const record = readAuthorityRecord(layout)
  if (record === null) {
    throw new HobbyError('conflict', 'this box is not the authority of a fleet', '`hobby fleet init` makes one')
  }
  if (!isFinished(record) || record.meshIp === undefined || record.fleetId === undefined || record.recoveryRecipient === undefined) {
    throw new HobbyError('conflict', `making the fleet ${record.name} has not finished on this box`, `run \`hobby fleet init --name ${record.name} --host ${record.host}\` again to carry on`)
  }
  return { layout, record: record as AuthorityRecord & { meshIp: string; fleetId: string; recoveryRecipient: string } }
}

export type AuthorityCertFile = 'node-client' | 'listener' | 'etcd-server' | 'etcd-peer' | 'root'

// The certificates the authority holds for itself, as F1's table lists them.
export const AUTHORITY_CERTS: ReadonlyArray<{ file: AuthorityCertFile; profile: LeafProfile; ca: 'fleet' | 'peer'; meshIp: boolean; nodeId: boolean }> = [
  { file: 'node-client', profile: 'node-client', ca: 'fleet', meshIp: false, nodeId: true },
  { file: 'listener', profile: 'listener', ca: 'fleet', meshIp: true, nodeId: true },
  { file: 'etcd-server', profile: 'etcd-server', ca: 'fleet', meshIp: true, nodeId: true },
  { file: 'etcd-peer', profile: 'etcd-peer', ca: 'peer', meshIp: true, nodeId: false },
  { file: 'root', profile: 'root', ca: 'fleet', meshIp: false, nodeId: false },
]

export function certPaths(layout: FleetLayout, file: string): { cert: string; key: string } {
  return { cert: join(layout.certsDir, `${file}.crt`), key: join(layout.certsDir, `${file}.key`) }
}

// The mesh IPs of every voter the authority's own document lists, the
// authority first. Read from the file this daemon wrote after verifying it;
// the authority alone when there is none yet. Not a voter that a removal
// has taken off the mesh and not yet out of the document: an address
// Headscale has deleted is a black hole, not a refusal, and a call that
// dials it first spends its whole deadline there (seen in
// 95-leave-in-docker.sh).
export function authorityVoterIps(paths: Paths, meshIp: string): string[] {
  const ips = [meshIp]
  try {
    const stored = JSON.parse(readFileSync(fleetLayout(paths.fleetDir).document, 'utf8')) as { document?: { members?: Array<{ id?: string; role?: string; meshAddress?: string }> } }
    const cutOff = new Set(
      readRemovals(paths)
        .filter((r) => r.finishedAt === undefined && r.done.includes('mesh'))
        .map((r) => r.id)
    )
    for (const m of stored.document?.members ?? []) {
      if (m.id !== undefined && cutOff.has(m.id)) continue
      if (m.role === 'voter' && typeof m.meshAddress === 'string' && !ips.includes(m.meshAddress)) ips.push(m.meshAddress)
    }
  } catch {
    // No document yet: init has not reached it.
  }
  return ips
}

// etcd as `root` or as the authority user: every voter, the authority's own
// member first, each checked against the shared name ETCD_SERVER_NAME (F3).
// `only` dials one member and no other, for asking a learner how far it
// has caught up.
export function authorityIndexConnection(paths: Paths, meshIp: string, file: 'root' | 'node-client', only?: string): IndexConnection {
  const files = certPaths(fleetLayout(paths.fleetDir), file)
  return {
    endpoints: (only !== undefined ? [only] : authorityVoterIps(paths, meshIp)).map((ip) => (ip.includes(':') ? `https://[${ip}]:${ETCD_CLIENT_PORT}` : `https://${ip}:${ETCD_CLIENT_PORT}`)),
    serverName: ETCD_SERVER_NAME,
    caPem: readFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, 'utf8'),
    certPem: readFileSync(files.cert, 'utf8'),
    keyPem: readFileSync(files.key, 'utf8'),
  }
}

export async function withAuthorityIndex<T>(
  system: FleetSystem,
  paths: Paths,
  meshIp: string,
  file: 'root' | 'node-client',
  use: (admin: IndexAdmin) => Promise<T>,
  only?: string
): Promise<T> {
  const admin = system.openIndex(authorityIndexConnection(paths, meshIp, file, only))
  try {
    return await use(admin)
  } finally {
    admin.close()
  }
}

// Signs `document`, keeps it as this node's newest, and writes it to
// /hobby/v1/fleet as the authority user. Kept locally first: if etcd refuses
// the write, the same signed document is written by whichever comes first
// of the caller's retry (updateFleetDocument, when it finds nothing left to
// change) and the minute sweep (convergeFleetDocument). A document that is
// not newer than the one held is refused, so nothing goes backwards.
export async function publishFleetDocument(system: FleetSystem, paths: Paths, meshIp: string, document: FleetDocument, now: Date = new Date()): Promise<VerifiedFleetDocument> {
  const layout = fleetLayout(paths.fleetDir)
  const fleetCa = await loadAuthorityCa(paths, 'fleet')
  const jwt = await signFleetDocument(fleetCa, document, now)
  const verdict = await keepFleetDocument(layout.document, jwt, { fleetCa: fleetCa.certificate, fleetId: document.fleetId })
  if (!verdict.accepted) {
    throw new HobbyError('internal', `I signed a fleet document I would not keep: ${verdict.message}`)
  }
  await writeFleetDocumentToIndex(system, paths, meshIp, jwt)
  return verdict.verified
}

// One change to the fleet document at a time in this daemon: a join and a
// renewal each read the current document, change it and sign the next
// epoch, and two at once would sign the same epoch twice. The daemon is the
// only writer (one per box, single-instance.ts), so a promise chain is the
// lock.
let documentQueue: Promise<unknown> = Promise.resolve()

export function withFleetDocumentLock<T>(body: () => Promise<T>): Promise<T> {
  const next = documentQueue.then(body, body)
  documentQueue = next.catch(() => {})
  return next
}

// Reads the authority's current document, applies `change` to the next
// epoch and publishes it, under the lock. `change` returns false to leave
// the document as it is (nothing to do), and then nothing is signed.
export async function updateFleetDocument(
  system: FleetSystem,
  paths: Paths,
  meshIp: string,
  fleetId: string,
  change: (draft: FleetDocument) => boolean | void
): Promise<VerifiedFleetDocument> {
  return withFleetDocumentLock(async () => {
    const layout = fleetLayout(paths.fleetDir)
    const fleetCaPem = readFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, 'utf8')
    const current = await readLocalFleetDocument(layout.document, { fleetCa: fleetCaPem, fleetId })
    if (current === null) throw new HobbyError('conflict', 'this authority holds no fleet document')
    let changed = true
    const next = nextFleetDocument(current.document, (draft) => {
      changed = change(draft) !== false
    })
    if (!changed) {
      // Nothing to sign, but the document held may be one etcd never got: a
      // write that failed after the document was kept, or a daemon stopped
      // between the two. The caller is about to answer as if it were
      // published, so it is, or this throws (the review of 2026-12-24, S5).
      await writeIfIndexIsBehind(system, paths, meshIp, current, fleetCaPem)
      return current
    }
    return publishFleetDocument(system, paths, meshIp, next)
  })
}

export type FleetDocumentConvergence = 'same' | 'written' | 'index-newer'

async function writeIfIndexIsBehind(system: FleetSystem, paths: Paths, meshIp: string, held: VerifiedFleetDocument, fleetCaPem: string): Promise<FleetDocumentConvergence> {
  const inIndex = await withAuthorityIndex(system, paths, meshIp, 'node-client', (admin) => admin.getKey(FLEET_DOCUMENT_KEY))
  if (inIndex === held.jwt) return 'same'
  if (inIndex !== null) {
    // Never backwards: a valid, newer document in etcd means this box's file
    // is the old one (a restored folder), which is not this function's to mend.
    const verdict = await verifyFleetDocument(inIndex, { fleetCa: fleetCaPem, fleetId: held.document.fleetId, current: held.document })
    if (verdict.accepted) return 'index-newer'
  }
  await writeFleetDocumentToIndex(system, paths, meshIp, held.jwt)
  return 'written'
}

// Makes etcd's copy of the fleet document the one this authority holds,
// when etcd's is missing, older or not the authority's at all. Run by the
// authority's minute sweep (listener.ts), so a publication that failed
// converges within a minute with no join resumed and no other change (S5).
// Under the document lock, so it never writes a document a change is
// replacing.
export async function convergeFleetDocument(system: FleetSystem, paths: Paths): Promise<FleetDocumentConvergence> {
  const layout = fleetLayout(paths.fleetDir)
  const record = readAuthorityRecord(layout)
  if (record === null || !isFinished(record) || record.meshIp === undefined || record.fleetId === undefined) return 'same'
  const { meshIp, fleetId } = record
  return withFleetDocumentLock(async () => {
    const fleetCaPem = readFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, 'utf8')
    const held = await readLocalFleetDocument(layout.document, { fleetCa: fleetCaPem, fleetId })
    if (held === null) return 'same'
    return writeIfIndexIsBehind(system, paths, meshIp, held, fleetCaPem)
  })
}

export async function writeFleetDocumentToIndex(system: FleetSystem, paths: Paths, meshIp: string, jwt: string): Promise<void> {
  await withAuthorityIndex(system, paths, meshIp, 'node-client', async (admin) => {
    await admin.putKey(FLEET_DOCUMENT_KEY, jwt)
    const back = await admin.getKey(FLEET_DOCUMENT_KEY)
    if (back !== jwt) throw new HobbyError('runtime_unavailable', `etcd did not keep the fleet document at ${FLEET_DOCUMENT_KEY}`)
  })
}

// What startDaemon hands the rest of the daemon about the fleet listener in
// authority mode (listener.ts startFleetListenerManager), so `hobby fleet
// init` can start it the moment the fleet exists. Unset outside authority
// mode.
export interface FleetListenerState {
  running: boolean
  // https://<mesh IP>:<fleetPort> when running.
  url: string | null
  // Why it is not running, when it is not.
  reason: string | null
}

export interface FleetListenerControl {
  // Starts the listener if the fleet now has what it needs and it is not
  // running yet. Never throws: a failure is the state's reason.
  refresh(): Promise<FleetListenerState>
  state(): FleetListenerState
  // Stops the listener and leaves it startable again by refresh(): what a
  // node that leaves its fleet does (F6), and may join another after.
  stop(): Promise<void>
}

// A new recovery key for a finished authority: every export from now on is
// encrypted to `recipient`, and the old key opens only the exports made
// before. Socket-only (`hobby fleet authority recovery-key`): the box owner
// already holds the CA keys this protects. The caller makes the pair and
// shows or writes the private half before it asks, as for init (S6).
export function replaceRecoveryRecipient(paths: Paths, recipient: unknown): { recipient: string; previous: string } {
  const { layout, record } = requireFinishedAuthority(paths)
  const previous = record.recoveryRecipient
  const next = checkRecoveryRecipient(recipient)
  saveAuthorityRecord(layout, { ...record, recoveryRecipient: next })
  return { recipient: next, previous }
}
