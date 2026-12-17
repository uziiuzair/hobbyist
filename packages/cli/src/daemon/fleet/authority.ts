// The authority's own state, shared by `hobby fleet init` (init.ts), the
// export (export.ts), certificate renewal (renewal.ts) and the fleet
// listener (listener.ts): its record in fleet/authority/fleet.json, the
// certificates it holds for itself, its connection to etcd, and writing a
// new fleet document.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HobbyError, type Paths } from '@hobby.sh/core'
import { caFiles, loadAuthorityCa, writeFileAtomic } from './ca-store.js'
import { AUTHORITY_NODE_ID, type LeafProfile } from './ca.js'
import {
  FLEET_DOCUMENT_KEY,
  keepFleetDocument,
  nextFleetDocument,
  readLocalFleetDocument,
  signFleetDocument,
  type FleetDocument,
  type VerifiedFleetDocument,
} from './document.js'
import { ETCD_CLIENT_PORT, fleetLayout, type FleetLayout } from './etcd-config.js'
import type { IndexAdmin, IndexConnection } from './index-client.js'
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
}

export function readAuthorityRecord(layout: FleetLayout): AuthorityRecord | null {
  if (!existsSync(layout.authorityRecord)) return null
  return JSON.parse(readFileSync(layout.authorityRecord, 'utf8')) as AuthorityRecord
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

// etcd on the authority's mesh IP, as `root` or as the authority user.
export function authorityIndexConnection(paths: Paths, meshIp: string, file: 'root' | 'node-client'): IndexConnection {
  const files = certPaths(fleetLayout(paths.fleetDir), file)
  return {
    endpoints: [`https://${meshIp}:${ETCD_CLIENT_PORT}`],
    serverName: AUTHORITY_NODE_ID,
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
  use: (admin: IndexAdmin) => Promise<T>
): Promise<T> {
  const admin = system.openIndex(authorityIndexConnection(paths, meshIp, file))
  try {
    return await use(admin)
  } finally {
    admin.close()
  }
}

// Signs `document`, keeps it as this node's newest, and writes it to
// /hobby/v1/fleet as the authority user. Kept locally first: if etcd refuses
// the write, the next attempt writes the same signed document again. A
// document that is not newer than the one held is refused, so nothing goes
// backwards.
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
    if (!changed) return current
    return publishFleetDocument(system, paths, meshIp, next)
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
}
