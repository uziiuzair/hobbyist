// The fleet document (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F4 "The fleet document"): the one record, signed by the authority, that
// says who is in the fleet. Membership, revocation, voter addresses and the
// identity node's assertion key are always read from it, never from a bare
// etcd key, so a voter that rewrites or deletes the key changes nothing
// anyone trusts.
//
// It is a JWT in compact form, signed and verified with `jose` (MIT), pinned
// in packages/cli/package.json, as ADR 0024 decision 12 asks. No signing
// format is built by hand. The algorithm is EdDSA, because the fleet CA's key
// is Ed25519 (ca.ts CA_KEY_ALGORITHM), and the key is the same WebCrypto key
// that signs certificates. The claims are the standard `aud` (the fleetId),
// `iat` and `jti`, and no `exp`: a document stays valid until a higher epoch
// replaces it. Everything else in the payload is the document itself.
//
// Where it lives: etcd key `/hobby/v1/fleet` (FLEET_DOCUMENT_KEY), and on
// each node the highest valid epoch it has seen, in
// `$HOBBY_HOME/fleet/document.json` (FleetLayout.document).

import { createHash, randomUUID, webcrypto } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { SignJWT, decodeProtectedHeader, errors as joseErrors, jwtVerify } from 'jose'
import { HobbyError } from '@hobby.sh/core'
import { CA_KEY_ALGORITHM, parseCertificate, type CertificateAuthority } from './ca.js'
import { FleetStateFault, writeFileAtomic } from './ca-store.js'
import { INDEX_PREFIX } from './index-client.js'

type X509 = ReturnType<typeof parseCertificate>

export const FLEET_DOCUMENT_KEY = `${INDEX_PREFIX}fleet`
// The fleet's own wire format and index layout (F8). 1 is this build.
export const FLEET_PROTOCOL = 1
// jose's name for a signature by an Ed25519 key.
export const FLEET_DOCUMENT_ALG = 'EdDSA'
const TYP = 'JWT'

export type MemberRole = 'authority' | 'voter' | 'nonvoter'

export interface FleetMember {
  // `authority`, or `node-<uuid>` (ca.ts NODE_ID).
  id: string
  label: string
  meshAddress: string
  role: MemberRole
  // SHA-256 of each client certificate the node holds, lowercase hex of the
  // DER. Two during a renewal (F1 "Renewal"), one otherwise.
  certFingerprints: string[]
  joinedAt: string
}

export interface RevokedCertificate {
  fingerprint: string
  notAfter: string
}

// A node `hobby fleet remove` took out whose project records and names are
// still in the index (F6): its data is on that box's disk. Listed here,
// under the authority's signature, so every node tells such a prefix from
// one somebody made up, and marks its projects `ownerGone`. `hobby fleet
// forget-projects` deletes the records and the entry.
export interface RemovedNode {
  id: string
  label: string
  removedAt: string
}

export interface FleetDocument {
  epoch: number
  authorityGeneration: number
  fleetId: string
  name: string
  authorityHost: string
  protocol: number
  etcdClusterId: string
  members: FleetMember[]
  revoked: RevokedCertificate[]
  identity: { node: string; assertionKey: string } | null
  // Absent from a document signed before F6, which reads as none.
  removed: RemovedNode[]
}

// A verified document, with the claims jose checked.
export interface VerifiedFleetDocument {
  jwt: string
  document: FleetDocument
  issuedAt: number
  jti: string
}

// SHA-256 of a certificate's DER, lowercase hex: what certFingerprints and
// revoked hold, and what the fleet listener compares a caller's certificate
// with.
export function certificateFingerprint(certificate: string | Uint8Array): string {
  const der = typeof certificate === 'string' ? new Uint8Array(parseCertificate(certificate).rawData) : certificate
  return createHash('sha256').update(der).digest('hex')
}

const FINGERPRINT = /^[0-9a-f]{64}$/
const NODE_ID = /^(?:authority|node-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

function fail(message: string): never {
  throw new HobbyError('conflict', `the fleet document is not valid: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail(`${name} is not a positive integer`)
  return value
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(`${name} is not a string`)
  return value
}

function parseMember(value: unknown, index: number): FleetMember {
  if (!isRecord(value)) fail(`members[${index}] is not an object`)
  const id = text(value['id'], `members[${index}].id`)
  if (!NODE_ID.test(id)) fail(`members[${index}].id is not a node id`)
  const meshAddress = text(value['meshAddress'], `members[${index}].meshAddress`)
  if (isIP(meshAddress) === 0) fail(`members[${index}].meshAddress is not an IP address`)
  const role = value['role']
  if (role !== 'authority' && role !== 'voter' && role !== 'nonvoter') fail(`members[${index}].role is not authority, voter or nonvoter`)
  const fingerprints = value['certFingerprints']
  if (!Array.isArray(fingerprints) || fingerprints.length === 0 || !fingerprints.every((f) => typeof f === 'string' && FINGERPRINT.test(f))) {
    fail(`members[${index}].certFingerprints is not a list of SHA-256 fingerprints`)
  }
  return {
    id,
    label: text(value['label'], `members[${index}].label`),
    meshAddress,
    role,
    certFingerprints: [...(fingerprints as string[])],
    joinedAt: text(value['joinedAt'], `members[${index}].joinedAt`),
  }
}

// The payload as a FleetDocument, or a refusal naming the first thing wrong.
// Exported for tests; verifyFleetDocument calls it on every verified token.
export function parseFleetDocument(payload: unknown): FleetDocument {
  if (!isRecord(payload)) fail('the payload is not an object')
  const members = payload['members']
  if (!Array.isArray(members) || members.length === 0) fail('members is empty')
  const parsedMembers = members.map(parseMember)
  const ids = new Set(parsedMembers.map((m) => m.id))
  if (ids.size !== parsedMembers.length) fail('a member is listed twice')
  if (parsedMembers.filter((m) => m.role === 'authority').length !== 1) fail('there is not exactly one authority')
  const revoked = payload['revoked']
  if (!Array.isArray(revoked)) fail('revoked is not a list')
  const parsedRevoked = revoked.map((entry, index) => {
    if (!isRecord(entry) || typeof entry['fingerprint'] !== 'string' || !FINGERPRINT.test(entry['fingerprint'])) {
      fail(`revoked[${index}] has no fingerprint`)
    }
    return { fingerprint: entry['fingerprint'] as string, notAfter: text(entry['notAfter'], `revoked[${index}].notAfter`) }
  })
  const identity = payload['identity']
  let parsedIdentity: FleetDocument['identity'] = null
  if (identity !== null) {
    if (!isRecord(identity)) fail('identity is neither null nor an object')
    parsedIdentity = { node: text(identity['node'], 'identity.node'), assertionKey: text(identity['assertionKey'], 'identity.assertionKey') }
  }
  const removed = payload['removed'] ?? []
  if (!Array.isArray(removed)) fail('removed is not a list')
  const parsedRemoved = (removed as unknown[]).map((entry, index): RemovedNode => {
    if (!isRecord(entry)) fail(`removed[${index}] is not an object`)
    const id = text(entry['id'], `removed[${index}].id`)
    if (!NODE_ID.test(id) || id === 'authority') fail(`removed[${index}].id is not a data node's id`)
    if (ids.has(id)) fail(`removed[${index}] is also a member`)
    return { id, label: text(entry['label'], `removed[${index}].label`), removedAt: text(entry['removedAt'], `removed[${index}].removedAt`) }
  })
  if (new Set(parsedRemoved.map((r) => r.id)).size !== parsedRemoved.length) fail('a removed node is listed twice')
  return {
    epoch: positiveInteger(payload['epoch'], 'epoch'),
    authorityGeneration: positiveInteger(payload['authorityGeneration'], 'authorityGeneration'),
    fleetId: text(payload['fleetId'], 'fleetId'),
    name: text(payload['name'], 'name'),
    authorityHost: text(payload['authorityHost'], 'authorityHost'),
    protocol: positiveInteger(payload['protocol'], 'protocol'),
    etcdClusterId: text(payload['etcdClusterId'], 'etcdClusterId'),
    members: parsedMembers,
    revoked: parsedRevoked,
    identity: parsedIdentity,
    removed: parsedRemoved,
  }
}

// Signs `document` with the fleet CA's key. Only the fleet CA signs it: the
// peer CA signs etcd peer certificates and nothing else.
export async function signFleetDocument(ca: CertificateAuthority, document: FleetDocument, now: Date = new Date()): Promise<string> {
  if (ca.kind !== 'fleet') {
    throw new HobbyError('internal', `the fleet document is signed by the fleet CA, not the ${ca.kind} CA`)
  }
  // Round-tripped through the parser first, so nothing is signed that a node
  // would refuse.
  const checked = parseFleetDocument(JSON.parse(JSON.stringify(document)))
  return new SignJWT({ ...checked })
    .setProtectedHeader({ alg: FLEET_DOCUMENT_ALG, typ: TYP })
    .setAudience(checked.fleetId)
    .setIssuedAt(Math.floor(now.getTime() / 1000))
    .setJti(randomUUID())
    .sign(ca.privateKey)
}

// The fleet CA's public key, for verifying. Through WebCrypto, as ca.ts
// does everything, so it is the same in Node and in a compiled Bun binary.
export async function fleetCaVerifyKey(fleetCa: X509 | string): Promise<webcrypto.CryptoKey> {
  const certificate = typeof fleetCa === 'string' ? parseCertificate(fleetCa) : fleetCa
  return webcrypto.subtle.importKey('spki', certificate.publicKey.rawData, CA_KEY_ALGORITHM, false, ['verify'])
}

export type FleetDocumentRefusal = 'malformed' | 'signature' | 'audience' | 'older-generation' | 'not-newer'

export type FleetDocumentVerdict =
  | { accepted: true; verified: VerifiedFleetDocument }
  | { accepted: false; reason: FleetDocumentRefusal; message: string }

// The epoch rules (F4): a document is taken only if its authorityGeneration
// is at least the current one's, and within one generation only if its epoch
// is higher. A higher generation wins whatever its epoch (F7, a restored
// authority). Equal epochs are not newer, so a replayed document is ignored.
export function isNewerFleetDocument(candidate: FleetDocument, current: FleetDocument | null): { newer: true } | { newer: false; reason: 'older-generation' | 'not-newer' } {
  if (current === null) return { newer: true }
  if (candidate.authorityGeneration < current.authorityGeneration) return { newer: false, reason: 'older-generation' }
  if (candidate.authorityGeneration > current.authorityGeneration) return { newer: true }
  return candidate.epoch > current.epoch ? { newer: true } : { newer: false, reason: 'not-newer' }
}

// Checks a document the way every node does (F4): the signature against the
// fleet CA this node pinned, `aud` against the fleet it joined, the payload's
// own fleetId against the same, and, when `current` is given, the epoch
// rules. Never throws for a bad document: a node ignores it and says why.
export async function verifyFleetDocument(
  jwt: string,
  opts: { fleetCa: X509 | string; fleetId: string; current?: FleetDocument | null }
): Promise<FleetDocumentVerdict> {
  let header: ReturnType<typeof decodeProtectedHeader>
  try {
    header = decodeProtectedHeader(jwt)
  } catch {
    return { accepted: false, reason: 'malformed', message: 'not a JWT in compact form' }
  }
  if (header.alg !== FLEET_DOCUMENT_ALG) {
    return { accepted: false, reason: 'malformed', message: `signed with ${String(header.alg)}, not ${FLEET_DOCUMENT_ALG}` }
  }
  let payload: Record<string, unknown>
  try {
    const result = await jwtVerify(jwt, await fleetCaVerifyKey(opts.fleetCa), {
      algorithms: [FLEET_DOCUMENT_ALG],
      audience: opts.fleetId,
      typ: TYP,
      requiredClaims: ['aud', 'iat', 'jti'],
    })
    payload = result.payload as Record<string, unknown>
  } catch (err) {
    if (err instanceof joseErrors.JWSSignatureVerificationFailed) {
      return { accepted: false, reason: 'signature', message: 'the signature is not the fleet CA\'s' }
    }
    if (err instanceof joseErrors.JWTClaimValidationFailed && err.claim === 'aud') {
      return { accepted: false, reason: 'audience', message: `it is for another fleet, not ${opts.fleetId}` }
    }
    return { accepted: false, reason: 'malformed', message: err instanceof Error ? err.message : String(err) }
  }
  let document: FleetDocument
  try {
    document = parseFleetDocument(payload)
  } catch (err) {
    return { accepted: false, reason: 'malformed', message: err instanceof Error ? err.message : String(err) }
  }
  if (document.fleetId !== opts.fleetId) {
    return { accepted: false, reason: 'audience', message: `its fleetId is ${document.fleetId}, not ${opts.fleetId}` }
  }
  const newer = isNewerFleetDocument(document, opts.current ?? null)
  if (!newer.newer) {
    return {
      accepted: false,
      reason: newer.reason,
      message:
        newer.reason === 'older-generation'
          ? `its authority generation ${document.authorityGeneration} is older than ${opts.current?.authorityGeneration}`
          : `its epoch ${document.epoch} is not newer than ${opts.current?.epoch}`,
    }
  }
  return {
    accepted: true,
    verified: { jwt, document, issuedAt: payload['iat'] as number, jti: payload['jti'] as string },
  }
}

// --- document.json -----------------------------------------------------------

// What `$HOBBY_HOME/fleet/document.json` holds: the JWT, which is what is
// trusted, and its payload decoded for a person reading the file. Readers
// verify the JWT and ignore the copy.
interface StoredDocument {
  jwt: string
  document: FleetDocument
}

// The newest document this node holds, verified again on every read, or null
// when there is none. A file whose JWT does not verify is refused loudly: it
// was written by this daemon after verifying, so a bad one means tampering or
// a restore from another fleet.
export async function readLocalFleetDocument(path: string, opts: { fleetCa: X509 | string; fleetId: string }): Promise<VerifiedFleetDocument | null> {
  if (!existsSync(path)) return null
  let stored: StoredDocument
  try {
    stored = JSON.parse(readFileSync(path, 'utf8')) as StoredDocument
  } catch {
    throw new FleetStateFault(path, 'it is not whole JSON, as after a crash or a full disk while it was written')
  }
  const verdict = await verifyFleetDocument(String(stored.jwt), { fleetCa: opts.fleetCa, fleetId: opts.fleetId })
  if (!verdict.accepted) {
    throw new HobbyError('conflict', `the fleet document in ${path} does not verify: ${verdict.message}`)
  }
  return verdict.verified
}

// Keeps `jwt` as this node's document if it verifies and is newer than the
// one held. Returns the verdict either way, so a caller can say why one was
// ignored.
//
// One at a time for each file (the review of 2026-12-24, M1): the read, the
// check and the write have awaits between them, and two documents arriving
// together (two pushes, or a push and a read of the index) could both pass
// "newer than the one held" and the older be written last. One daemon holds
// a box's fleet folder (single-instance.ts), so a queue in this process is
// the whole of it.
const keeping = new Map<string, Promise<unknown>>()

export function keepFleetDocument(path: string, jwt: string, opts: { fleetCa: X509 | string; fleetId: string }): Promise<FleetDocumentVerdict> {
  const keep = async (): Promise<FleetDocumentVerdict> => {
    const current = await readLocalFleetDocument(path, opts)
    const verdict = await verifyFleetDocument(jwt, { ...opts, current: current?.document ?? null })
    if (verdict.accepted) {
      const stored: StoredDocument = { jwt, document: verdict.verified.document }
      writeFileAtomic(path, `${JSON.stringify(stored, null, 2)}\n`, 0o600)
    }
    return verdict
  }
  const next = (keeping.get(path) ?? Promise.resolve()).then(keep, keep)
  const settled = next.catch(() => {})
  keeping.set(path, settled)
  void settled.then(() => {
    if (keeping.get(path) === settled) keeping.delete(path)
  })
  return next
}

// The next document: `change` applied to a copy of `current`, with the epoch
// one higher.
export function nextFleetDocument(current: FleetDocument, change: (draft: FleetDocument) => void): FleetDocument {
  const draft = JSON.parse(JSON.stringify(current)) as FleetDocument
  change(draft)
  draft.epoch = current.epoch + 1
  draft.authorityGeneration = current.authorityGeneration
  draft.fleetId = current.fleetId
  return draft
}
