// `hobby fleet status` (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// Surface: `GET /v1/fleet`), as far as F3 gives it something to say: the
// members and their roles from the fleet document, etcd's own member list
// (voters and learners), each voter's health as this box sees it, why each
// non-voter is not a voter, the two-voter windows measured, and this box's
// certificates against the 60- and 14-day marks of F1 "Renewal".
//
// On the authority it reads etcd as root; on a data node as itself, through
// every voter the document lists, with the shared server name. Not here
// yet: projects (F4), `ownerGone` and names recreated (F4, F6), and "removed
// from fleet" (F6). The MCP tool the Surface table names is not built.

import { existsSync, readFileSync } from 'node:fs'
import type { Paths } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import { authorityIndexConnection, certPaths, readAuthorityRecord, isFinished } from './authority.js'
import { caFiles, readPeerRevocationList } from './ca-store.js'
import { ETCD_SERVER_NAME, parseCertificate } from './ca.js'
import { readLocalFleetDocument, type FleetDocument } from './document.js'
import { ETCD_CLIENT_PORT, fleetLayout } from './etcd-config.js'
import type { IndexConnection, IndexMember } from './index-client.js'
import { isJoined, readJoinRecord } from './join.js'
import { defaultFleetSystem, type FleetSystem } from './system.js'
import { readVoterState } from './voters.js'

const DAY_MS = 24 * 60 * 60 * 1000

export interface MemberStatus {
  id: string
  label: string
  meshAddress: string
  role: string
  // What etcd says the member is: a voter, a learner, or no member.
  etcd: 'voter' | 'learner' | 'none' | 'unknown'
  // A status request to its etcd, for a voter.
  health: { ok: boolean; ms: number; error: string | null } | null
  // Why a non-voter is not a voter, from the authority's last pass.
  why: string | null
}

export interface CertificateStatus {
  file: string
  notAfter: string
  // `warning` from 60 days before expiry, `error` from 14 (F1 "Renewal").
  level: 'ok' | 'warning' | 'error'
}

export interface FleetStatus {
  member: boolean
  role: 'authority' | 'voter' | 'nonvoter' | null
  fleet: { id: string; name: string; host: string } | null
  node: { id: string; label: string; meshIp: string } | null
  epoch: number | null
  members: MemberStatus[]
  etcd: { reachable: boolean; error: string | null; clusterId: string | null; voters: number; learners: number }
  // The authority only.
  voters: {
    held: string[]
    change: string | null
    crlBehind: string[]
    windows: Array<{ nodes: string[]; ms: number; at: string }>
    peerRevocationList: { number: number; revoked: number }
  } | null
  certificates: CertificateStatus[]
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function endpoint(ip: string): string {
  return ip.includes(':') ? `https://[${ip}]:${ETCD_CLIENT_PORT}` : `https://${ip}:${ETCD_CLIENT_PORT}`
}

function certificatesOf(paths: Paths, files: readonly string[], now: Date): CertificateStatus[] {
  const layout = fleetLayout(paths.fleetDir)
  const out: CertificateStatus[] = []
  for (const file of files) {
    const path = certPaths(layout, file).cert
    if (!existsSync(path)) continue
    const notAfter = parseCertificate(readFileSync(path, 'utf8')).notAfter
    const left = notAfter.getTime() - now.getTime()
    out.push({ file, notAfter: notAfter.toISOString(), level: left <= 14 * DAY_MS ? 'error' : left <= 60 * DAY_MS ? 'warning' : 'ok' })
  }
  return out
}

async function health(system: FleetSystem, conn: IndexConnection): Promise<{ ok: boolean; ms: number; error: string | null }> {
  const started = Date.now()
  const admin = system.openIndex(conn)
  try {
    await admin.status()
    return { ok: true, ms: Date.now() - started, error: null }
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: reason(err) }
  } finally {
    admin.close()
  }
}

function membersFrom(document: FleetDocument, etcdMembers: IndexMember[] | null, why: Record<string, string>): MemberStatus[] {
  return document.members.map((m) => {
    const em = etcdMembers?.find((e) => e.peerUrls.some((u) => u.includes(m.meshAddress.includes(':') ? `[${m.meshAddress}]` : `${m.meshAddress}:`)))
    return {
      id: m.id,
      label: m.label,
      meshAddress: m.meshAddress,
      role: m.role,
      etcd: etcdMembers === null ? 'unknown' : em === undefined ? 'none' : em.isLearner ? 'learner' : 'voter',
      health: null,
      why: m.role === 'nonvoter' ? (why[m.id] ?? null) : null,
    }
  })
}

export async function fleetStatus(ctx: DaemonContext, now: Date = new Date()): Promise<FleetStatus> {
  const paths = ctx.paths
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  const layout = fleetLayout(paths.fleetDir)
  const empty: FleetStatus = {
    member: false,
    role: null,
    fleet: null,
    node: null,
    epoch: null,
    members: [],
    etcd: { reachable: false, error: null, clusterId: null, voters: 0, learners: 0 },
    voters: null,
    certificates: [],
  }
  const authority = readAuthorityRecord(layout)
  if (authority !== null) {
    if (!isFinished(authority) || authority.meshIp === undefined || authority.fleetId === undefined) {
      return { ...empty, role: 'authority', fleet: { id: authority.fleetId ?? '', name: authority.name, host: authority.host } }
    }
    const meshIp = authority.meshIp
    const fleetCa = readFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, 'utf8')
    const doc = await readLocalFleetDocument(layout.document, { fleetCa, fleetId: authority.fleetId })
    const state = readVoterState(paths)
    let etcdMembers: IndexMember[] | null = null
    let error: string | null = null
    let clusterId: string | null = null
    const admin = system.openIndex(authorityIndexConnection(paths, meshIp, 'root'))
    try {
      etcdMembers = await admin.memberList()
      clusterId = (await admin.status()).clusterId
    } catch (err) {
      error = reason(err)
    } finally {
      admin.close()
    }
    const members = doc === null ? [] : membersFrom(doc.document, etcdMembers, state.lastPass?.reasons ?? {})
    await Promise.all(
      members
        .filter((m) => m.etcd === 'voter' || m.etcd === 'learner' || m.role === 'voter' || m.role === 'authority')
        .map(async (m) => {
          m.health = await health(system, authorityIndexConnection(paths, meshIp, 'root', m.meshAddress))
        })
    )
    const list = readPeerRevocationList(paths)
    return {
      member: true,
      role: 'authority',
      fleet: { id: authority.fleetId, name: authority.name, host: authority.host },
      node: { id: 'authority', label: 'authority', meshIp },
      epoch: doc?.document.epoch ?? null,
      members,
      etcd: {
        reachable: etcdMembers !== null,
        error,
        clusterId,
        voters: etcdMembers?.filter((m) => !m.isLearner).length ?? 0,
        learners: etcdMembers?.filter((m) => m.isLearner).length ?? 0,
      },
      voters: {
        held: state.held,
        change: state.change === undefined ? null : `${state.change.stage}: ${state.change.nodes.join(', ')} since ${state.change.startedAt}`,
        crlBehind: state.crlBehind,
        windows: state.windows.slice(-10),
        peerRevocationList: { number: list.number, revoked: list.entries.length },
      },
      certificates: certificatesOf(paths, ['node-client', 'listener', 'etcd-server', 'etcd-peer', 'root'], now),
    }
  }

  const record = readJoinRecord(layout)
  if (!isJoined(record) || record?.nodeId === undefined || record.meshIp === undefined || record.fleetId === undefined) return empty
  const fleetCa = readFileSync(layout.nodeFleetCa, 'utf8')
  const doc = await readLocalFleetDocument(layout.document, { fleetCa, fleetId: record.fleetId })
  const client = certPaths(layout, 'node-client')
  const conn = (ips: string[]): IndexConnection => ({
    endpoints: ips.map(endpoint),
    serverName: ETCD_SERVER_NAME,
    caPem: fleetCa,
    certPem: readFileSync(client.cert, 'utf8'),
    keyPem: readFileSync(client.key, 'utf8'),
  })
  const voterIps = doc?.document.members.filter((m) => m.role === 'authority' || m.role === 'voter').map((m) => m.meshAddress) ?? []
  let etcdMembers: IndexMember[] | null = null
  let error: string | null = null
  let clusterId: string | null = null
  if (voterIps.length > 0) {
    const admin = system.openIndex(conn(voterIps))
    try {
      etcdMembers = await admin.memberList()
      clusterId = (await admin.status()).clusterId
    } catch (err) {
      error = reason(err)
    } finally {
      admin.close()
    }
  }
  const members = doc === null ? [] : membersFrom(doc.document, etcdMembers, {})
  await Promise.all(
    members
      .filter((m) => m.role === 'voter' || m.role === 'authority')
      .map(async (m) => {
        m.health = await health(system, conn([m.meshAddress]))
      })
  )
  const self = doc?.document.members.find((m) => m.id === record.nodeId)
  return {
    member: true,
    role: self?.role === 'voter' ? 'voter' : 'nonvoter',
    fleet: { id: record.fleetId, name: doc?.document.name ?? record.fleet.name, host: record.fleet.host },
    node: { id: record.nodeId, label: record.label, meshIp: record.meshIp },
    epoch: doc?.document.epoch ?? null,
    members,
    etcd: {
      reachable: etcdMembers !== null,
      error,
      clusterId,
      voters: etcdMembers?.filter((m) => !m.isLearner).length ?? 0,
      learners: etcdMembers?.filter((m) => m.isLearner).length ?? 0,
    },
    voters: null,
    certificates: certificatesOf(paths, ['node-client', 'listener', 'etcd-server', 'etcd-peer'], now),
  }
}
