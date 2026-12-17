// etcd's config file, `$HOBBY_HOME/fleet/etcd/etcd.conf.yml`, which the
// hobby-etcd unit and the sh.hobbyist.etcd plist both start etcd with
// (`--config-file`, service-files.ts). The daemon writes it and asks the
// service manager to restart etcd (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F1 "Installing" and F3).
//
// Keys are etcd v3.6's own (`configYAML` in server/embed/config.go). What the
// spec asks of every member:
//   - client and peer ports on the mesh address only, mutual TLS on both;
//   - clients trusted from the fleet CA, peers from the peer CA only, and
//     only the common name hobby-voter on the peer port (F3);
//   - heartbeat 500 ms and election timeout 5000 ms (F0 footprint and F3);
//   - --max-learners 2 on every member (F3 "Going from one voter to three").
//
// Not here, and cannot be: the peer revocation list. etcd v3.6.17 takes it
// only as the --peer-crl-file flag. Its config file has no key for it
// (`securityConfig` copies cert, key, CA, client-cert-auth and allowed-cn,
// not the CRL), and once --config-file is given etcd ignores every other
// flag. A single voter has no peers to refuse, so the authority alone is not
// affected; adding the second voter (F3) is, and the spec has to choose
// before then. See docs/fleet/CLAUDE.md.

import { join } from 'node:path'

export const ETCD_CLIENT_PORT = 2379
export const ETCD_PEER_PORT = 2380
export const HEARTBEAT_INTERVAL_MS = 500
export const ELECTION_TIMEOUT_MS = 5000
export const MAX_LEARNERS = 2
// The size F0's footprint run used. The index holds pointers, never data.
export const QUOTA_BACKEND_BYTES = 256 * 1024 * 1024

export interface EtcdMember {
  name: string
  meshIp: string
}

export interface EtcdConfigOptions {
  // This member's name: the node id (`authority` on the authority).
  name: string
  meshIp: string
  dataDir: string
  // `new` for the authority's first start; `existing` for a learner (F3).
  clusterState: 'new' | 'existing'
  // Every member, this one included, for `initial-cluster`.
  initialCluster: readonly EtcdMember[]
  clusterToken: string
  serverCert: string
  serverKey: string
  peerCert: string
  peerKey: string
  fleetCa: string
  peerCa: string
}

function quoted(value: string): string {
  return JSON.stringify(value)
}

function url(ip: string, port: number): string {
  return ip.includes(':') ? `https://[${ip}]:${port}` : `https://${ip}:${port}`
}

export function renderEtcdConfig(opts: EtcdConfigOptions): string {
  const cluster = opts.initialCluster.map((m) => `${m.name}=${url(m.meshIp, ETCD_PEER_PORT)}`).join(',')
  return [
    '# Written by the Hobbyist daemon. Rewritten by it, so changes made by hand',
    '# here do not last. Read by etcd through --config-file.',
    `name: ${quoted(opts.name)}`,
    `data-dir: ${quoted(opts.dataDir)}`,
    `listen-client-urls: ${quoted(url(opts.meshIp, ETCD_CLIENT_PORT))}`,
    `advertise-client-urls: ${quoted(url(opts.meshIp, ETCD_CLIENT_PORT))}`,
    `listen-peer-urls: ${quoted(url(opts.meshIp, ETCD_PEER_PORT))}`,
    `initial-advertise-peer-urls: ${quoted(url(opts.meshIp, ETCD_PEER_PORT))}`,
    `initial-cluster: ${quoted(cluster)}`,
    `initial-cluster-state: ${quoted(opts.clusterState)}`,
    `initial-cluster-token: ${quoted(opts.clusterToken)}`,
    `heartbeat-interval: ${HEARTBEAT_INTERVAL_MS}`,
    `election-timeout: ${ELECTION_TIMEOUT_MS}`,
    `max-learners: ${MAX_LEARNERS}`,
    `quota-backend-bytes: ${QUOTA_BACKEND_BYTES}`,
    'logger: zap',
    'log-level: info',
    'log-outputs: [stderr]',
    'client-transport-security:',
    `  cert-file: ${quoted(opts.serverCert)}`,
    `  key-file: ${quoted(opts.serverKey)}`,
    `  trusted-ca-file: ${quoted(opts.fleetCa)}`,
    '  client-cert-auth: true',
    'peer-transport-security:',
    `  cert-file: ${quoted(opts.peerCert)}`,
    `  key-file: ${quoted(opts.peerKey)}`,
    `  trusted-ca-file: ${quoted(opts.peerCa)}`,
    '  client-cert-auth: true',
    '  allowed-cn: ["hobby-voter"]',
    '',
  ].join('\n')
}

// Where this node's fleet files live under $HOBBY_HOME/fleet/.
export interface FleetLayout {
  authorityRecord: string
  // The authority's invites (F2, invites.ts), mode 0600.
  invites: string
  // A data node's join, step by step (F2, join.ts), mode 0600.
  join: string
  // The fleet CA certificate a data node pinned at join. The authority
  // reads its own from fleet/authority/ca/.
  nodeFleetCa: string
  // The newest fleet document this node holds (F4, document.ts).
  document: string
  certsDir: string
  etcdDir: string
  etcdConfig: string
  etcdData: string
}

export function fleetLayout(fleetDir: string): FleetLayout {
  const etcdDir = join(fleetDir, 'etcd')
  return {
    authorityRecord: join(fleetDir, 'authority', 'fleet.json'),
    invites: join(fleetDir, 'authority', 'invites.json'),
    join: join(fleetDir, 'join.json'),
    nodeFleetCa: join(fleetDir, 'fleet-ca.crt'),
    document: join(fleetDir, 'document.json'),
    certsDir: join(fleetDir, 'certs'),
    etcdDir,
    etcdConfig: join(etcdDir, 'etcd.conf.yml'),
    etcdData: join(etcdDir, 'data'),
  }
}
