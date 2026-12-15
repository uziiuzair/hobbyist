// Renewing the authority's own certificates
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1
// "Renewal"): every leaf lasts 365 days and is renewed once 60 days or
// fewer remain, checked at start and every hour (listener.ts runs it in
// authority mode). "The authority renews its own certificates the same way,
// locally, by the same rules: its peer and server certificates never wait
// for the index."
//
//   listener, etcd server, etcd peer, root   a new key and certificate,
//       written to a temporary file and renamed into place. The fleet
//       listener's terminator and etcd read them on new connections, so
//       neither restarts (F0 item 10 is to confirm etcd's side on a box).
//   node client   its fingerprint is in the fleet document, which the fleet
//       listener checks, so: a document listing the new fingerprint beside
//       the old one, then the files, then a document without the old one
//       (step 4). If the index refuses the first document, nothing changes
//       and the next check tries again; if it refuses the last, the next
//       check writes it.
//
// Not built: renewal for other nodes (`POST /v1/fleet/certificates/renew`
// on the authority's listener, and each node's own hourly check), which needs
// nodes to have joined (F2).

import { existsSync, readFileSync } from 'node:fs'
import { HobbyError } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import { AUTHORITY_CERTS, certPaths, publishFleetDocument, readAuthorityRecord, isFinished, type AuthorityCertFile } from './authority.js'
import { caFiles, loadAuthorityCa, writeFileAtomic } from './ca-store.js'
import { AUTHORITY_NODE_ID, certificateToPem, generateLeafKeys, issueCertificate, parseCertificate, privateKeyToPem } from './ca.js'
import { certificateFingerprint, nextFleetDocument, readLocalFleetDocument } from './document.js'
import { fleetLayout } from './etcd-config.js'
import type { FleetSystem } from './system.js'

const DAY_MS = 24 * 60 * 60 * 1000
export const RENEW_BEFORE_DAYS = 60
export const RENEW_CHECK_EVERY_MS = 60 * 60 * 1000

export function isDueForRenewal(notAfter: Date, now: Date): boolean {
  return notAfter.getTime() - now.getTime() <= RENEW_BEFORE_DAYS * DAY_MS
}

export interface RenewalResult {
  renewed: AuthorityCertFile[]
  // Due, and waiting for the index.
  deferred: AuthorityCertFile[]
  reason: string | null
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// `now` decides what is due. What is issued and signed is dated by the
// clock, so a test can ask "what if it were next year" without minting
// certificates that are not valid yet.
export async function renewAuthorityCertificates(ctx: DaemonContext, system: FleetSystem, now: Date = new Date()): Promise<RenewalResult> {
  const paths = ctx.paths
  const layout = fleetLayout(paths.fleetDir)
  const record = readAuthorityRecord(layout)
  const result: RenewalResult = { renewed: [], deferred: [], reason: null }
  if (record === null || !isFinished(record) || record.meshIp === undefined || record.fleetId === undefined) return result
  const meshIp = record.meshIp
  const fleetId = record.fleetId
  const fleetCa = await loadAuthorityCa(paths, 'fleet')
  const peerCa = await loadAuthorityCa(paths, 'peer')
  const fleetCaPem = readFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, 'utf8')
  const current = async (): Promise<NonNullable<Awaited<ReturnType<typeof readLocalFleetDocument>>>> => {
    const doc = await readLocalFleetDocument(layout.document, { fleetCa: fleetCaPem, fleetId })
    if (doc === null) throw new HobbyError('conflict', 'this authority holds no fleet document')
    return doc
  }

  // Step 4 left over from an earlier run: the document still lists the
  // authority's old client certificate beside the current one.
  const clientFile = certPaths(layout, 'node-client').cert
  try {
    const doc = await current()
    const self = doc.document.members.find((m) => m.id === AUTHORITY_NODE_ID)
    const held = certificateFingerprint(readFileSync(clientFile, 'utf8'))
    if (self !== undefined && self.certFingerprints.length > 1 && self.certFingerprints.includes(held)) {
      await publishFleetDocument(system, paths, meshIp, nextFleetDocument(doc.document, (d) => setFingerprints(d, [held])))
    }
  } catch (err) {
    result.reason = reason(err)
  }

  for (const spec of AUTHORITY_CERTS) {
    const files = certPaths(layout, spec.file)
    if (!existsSync(files.cert)) continue
    if (!isDueForRenewal(parseCertificate(readFileSync(files.cert, 'utf8')).notAfter, now)) continue
    const keys = await generateLeafKeys()
    const certificate = await issueCertificate(
      spec.ca === 'fleet' ? fleetCa : peerCa,
      { profile: spec.profile, ...(spec.nodeId ? { nodeId: AUTHORITY_NODE_ID } : {}), ...(spec.meshIp ? { meshIp } : {}) },
      keys.publicKey,
      new Date()
    )
    const certPem = certificateToPem(certificate)
    const keyPem = await privateKeyToPem(keys.privateKey)
    if (spec.file === 'node-client') {
      const oldFingerprint = certificateFingerprint(readFileSync(files.cert, 'utf8'))
      const newFingerprint = certificateFingerprint(certPem)
      try {
        const doc = await current()
        await publishFleetDocument(system, paths, meshIp, nextFleetDocument(doc.document, (d) => setFingerprints(d, [oldFingerprint, newFingerprint])))
      } catch (err) {
        result.deferred.push(spec.file)
        result.reason = reason(err)
        continue
      }
      writeFileAtomic(files.key, keyPem, 0o600)
      writeFileAtomic(files.cert, certPem, 0o644)
      result.renewed.push(spec.file)
      try {
        const doc = await current()
        await publishFleetDocument(system, paths, meshIp, nextFleetDocument(doc.document, (d) => setFingerprints(d, [newFingerprint])))
      } catch (err) {
        result.reason = reason(err)
      }
      continue
    }
    writeFileAtomic(files.key, keyPem, 0o600)
    writeFileAtomic(files.cert, certPem, 0o644)
    result.renewed.push(spec.file)
  }
  return result
}

function setFingerprints(document: { members: Array<{ id: string; certFingerprints: string[] }> }, fingerprints: string[]): void {
  const self = document.members.find((m) => m.id === AUTHORITY_NODE_ID)
  if (self === undefined) throw new HobbyError('conflict', 'the fleet document has no authority')
  self.certFingerprints = [...new Set(fingerprints)]
}
