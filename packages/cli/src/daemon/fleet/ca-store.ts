// The authority's CAs on disk, under $HOBBY_HOME/fleet/authority/ca/
// (`Paths.fleetCaDir`, packages/core/src/config.ts). The crypto is ca.ts;
// this file only decides where each piece lives and how it is written.
//
//   fleet-ca.key   the fleet CA's private key, PKCS#8 PEM, mode 0600
//   fleet-ca.crt   its certificate, PEM
//   peer-ca.key    the peer CA's private key, PKCS#8 PEM, mode 0600
//   peer-ca.crt    its certificate, PEM
//   peer-ca.crl    the peer revocation list, DER, which etcd loads with
//                  --peer-crl-file (F3). DER because etcd refuses every peer
//                  while that file is PEM, empty or malformed.
//
// Every file is written beside its target and renamed into place, with its
// mode set on every write, the way writeBoxConfig (packages/core/src/box-config.ts)
// writes config.json, so a crash leaves the old file or the new one and never
// half of one. That matters most for the revocation list: etcd rereads it on
// each new peer connection, and a torn list would cut the whole member off.

import { createPublicKey } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HobbyError, type Paths } from '@hobby.sh/core'
import {
  certificateToPem,
  createCa,
  createRevocationList,
  importCaPrivateKey,
  parseCertificate,
  privateKeyToPem,
  readRevocationList,
  type CaKind,
  type CertificateAuthority,
  type RevocationList,
} from './ca.js'

const KEY_MODE = 0o600
// Certificates and the list are not secret, and etcd (run as its own user
// on a real box) has to read the list. Still not world-writable.
const PUBLIC_MODE = 0o644
const DIR_MODE = 0o700

export interface CaFiles {
  key: string
  certificate: string
}

export function caFiles(dir: string, kind: CaKind): CaFiles {
  return { key: join(dir, `${kind}-ca.key`), certificate: join(dir, `${kind}-ca.crt`) }
}

export function peerRevocationListPath(dir: string): string {
  return join(dir, 'peer-ca.crl')
}

// Writes to `<path>.tmp` and renames over `path`. The mode is set explicitly
// because writeFileSync's `mode` is ignored for a file that already exists.
export function writeFileAtomic(path: string, data: string | Uint8Array, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE })
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, data, { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

export interface CreatedCas {
  fleet: CertificateAuthority
  peer: CertificateAuthority
  revocationList: RevocationList
}

// Makes both CAs and an empty peer revocation list in `dir`, which must not
// hold a CA already. fleet init calls this on a staging directory it then
// renames into place whole (init.ts), so `dir` is not always fleetCaDir.
export async function createAuthorityCas(dir: string, fleetName: string, now: Date = new Date()): Promise<CreatedCas> {
  for (const kind of ['fleet', 'peer'] as const) {
    if (existsSync(caFiles(dir, kind).key)) {
      throw new HobbyError('conflict', `there is already a ${kind} CA key at ${caFiles(dir, kind).key}`, 'I will not replace a CA key')
    }
  }
  mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  const fleet = await createCa('fleet', fleetName, now)
  const peer = await createCa('peer', fleetName, now)
  for (const ca of [fleet, peer]) {
    const files = caFiles(dir, ca.kind)
    writeFileAtomic(files.key, await privateKeyToPem(ca.privateKey), KEY_MODE)
    writeFileAtomic(files.certificate, certificateToPem(ca.certificate), PUBLIC_MODE)
  }
  const der = await createRevocationList(peer, 1, [], now)
  writeFileAtomic(peerRevocationListPath(dir), der, PUBLIC_MODE)
  return { fleet, peer, revocationList: readRevocationList(der) }
}

// Reads one CA back for signing. Refuses a key that is missing or does not
// belong to the certificate beside it, rather than signing with something
// no node will trust. The key's mode is put back to 0600 on every read, as
// loadOrCreateSecret (packages/identity/src/secret.ts) does for its secret:
// a restore or a copy can widen it.
export async function loadAuthorityCa(paths: Paths, kind: CaKind): Promise<CertificateAuthority> {
  const files = caFiles(paths.fleetCaDir, kind)
  if (!existsSync(files.key) || !existsSync(files.certificate)) {
    throw new HobbyError('conflict', `this box holds no ${kind} CA`, 'only the authority of a fleet signs certificates; `hobby fleet init` makes one')
  }
  chmodSync(files.key, KEY_MODE)
  const keyPem = readFileSync(files.key, 'utf8')
  const certificate = parseCertificate(readFileSync(files.certificate, 'utf8'))
  const fromKey = createPublicKey(keyPem).export({ type: 'spki', format: 'der' })
  if (!Buffer.from(certificate.publicKey.rawData).equals(fromKey)) {
    throw new HobbyError('conflict', `the ${kind} CA key at ${files.key} does not match its certificate`, 'restore both files from the same export')
  }
  return { kind, certificate, privateKey: await importCaPrivateKey(keyPem) }
}

export function readPeerRevocationList(paths: Paths): RevocationList {
  return readRevocationList(readFileSync(peerRevocationListPath(paths.fleetCaDir)))
}

// Adds serials to the peer revocation list and writes the new list in place
// of the old, with the next CRL number. A serial already listed keeps its
// first revocation date. Pushing the list to each voter, one at a time, is
// F3's rollout and is not built.
export async function revokePeerSerials(paths: Paths, serials: readonly string[], now: Date = new Date()): Promise<RevocationList> {
  const peer = await loadAuthorityCa(paths, 'peer')
  const current = readPeerRevocationList(paths)
  const entries = [...current.entries]
  for (const raw of serials) {
    const serialNumber = raw.toLowerCase()
    if (!/^[0-9a-f]+$/.test(serialNumber)) {
      throw new HobbyError('usage', `a serial number is hexadecimal, got ${raw}`)
    }
    if (!entries.some((entry) => entry.serialNumber === serialNumber)) {
      entries.push({ serialNumber, revokedAt: now })
    }
  }
  const der = await createRevocationList(peer, current.number + 1, entries, now)
  writeFileAtomic(peerRevocationListPath(paths.fleetCaDir), der, PUBLIC_MODE)
  return readRevocationList(der)
}
