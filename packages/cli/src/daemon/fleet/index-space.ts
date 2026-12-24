// The authority's care of etcd's disk space (the review of 2026-12-24, S7;
// docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, the amendment
// of that date).
//
// etcd keeps every revision of every key until it is compacted, keeps the
// freed pages in its file until it is defragmented, and at
// QUOTA_BACKEND_BYTES raises the NOSPACE alarm, after which the whole
// cluster refuses puts and lease grants until someone disarms it. Each
// member's own auto-compaction (etcd-config.ts) keeps ordinary history
// small. What it cannot stop is a member that writes megabytes inside its
// five minutes, or free pages piling up, so once a minute the authority
// (listener.ts, the sweep) looks, and when the alarm is up or a member's
// file is past half the quota it does what an operator would with etcdctl,
// through etcd's own API (index-client.ts):
//
//   1. compact to the current revision, waiting for the backend
//   2. defragment each member, one at a time, the leader last, and check
//      the member answers before the next
//   3. disarm NOSPACE, only if every member is then under 80% of the quota
//
// Only when it is safe: no voter change under way, no learner, and every
// member answering. A defragmentation blocks its member for as long as it
// takes to rewrite the file, milliseconds at the index's size, so one at a
// time never costs the majority. With the authority as the only voter that
// one member is blocked for that moment, which a NOSPACE alarm had done
// already.
//
// What this does not do: stop the member that filled it. Removal is F6. A
// node that keeps writing fills the index again, and the authority clears
// it again a minute later, so the denial lasts while the node is a member
// and not after. A CORRUPT alarm is reported and never disarmed.

import type { DaemonContext } from '../context.js'
import { authorityIndexConnection, isFinished, readAuthorityRecord } from './authority.js'
import { QUOTA_BACKEND_BYTES, fleetLayout } from './etcd-config.js'
import type { IndexAlarm, IndexMember } from './index-client.js'
import { defaultFleetSystem } from './system.js'
import { readVoterState, withVoterLock } from './voters.js'

// A member's file at half the quota is worth a compaction and a
// defragmentation before etcd has to refuse anything.
export const TEND_AT_BYTES = QUOTA_BACKEND_BYTES / 2
// Disarmed only with this much room: an alarm disarmed on a file that is
// still full is raised again by the next write.
export const DISARM_BELOW_BYTES = QUOTA_BACKEND_BYTES * 0.8

export interface IndexSpaceResult {
  // The alarms found, as `NOSPACE on <member>`.
  alarms: string[]
  // The largest backend file among the members, in bytes. Null when no
  // member said.
  largest: number | null
  compacted: boolean
  // The members defragmented, by mesh IP.
  defragmented: string[]
  disarmed: string[]
  // Why nothing, or not everything, was done.
  held: string | null
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function ipOf(member: IndexMember): string | null {
  return /^https:\/\/\[?([^\]]+?)\]?:\d+$/.exec(member.peerUrls[0] ?? '')?.[1] ?? null
}

export function alarmText(alarm: IndexAlarm, members: readonly IndexMember[]): string {
  const member = members.find((m) => m.id === alarm.memberId)
  return `${alarm.alarm} on ${member === undefined ? `member ${alarm.memberId}` : member.name !== '' ? member.name : (ipOf(member) ?? member.id)}`
}

export async function tendIndexSpace(ctx: DaemonContext): Promise<IndexSpaceResult> {
  const result: IndexSpaceResult = { alarms: [], largest: null, compacted: false, defragmented: [], disarmed: [], held: null }
  const record = readAuthorityRecord(fleetLayout(ctx.paths.fleetDir))
  if (record === null || !isFinished(record) || record.meshIp === undefined) return result
  const meshIp = record.meshIp
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  const root = <T>(use: (admin: ReturnType<typeof system.openIndex>) => Promise<T>, only?: string): Promise<T> => {
    const admin = system.openIndex(authorityIndexConnection(ctx.paths, meshIp, 'root', only))
    return use(admin).finally(() => admin.close())
  }
  // Under the voters' lock: a promotion never starts while a member is
  // being defragmented, nor this while one is under way.
  return withVoterLock(async () => {
    const { alarms, members } = await root(async (admin) => ({ alarms: await admin.alarms(), members: await admin.memberList() }))
    result.alarms = alarms.map((a) => alarmText(a, members))
    const sizes = new Map<string, { size: number; leader: boolean } | null>()
    for (const member of members) {
      const ip = ipOf(member)
      if (ip === null) continue
      sizes.set(ip, await root((admin) => admin.status(), ip).then((s) => ({ size: s.dbSize, leader: s.leader === s.memberId }), () => null))
    }
    const known = [...sizes.values()].flatMap((s) => (s === null ? [] : [s.size]))
    result.largest = known.length === 0 ? null : Math.max(...known)
    const nospace = alarms.filter((a) => a.alarm === 'NOSPACE')
    if (nospace.length === 0 && (result.largest === null || result.largest < TEND_AT_BYTES)) return result

    if (readVoterState(ctx.paths).change !== undefined) {
      result.held = 'a voter change is under way'
      return result
    }
    if (members.some((m) => m.isLearner)) {
      result.held = 'etcd has a learner that is still joining'
      return result
    }
    const silent = [...sizes].filter(([, s]) => s === null).map(([ip]) => ip)
    if (silent.length > 0 || sizes.size !== members.length) {
      result.held = `not every member answers (${silent.join(', ') || 'a member has no address'}), and I defragment only a whole cluster`
      return result
    }

    await root((admin) => admin.compactNow())
    result.compacted = true
    const order = [...sizes].sort(([, a], [, b]) => Number(a?.leader === true) - Number(b?.leader === true)).map(([ip]) => ip)
    for (const ip of order) {
      try {
        await root((admin) => admin.defragment(), ip)
        const after = await root((admin) => admin.status(), ip)
        sizes.set(ip, { size: after.dbSize, leader: after.leader === after.memberId })
        result.defragmented.push(ip)
      } catch (err) {
        result.held = `the member at ${ip} did not come back from its defragmentation, so I stopped there: ${reason(err)}`
        return result
      }
    }
    const left = Math.max(...[...sizes.values()].map((s) => s?.size ?? 0))
    result.largest = left
    if (left >= DISARM_BELOW_BYTES) {
      result.held = `the index still fills ${Math.round(left / (1024 * 1024))} MiB of its ${Math.round(QUOTA_BACKEND_BYTES / (1024 * 1024))} MiB after a compaction: it is full of live keys, not history`
      return result
    }
    for (const alarm of nospace) {
      await root((admin) => admin.disarm(alarm))
      result.disarmed.push(alarmText(alarm, members))
    }
    return result
  })
}
