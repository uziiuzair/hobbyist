// The fleet's CAs and certificates (ADR 0024, F1 "Certificates" and F3's
// peer revocation list, in docs/fleet/specs/2026-11-23-mesh-and-membership-design.md).
// Checked three ways: node:crypto's own X.509 parser, the system openssl
// when there is one, and a real mutual-TLS handshake with node:tls.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { webcrypto, X509Certificate } from 'node:crypto'
import { chmodSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connect, createServer, type TLSSocket } from 'node:tls'
import { resolvePaths, type Paths } from '@hobby.sh/core'
import {
  BACKDATE_MS,
  CA_LIFETIME_DAYS,
  createCa,
  createSigningRequest,
  generateLeafKeys,
  issueCertificate,
  LEAF_LIFETIME_DAYS,
  PEER_COMMON_NAME,
  privateKeyToPem,
  PROFILES,
  revocationListIsFrom,
  signRequest,
  type CertificateAuthority,
  type LeafProfile,
  type LeafSubject,
} from '../src/daemon/fleet/ca.js'
import {
  caFiles,
  createAuthorityCas,
  loadAuthorityCa,
  peerRevocationListPath,
  readPeerRevocationList,
  revokePeerSerials,
} from '../src/daemon/fleet/ca-store.js'
// After ca.js, which loads the Reflect polyfill @peculiar/x509 needs.
import * as x509 from '@peculiar/x509'

const DAY_MS = 24 * 60 * 60 * 1000
const NODE_A = 'node-6f1c2b9e-3a4d-4e5f-8a7b-1c2d3e4f5a6b'
const MESH_A = '100.64.0.7'
// Whole seconds, which is all a certificate's dates hold. Real time, because
// openssl and node:tls check validity against the clock.
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000)

function freshPaths(): Paths {
  return resolvePaths({ HOBBY_HOME: mkdtempSync(join(tmpdir(), 'hobby-fleet-ca-')) })
}

async function authority(): Promise<{ paths: Paths; fleet: CertificateAuthority; peer: CertificateAuthority }> {
  const paths = freshPaths()
  const { fleet, peer } = await createAuthorityCas(paths.fleetCaDir, 'acme', NOW)
  return { paths, fleet, peer }
}

interface Issued {
  certPem: string
  keyPem: string
  cert: X509Certificate
  peculiar: x509.X509Certificate
}

async function issue(ca: CertificateAuthority, subject: LeafSubject, now: Date = NOW): Promise<Issued> {
  const keys = await generateLeafKeys()
  const peculiar = await issueCertificate(ca, subject, keys.publicKey, now)
  const certPem = peculiar.toString('pem')
  return { certPem, keyPem: await privateKeyToPem(keys.privateKey), cert: new X509Certificate(certPem), peculiar }
}

const SUBJECTS: Record<LeafProfile, LeafSubject> = {
  'node-client': { profile: 'node-client', nodeId: NODE_A },
  listener: { profile: 'listener', nodeId: NODE_A, meshIp: MESH_A },
  'etcd-server': { profile: 'etcd-server', nodeId: NODE_A, meshIp: MESH_A },
  'etcd-peer': { profile: 'etcd-peer', meshIp: MESH_A },
  root: { profile: 'root' },
}

const EXPECTED: Record<LeafProfile, { cn: string; san: string | undefined; ekus: string[] }> = {
  'node-client': { cn: NODE_A, san: undefined, ekus: ['1.3.6.1.5.5.7.3.2'] },
  listener: { cn: NODE_A, san: `IP Address:${MESH_A}`, ekus: ['1.3.6.1.5.5.7.3.1'] },
  'etcd-server': { cn: NODE_A, san: `IP Address:${MESH_A}, DNS:${NODE_A}, DNS:hobby-etcd`, ekus: ['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2'] },
  'etcd-peer': { cn: PEER_COMMON_NAME, san: `IP Address:${MESH_A}`, ekus: ['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2'] },
  root: { cn: 'root', san: undefined, ekus: ['1.3.6.1.5.5.7.3.2'] },
}

// --- the CAs ------------------------------------------------------------------

test('each CA is self-signed, Ed25519, ten years, with critical basicConstraints and keyUsage', async () => {
  const { fleet, peer } = await authority()
  for (const ca of [fleet, peer]) {
    const cert = new X509Certificate(ca.certificate.toString('pem'))
    assert.equal(cert.ca, true)
    assert.equal(cert.publicKey.asymmetricKeyType, 'ed25519')
    assert.ok(cert.checkIssued(cert))
    assert.ok(cert.verify(cert.publicKey))
    assert.equal(cert.validFromDate.getTime(), NOW.getTime() - BACKDATE_MS)
    assert.equal(cert.validToDate.getTime(), NOW.getTime() + CA_LIFETIME_DAYS * DAY_MS)
    const basic = ca.certificate.getExtension(x509.BasicConstraintsExtension)
    assert.ok(basic !== null)
    assert.equal(basic.critical, true)
    assert.equal(basic.ca, true)
    assert.equal(basic.pathLength, 0)
    const usage = ca.certificate.getExtension(x509.KeyUsagesExtension)
    assert.ok(usage !== null)
    assert.equal(usage.critical, true)
    assert.ok(usage.usages & x509.KeyUsageFlags.keyCertSign)
    assert.ok(usage.usages & x509.KeyUsageFlags.cRLSign)
    assert.ok(ca.certificate.getExtension(x509.SubjectKeyIdentifierExtension) !== null)
  }
  assert.match(fleet.certificate.subject, /CN=hobby-fleet-ca/)
  assert.match(peer.certificate.subject, /CN=hobby-peer-ca/)
  assert.match(fleet.certificate.subject, /O=acme/)
})

test('the CA keys are 0600, and nothing is left half-written', async () => {
  const { paths } = await authority()
  for (const kind of ['fleet', 'peer'] as const) {
    assert.equal(statSync(caFiles(paths.fleetCaDir, kind).key).mode & 0o777, 0o600)
  }
  assert.equal(statSync(paths.fleetCaDir).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(paths.fleetCaDir).sort(), ['fleet-ca.crt', 'fleet-ca.key', 'peer-ca.crl', 'peer-ca.crt', 'peer-ca.key'])
})

test('a CA read back from disk signs certificates that chain to it, and its mode is put back', async () => {
  const { paths, fleet } = await authority()
  chmodSync(caFiles(paths.fleetCaDir, 'fleet').key, 0o644)
  const loaded = await loadAuthorityCa(paths, 'fleet')
  assert.equal(statSync(caFiles(paths.fleetCaDir, 'fleet').key).mode & 0o777, 0o600)
  assert.equal(loaded.certificate.subject, fleet.certificate.subject)
  const leaf = await issue(loaded, SUBJECTS['node-client'])
  assert.ok(leaf.cert.verify(new X509Certificate(fleet.certificate.toString('pem')).publicKey))
})

test('a CA key that does not match its certificate is refused', async () => {
  const { paths } = await authority()
  copyFileSync(caFiles(paths.fleetCaDir, 'fleet').key, caFiles(paths.fleetCaDir, 'peer').key)
  await assert.rejects(loadAuthorityCa(paths, 'peer'), /does not match its certificate/)
})

test('making the CAs twice in one place is refused', async () => {
  const { paths } = await authority()
  await assert.rejects(createAuthorityCas(paths.fleetCaDir, 'acme', NOW), /already a fleet CA key/)
})

// --- leaves -------------------------------------------------------------------

for (const profile of Object.keys(PROFILES) as LeafProfile[]) {
  test(`a ${profile} certificate follows the F1 table`, async () => {
    const { fleet, peer } = await authority()
    const ca = PROFILES[profile].ca === 'fleet' ? fleet : peer
    const other = ca === fleet ? peer : fleet
    const leaf = await issue(ca, SUBJECTS[profile])
    const caCert = new X509Certificate(ca.certificate.toString('pem'))

    assert.ok(leaf.cert.checkIssued(caCert))
    assert.ok(leaf.cert.verify(caCert.publicKey))
    assert.equal(leaf.cert.verify(new X509Certificate(other.certificate.toString('pem')).publicKey), false)
    assert.equal(leaf.cert.ca, false)
    assert.equal(leaf.cert.publicKey.asymmetricKeyType, 'ec')
    assert.equal(leaf.cert.publicKey.asymmetricKeyDetails?.namedCurve, 'prime256v1')

    const want = EXPECTED[profile]
    assert.equal(leaf.cert.subject, `CN=${want.cn}`)
    assert.equal(leaf.cert.subjectAltName, want.san)
    assert.deepEqual([...(leaf.cert.keyUsage ?? [])].sort(), want.ekus)

    assert.equal(leaf.cert.validFromDate.getTime(), NOW.getTime() - BACKDATE_MS)
    assert.equal(leaf.cert.validToDate.getTime(), NOW.getTime() + LEAF_LIFETIME_DAYS * DAY_MS)

    const basic = leaf.peculiar.getExtension(x509.BasicConstraintsExtension)
    assert.equal(basic?.critical, true)
    assert.equal(basic?.ca, false)
    const usage = leaf.peculiar.getExtension(x509.KeyUsagesExtension)
    assert.equal(usage?.critical, true)
    assert.equal(usage?.usages, x509.KeyUsageFlags.digitalSignature)
    const aki = leaf.peculiar.getExtension(x509.AuthorityKeyIdentifierExtension)
    const ski = ca.certificate.getExtension(x509.SubjectKeyIdentifierExtension)
    assert.ok(aki?.keyId !== undefined)
    assert.equal(aki.keyId, ski?.keyId)
  })
}

test('two leaves never share a serial', async () => {
  const { fleet } = await authority()
  const a = await issue(fleet, SUBJECTS['node-client'])
  const b = await issue(fleet, SUBJECTS['node-client'])
  assert.notEqual(a.cert.serialNumber, b.cert.serialNumber)
})

test('a profile is signed only by its own CA', async () => {
  const { fleet, peer } = await authority()
  const keys = await generateLeafKeys()
  await assert.rejects(issueCertificate(fleet, SUBJECTS['etcd-peer'], keys.publicKey), /signed by the peer CA/)
  await assert.rejects(issueCertificate(peer, SUBJECTS.listener, keys.publicKey), /signed by the fleet CA/)
})

test('a node certificate needs a real node id, and a server one a mesh IP', async () => {
  const { fleet } = await authority()
  const keys = await generateLeafKeys()
  await assert.rejects(issueCertificate(fleet, { profile: 'node-client' }, keys.publicKey), /needs a node id/)
  await assert.rejects(issueCertificate(fleet, { profile: 'node-client', nodeId: 'root' }, keys.publicKey), /needs a node id/)
  await assert.rejects(issueCertificate(fleet, { profile: 'listener', nodeId: NODE_A }, keys.publicKey), /needs the holder's mesh IP/)
  await assert.rejects(issueCertificate(fleet, { profile: 'listener', nodeId: NODE_A, meshIp: 'node-a.example' }, keys.publicKey), /mesh IP/)
  await assert.rejects(issueCertificate(fleet, { profile: 'node-client', nodeId: NODE_A, meshIp: MESH_A }, keys.publicKey), /names no address/)
  const authorityLeaf = await issueCertificate(fleet, { profile: 'node-client', nodeId: 'authority' }, keys.publicKey)
  assert.equal(authorityLeaf.subject, 'CN=authority')
})

test('every leaf is P-256: an Ed25519 key is refused', async () => {
  const { fleet } = await authority()
  const ed = (await webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as webcrypto.CryptoKeyPair
  await assert.rejects(issueCertificate(fleet, SUBJECTS['node-client'], ed.publicKey), /ECDSA P-256/)
})

// --- signing requests ---------------------------------------------------------

test('a signing request gives its key and nothing else: its subject, SANs and extensions are ignored', async () => {
  const { fleet } = await authority()
  const keys = await generateLeafKeys()
  const request = await x509.Pkcs10CertificateRequestGenerator.create({
    name: 'CN=root, O=evil',
    keys,
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    extensions: [
      new x509.SubjectAlternativeNameExtension([
        { type: 'ip', value: '10.9.9.9' },
        { type: 'dns', value: 'evil.example' },
      ]),
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.codeSigning]),
    ],
  })
  const issued = await signRequest(fleet, request.toString('pem'), SUBJECTS.listener, NOW)
  const cert = new X509Certificate(issued.toString('pem'))
  assert.equal(cert.subject, `CN=${NODE_A}`)
  assert.equal(cert.subjectAltName, `IP Address:${MESH_A}`)
  assert.equal(cert.ca, false)
  assert.deepEqual(cert.keyUsage, ['1.3.6.1.5.5.7.3.1'])
  // The key is the request's.
  assert.deepEqual(new Uint8Array(issued.publicKey.rawData), new Uint8Array(request.publicKey.rawData))
})

test('a signing request from createSigningRequest is signed', async () => {
  const { peer } = await authority()
  const keys = await generateLeafKeys()
  const pem = await createSigningRequest(keys, 'whatever-i-like')
  const issued = await signRequest(peer, pem, SUBJECTS['etcd-peer'], NOW)
  assert.equal(issued.subject, `CN=${PEER_COMMON_NAME}`)
})

test('a signing request that is not one, or not signed by its own key, is refused', async () => {
  const { fleet } = await authority()
  await assert.rejects(signRequest(fleet, 'not a request', SUBJECTS.listener), /not a certificate signing request/)
  const keys = await generateLeafKeys()
  const pem = await createSigningRequest(keys, 'x')
  const der = Buffer.from(x509.PemConverter.decode(pem)[0] as ArrayBuffer)
  // Flip one bit in the signature, which is the last bytes of the request.
  der[der.length - 1] = (der[der.length - 1] as number) ^ 0x01
  await assert.rejects(signRequest(fleet, x509.PemConverter.encode(der, 'CERTIFICATE REQUEST'), SUBJECTS.listener), /not signed by the key it carries/)
})

// --- the peer revocation list ---------------------------------------------------

test('the peer revocation list starts empty, in DER, signed by the peer CA only', async () => {
  const { paths, fleet, peer } = await authority()
  const der = readFileSync(peerRevocationListPath(paths.fleetCaDir))
  assert.equal(der[0], 0x30, 'DER starts with a SEQUENCE, never "-----BEGIN"')
  const list = readPeerRevocationList(paths)
  assert.equal(list.number, 1)
  assert.deepEqual(list.entries, [])
  assert.equal(await revocationListIsFrom(der, peer.certificate), true)
  assert.equal(await revocationListIsFrom(der, fleet.certificate), false)
  assert.equal(await revocationListIsFrom(new Uint8Array([1, 2, 3]), peer.certificate), false)
})

test('revoking adds serials, raises the number, keeps the first date, and replaces the file whole', async () => {
  const { paths, peer } = await authority()
  const a = await issue(peer, SUBJECTS['etcd-peer'])
  const b = await issue(peer, SUBJECTS['etcd-peer'])
  const later = new Date(NOW.getTime() + 60_000)
  const first = await revokePeerSerials(paths, [a.cert.serialNumber], NOW)
  assert.equal(first.number, 2)
  assert.deepEqual(first.entries.map((e) => e.serialNumber), [a.cert.serialNumber.toLowerCase()])
  const second = await revokePeerSerials(paths, [a.cert.serialNumber, b.cert.serialNumber], later)
  assert.equal(second.number, 3)
  assert.deepEqual(second.entries.map((e) => e.serialNumber).sort(), [a.cert.serialNumber, b.cert.serialNumber].map((s) => s.toLowerCase()).sort())
  assert.equal(second.entries.find((e) => e.serialNumber === a.cert.serialNumber.toLowerCase())?.revokedAt.getTime(), NOW.getTime())
  assert.deepEqual(readPeerRevocationList(paths).entries.length, 2)
  assert.equal(await revocationListIsFrom(readFileSync(peerRevocationListPath(paths.fleetCaDir)), peer.certificate), true)
  assert.deepEqual(readdirSync(paths.fleetCaDir).filter((f) => f.endsWith('.tmp')), [])
  await assert.rejects(revokePeerSerials(paths, ['not-hex']), /hexadecimal/)
})

// --- openssl, when the system has one --------------------------------------------

const opensslMissing = spawnSync('openssl', ['version']).status !== 0

function openssl(args: string[]): { ok: boolean; out: string } {
  const res = spawnSync('openssl', args, { encoding: 'utf8' })
  return { ok: res.status === 0, out: `${res.stdout}${res.stderr}` }
}

test('openssl agrees: every leaf verifies against its CA, for the purposes its usages allow', { skip: opensslMissing && 'no openssl on this machine' }, async () => {
  const { paths, fleet, peer } = await authority()
  const dir = paths.fleetCaDir
  for (const profile of Object.keys(PROFILES) as LeafProfile[]) {
    const ca = PROFILES[profile].ca
    const leaf = await issue(ca === 'fleet' ? fleet : peer, SUBJECTS[profile], new Date())
    const file = join(dir, `${profile}.pem`)
    writeFileSync(file, leaf.certPem)
    const caFile = caFiles(dir, ca).certificate
    const plain = openssl(['verify', '-CAfile', caFile, file])
    assert.ok(plain.ok, `${profile}: ${plain.out}`)
    const otherCa = caFiles(dir, ca === 'fleet' ? 'peer' : 'fleet').certificate
    assert.equal(openssl(['verify', '-CAfile', otherCa, file]).ok, false, `${profile} must not verify against the other CA`)
    const usages = PROFILES[profile].usages
    assert.equal(openssl(['verify', '-purpose', 'sslserver', '-CAfile', caFile, file]).ok, usages.includes('serverAuth'), `${profile} as a server`)
    assert.equal(openssl(['verify', '-purpose', 'sslclient', '-CAfile', caFile, file]).ok, usages.includes('clientAuth'), `${profile} as a client`)
  }
})

test('openssl agrees: the DER list parses, and a revoked peer certificate fails a CRL check', { skip: opensslMissing && 'no openssl on this machine' }, async () => {
  const { paths, peer } = await authority()
  const dir = paths.fleetCaDir
  const kept = await issue(peer, SUBJECTS['etcd-peer'], new Date())
  const revoked = await issue(peer, SUBJECTS['etcd-peer'], new Date())
  writeFileSync(join(dir, 'kept.pem'), kept.certPem)
  writeFileSync(join(dir, 'revoked.pem'), revoked.certPem)
  await revokePeerSerials(paths, [revoked.cert.serialNumber], new Date())

  const text = openssl(['crl', '-inform', 'DER', '-in', peerRevocationListPath(dir), '-noout', '-text'])
  assert.ok(text.ok, text.out)
  assert.match(text.out, /CRL Number:\s*2/)
  assert.match(text.out.replace(/:/g, '').toLowerCase(), new RegExp(revoked.cert.serialNumber.toLowerCase()))
  const pemList = join(dir, 'peer-ca.crl.pem')
  assert.ok(openssl(['crl', '-inform', 'DER', '-in', peerRevocationListPath(dir), '-out', pemList]).ok)
  const caFile = caFiles(dir, 'peer').certificate
  const keptCheck = openssl(['verify', '-crl_check', '-CRLfile', pemList, '-CAfile', caFile, join(dir, 'kept.pem')])
  assert.ok(keptCheck.ok, keptCheck.out)
  const revokedCheck = openssl(['verify', '-crl_check', '-CRLfile', pemList, '-CAfile', caFile, join(dir, 'revoked.pem')])
  assert.equal(revokedCheck.ok, false)
  assert.match(revokedCheck.out, /revoked/)
})

// --- a real mutual-TLS handshake ------------------------------------------------

interface Handshake {
  ok: boolean
  // The common name the server saw on the client's certificate.
  peerCn?: string
  error?: string
}

async function handshake(
  server: { cert: Issued; ca: CertificateAuthority; crlPem?: string },
  client: { cert: Issued; ca: CertificateAuthority }
): Promise<Handshake> {
  let seen: string | undefined
  const tlsServer = createServer(
    {
      cert: server.cert.certPem,
      key: server.cert.keyPem,
      ca: server.ca.certificate.toString('pem'),
      requestCert: true,
      rejectUnauthorized: true,
      ...(server.crlPem === undefined ? {} : { crl: server.crlPem }),
    },
    (socket: TLSSocket) => {
      seen = socket.getPeerCertificate().subject?.CN as string | undefined
      socket.end('hello')
    }
  )
  tlsServer.on('tlsClientError', () => {})
  await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', () => resolve()))
  const port = (tlsServer.address() as AddressInfo).port
  try {
    return await new Promise<Handshake>((resolve) => {
      const socket = connect({
        host: '127.0.0.1',
        port,
        cert: client.cert.certPem,
        key: client.cert.keyPem,
        ca: client.ca.certificate.toString('pem'),
      })
      let data = ''
      socket.on('data', (chunk: Buffer) => (data += chunk.toString()))
      socket.on('end', () => resolve(data === 'hello' ? { ok: true, ...(seen === undefined ? {} : { peerCn: seen }) } : { ok: false, error: 'closed before hello' }))
      socket.on('error', (err) => resolve({ ok: false, error: err.message }))
    })
  } finally {
    await new Promise<void>((resolve) => tlsServer.close(() => resolve()))
  }
}

const LOOPBACK_A = { nodeId: NODE_A, meshIp: '127.0.0.1' }

test('mutual TLS: a node client certificate is accepted by a listener of the same fleet', async () => {
  const { fleet } = await authority()
  const listener = await issue(fleet, { profile: 'listener', ...LOOPBACK_A }, new Date())
  const client = await issue(fleet, { profile: 'node-client', nodeId: 'authority' }, new Date())
  const res = await handshake({ cert: listener, ca: fleet }, { cert: client, ca: fleet })
  assert.equal(res.ok, true, res.error)
  assert.equal(res.peerCn, 'authority')
})

test('mutual TLS: a client certificate from another fleet is refused', async () => {
  const { fleet } = await authority()
  const stranger = await createCa('fleet', 'other', new Date())
  const listener = await issue(fleet, { profile: 'listener', ...LOOPBACK_A }, new Date())
  const client = await issue(stranger, { profile: 'node-client', nodeId: NODE_A }, new Date())
  const res = await handshake({ cert: listener, ca: fleet }, { cert: client, ca: fleet })
  assert.equal(res.ok, false)
})

test('mutual TLS: a listener certificate (serverAuth only) is refused as a client certificate', async () => {
  const { fleet } = await authority()
  const listener = await issue(fleet, { profile: 'listener', ...LOOPBACK_A }, new Date())
  const serverOnly = await issue(fleet, { profile: 'listener', nodeId: 'authority', meshIp: '127.0.0.1' }, new Date())
  const res = await handshake({ cert: listener, ca: fleet }, { cert: serverOnly, ca: fleet })
  assert.equal(res.ok, false)
})

test('mutual TLS on the peer port: a valid voter is let in and a revoked one is refused by the list', async () => {
  const { paths, peer } = await authority()
  const server = await issue(peer, { profile: 'etcd-peer', meshIp: '127.0.0.1' }, new Date())
  const good = await issue(peer, { profile: 'etcd-peer', meshIp: '127.0.0.2' }, new Date())
  const bad = await issue(peer, { profile: 'etcd-peer', meshIp: '127.0.0.3' }, new Date())
  await revokePeerSerials(paths, [bad.cert.serialNumber], new Date())
  // OpenSSL's label is X509 CRL; @peculiar/x509's toString('pem') writes CRL.
  const crlPem = x509.PemConverter.encode(readFileSync(peerRevocationListPath(paths.fleetCaDir)), 'X509 CRL')

  const allowed = await handshake({ cert: server, ca: peer, crlPem }, { cert: good, ca: peer })
  assert.equal(allowed.ok, true, allowed.error)
  assert.equal(allowed.peerCn, PEER_COMMON_NAME)
  const refused = await handshake({ cert: server, ca: peer, crlPem }, { cert: bad, ca: peer })
  assert.equal(refused.ok, false)
})
