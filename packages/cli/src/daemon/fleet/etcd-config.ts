// etcd's settings, `$HOBBY_HOME/fleet/etcd/etcd.env`: every one as etcd's
// own environment variable (`ETCD_<FLAG>`, which etcd reads for every flag
// when it is given no --config-file). hobby-etcd.service reads the file
// with EnvironmentFile=, and the sh.hobbyist.etcd plist through
// `/bin/sh -c 'set -a; . <file>; exec etcd'` (service-files.ts). The daemon
// writes it and asks the service manager to restart etcd
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1
// "Installing" and F3, as the amendment of 2026-12-15 item 2 changed them).
//
// Not a config file, because etcd v3.6.17 takes the peer revocation list
// only as the --peer-crl-file flag (its config file has no key for it), and
// once --config-file is given etcd ignores every other flag and every
// ETCD_* variable. As a variable, ETCD_PEER_CRL_FILE is honoured, which
// scripts/fleet-f0/80-voters-in-docker.sh checks against the real binary.
// A box set up before F3 has `etcd.conf.yml`, which etcd-member.ts
// `migrateAuthorityEtcd` replaces with this file.
//
// What the spec asks of every member:
//   - client and peer ports on the mesh address only, mutual TLS on both;
//   - clients trusted from the fleet CA, peers from the peer CA only, and
//     only the common name hobby-voter on the peer port (F3);
//   - the peer revocation list, DER, reread by etcd on each new peer
//     connection (F3 "Who can vote");
//   - heartbeat 500 ms and election timeout 5000 ms (F0 footprint and F3);
//   - --max-learners 2 on every member (F3 "Going from one voter to three").

import { join } from 'node:path'

export const ETCD_CLIENT_PORT = 2379
export const ETCD_PEER_PORT = 2380
export const HEARTBEAT_INTERVAL_MS = 500
export const ELECTION_TIMEOUT_MS = 5000
export const MAX_LEARNERS = 2
// The size F0's footprint run used. The index holds pointers, never data.
export const QUOTA_BACKEND_BYTES = 256 * 1024 * 1024
// etcd's own auto-compaction (the review of 2026-12-24, S7). Without it
// every write is a revision kept for ever, the backend only grows, and at
// the quota etcd raises NOSPACE and refuses every put. By revision, not by
// time: nothing in the fleet reads an old revision or watches from one
// (every read is at the current revision, every compare is of a key's
// current mod revision), so history is worth nothing, and a count bounds
// what is kept whatever the write rate, where an hour of history is as big
// as the hour was busy. etcd runs it every 5 minutes and keeps the newest
// 1000 revisions, a few hundred kilobytes of pointers. It does not stop a
// member that writes megabytes inside five minutes; the authority clears
// that alarm itself (index-space.ts).
export const AUTO_COMPACTION_MODE = 'revision'
export const AUTO_COMPACTION_RETENTION = '1000'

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
  // The peer revocation list this member's etcd reads, DER
  // (FleetLayout.etcdPeerCrl).
  peerCrl: string
}

function url(ip: string, port: number): string {
  return ip.includes(':') ? `https://[${ip}]:${port}` : `https://${ip}:${port}`
}

export function peerUrl(ip: string): string {
  return url(ip, ETCD_PEER_PORT)
}

export function clientUrl(ip: string): string {
  return url(ip, ETCD_CLIENT_PORT)
}

// One value, single-quoted, which both systemd's EnvironmentFile= and sh
// read as the literal text between the quotes. Nothing the daemon writes
// holds a quote or a newline; one that did is refused rather than escaped.
function value(name: string, text: string): string {
  if (/['\n\r\\]/.test(text)) throw new Error(`the etcd setting ${name} holds a quote, a backslash or a newline: ${JSON.stringify(text)}`)
  return `${name}='${text}'`
}

// A name that can stand in ETCD_INITIAL_CLUSTER, whose text is
// `name=url,name=url`: the daemon's own are `authority` and node ids. A
// voter starts its own etcd and can name it anything, a comma and an equals
// sign included, which would add a member to the list the next voter is
// given (the review of 2026-12-24, M4).
export function isEtcdMemberName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)
}

export function renderEtcdEnv(opts: EtcdConfigOptions): string {
  for (const m of [{ name: opts.name, meshIp: opts.meshIp }, ...opts.initialCluster]) {
    if (!isEtcdMemberName(m.name)) throw new Error(`the etcd member name ${JSON.stringify(m.name)} (at ${m.meshIp}) is not one I put in a cluster list: letters, digits, dots, dashes and underscores only`)
  }
  const cluster = opts.initialCluster.map((m) => `${m.name}=${peerUrl(m.meshIp)}`).join(',')
  const settings: Array<[string, string]> = [
    ['ETCD_NAME', opts.name],
    ['ETCD_DATA_DIR', opts.dataDir],
    ['ETCD_LISTEN_CLIENT_URLS', clientUrl(opts.meshIp)],
    ['ETCD_ADVERTISE_CLIENT_URLS', clientUrl(opts.meshIp)],
    ['ETCD_LISTEN_PEER_URLS', peerUrl(opts.meshIp)],
    ['ETCD_INITIAL_ADVERTISE_PEER_URLS', peerUrl(opts.meshIp)],
    ['ETCD_INITIAL_CLUSTER', cluster],
    ['ETCD_INITIAL_CLUSTER_STATE', opts.clusterState],
    ['ETCD_INITIAL_CLUSTER_TOKEN', opts.clusterToken],
    ['ETCD_HEARTBEAT_INTERVAL', String(HEARTBEAT_INTERVAL_MS)],
    ['ETCD_ELECTION_TIMEOUT', String(ELECTION_TIMEOUT_MS)],
    ['ETCD_MAX_LEARNERS', String(MAX_LEARNERS)],
    ['ETCD_QUOTA_BACKEND_BYTES', String(QUOTA_BACKEND_BYTES)],
    ['ETCD_AUTO_COMPACTION_MODE', AUTO_COMPACTION_MODE],
    ['ETCD_AUTO_COMPACTION_RETENTION', AUTO_COMPACTION_RETENTION],
    ['ETCD_LOGGER', 'zap'],
    ['ETCD_LOG_LEVEL', 'info'],
    ['ETCD_LOG_OUTPUTS', 'stderr'],
    ['ETCD_CERT_FILE', opts.serverCert],
    ['ETCD_KEY_FILE', opts.serverKey],
    ['ETCD_TRUSTED_CA_FILE', opts.fleetCa],
    ['ETCD_CLIENT_CERT_AUTH', 'true'],
    ['ETCD_PEER_CERT_FILE', opts.peerCert],
    ['ETCD_PEER_KEY_FILE', opts.peerKey],
    ['ETCD_PEER_TRUSTED_CA_FILE', opts.peerCa],
    ['ETCD_PEER_CLIENT_CERT_AUTH', 'true'],
    ['ETCD_PEER_CERT_ALLOWED_CN', 'hobby-voter'],
    ['ETCD_PEER_CRL_FILE', opts.peerCrl],
  ]
  return [
    '# Written by the Hobbyist daemon. Rewritten by it, so changes made by hand',
    '# here do not last. Read by hobby-etcd.service (EnvironmentFile=) or the',
    '# sh.hobbyist.etcd plist, as etcd\'s own ETCD_* variables.',
    ...settings.map(([name, text]) => value(name, text)),
    '',
  ].join('\n')
}

// The settings back from a file renderEtcdEnv wrote: for the tests, and for
// a daemon that wants to know what its etcd was started with.
export function parseEtcdEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = /^([A-Z0-9_]+)='([^']*)'$/.exec(line.trim())
    if (m !== null) out[m[1] as string] = m[2] as string
  }
  return out
}

// An etcd.env written before auto-compaction was turned on, with the two
// settings put in after the quota, or null when it has them already. Every
// other line is kept as it is: a data voter's file names the cluster as it
// was when the voter joined, which only its first start reads.
export function withAutoCompaction(text: string): string | null {
  const have = parseEtcdEnv(text)
  if (have['ETCD_AUTO_COMPACTION_MODE'] === AUTO_COMPACTION_MODE && have['ETCD_AUTO_COMPACTION_RETENTION'] === AUTO_COMPACTION_RETENTION) return null
  const lines = text.split('\n').filter((line) => !/^ETCD_AUTO_COMPACTION_(MODE|RETENTION)=/.test(line.trim()))
  const added = [value('ETCD_AUTO_COMPACTION_MODE', AUTO_COMPACTION_MODE), value('ETCD_AUTO_COMPACTION_RETENTION', AUTO_COMPACTION_RETENTION)]
  const quota = lines.findIndex((line) => line.startsWith('ETCD_QUOTA_BACKEND_BYTES='))
  // After the quota, or before the file's last (empty) line.
  const at = quota >= 0 ? quota + 1 : lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
  lines.splice(at, 0, ...added)
  return lines.join('\n')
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
  // etcd's settings, as ETCD_* variables (renderEtcdEnv).
  etcdEnv: string
  // What F1 wrote before F3: etcd.conf.yml, read with --config-file.
  // Replaced by etcdEnv (etcd-member.ts migrateAuthorityEtcd).
  legacyEtcdConfig: string
  etcdData: string
  // The peer revocation list this member's etcd reads, DER, and the one it
  // replaced, kept until the next is checked (F3 "Who can vote").
  etcdPeerCrl: string
  etcdPeerCrlPrevious: string
  // The peer CA's certificate, on a data voter: the authority sends it with
  // the voter's certificates. The authority's etcd reads its own CA's.
  etcdPeerCa: string
  // The authority's voter changes (voters.ts), mode 0600.
  voters: string
  // The authority's removals, each step by step (F6, removal.ts), mode 0600.
  removals: string
  // A data node's leave, step by step (F6, leave.ts), mode 0600. While it
  // is there this node registers nothing in the index.
  leave: string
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
    etcdEnv: join(etcdDir, 'etcd.env'),
    legacyEtcdConfig: join(etcdDir, 'etcd.conf.yml'),
    etcdData: join(etcdDir, 'data'),
    etcdPeerCrl: join(etcdDir, 'peer.crl'),
    etcdPeerCrlPrevious: join(etcdDir, 'peer.crl.previous'),
    etcdPeerCa: join(etcdDir, 'peer-ca.crt'),
    voters: join(fleetDir, 'authority', 'voters.json'),
    removals: join(fleetDir, 'authority', 'removals.json'),
    leave: join(fleetDir, 'leave.json'),
  }
}
