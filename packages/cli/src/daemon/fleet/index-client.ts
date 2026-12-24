// The only code that speaks to etcd
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F3 "Permissions
// for clients"). It uses the `etcd3` gRPC client, pinned, over mutual TLS:
// etcd takes the user from the client certificate's common name, so no
// passwords exist anywhere. etcd's HTTP gateway is rejected by the spec (it
// drops the common name), and `etcd3` is a dependency to watch (last release
// 1.1.2, October 2023), which is why every call stays in this one file.
//
// Built so far: what `hobby fleet init` needs on the authority, a health
// check, the users and roles F1 step 5 creates, a node's user and role (F2
// step 6), a plain read and write of one key, for the fleet document (F4,
// document.ts) and the join's check of project names, and since F3 etcd's
// own membership API for voters (voters.ts): the member list, a learner
// added, promoted, a member removed. Since F4 also the three things the
// project index is made of: a range read with revisions, a transaction, and
// a lease. All three are etcd's own, through etcd3; what they mean is in
// index-view.ts, index-node.ts and index-loop.ts.
//
// Every client checks one TLS server name, ETCD_SERVER_NAME (`hobby-etcd`),
// which every voter's etcd server certificate carries (ca.ts PROFILES), so
// one client dials every voter in the fleet document and fails over between
// them itself (the spec's amendment of 2026-12-15, item 1).

import { Etcd3, type IPermission } from 'etcd3'
import { HobbyError } from '@hobby.sh/core'
import { ETCD_SERVER_NAME } from './ca.js'

export { ETCD_SERVER_NAME }

export const INDEX_PREFIX = '/hobby/v1/'
export const ROOT_USER = 'root'
export const AUTHORITY_USER = 'authority'

export interface IndexConnection {
  // `https://<mesh IP>:2379` of every member dialled.
  endpoints: readonly string[]
  // The name every member's server certificate is checked against. Always
  // ETCD_SERVER_NAME since F3; the field stays so a test can pass another.
  serverName: string
  // PEM: the fleet CA, and this client's certificate and key. The common
  // name of the certificate is the etcd user.
  caPem: string
  certPem: string
  keyPem: string
}

export interface IndexStatus {
  version: string
  leader: string
  memberId: string
  // The cluster id every response's header carries. The fleet document
  // records it as `etcdClusterId` (F4).
  clusterId: string
  // null when this caller cannot say: on a learner, or as a user that is
  // not root.
  authEnabled: boolean | null
  // Raft's committed and applied index on the member that answered, and
  // whether it is a learner: how far a learner has caught up (F3).
  raftIndex: number
  raftAppliedIndex: number
  isLearner: boolean
  // The backend file's size on the member that answered, which is what
  // etcd holds against its quota, and how much of it is in use: the rest is
  // what a defragmentation gives back.
  dbSize: number
  dbSizeInUse: number
}

// An alarm etcd has raised on one member. `NOSPACE`: the member's backend
// reached its quota, and the whole cluster refuses puts until it is
// disarmed. `CORRUPT`: the member's data failed etcd's own check.
export interface IndexAlarm {
  memberId: string
  alarm: 'NOSPACE' | 'CORRUPT'
}

// One etcd member, as `member list` gives it. A learner that has not
// started yet has no name and no client URL.
export interface IndexMember {
  id: string
  name: string
  peerUrls: string[]
  clientUrls: string[]
  isLearner: boolean
}

// One key as a range read gives it. Revisions are etcd's, as decimal strings
// (they are 64 bit). `leased` says whether it goes when a lease does.
export interface IndexEntry {
  key: string
  value: string
  createRevision: string
  modRevision: string
  leased: boolean
}

export interface IndexRange {
  // The cluster that answered, which must be the fleet document's
  // `etcdClusterId` (F4, F7).
  clusterId: string
  entries: IndexEntry[]
}

// What must hold for a transaction to be applied: the key is absent, or was
// last written at exactly this revision.
export type IndexCompare = { key: string; absent: true } | { key: string; modRevision: string }

export interface IndexTransaction {
  when: [IndexCompare, ...IndexCompare[]]
  put?: Array<{ key: string; value: string; lease?: IndexLease }>
  remove?: string[]
}

// A lease etcd3 keeps alive every third of its duration, so 5 s for the 15 s
// one and 20 s for the 60 s one.
export interface IndexLease {
  readonly id: string
  // etcd said the lease is gone, or nothing reached etcd for twice its
  // duration.
  lost(): boolean
  // Ends it now, with every key on it.
  revoke(): Promise<void>
  // Stops keeping it alive and lets it run out.
  abandon(): void
}

// What fleet init asks of etcd. openIndexAdmin is the real one; tests pass a
// fake factory.
export interface IndexAdmin {
  status(): Promise<IndexStatus>
  // F1 step 5: the `root` user etcd requires, the `authority` role and user
  // (read-write on /hobby/v1/), then `auth enable`. Each piece is made only
  // if missing, so this can run again after a partial failure. Returns what
  // it made.
  ensureAuthorityUsers(): Promise<string[]>
  // F2 step 6: an etcd user for a node that joined, named by its node id
  // (its client certificate's common name), with a role of the same name:
  // read on /hobby/v1/, read-write on /hobby/v1/nodes/<id>/ and
  // /hobby/v1/names/ (F3 "Permissions for clients"). Made only where
  // missing. Needs root. Returns what it made.
  ensureNodeUser(nodeId: string): Promise<string[]>
  // F6: the etcd user and role of a node that left or was removed, deleted
  // where they exist, the user first so nothing can act as it while its
  // role goes. Needs root. Returns what it deleted.
  removeNodeUser(nodeId: string): Promise<string[]>
  // How many keys the caller can read under the prefix. A permission check
  // as much as a read: a user without read on it is refused.
  countKeys(prefix: string): Promise<number>
  // One key's value as a string, or null when it is not there.
  getKey(key: string): Promise<string | null>
  putKey(key: string, value: string, lease?: IndexLease): Promise<void>
  // Every key under a prefix, read at one revision (F4).
  readPrefix(prefix: string): Promise<IndexRange>
  // Applies puts and removals in one step if every comparison holds.
  // `revision` is the modRevision of every key it put. etcd3 retries a call
  // it lost the answer to, so `applied: false` can mean the first try
  // landed: a caller that must know reads the keys back.
  transact(txn: IndexTransaction): Promise<{ applied: boolean; revision: string }>
  grantLease(seconds: number): Promise<IndexLease>
  // etcd's membership API (F3). Each needs root but memberList, which any
  // user may call. Errors carry etcd's own words (`etcdserver: unhealthy
  // cluster`, `... in sync with leader`), which voters.ts retries on.
  memberList(): Promise<IndexMember[]>
  // `member add --learner` with one peer URL; the new member's id.
  addLearner(peerUrl: string): Promise<string>
  promoteMember(id: string): Promise<void>
  removeMember(id: string): Promise<void>
  // etcd's maintenance API, for the authority's care of the index's space
  // (index-space.ts). Alarms raised on any member. Each of the other three
  // needs root.
  alarms(): Promise<IndexAlarm[]>
  // Drops every revision but the current one, waiting until etcd has done
  // it. The revision compacted to.
  compactNow(): Promise<string>
  // Defragments the member this connection dials: a connection to one
  // member, since the call is per member and blocks that member meanwhile.
  defragment(): Promise<void>
  disarm(alarm: IndexAlarm): Promise<void>
  close(): void
}

export type OpenIndexAdmin = (conn: IndexConnection) => IndexAdmin

// The end of a prefix range: the prefix with its last byte incremented.
export function prefixRangeEnd(prefix: string): Buffer {
  const end = Buffer.from(prefix)
  for (let i = end.length - 1; i >= 0; i--) {
    if ((end[i] as number) < 0xff) {
      end[i] = (end[i] as number) + 1
      return end.subarray(0, i + 1)
    }
  }
  return Buffer.from([0])
}

function unavailable(what: string, err: unknown): HobbyError {
  const reason = err instanceof Error ? err.message : String(err)
  return new HobbyError('runtime_unavailable', `etcd refused ${what}: ${reason}`, 'journalctl -u hobby-etcd says why')
}

const CALL_DEADLINE_MS = 5000
// A compaction that waits for the backend, and a defragmentation, which
// rewrites the whole file: milliseconds at the index's size, seconds at the
// quota.
const MAINTENANCE_DEADLINE_MS = 60_000

export const openIndexAdmin: OpenIndexAdmin = (conn) => {
  const client = new Etcd3({
    hosts: [...conn.endpoints],
    credentials: {
      rootCertificate: Buffer.from(conn.caPem),
      certChain: Buffer.from(conn.certPem),
      privateKey: Buffer.from(conn.keyPem),
    },
    dialTimeout: 3000,
    // gRPC would send the mesh IP as the TLS server name, which Bun refuses.
    // The override is both the name sent and the name checked.
    grpcOptions: { 'grpc.ssl_target_name_override': conn.serverName },
  })
  const deadline = (): { deadline: Date } => ({ deadline: new Date(Date.now() + CALL_DEADLINE_MS) })
  return {
    async status() {
      try {
        const status = await client.maintenance.status(deadline())
        // A learner serves Status but refuses AuthStatus ("rpc not supported
        // for learner"), and etcd gives AuthStatus to root only (a node's own
        // user is refused), both seen in 80-voters-in-docker.sh. Either way
        // the answer is null: this caller cannot say.
        const auth =
          status.isLearner === true
            ? null
            : await client.auth.authStatus(deadline()).catch((err: unknown) => {
                if (/permission denied/i.test(err instanceof Error ? err.message : String(err))) return null
                throw err
              })
        return {
          version: status.version,
          leader: status.leader,
          memberId: status.header.member_id,
          clusterId: status.header.cluster_id,
          authEnabled: auth === null ? null : auth.enabled,
          raftIndex: Number(status.raftIndex),
          raftAppliedIndex: Number(status.raftAppliedIndex),
          isLearner: status.isLearner === true,
          dbSize: Number(status.dbSize),
          dbSizeInUse: Number(status.dbSizeInUse ?? status.dbSize),
        }
      } catch (err) {
        throw unavailable('a status request', err)
      }
    },
    async ensureAuthorityUsers() {
      const made: string[] = []
      try {
        const roles = (await client.auth.roleList(deadline())).roles
        if (!roles.includes(AUTHORITY_USER)) {
          await client.auth.roleAdd({ name: AUTHORITY_USER }, deadline())
          made.push(`role ${AUTHORITY_USER}`)
        }
        const perms = (await client.auth.roleGet({ role: AUTHORITY_USER }, deadline())).perm
        const key = Buffer.from(INDEX_PREFIX)
        const rangeEnd = prefixRangeEnd(INDEX_PREFIX)
        const granted = perms.some(
          (p: IPermission) => String(p.permType) === 'Readwrite' && Buffer.from(p.key).equals(key) && Buffer.from(p.range_end).equals(rangeEnd)
        )
        if (!granted) {
          await client.auth.roleGrantPermission({ name: AUTHORITY_USER, perm: { permType: 'Readwrite', key, range_end: rangeEnd } }, deadline())
          made.push(`read-write on ${INDEX_PREFIX} for ${AUTHORITY_USER}`)
        }
        const users = (await client.auth.userList(deadline())).users
        for (const [user, role] of [
          [ROOT_USER, 'root'],
          [AUTHORITY_USER, AUTHORITY_USER],
        ] as const) {
          if (!users.includes(user)) {
            // No password: the user comes from the certificate's common name.
            await client.auth.userAdd({ name: user, options: { no_password: true } }, deadline())
            made.push(`user ${user}`)
          }
          const has = (await client.auth.userGet({ name: user }, deadline())).roles
          if (!has.includes(role)) {
            await client.auth.userGrantRole({ user, role }, deadline())
          }
        }
        if (!(await client.auth.authStatus(deadline())).enabled) {
          await client.auth.authEnable(deadline())
          made.push('authentication')
        }
      } catch (err) {
        throw unavailable('setting up its users and roles', err)
      }
      return made
    },
    async ensureNodeUser(nodeId) {
      const made: string[] = []
      const wanted: Array<{ permType: 'Read' | 'Readwrite'; prefix: string }> = [
        { permType: 'Read', prefix: INDEX_PREFIX },
        { permType: 'Readwrite', prefix: `${INDEX_PREFIX}nodes/${nodeId}/` },
        { permType: 'Readwrite', prefix: `${INDEX_PREFIX}names/` },
      ]
      try {
        if (!(await client.auth.roleList(deadline())).roles.includes(nodeId)) {
          await client.auth.roleAdd({ name: nodeId }, deadline())
          made.push(`role ${nodeId}`)
        }
        const perms = (await client.auth.roleGet({ role: nodeId }, deadline())).perm
        for (const want of wanted) {
          const key = Buffer.from(want.prefix)
          const rangeEnd = prefixRangeEnd(want.prefix)
          const granted = perms.some(
            (p: IPermission) => String(p.permType) === want.permType && Buffer.from(p.key).equals(key) && Buffer.from(p.range_end).equals(rangeEnd)
          )
          if (!granted) {
            await client.auth.roleGrantPermission({ name: nodeId, perm: { permType: want.permType, key, range_end: rangeEnd } }, deadline())
            made.push(`${want.permType === 'Read' ? 'read' : 'read-write'} on ${want.prefix}`)
          }
        }
        if (!(await client.auth.userList(deadline())).users.includes(nodeId)) {
          await client.auth.userAdd({ name: nodeId, options: { no_password: true } }, deadline())
          made.push(`user ${nodeId}`)
        }
        if (!(await client.auth.userGet({ name: nodeId }, deadline())).roles.includes(nodeId)) {
          await client.auth.userGrantRole({ user: nodeId, role: nodeId }, deadline())
        }
      } catch (err) {
        throw unavailable(`making the etcd user ${nodeId}`, err)
      }
      return made
    },
    async removeNodeUser(nodeId) {
      if (nodeId === ROOT_USER || nodeId === AUTHORITY_USER) throw new HobbyError('internal', `the etcd user ${nodeId} is never deleted`)
      const gone: string[] = []
      try {
        if ((await client.auth.userList(deadline())).users.includes(nodeId)) {
          await client.auth.userDelete({ name: nodeId }, deadline())
          gone.push(`user ${nodeId}`)
        }
        if ((await client.auth.roleList(deadline())).roles.includes(nodeId)) {
          await client.auth.roleDelete({ role: nodeId }, deadline())
          gone.push(`role ${nodeId}`)
        }
      } catch (err) {
        throw unavailable(`deleting the etcd user ${nodeId}`, err)
      }
      return gone
    },
    async countKeys(prefix) {
      try {
        return await client.getAll().prefix(prefix).options(deadline()).count()
      } catch (err) {
        throw unavailable(`a read of ${prefix}`, err)
      }
    },
    async getKey(key) {
      try {
        return await client.get(key).options(deadline()).string()
      } catch (err) {
        throw unavailable(`a read of ${key}`, err)
      }
    },
    async putKey(key, value, lease) {
      try {
        const put = client.put(key).value(value).options(deadline())
        await (lease === undefined ? put : put.lease(lease.id))
      } catch (err) {
        throw unavailable(`a write of ${key}`, err)
      }
    },
    async readPrefix(prefix) {
      try {
        const res = await client.getAll().prefix(prefix).options(deadline()).exec()
        return {
          clusterId: String(res.header.cluster_id),
          entries: res.kvs.map((kv) => ({
            key: kv.key.toString(),
            value: kv.value.toString(),
            createRevision: String(kv.create_revision),
            modRevision: String(kv.mod_revision),
            leased: String(kv.lease) !== '0',
          })),
        }
      } catch (err) {
        throw unavailable(`a read of ${prefix}`, err)
      }
    },
    async transact(txn) {
      try {
        const [first, ...more] = txn.when
        let builder = 'absent' in first ? client.if(first.key, 'Create', '==', 0) : client.if(first.key, 'Mod', '==', first.modRevision)
        for (const c of more) {
          builder = 'absent' in c ? builder.and(c.key, 'Create', '==', 0) : builder.and(c.key, 'Mod', '==', c.modRevision)
        }
        const res = await builder
          .options(deadline())
          .then(
            ...(txn.put ?? []).map((p) => (p.lease === undefined ? client.put(p.key).value(p.value) : client.put(p.key).value(p.value).lease(p.lease.id))),
            ...(txn.remove ?? []).map((key) => client.delete().key(key))
          )
          .commit()
        return { applied: res.succeeded, revision: String(res.header.revision) }
      } catch (err) {
        throw unavailable('a transaction', err)
      }
    },
    async grantLease(seconds) {
      const lease = client.lease(seconds, deadline())
      let lost = false
      lease.on('lost', () => {
        lost = true
      })
      try {
        const id = await lease.grant()
        return {
          id,
          lost: () => lost,
          async revoke() {
            try {
              await lease.revoke(deadline())
            } catch (err) {
              throw unavailable('ending a lease', err)
            }
          },
          abandon: () => lease.release(),
        }
      } catch (err) {
        throw unavailable('a lease', err)
      }
    },
    async memberList() {
      try {
        const res = await client.cluster.memberList({ linearizable: true }, deadline())
        return res.members.map((m) => ({ id: String(m.ID), name: m.name, peerUrls: [...m.peerURLs], clientUrls: [...m.clientURLs], isLearner: m.isLearner === true }))
      } catch (err) {
        throw unavailable('the member list', err)
      }
    },
    async addLearner(peerUrl) {
      try {
        const res = await client.cluster.memberAdd({ peerURLs: [peerUrl], isLearner: true }, deadline())
        return String(res.member.ID)
      } catch (err) {
        throw unavailable(`adding the learner ${peerUrl}`, err)
      }
    },
    async promoteMember(id) {
      try {
        await client.cluster.memberPromote({ ID: id }, deadline())
      } catch (err) {
        throw unavailable(`promoting the member ${id}`, err)
      }
    },
    async removeMember(id) {
      try {
        await client.cluster.memberRemove({ ID: id }, deadline())
      } catch (err) {
        throw unavailable(`removing the member ${id}`, err)
      }
    },
    async alarms() {
      try {
        const res = await client.maintenance.alarm({ action: 'Get', memberID: 0, alarm: 'None' }, deadline())
        return res.alarms.flatMap((a): IndexAlarm[] => {
          const alarm = String(a.alarm).toUpperCase()
          return alarm === 'NOSPACE' || alarm === 'CORRUPT' ? [{ memberId: String(a.memberID), alarm }] : []
        })
      } catch (err) {
        throw unavailable('a read of its alarms', err)
      }
    },
    async compactNow() {
      try {
        const revision = String((await client.get(INDEX_PREFIX).options(deadline()).exec()).header.revision)
        await client.kv.compact({ revision, physical: true }, { deadline: new Date(Date.now() + MAINTENANCE_DEADLINE_MS) }).catch((err: unknown) => {
          // Compacted to here already, by etcd's own pass or an earlier try.
          if (!/has been compacted/i.test(err instanceof Error ? err.message : String(err))) throw err
        })
        return revision
      } catch (err) {
        throw unavailable('a compaction', err)
      }
    },
    async defragment() {
      try {
        await client.maintenance.defragment({ deadline: new Date(Date.now() + MAINTENANCE_DEADLINE_MS) })
      } catch (err) {
        throw unavailable('a defragmentation', err)
      }
    },
    async disarm(alarm) {
      try {
        await client.maintenance.alarm({ action: 'Deactivate', memberID: alarm.memberId, alarm: alarm.alarm === 'NOSPACE' ? 'Nospace' : 'Corrupt' }, deadline())
      } catch (err) {
        throw unavailable(`disarming the ${alarm.alarm} alarm`, err)
      }
    },
    close() {
      client.close()
    },
  }
}
