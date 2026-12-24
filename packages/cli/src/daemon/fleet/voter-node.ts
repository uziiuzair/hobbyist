// A data node's half of becoming, and stopping being, a voter
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F3 "Going
// from one voter to three", "When a voter leaves or is removed" and "Who can
// vote"). Each is a route on the node's own fleet listener that only the
// authority may call (listener.ts nodeRoutes); the authority drives every
// change (voters.ts) and the node does what it is told, after checking it.
//
//   prepare    new P-256 keys for an etcd server and an etcd peer
//              certificate, kept as *.pending.key, and a signing request for
//              each (step 1)
//   start      the signed certificates, the peer CA, the current peer
//              revocation list and the member list: each checked (the
//              server certificate chains to the pinned fleet CA and names
//              this node, its mesh IP and `hobby-etcd`; the peer certificate
//              chains to the peer CA, is `hobby-voter` and names the mesh
//              IP; both are for the pending keys; the list is DER and signed
//              by the peer CA), then etcd.env with `existing`, an empty data
//              directory, and etcd restarted through the service manager
//              (step 2)
//   stop       demotion and roll-back: etcd stopped, its data directory,
//              etcd.env, the server and peer keys and certificates deleted
//   peer-crl   a new peer revocation list, checked and swapped in
//              atomically; `rollback` puts the previous one back
//   paths      which of the given mesh IPs this node reaches directly,
//              after a ping each to warm the path (F3 "Voter count")
//   document   a newer fleet document, open to anyone since it is checked
//              against the pinned fleet CA (document.ts keepFleetDocument)
//
// Not built here: a voter's daemon fetching the current list from the
// authority before etcd starts at boot (F3 "Who can vote", a voter that was
// down), and stopping its own member when a newer document no longer lists
// it as a voter (F7).

import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { isIP } from 'node:net'
import { HobbyError, type Paths } from '@hobby.sh/core'
import type { RouteResult } from '../route-table.js'
import { certPaths } from './authority.js'
import { writeFileAtomic } from './ca-store.js'
import { ETCD_SERVER_NAME, PEER_COMMON_NAME, createSigningRequest, generateLeafKeys, parseCertificate, privateKeyToPem } from './ca.js'
import { keepFleetDocument } from './document.js'
import { installPeerCrl, restorePeerCrl } from './etcd-member.js'
import { fleetLayout, renderEtcdEnv, type EtcdMember, type FleetLayout } from './etcd-config.js'
import { isJoined, readJoinRecord, type JoinRecord } from './join.js'
import type { FleetSystem } from './system.js'

export interface NodeIdentity {
  layout: FleetLayout
  record: JoinRecord & { nodeId: string; meshIp: string; fleetId: string }
  fleetCaPem: string
}

export function requireJoinedNode(paths: Paths): NodeIdentity {
  const layout = fleetLayout(paths.fleetDir)
  const record = readJoinRecord(layout)
  if (!isJoined(record) || record?.nodeId === undefined || record.meshIp === undefined || record.fleetId === undefined) {
    throw new HobbyError('conflict', 'this box is not a joined member of a fleet')
  }
  return { layout, record: record as NodeIdentity['record'], fleetCaPem: readFileSync(layout.nodeFleetCa, 'utf8') }
}

function pending(layout: FleetLayout, file: 'etcd-server' | 'etcd-peer'): string {
  return certPaths(layout, `${file}.pending`).key
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keySha256(publicKey: x509.PublicKey): string {
  return createHash('sha256').update(new Uint8Array(publicKey.rawData)).digest('hex')
}

function pemKeySha256(keyPem: string): string {
  const spki = createPublicKey(createPrivateKey(keyPem)).export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(new Uint8Array(spki)).digest('hex')
}

// Step 1, on the node: keys it keeps, requests it sends.
export async function prepareVoter(paths: Paths): Promise<RouteResult> {
  const node = requireJoinedNode(paths)
  const requests: Record<string, string> = {}
  for (const file of ['etcd-server', 'etcd-peer'] as const) {
    const keys = await generateLeafKeys()
    writeFileAtomic(pending(node.layout, file), await privateKeyToPem(keys.privateKey), 0o600)
    // The subject is ignored by the authority (ca.ts signRequest).
    requests[file === 'etcd-server' ? 'server' : 'peer'] = await createSigningRequest(keys, `hobby-voter-${file}`)
  }
  return { status: 200, body: { node: node.record.nodeId, requests } }
}

export interface VoterStart {
  certificates: { server: string; peer: string }
  peerCa: string
  // The peer revocation list, DER, base64.
  peerCrl: string
  cluster: EtcdMember[]
  clusterToken: string
}

export function parseVoterStart(body: unknown): VoterStart {
  const bad = (what: string): never => {
    throw new HobbyError('usage', `the voter start request is malformed: ${what}`)
  }
  if (!isRecord(body)) bad('not an object')
  const b = body as Record<string, unknown>
  const certs = b['certificates']
  if (!isRecord(certs) || typeof certs['server'] !== 'string' || typeof certs['peer'] !== 'string') bad('certificates.server and certificates.peer are missing')
  if (typeof b['peerCa'] !== 'string' || typeof b['peerCrl'] !== 'string' || typeof b['clusterToken'] !== 'string') bad('peerCa, peerCrl or clusterToken is missing')
  const cluster = b['cluster']
  if (!Array.isArray(cluster) || !cluster.every((m) => isRecord(m) && typeof m['name'] === 'string' && typeof m['meshIp'] === 'string')) bad('cluster is not a list of { name, meshIp }')
  return {
    certificates: { server: (certs as Record<string, string>)['server'] as string, peer: (certs as Record<string, string>)['peer'] as string },
    peerCa: b['peerCa'] as string,
    peerCrl: b['peerCrl'] as string,
    cluster: (cluster as Array<Record<string, string>>).map((m) => ({ name: m['name'] as string, meshIp: m['meshIp'] as string })),
    clusterToken: b['clusterToken'] as string,
  }
}

function sanHas(certificate: x509.X509Certificate, type: 'ip' | 'dns', value: string): boolean {
  const san = certificate.getExtension(x509.SubjectAlternativeNameExtension)
  return san !== null && san.names.items.some((n) => n.type === type && n.value === value)
}

// Step 2, on the node.
export async function startVoter(paths: Paths, system: FleetSystem, body: unknown): Promise<RouteResult> {
  const node = requireJoinedNode(paths)
  const start = parseVoterStart(body)
  const { layout, record } = node
  const wrong = (message: string): never => {
    throw new HobbyError('conflict', `the voter material is not one this node can accept: ${message}`)
  }
  for (const file of ['etcd-server', 'etcd-peer'] as const) {
    if (!existsSync(pending(layout, file))) wrong(`there is no pending ${file} key: the authority must ask for signing requests first`)
  }
  const fleetCa = parseCertificate(node.fleetCaPem)
  let peerCa: x509.X509Certificate
  let server: x509.X509Certificate
  let peer: x509.X509Certificate
  try {
    peerCa = parseCertificate(start.peerCa)
    server = parseCertificate(start.certificates.server)
    peer = parseCertificate(start.certificates.peer)
  } catch {
    return wrong('a certificate cannot be read')
  }
  if (!(await server.verify({ publicKey: fleetCa.publicKey }))) wrong('the etcd server certificate is not signed by the fleet CA, or not in date')
  if (server.subjectName.getField('CN')[0] !== record.nodeId) wrong(`the etcd server certificate does not name ${record.nodeId}`)
  if (!sanHas(server, 'ip', record.meshIp) || !sanHas(server, 'dns', ETCD_SERVER_NAME)) wrong(`the etcd server certificate does not name ${record.meshIp} and ${ETCD_SERVER_NAME}`)
  if (!(await peer.verify({ publicKey: peerCa.publicKey }))) wrong('the etcd peer certificate is not signed by the peer CA, or not in date')
  if (peer.subjectName.getField('CN')[0] !== PEER_COMMON_NAME || !sanHas(peer, 'ip', record.meshIp)) wrong(`the etcd peer certificate is not ${PEER_COMMON_NAME} at ${record.meshIp}`)
  if (keySha256(server.publicKey) !== (pemKeySha256(readFileSync(pending(layout, 'etcd-server'), 'utf8')))) wrong('the etcd server certificate is not for this node\'s pending key')
  if (keySha256(peer.publicKey) !== (pemKeySha256(readFileSync(pending(layout, 'etcd-peer'), 'utf8')))) wrong('the etcd peer certificate is not for this node\'s pending key')
  if (!start.cluster.some((m) => m.name === record.nodeId && m.meshIp === record.meshIp)) wrong(`the member list does not name ${record.nodeId} at ${record.meshIp}`)
  const crl = new Uint8Array(Buffer.from(start.peerCrl, 'base64'))

  // Checked: put it in place. etcd is stopped first, so it never reads half
  // of the new files, and starts from an empty data directory as a learner.
  await system.services.stop('etcd').catch(() => {})
  writeFileAtomic(layout.etcdPeerCa, start.peerCa, 0o644)
  await installPeerCrl(layout, crl, start.peerCa)
  for (const file of ['etcd-server', 'etcd-peer'] as const) {
    const files = certPaths(layout, file)
    renameSync(pending(layout, file), files.key)
    writeFileAtomic(files.cert, file === 'etcd-server' ? start.certificates.server : start.certificates.peer, 0o644)
  }
  rmSync(layout.etcdData, { recursive: true, force: true })
  mkdirSync(layout.etcdData, { recursive: true, mode: 0o700 })
  const server2 = certPaths(layout, 'etcd-server')
  const peer2 = certPaths(layout, 'etcd-peer')
  writeFileAtomic(
    layout.etcdEnv,
    renderEtcdEnv({
      name: record.nodeId,
      meshIp: record.meshIp,
      dataDir: layout.etcdData,
      clusterState: 'existing',
      initialCluster: start.cluster,
      clusterToken: start.clusterToken,
      serverCert: server2.cert,
      serverKey: server2.key,
      peerCert: peer2.cert,
      peerKey: peer2.key,
      fleetCa: layout.nodeFleetCa,
      peerCa: layout.etcdPeerCa,
      peerCrl: layout.etcdPeerCrl,
    }),
    0o600
  )
  await system.services.restart('etcd')
  return { status: 200, body: { node: record.nodeId, started: true } }
}

// Demotion, and a promotion rolled back: this box is no voter any more.
// Safe to run on a box that never was one.
export async function stopVoter(paths: Paths, system: FleetSystem): Promise<RouteResult> {
  const node = requireJoinedNode(paths)
  const { layout } = node
  await system.services.stop('etcd').catch(() => {})
  rmSync(layout.etcdData, { recursive: true, force: true })
  for (const path of [layout.etcdEnv, layout.etcdPeerCrl, layout.etcdPeerCrlPrevious, layout.etcdPeerCa]) rmSync(path, { force: true })
  for (const file of ['etcd-server', 'etcd-peer', 'etcd-server.pending', 'etcd-peer.pending']) {
    const files = certPaths(layout, file)
    rmSync(files.key, { force: true })
    rmSync(files.cert, { force: true })
  }
  return { status: 200, body: { node: node.record.nodeId, stopped: true } }
}

export async function setNodePeerCrl(paths: Paths, body: unknown): Promise<RouteResult> {
  const node = requireJoinedNode(paths)
  if (!isRecord(body) || typeof body['crl'] !== 'string') throw new HobbyError('usage', 'the request is malformed: { "crl": base64 DER } expected')
  if (!existsSync(node.layout.etcdPeerCa)) throw new HobbyError('conflict', 'this node is not a voter: it holds no peer CA')
  await installPeerCrl(node.layout, new Uint8Array(Buffer.from(body['crl'], 'base64')), readFileSync(node.layout.etcdPeerCa, 'utf8'))
  return { status: 200, body: { node: node.record.nodeId, installed: true } }
}

export function rollbackNodePeerCrl(paths: Paths): RouteResult {
  const node = requireJoinedNode(paths)
  return { status: 200, body: { node: node.record.nodeId, restored: restorePeerCrl(node.layout) } }
}

// Which of `peers` this box reaches directly. A peer's path is direct when
// `tailscale status --json` gives it a non-empty CurAddr (`ip:port`);
// `Relay` names the home relay region either way and is not read (F0 local
// results, "Headscale").
export function directPeers(statusJson: string, peers: readonly string[]): { direct: string[]; relayed: string[] } {
  let status: { Peer?: Record<string, { TailscaleIPs?: string[]; CurAddr?: string }> }
  try {
    status = JSON.parse(statusJson) as typeof status
  } catch {
    return { direct: [], relayed: [...peers] }
  }
  const direct: string[] = []
  const relayed: string[] = []
  for (const ip of peers) {
    const peer = Object.values(status.Peer ?? {}).find((p) => (p.TailscaleIPs ?? []).includes(ip))
    if (peer !== undefined && typeof peer.CurAddr === 'string' && /:\d+$/.test(peer.CurAddr)) direct.push(ip)
    else relayed.push(ip)
  }
  return { direct, relayed }
}

export async function meshPaths(system: FleetSystem, peers: readonly string[]): Promise<{ direct: string[]; relayed: string[] }> {
  await Promise.all(peers.map((ip) => system.tailscale.ping(ip)))
  return directPeers(await system.tailscale.status(), peers)
}

const MAX_PING_PEERS = 64

export async function nodeMeshPaths(paths: Paths, system: FleetSystem, body: unknown): Promise<RouteResult> {
  requireJoinedNode(paths)
  const peers = isRecord(body) && Array.isArray(body['peers']) ? body['peers'].filter((p): p is string => typeof p === 'string') : null
  if (peers === null) throw new HobbyError('usage', 'the request is malformed: { "peers": [mesh IP] } expected')
  // Each one becomes an argument of `tailscale ping` (the review of
  // 2026-12-24, M5): an address and nothing else, and no more than a fleet
  // could have.
  const strange = peers.find((p) => isIP(p) === 0)
  if (strange !== undefined || peers.length > MAX_PING_PEERS) {
    throw new HobbyError('usage', strange !== undefined ? `${JSON.stringify(strange.slice(0, 64))} is not a mesh IP` : `at most ${MAX_PING_PEERS} peers at once, each a mesh IP`)
  }
  return { status: 200, body: await meshPaths(system, peers) }
}

// A document pushed by the authority. Anyone may send one: only a newer
// document signed by the pinned fleet CA for this fleet is kept.
export async function acceptPushedDocument(paths: Paths, body: unknown): Promise<RouteResult> {
  const node = requireJoinedNode(paths)
  if (!isRecord(body) || typeof body['document'] !== 'string') throw new HobbyError('usage', 'the request is malformed: { "document": JWT } expected')
  const verdict = await keepFleetDocument(node.layout.document, body['document'], { fleetCa: node.fleetCaPem, fleetId: node.record.fleetId })
  if (verdict.accepted) return { status: 200, body: { accepted: true, epoch: verdict.verified.document.epoch } }
  if (verdict.reason === 'not-newer') return { status: 200, body: { accepted: false, reason: verdict.reason } }
  return { status: 409, body: { error: { code: 'conflict', message: `that fleet document is refused: ${verdict.message}` } } }
}
