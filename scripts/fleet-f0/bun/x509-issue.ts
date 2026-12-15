// Entry point for scripts/fleet-f0/60-x509-in-bun.sh. Compiled with
// `bun build --compile`, then run, to show the daemon's certificate code
// (packages/cli/src/daemon/fleet/ca.ts and ca-store.ts, which use
// @peculiar/x509) works inside a compiled Bun binary. Not product code.
//
//   x509-issue <hobby home> <authority ip> <good voter ip> <revoked voter ip>
//
// Writes the authority's CAs under <home>/fleet/authority/ca/ the way
// `hobby fleet init` does, then a PKI folder at <home>/pki named the way
// scripts/fleet-f0/lib.sh names its files, so etcd can be started on it.

import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths } from '@hobby.sh/core'
import {
  certificateToPem,
  createSigningRequest,
  generateLeafKeys,
  issueCertificate,
  privateKeyToPem,
  signRequest,
  type CertificateAuthority,
  type LeafSubject,
} from '../../../packages/cli/src/daemon/fleet/ca.ts'
import { caFiles, createAuthorityCas, loadAuthorityCa, peerRevocationListPath, revokePeerSerials } from '../../../packages/cli/src/daemon/fleet/ca-store.ts'

const [home, authIp, goodIp, badIp] = process.argv.slice(2)
if (home === undefined || authIp === undefined || goodIp === undefined || badIp === undefined) {
  console.error('usage: x509-issue <hobby home> <authority ip> <good voter ip> <revoked voter ip>')
  process.exit(2)
}

const paths = resolvePaths({ HOBBY_HOME: home })
await createAuthorityCas(paths.fleetCaDir, 'f0', new Date())
// Read back from disk, as the daemon would before signing.
const fleet = await loadAuthorityCa(paths, 'fleet')
const peer = await loadAuthorityCa(paths, 'peer')

const pki = join(home, 'pki')
mkdirSync(pki, { recursive: true })
copyFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, join(pki, 'fleet-ca.crt'))
copyFileSync(caFiles(paths.fleetCaDir, 'peer').certificate, join(pki, 'peer-ca.crt'))

const serials: Record<string, string> = {}

// viaRequest: the holder makes the key and a signing request whose subject
// the authority ignores, as a joining or renewing node would (F1, F2).
async function leaf(name: string, ca: CertificateAuthority, subject: LeafSubject, viaRequest: boolean): Promise<void> {
  const keys = await generateLeafKeys()
  const cert = viaRequest
    ? await signRequest(ca, await createSigningRequest(keys, 'chosen-by-the-node-and-ignored'), subject)
    : await issueCertificate(ca, subject, keys.publicKey)
  writeFileSync(join(pki, `${name}.crt`), certificateToPem(cert))
  writeFileSync(join(pki, `${name}.key`), await privateKeyToPem(keys.privateKey), { mode: 0o600 })
  serials[name] = cert.serialNumber
}

await leaf('server-auth', fleet, { profile: 'etcd-server', nodeId: 'authority', meshIp: authIp }, false)
await leaf('peer-auth', peer, { profile: 'etcd-peer', meshIp: authIp }, false)
await leaf('root', fleet, { profile: 'root' }, false)
await leaf('node-a', fleet, { profile: 'node-client', nodeId: 'node-6f1c2b9e-3a4d-4e5f-8a7b-1c2d3e4f5a6b' }, true)
await leaf('listener-a', fleet, { profile: 'listener', nodeId: 'node-6f1c2b9e-3a4d-4e5f-8a7b-1c2d3e4f5a6b', meshIp: goodIp }, true)
await leaf('peer-good', peer, { profile: 'etcd-peer', meshIp: goodIp }, true)
await leaf('peer-bad', peer, { profile: 'etcd-peer', meshIp: badIp }, true)

const list = await revokePeerSerials(paths, [serials['peer-bad'] as string])
copyFileSync(peerRevocationListPath(paths.fleetCaDir), join(pki, 'peer-ca.crl'))

const bun = (globalThis as { Bun?: { version: string } }).Bun
console.log(
  JSON.stringify({
    runtime: bun === undefined ? `node ${process.version}` : `bun ${bun.version}`,
    revoked: serials['peer-bad'],
    crlNumber: list.number,
  })
)
