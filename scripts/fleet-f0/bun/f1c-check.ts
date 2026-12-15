// Entry point for scripts/fleet-f0/65-f1c-in-bun.sh. Compiled with `bun
// build --compile`, then run, to show the libraries ADR 0024 decision 12
// picked for F1c work inside a compiled Bun binary, through the daemon's own
// code. Not product code.
//
//   f1c-check <out dir>
//
//   jose             the fleet document signed with the Ed25519 fleet CA
//                    key (EdDSA) and verified; a forged one, another
//                    fleet's and an older epoch refused (document.ts)
//   age-encryption   a recovery key made, bytes encrypted to it and back;
//                    the ciphertext and key left in <out> for the `age`
//                    command to open (recovery.ts)
//   bun:sqlite       VACUUM INTO from a read-only handle on a WAL database
//                    whose newest row is only in the WAL (export.ts)
//   node:tls         the fleet listener asking for a client certificate and
//                    deciding after the handshake (listener.ts)
//
// Prints one line per check, `ok <what>` or `FAIL <what>: <why>`, and exits
// 1 if any failed.

import { mkdirSync, writeFileSync } from 'node:fs'
import tls from 'node:tls'
import { join } from 'node:path'
import { openDatabase, openDatabaseReadOnly } from '@hobby.sh/core'
import { certificateToPem, createCa, generateLeafKeys, issueCertificate, privateKeyToPem } from '../../../packages/cli/src/daemon/fleet/ca.ts'
import { certificateFingerprint, signFleetDocument, verifyFleetDocument, type FleetDocument } from '../../../packages/cli/src/daemon/fleet/document.ts'
import { vacuumInto } from '../../../packages/cli/src/daemon/fleet/export.ts'
import { startFleetListener } from '../../../packages/cli/src/daemon/fleet/listener.ts'
import { decryptWithIdentity, encryptToRecipient, generateRecoveryKey, recoveryKeyFile } from '../../../packages/cli/src/daemon/fleet/recovery.ts'

const out = process.argv[2]
if (out === undefined) {
  console.error('usage: f1c-check <out dir>')
  process.exit(2)
}
mkdirSync(out, { recursive: true })
let failed = 0
async function check(what: string, body: () => Promise<void> | void): Promise<void> {
  try {
    await body()
    console.log(`ok ${what}`)
  } catch (err) {
    failed++
    console.log(`FAIL ${what}: ${err instanceof Error ? err.message : String(err)}`)
  }
}
function must(cond: boolean, why: string): void {
  if (!cond) throw new Error(why)
}

const fleetCa = await createCa('fleet', 'f0')
const keys = await generateLeafKeys()
const client = await issueCertificate(fleetCa, { profile: 'node-client', nodeId: 'authority' }, keys.publicKey)
const doc: FleetDocument = {
  epoch: 2,
  authorityGeneration: 1,
  fleetId: 'f1c-check',
  name: 'f0',
  authorityHost: 'auth.f0.test',
  protocol: 1,
  etcdClusterId: '1',
  members: [{ id: 'authority', label: 'authority', meshAddress: '127.0.0.1', role: 'authority', certFingerprints: [certificateFingerprint(new Uint8Array(client.rawData))], joinedAt: new Date().toISOString() }],
  revoked: [],
  identity: null,
}

await check('jose: the fleet document signed with EdDSA by the Ed25519 fleet CA and verified', async () => {
  const jwt = await signFleetDocument(fleetCa, doc)
  const verdict = await verifyFleetDocument(jwt, { fleetCa: fleetCa.certificate, fleetId: 'f1c-check' })
  must(verdict.accepted, JSON.stringify(verdict))
  writeFileSync(join(out, 'document.jwt'), jwt)
  writeFileSync(join(out, 'fleet-ca.crt'), certificateToPem(fleetCa.certificate))
})
await check('jose: a forged document, another fleet\'s and an older epoch are refused', async () => {
  const other = await createCa('fleet', 'f0')
  const forged = await verifyFleetDocument(await signFleetDocument(other, doc), { fleetCa: fleetCa.certificate, fleetId: 'f1c-check' })
  must(!forged.accepted && forged.reason === 'signature', JSON.stringify(forged))
  const jwt = await signFleetDocument(fleetCa, doc)
  const elsewhere = await verifyFleetDocument(jwt, { fleetCa: fleetCa.certificate, fleetId: 'another' })
  must(!elsewhere.accepted && elsewhere.reason === 'audience', JSON.stringify(elsewhere))
  const older = await verifyFleetDocument(jwt, { fleetCa: fleetCa.certificate, fleetId: 'f1c-check', current: { ...doc, epoch: 3 } })
  must(!older.accepted && older.reason === 'not-newer', JSON.stringify(older))
})

await check('age-encryption: a recovery key made, and bytes encrypted to it and back', async () => {
  const key = await generateRecoveryKey()
  const plain = new TextEncoder().encode('the authority, in one archive\n')
  const sealed = await encryptToRecipient(key.recipient, plain)
  const opened = await decryptWithIdentity(key.identity, sealed)
  must(Buffer.from(opened).equals(Buffer.from(plain)), 'the round trip changed the bytes')
  writeFileSync(join(out, 'sealed.age'), sealed)
  writeFileSync(join(out, 'recovery.key'), recoveryKeyFile(key, 'f0'), { mode: 0o600 })
})

await check('bun:sqlite: VACUUM INTO from a read-only handle takes a row that is only in the WAL', async () => {
  const live = join(out, 'live.sqlite')
  const db = openDatabase(live)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE nodes (given_name TEXT)')
  db.exec("INSERT INTO nodes VALUES ('authority')")
  try {
    vacuumInto(live, join(out, 'copy.sqlite'))
  } finally {
    db.close()
  }
  const copy = openDatabaseReadOnly(join(out, 'copy.sqlite'))
  const rows = copy.prepare('SELECT given_name FROM nodes').all() as Array<{ given_name: string }>
  copy.close()
  must(rows.length === 1 && rows[0]?.given_name === 'authority', JSON.stringify(rows))
})

await check('node:tls: the fleet listener answers a member\'s certificate and refuses the rest after the handshake', async () => {
  const serverKeys = await generateLeafKeys()
  const server = await issueCertificate(fleetCa, { profile: 'listener', nodeId: 'authority', meshIp: '127.0.0.1' }, serverKeys.publicKey)
  const rootKeys = await generateLeafKeys()
  const root = await issueCertificate(fleetCa, { profile: 'root' }, rootKeys.publicKey)
  writeFileSync(join(out, 'listener.crt'), certificateToPem(server))
  writeFileSync(join(out, 'listener.key'), await privateKeyToPem(serverKeys.privateKey))
  const jwt = await signFleetDocument(fleetCa, doc)
  const verified = await verifyFleetDocument(jwt, { fleetCa: fleetCa.certificate, fleetId: 'f1c-check' })
  if (!verified.accepted) throw new Error('no document')
  const listener = await startFleetListener({
    host: '127.0.0.1',
    port: 0,
    certFile: join(out, 'listener.crt'),
    keyFile: join(out, 'listener.key'),
    caFile: join(out, 'fleet-ca.crt'),
    document: async () => verified.verified,
    selfId: 'authority',
  })
  // One TLS connection per request, written by hand: Bun's https client
  // keeps a connection to reuse even with no agent, and a reused connection
  // is answered as its first caller.
  const get = (cert: string | null, key: string | null): Promise<number> =>
    new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: '127.0.0.1',
        port: listener.port,
        ca: certificateToPem(fleetCa.certificate),
        ...(cert === null || key === null ? {} : { cert, key }),
      })
      let text = ''
      socket.on('secureConnect', () => socket.write('GET /v1/fleet/health HTTP/1.1\r\nhost: fleet\r\nconnection: close\r\n\r\n'))
      socket.on('data', (chunk) => (text += chunk))
      socket.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)))
      socket.on('error', reject)
    })
  try {
    const none = await get(null, null)
    const rootStatus = await get(certificateToPem(root), await privateKeyToPem(rootKeys.privateKey))
    const member = await get(certificateToPem(client), await privateKeyToPem(keys.privateKey))
    must(member === 200 && rootStatus === 403 && none === 401, `member ${member}, root ${rootStatus}, none ${none}`)
  } finally {
    await listener.close()
  }
})

process.exit(failed === 0 ? 0 : 1)
