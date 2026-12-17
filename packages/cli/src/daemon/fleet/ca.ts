// The fleet's certificate authorities, as pure functions: make a CA, issue a
// leaf certificate from a public key or a signing request, and write and read
// a revocation list. Nothing here touches the disk; ca-store.ts does.
//
// The design is docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F1 "Creating a fleet" step 3 and "Certificates", and F3 for the peer
// revocation list. The profiles below are that section's table, and the
// shapes match what the local F0 checks proved against real etcd
// (scripts/fleet-f0/lib.sh `mkca`, `mkcert`, `mkcrl`).
//
// Every encoding is @peculiar/x509 (MIT), pinned in packages/cli/package.json.
// No ASN.1 is written by hand. The one structure that library has no class
// for, the CRL number, comes from its own ASN.1 schema packages
// (@peculiar/asn1-x509 `CRLNumber`, serialized with @peculiar/asn1-schema).
//
// Keys: the two CAs are Ed25519, as F1 step 3 allows. Every leaf is ECDSA
// P-256, because Bun's TLS client cannot finish a handshake with a server
// that presents an Ed25519 certificate (docs/fleet/research/2026-12-09-f0-local-results.md,
// "The client from Bun"). An ECDSA leaf under an Ed25519 CA works there, in
// Node and in etcd.

// @peculiar/x509 resolves its parsers through tsyringe, which needs a Reflect
// metadata polyfill loaded before it. This import must stay above the x509
// one: ES modules are evaluated in import order.
import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { AsnConvert } from '@peculiar/asn1-schema'
import { CRLNumber, id_ce_cRLNumber } from '@peculiar/asn1-x509'
import { randomBytes, webcrypto } from 'node:crypto'
import { isIP } from 'node:net'
import { HobbyError } from '@hobby.sh/core'

type CryptoKey = webcrypto.CryptoKey

// The same WebCrypto in Node and in a compiled Bun binary
// (scripts/fleet-f0/60-x509-in-bun.sh checks the latter).
x509.cryptoProvider.set(webcrypto as unknown as Parameters<typeof x509.cryptoProvider.set>[0])

const subtle = webcrypto.subtle

export const CA_KEY_ALGORITHM = { name: 'Ed25519' } as const
export const LEAF_KEY_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const
const LEAF_SIGNING_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' } as const

const DAY_MS = 24 * 60 * 60 * 1000
// F1 step 3: the CAs are valid for ten years.
export const CA_LIFETIME_DAYS = 3650
// F1 "Lifetime": every leaf is valid for 365 days, with notBefore five
// minutes in the past for clock drift.
export const LEAF_LIFETIME_DAYS = 365
export const BACKDATE_MS = 5 * 60 * 1000
// etcd ignores a list's nextUpdate (F0 local results, "Reloading the list"),
// so this only tells other readers, openssl among them, how long the list is
// meant to stand. The authority writes a new one whenever it revokes.
export const CRL_LIFETIME_DAYS = 365

// F1 "Certificates" and F3 "Who can vote".
export const PEER_COMMON_NAME = 'hobby-voter'
export const ROOT_COMMON_NAME = 'root'
export const AUTHORITY_NODE_ID = 'authority'
// The one TLS server name every etcd client checks, on every voter's etcd
// server certificate beside its node id (the spec's amendment of
// 2026-12-15, item 1). gRPC takes one name per client, and one client dials
// every voter, so they share it. It resolves nowhere: the mesh IP dialled
// is what decides where a connection goes.
export const ETCD_SERVER_NAME = 'hobby-etcd'

export type CaKind = 'fleet' | 'peer'

const CA_COMMON_NAME: Record<CaKind, string> = {
  fleet: 'hobby-fleet-ca',
  peer: 'hobby-peer-ca',
}

export type LeafProfile = 'node-client' | 'listener' | 'etcd-server' | 'etcd-peer' | 'root'

type Usage = 'serverAuth' | 'clientAuth'

interface ProfileRule {
  ca: CaKind
  // 'node' is the node id of the certificate's holder. Anything else is the
  // fixed common name every certificate of the profile carries.
  commonName: 'node' | typeof PEER_COMMON_NAME | typeof ROOT_COMMON_NAME
  // Whether the certificate names its holder's mesh IP.
  meshIp: boolean
  // Whether it also names its holder's node id as a DNS name. Only the etcd
  // server certificate does: the etcd3 client (gRPC) sends the host it dials
  // as the TLS server name, Bun refuses an IP address there (`Setting the TLS
  // ServerName to an IP address is not permitted`), so the client dials the
  // mesh IP with `grpc.ssl_target_name_override` set to the node id, and the
  // certificate has to carry that name (index-client.ts). The id resolves
  // nowhere; it is only the name the certificate is checked against.
  nodeIdName?: boolean
  // Whether it also names ETCD_SERVER_NAME, the name every etcd client
  // checks since F3 (index-client.ts): one client dials every voter.
  sharedEtcdName?: boolean
  usages: readonly Usage[]
}

// The table in F1 "Certificates", row for row. The etcd server certificate
// carries clientAuth as well, because etcd's gateway dials its own client
// port with it (F0 local results, "etcd permissions", finding 4). The peer
// certificate names the voter's mesh IP because etcd checks a connecting
// peer's certificate against the address it connects from.
export const PROFILES: Readonly<Record<LeafProfile, ProfileRule>> = {
  'node-client': { ca: 'fleet', commonName: 'node', meshIp: false, usages: ['clientAuth'] },
  listener: { ca: 'fleet', commonName: 'node', meshIp: true, usages: ['serverAuth'] },
  'etcd-server': { ca: 'fleet', commonName: 'node', meshIp: true, nodeIdName: true, sharedEtcdName: true, usages: ['serverAuth', 'clientAuth'] },
  'etcd-peer': { ca: 'peer', commonName: PEER_COMMON_NAME, meshIp: true, usages: ['serverAuth', 'clientAuth'] },
  root: { ca: 'fleet', commonName: ROOT_COMMON_NAME, meshIp: false, usages: ['clientAuth'] },
}

const USAGE_OID: Record<Usage, string> = {
  serverAuth: x509.ExtendedKeyUsage.serverAuth,
  clientAuth: x509.ExtendedKeyUsage.clientAuth,
}

// Node ids are assigned by the authority, `node-<uuid>`, and the authority
// is `authority` (spec, Terms and Security).
const NODE_ID = /^(?:authority|node-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

export interface CertificateAuthority {
  kind: CaKind
  certificate: x509.X509Certificate
  privateKey: CryptoKey
}

export interface LeafSubject {
  profile: LeafProfile
  // Required by every profile whose common name is the node id.
  nodeId?: string
  // Required by every profile that names the mesh IP, refused by the others.
  meshIp?: string
}

// A positive serial with 120 random bits. The top byte is kept between 0x40
// and 0x7f so the DER integer is positive and minimal with no padding byte.
export function randomSerial(): string {
  const bytes = randomBytes(16)
  bytes[0] = ((bytes[0] as number) & 0x3f) | 0x40
  return bytes.toString('hex')
}

function caName(kind: CaKind, fleetName: string): string {
  // fleetName has passed validateName (lowercase letters, digits and
  // hyphens), so nothing in it needs escaping in a distinguished name.
  return `CN=${CA_COMMON_NAME[kind]}, O=${fleetName}`
}

export async function createCa(kind: CaKind, fleetName: string, now: Date = new Date()): Promise<CertificateAuthority> {
  const keys = (await subtle.generateKey(CA_KEY_ALGORITHM, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair
  // The fleet CA also signs the fleet document (F4), so it carries
  // digitalSignature beside the two CA usages. The peer CA signs
  // certificates and its revocation list, nothing else.
  let usages = x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign
  if (kind === 'fleet') {
    usages |= x509.KeyUsageFlags.digitalSignature
  }
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerial(),
    name: caName(kind, fleetName),
    notBefore: new Date(now.getTime() - BACKDATE_MS),
    notAfter: new Date(now.getTime() + CA_LIFETIME_DAYS * DAY_MS),
    signingAlgorithm: CA_KEY_ALGORITHM,
    keys,
    extensions: [
      // pathLen 0: a CA that signs leaves only, never another CA.
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(usages, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  })
  return { kind, certificate, privateKey: keys.privateKey }
}

export async function generateLeafKeys(): Promise<webcrypto.CryptoKeyPair> {
  return (await subtle.generateKey(LEAF_KEY_ALGORITHM, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair
}

function commonNameFor(rule: ProfileRule, subject: LeafSubject): string {
  if (rule.commonName !== 'node') {
    return rule.commonName
  }
  if (subject.nodeId === undefined || !NODE_ID.test(subject.nodeId)) {
    throw new HobbyError('usage', `a ${subject.profile} certificate needs a node id (authority, or node-<uuid>), got ${String(subject.nodeId)}`)
  }
  return subject.nodeId
}

function meshIpFor(rule: ProfileRule, subject: LeafSubject): string | null {
  if (!rule.meshIp) {
    if (subject.meshIp !== undefined) {
      throw new HobbyError('usage', `a ${subject.profile} certificate names no address`)
    }
    return null
  }
  if (subject.meshIp === undefined || isIP(subject.meshIp) === 0) {
    throw new HobbyError('usage', `a ${subject.profile} certificate needs the holder's mesh IP, got ${String(subject.meshIp)}`)
  }
  return subject.meshIp
}

function isP256(key: CryptoKey): boolean {
  const algorithm = key.algorithm as { name?: string; namedCurve?: string }
  return algorithm.name === 'ECDSA' && algorithm.namedCurve === 'P-256'
}

// Issues one leaf for `publicKey`. Everything the certificate says comes from
// `subject` and the profile, which the authority decides: the caller cannot
// choose its own name, address or usages.
export async function issueCertificate(
  ca: CertificateAuthority,
  subject: LeafSubject,
  publicKey: CryptoKey,
  now: Date = new Date()
): Promise<x509.X509Certificate> {
  const rule = PROFILES[subject.profile]
  if (rule === undefined) {
    throw new HobbyError('usage', `no such certificate profile: ${String(subject.profile)}`)
  }
  if (rule.ca !== ca.kind) {
    throw new HobbyError('internal', `a ${subject.profile} certificate is signed by the ${rule.ca} CA, not the ${ca.kind} CA`)
  }
  if (!isP256(publicKey)) {
    throw new HobbyError('usage', 'every leaf certificate is ECDSA P-256, and this key is not')
  }
  const commonName = commonNameFor(rule, subject)
  const meshIp = meshIpFor(rule, subject)

  const extensions: x509.Extension[] = [
    new x509.BasicConstraintsExtension(false, undefined, true),
    new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
    new x509.ExtendedKeyUsageExtension(rule.usages.map((usage) => USAGE_OID[usage])),
    await x509.SubjectKeyIdentifierExtension.create(publicKey),
    await x509.AuthorityKeyIdentifierExtension.create(ca.certificate.publicKey),
  ]
  if (meshIp !== null) {
    extensions.push(
      new x509.SubjectAlternativeNameExtension([
        { type: 'ip', value: meshIp },
        ...(rule.nodeIdName === true ? [{ type: 'dns' as const, value: commonName }] : []),
        ...(rule.sharedEtcdName === true ? [{ type: 'dns' as const, value: ETCD_SERVER_NAME }] : []),
      ])
    )
  }
  return x509.X509CertificateGenerator.create({
    serialNumber: randomSerial(),
    subject: `CN=${commonName}`,
    issuer: ca.certificate.subject,
    notBefore: new Date(now.getTime() - BACKDATE_MS),
    notAfter: new Date(now.getTime() + LEAF_LIFETIME_DAYS * DAY_MS),
    signingAlgorithm: CA_KEY_ALGORITHM,
    publicKey,
    signingKey: ca.privateKey,
    extensions,
  })
}

// Signs a PKCS#10 request. The request proves the caller holds the key and
// supplies the key, nothing else: its subject, its SANs and any extensions it
// asks for are ignored, and the certificate says what `subject` says (F1
// "Renewal" step 2: the authority sets the common name and the SAN).
export async function signRequest(
  ca: CertificateAuthority,
  requestPem: string,
  subject: LeafSubject,
  now: Date = new Date()
): Promise<x509.X509Certificate> {
  let request: x509.Pkcs10CertificateRequest
  try {
    request = new x509.Pkcs10CertificateRequest(requestPem)
  } catch (err) {
    throw new HobbyError('usage', `that is not a certificate signing request: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!(await request.verify())) {
    throw new HobbyError('usage', 'the signing request is not signed by the key it carries')
  }
  let publicKey: CryptoKey
  try {
    publicKey = (await request.publicKey.export()) as CryptoKey
  } catch {
    throw new HobbyError('usage', 'every leaf certificate is ECDSA P-256, and this key is not')
  }
  return issueCertificate(ca, subject, publicKey, now)
}

// What a node sends to be signed. The subject and SANs it puts in are for
// its own records; signRequest ignores them.
export async function createSigningRequest(keys: webcrypto.CryptoKeyPair, commonName: string): Promise<string> {
  const request = await x509.Pkcs10CertificateRequestGenerator.create({
    name: `CN=${commonName}`,
    keys,
    signingAlgorithm: LEAF_SIGNING_ALGORITHM,
  })
  return request.toString('pem')
}

// --- keys as files ---------------------------------------------------------

export async function privateKeyToPem(key: CryptoKey): Promise<string> {
  const der = await subtle.exportKey('pkcs8', key)
  return `${x509.PemConverter.encode(der, 'PRIVATE KEY')}\n`
}

// A CA key read back from disk, for signing only and not extractable again.
export async function importCaPrivateKey(pem: string): Promise<CryptoKey> {
  const der = x509.PemConverter.decode(pem)[0]
  if (der === undefined) {
    throw new HobbyError('conflict', 'a CA key file holds no key')
  }
  return subtle.importKey('pkcs8', der, CA_KEY_ALGORITHM, false, ['sign'])
}

export function certificateToPem(certificate: x509.X509Certificate): string {
  return `${certificate.toString('pem')}\n`
}

export function parseCertificate(pem: string): x509.X509Certificate {
  return new x509.X509Certificate(pem)
}

// --- the revocation list ---------------------------------------------------

export interface RevokedSerial {
  // Lowercase hexadecimal, as x509 reports serials.
  serialNumber: string
  revokedAt: Date
}

export interface RevocationList {
  number: number
  thisUpdate: Date
  nextUpdate: Date | null
  entries: RevokedSerial[]
}

// The list as DER, which is the only form etcd reads: given PEM, or an empty
// file, it refuses every peer, valid voters included (F3 "Who can vote").
export async function createRevocationList(
  ca: CertificateAuthority,
  number: number,
  entries: readonly RevokedSerial[],
  now: Date = new Date()
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new HobbyError('internal', `a revocation list number is a positive integer, got ${number}`)
  }
  const crl = await x509.X509CrlGenerator.create({
    issuer: ca.certificate.subject,
    thisUpdate: now,
    nextUpdate: new Date(now.getTime() + CRL_LIFETIME_DAYS * DAY_MS),
    signingAlgorithm: CA_KEY_ALGORITHM,
    signingKey: ca.privateKey,
    entries: entries.map((entry) => ({ serialNumber: entry.serialNumber, revocationDate: entry.revokedAt })),
    extensions: [
      await x509.AuthorityKeyIdentifierExtension.create(ca.certificate.publicKey),
      new x509.Extension(id_ce_cRLNumber, false, AsnConvert.serialize(new CRLNumber(number))),
    ],
  })
  return new Uint8Array(crl.rawData)
}

export function readRevocationList(der: Uint8Array): RevocationList {
  let crl: x509.X509Crl
  try {
    crl = new x509.X509Crl(der)
  } catch (err) {
    throw new HobbyError('conflict', `the revocation list is malformed: ${err instanceof Error ? err.message : String(err)}`)
  }
  const numberExtension = crl.extensions.find((extension) => extension.type === id_ce_cRLNumber)
  if (numberExtension === undefined) {
    throw new HobbyError('conflict', 'the revocation list has no CRL number')
  }
  return {
    number: AsnConvert.parse(numberExtension.value, CRLNumber).value,
    thisUpdate: crl.thisUpdate,
    nextUpdate: crl.nextUpdate ?? null,
    entries: crl.entries.map((entry) => ({ serialNumber: entry.serialNumber.toLowerCase(), revokedAt: entry.revocationDate })),
  }
}

// Whether `der` parses and is signed by `caCertificate`. What a voter's daemon
// checks before putting a new list in front of etcd (F3).
export async function revocationListIsFrom(der: Uint8Array, caCertificate: x509.X509Certificate): Promise<boolean> {
  try {
    return await new x509.X509Crl(der).verify({ publicKey: caCertificate.publicKey })
  } catch {
    return false
  }
}
