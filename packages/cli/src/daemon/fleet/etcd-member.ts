// One box's etcd member, on the authority and on a data voter
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1
// "Installing" and F3): writing its settings to etcd.env, its peer
// revocation list, and moving an authority made before F3 onto both.
//
//   writeAuthorityEtcdEnv   the authority's etcd.env (init.ts, and the move)
//   installPeerCrl          a new peer revocation list for this box's etcd,
//                           checked against the peer CA, written beside the
//                           old one and renamed into place, the old one kept
//                           so restorePeerCrl can put it back (F3 "Who can
//                           vote": one voter at a time, rolled back if the
//                           member refuses its peers with it)
//   migrateVoterEtcd        a data voter's etcd.env from before
//                           auto-compaction: the two settings added, etcd
//                           restarted (the review of 2026-12-24, S7)
//   migrateAuthorityEtcd    an authority set up before F3, or before
//                           auto-compaction: its etcd server
//                           certificate reissued with the shared name
//                           `hobby-etcd`, its etcd moved from etcd.conf.yml
//                           to etcd.env with ETCD_PEER_CRL_FILE, and etcd
//                           restarted (the amendment of 2026-12-15, items 1
//                           and 2)
//
// The move needs the etcd service install.sh writes since F3, which reads
// etcd.env. Until `install.sh` (or `hobby update`) has rewritten
// hobby-etcd.service, the move is refused and nothing changes: the old unit
// would not start etcd without etcd.conf.yml. Running it again is safe:
// each part is done only where it is missing.

import { X509Certificate } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { HobbyError, type Paths } from '@hobby.sh/core'
import { certPaths, readAuthorityRecord, withAuthorityIndex, type AuthorityRecord } from './authority.js'
import { caFiles, loadAuthorityCa, peerRevocationListPath, writeFileAtomic } from './ca-store.js'
import { AUTHORITY_NODE_ID, ETCD_SERVER_NAME, certificateToPem, generateLeafKeys, issueCertificate, parseCertificate, privateKeyToPem, readRevocationList, revocationListIsFrom } from './ca.js'
import { fleetLayout, renderEtcdEnv, withAutoCompaction, type FleetLayout } from './etcd-config.js'
import type { FleetSystem } from './system.js'

// Whether an installed etcd service reads etcd.env (F3) rather than
// etcd.conf.yml (F1).
export function serviceReadsEtcdEnv(definition: string | null): boolean {
  return definition !== null && definition.includes('etcd.env') && !definition.includes('--config-file')
}

export function authorityClusterToken(fleetName: string): string {
  return `hobby-${fleetName}`
}

// The authority's etcd.env. It started the cluster as its only member; once
// its data directory exists etcd ignores the initial cluster, so the same
// file stands however many voters join later.
export function writeAuthorityEtcdEnv(paths: Paths, record: Pick<AuthorityRecord, 'name'> & { meshIp: string }): void {
  const layout = fleetLayout(paths.fleetDir)
  const server = certPaths(layout, 'etcd-server')
  const peer = certPaths(layout, 'etcd-peer')
  if (!existsSync(layout.etcdPeerCrl)) {
    writeFileAtomic(layout.etcdPeerCrl, readFileSync(peerRevocationListPath(paths.fleetCaDir)), 0o644)
  }
  const env = renderEtcdEnv({
    name: AUTHORITY_NODE_ID,
    meshIp: record.meshIp,
    dataDir: layout.etcdData,
    clusterState: 'new',
    initialCluster: [{ name: AUTHORITY_NODE_ID, meshIp: record.meshIp }],
    clusterToken: authorityClusterToken(record.name),
    serverCert: server.cert,
    serverKey: server.key,
    peerCert: peer.cert,
    peerKey: peer.key,
    fleetCa: caFiles(paths.fleetCaDir, 'fleet').certificate,
    peerCa: caFiles(paths.fleetCaDir, 'peer').certificate,
    peerCrl: layout.etcdPeerCrl,
  })
  writeFileAtomic(layout.etcdEnv, env, 0o600)
}

// A new list for this box's etcd. Refused unless it parses and is signed
// by `peerCaPem`: etcd refuses every peer, valid voters included, while its
// list is PEM, empty or malformed (F0 local results, "Peer trust").
export async function installPeerCrl(layout: FleetLayout, der: Uint8Array, peerCaPem: string): Promise<void> {
  if (der.length === 0 || !(await revocationListIsFrom(der, parseCertificate(peerCaPem)))) {
    throw new HobbyError('usage', 'that peer revocation list is not a DER list signed by the fleet\'s peer CA')
  }
  // Never an older list than the one held (the review of 2026-12-24, M6):
  // a list from before a revocation is still signed by the peer CA, and
  // putting it back would let the revoked voter in again. Compared only with
  // a held list of the same CA; the same number again is a retry.
  // restorePeerCrl, the rollback of a rollout that failed, is not this path.
  if (existsSync(layout.etcdPeerCrl)) {
    const held = new Uint8Array(readFileSync(layout.etcdPeerCrl))
    if (held.length > 0 && (await revocationListIsFrom(held, parseCertificate(peerCaPem)))) {
      const have = readRevocationList(held).number
      const given = readRevocationList(der).number
      if (given < have) throw new HobbyError('conflict', `that peer revocation list is older (number ${given}) than the one this box holds (number ${have})`)
    }
  }
  if (existsSync(layout.etcdPeerCrl)) copyFileSync(layout.etcdPeerCrl, layout.etcdPeerCrlPrevious)
  writeFileAtomic(layout.etcdPeerCrl, der, 0o644)
}

// Puts back the list installPeerCrl replaced. True when there was one.
export function restorePeerCrl(layout: FleetLayout): boolean {
  if (!existsSync(layout.etcdPeerCrlPrevious)) return false
  renameSync(layout.etcdPeerCrlPrevious, layout.etcdPeerCrl)
  return true
}

export function namesSharedEtcdName(certPem: string): boolean {
  return new X509Certificate(certPem).checkHost(ETCD_SERVER_NAME) !== undefined
}

export interface EtcdMigration {
  // What changed: `etcd server certificate`, `etcd.env`, `etcd restarted`.
  changed: string[]
}

// The move to F3's etcd on an authority made before it. Nothing to do on a
// fresh authority, or one whose etcd step has not run.
export async function migrateAuthorityEtcd(paths: Paths, system: FleetSystem): Promise<EtcdMigration> {
  const layout = fleetLayout(paths.fleetDir)
  const record = readAuthorityRecord(layout)
  const changed: string[] = []
  if (record === null || record.meshIp === undefined || !(record.done ?? []).includes('etcd')) return { changed }
  const meshIp = record.meshIp
  const server = certPaths(layout, 'etcd-server')
  const needsName = existsSync(server.cert) && !namesSharedEtcdName(readFileSync(server.cert, 'utf8'))
  const needsEnv = !existsSync(layout.etcdEnv) || existsSync(layout.legacyEtcdConfig)
  // An etcd.env from F3 or F4, before auto-compaction (the review of
  // 2026-12-24, S7): the same file with the two settings added.
  const compacted = needsEnv ? null : withAutoCompaction(readFileSync(layout.etcdEnv, 'utf8'))
  if (!needsName && !needsEnv && compacted === null) return { changed }
  if (!serviceReadsEtcdEnv(await system.services.definition('etcd'))) {
    throw new HobbyError(
      'conflict',
      'the installed etcd service still reads etcd.conf.yml, and a fleet with more than one voter needs it to read etcd.env, the only way etcd takes the peer revocation list',
      'run install.sh --fleet-authority again (or `hobby update`) to rewrite hobby-etcd.service, then restart the daemon'
    )
  }
  if (needsName) {
    const fleetCa = await loadAuthorityCa(paths, 'fleet')
    const keys = await generateLeafKeys()
    const certificate = await issueCertificate(fleetCa, { profile: 'etcd-server', nodeId: AUTHORITY_NODE_ID, meshIp }, keys.publicKey)
    writeFileAtomic(server.key, await privateKeyToPem(keys.privateKey), 0o600)
    writeFileAtomic(server.cert, certificateToPem(certificate), 0o644)
    changed.push('etcd server certificate')
  }
  if (needsEnv) {
    writeAuthorityEtcdEnv(paths, { name: record.name, meshIp })
    rmSync(layout.legacyEtcdConfig, { force: true })
    changed.push('etcd.env')
  }
  if (compacted !== null) {
    writeFileAtomic(layout.etcdEnv, compacted, 0o600)
    changed.push('etcd.env (auto-compaction)')
  }
  await system.services.restart('etcd')
  changed.push('etcd restarted')
  const started = Date.now()
  let lastError: unknown = null
  for (;;) {
    try {
      await withAuthorityIndex(system, paths, meshIp, 'root', (admin) => admin.status())
      return { changed }
    } catch (err) {
      lastError = err
    }
    if (Date.now() - started >= system.timing.etcdReadyMs) {
      throw new HobbyError('runtime_unavailable', `etcd did not answer after its move to etcd.env: ${lastError instanceof Error ? lastError.message : String(lastError)}`, 'journalctl -u hobby-etcd says why')
    }
    await system.sleep(system.timing.pollMs)
  }
}

// The same move on a data voter, at its daemon's start: an etcd.env the
// authority's start request wrote before auto-compaction gets the two
// settings, and this box's etcd is restarted to read them. One voter at a
// time in practice, since each box does it when its own daemon is next
// started; the other voters hold the majority meanwhile. Nothing to do on a
// box that is no voter (it has no etcd.env) or whose file has them.
export async function migrateVoterEtcd(paths: Paths, system: FleetSystem): Promise<EtcdMigration> {
  const layout = fleetLayout(paths.fleetDir)
  const changed: string[] = []
  if (!existsSync(layout.etcdEnv)) return { changed }
  const compacted = withAutoCompaction(readFileSync(layout.etcdEnv, 'utf8'))
  if (compacted === null) return { changed }
  writeFileAtomic(layout.etcdEnv, compacted, 0o600)
  changed.push('etcd.env (auto-compaction)')
  await system.services.restart('etcd')
  changed.push('etcd restarted')
  return { changed }
}
