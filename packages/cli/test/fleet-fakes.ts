// A FleetSystem (packages/cli/src/daemon/fleet/system.ts) made of fakes, for
// the fleet init tests: a service manager, Headscale, tailscaled and etcd
// that keep just enough state to behave like the real ones, and record every
// call in order in `events`. `failAt` makes one named call throw, once or
// until cleared.

import { X509Certificate } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HobbyError } from '@hobby.sh/core'
import type { DnsProbe } from '../src/daemon/fleet/dns-check.js'
import type { FleetSystem } from '../src/daemon/fleet/system.js'
import type { FleetService } from '../src/daemon/fleet/services.js'
import type { IndexAlarm, IndexConnection, IndexMember, IndexStatus } from '../src/daemon/fleet/index-client.js'
import type { HeadscaleNode } from '../src/daemon/fleet/headscale.js'

export const MESH_IP = '100.64.0.1'

export interface FakeFleet {
  system: FleetSystem
  events: string[]
  // Call names that throw: `services.restart:etcd`, `headscale.ping`,
  // `tailscale.up`, `index.status`, `index.ensureAuthorityUsers`, ...
  failAt: Set<string>
  state: {
    installed: Set<FleetService>
    running: Set<FleetService>
    users: { id: string; name: string }[]
    keys: { id: string; key: string; userId: string; used: boolean; expiration: string }[]
    // Headscale's nodes. A box's `tailscale up` adds itself here, on the
    // fake whose Headscale it joins (`meshOf`).
    nodes: HeadscaleNode[]
    // Headscale never gives a deleted node's id to the next one.
    nodeSeq: number
    // tailscaled's node key, kept until a logout that works.
    nodeKey: string | null
    // What `tailscale status --json` reports.
    backend: 'NoState' | 'NeedsLogin' | 'Running' | 'Stopped'
    meshIp: string
    upExitsNonZero: boolean
    // Shared by every box whose fake has the same `clusterOf`.
    etcd: FakeEtcd
    connections: { cn: string; endpoints: readonly string[] }[]
    // What the fake resolver answers for any name, and the box's addresses.
    dns: { resolved: string[]; local: string[]; reachable: string[] }
    // Every etcdctl argv, and what `snapshot save` writes.
    etcdctl: string[][]
    snapshotBytes: string
    // The installed etcd unit, as `systemctl cat` gives it.
    etcdUnit: string | null
    // etcd's members (F3). The authority's own is added when its etcd first
    // starts. A learner is `started` once its node's fake restarts etcd
    // (`clusterOf`), and caught up `catchUpPolls` status reads later.
    cluster: FakeCluster
    // What `tailscale status --json` reports as each peer's path, by mesh
    // IP: direct unless listed here.
    relayed: Set<string>
    pings: string[]
  }
  dir: string
}

// etcd's keys with the revisions and leases F4 compares. A test may write
// `kv` directly: such a key gets a revision of its own when next read.
export interface FakeEtcd {
  users: string[]
  roles: string[]
  authEnabled: boolean
  kv: Map<string, string>
  meta: Map<string, { value: string; create: number; mod: number; lease: string | null }>
  revision: number
  leases: Set<string>
  nextLease: number
  // Mesh IPs that cannot reach etcd, or every box.
  cutOff: Set<string>
  down: boolean
  // Runs before each index call, to make something happen in between.
  before: ((op: string, cn: string) => void | Promise<void>) | null
  // Alarms raised (S7). While NOSPACE is one, every put is refused.
  alarms: IndexAlarm[]
  // Every member's backend file: its size, how much is in use, and how
  // much of that is live keys. A compaction brings `inUse` down to `live`,
  // a defragmentation `size` down to `inUse`.
  space: { size: number; inUse: number; live: number }
}

export function fakeEtcd(): FakeEtcd {
  return { users: [], roles: ['root'], authEnabled: false, kv: new Map(), meta: new Map(), revision: 1, leases: new Set(), nextLease: 1, cutOff: new Set(), down: false, before: null, alarms: [], space: { size: 24 * 1024, inUse: 16 * 1024, live: 16 * 1024 } }
}

// A lease running out: etcd drops it with every key on it.
export function expireLease(etcd: FakeEtcd, id: string): void {
  etcd.leases.delete(id)
  for (const [key, meta] of etcd.meta) {
    if (meta.lease === id) {
      etcd.kv.delete(key)
      etcd.meta.delete(key)
    }
  }
}

export interface FakeMember {
  id: string
  name: string
  peerUrl: string
  isLearner: boolean
  started: boolean
  // Status reads until it reports itself caught up.
  behind: number
}

export interface FakeCluster {
  members: FakeMember[]
  raftIndex: number
  catchUpPolls: number
  // Membership calls that answer `etcdserver: unhealthy cluster` this many
  // times first, by kind.
  unhealthy: { add: number; promote: number; remove: number }
  // A promotion refused for good, by peer URL.
  refusePromote: Set<string>
  nextId: number
}

export function fakeCluster(): FakeCluster {
  return { members: [], raftIndex: 40, catchUpPolls: 1, unhealthy: { add: 0, promote: 0, remove: 0 }, refusePromote: new Set(), nextId: 100 }
}

// The common name of the client certificate a connection was opened with,
// which is the etcd user it acts as.
function commonName(certPem: string): string {
  return /CN=([^,\n]+)/.exec(new X509Certificate(certPem).subject.replace(/\n/g, ','))?.[1] ?? ''
}

// `meshOf` is the authority's fake for a data node's: its `tailscale up`
// spends a key from that fake's Headscale and appears in its node list.
// `clusterOf` is the authority's fake for a data voter's: starting etcd on
// this box starts its learner there.
export function fakeFleet(opts: { platform?: NodeJS.Platform; groupId?: number | null; meshIp?: string; meshOf?: FakeFleet; clusterOf?: FakeFleet } = {}): FakeFleet {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-fleet-sys-'))
  const events: string[] = []
  const failAt = new Set<string>()
  const state: FakeFleet['state'] = {
    installed: new Set<FleetService>(['headscale', 'etcd', 'tailscaled']),
    running: new Set<FleetService>(),
    users: [],
    keys: [],
    nodes: [],
    nodeSeq: 0,
    nodeKey: null,
    backend: 'NeedsLogin',
    meshIp: opts.meshIp ?? MESH_IP,
    upExitsNonZero: false,
    etcd: opts.clusterOf?.state.etcd ?? fakeEtcd(),
    connections: [],
    dns: { resolved: ['203.0.113.7'], local: ['127.0.0.1', '203.0.113.7'], reachable: [] },
    etcdctl: [],
    snapshotBytes: 'fake etcd snapshot',
    etcdUnit: 'ExecStart=/usr/local/bin/etcd\nEnvironmentFile=/root/.hobby/fleet/etcd/etcd.env\n',
    cluster: opts.clusterOf?.state.cluster ?? fakeCluster(),
    relayed: new Set(),
    pings: [],
  }
  const peerUrlOf = (ip: string): string => (ip.includes(':') ? `https://[${ip}]:2380` : `https://${ip}:2380`)
  // etcd starting on this box: the authority's first member, or a learner
  // the authority added for this box's address.
  const etcdStarted = (): void => {
    const cluster = state.cluster
    const url = peerUrlOf(state.meshIp)
    const own = cluster.members.find((m) => m.peerUrl === url)
    if (own !== undefined) {
      own.started = true
      if (own.name === '') own.name = `node@${state.meshIp}`
      own.behind = cluster.catchUpPolls
    } else if (opts.clusterOf === undefined && cluster.members.length === 0) {
      cluster.members.push({ id: String(cluster.nextId++), name: 'authority', peerUrl: url, isLearner: false, started: true, behind: 0 })
    }
  }
  const etcdStopped = (): void => {
    const own = state.cluster.members.find((m) => m.peerUrl === peerUrlOf(state.meshIp))
    if (own !== undefined && opts.clusterOf !== undefined) own.started = false
  }
  const call = (name: string): void => {
    events.push(name)
    if (failAt.has(name)) throw new Error(`${name} failed (fake)`)
  }
  const status = (): string =>
    JSON.stringify({
      BackendState: state.backend,
      Self: state.backend === 'Running' ? { DNSName: 'authority.', PublicKey: state.nodeKey, TailscaleIPs: [state.meshIp, 'fd7a:115c:a1e0::1'] } : { PublicKey: state.nodeKey, TailscaleIPs: [] },
      // Every pinged address is a peer, direct unless listed as relayed.
      Peer: Object.fromEntries(
        state.pings.map((ip, i) => [`nodekey:${i}`, { TailscaleIPs: [ip], CurAddr: state.relayed.has(ip) ? '' : `172.18.0.${i + 10}:41641`, Relay: 'hobby' }])
      ),
    })
  const system: FleetSystem = {
    platform: opts.platform ?? 'linux',
    services: {
      kind: 'systemd',
      async installed(service) {
        return state.installed.has(service)
      },
      async start(service) {
        call(`services.start:${service}`)
        state.running.add(service)
        if (service === 'etcd') etcdStarted()
      },
      async restart(service) {
        call(`services.restart:${service}`)
        state.running.add(service)
        if (service === 'etcd') etcdStarted()
      },
      async stop(service) {
        call(`services.stop:${service}`)
        state.running.delete(service)
        if (service === 'etcd') etcdStopped()
      },
      async definition(service) {
        return service === 'etcd' ? state.etcdUnit : null
      },
    },
    headscale: {
      async ping() {
        call('headscale.ping')
        if (!state.running.has('headscale')) throw new Error('connection refused')
      },
      async listUsers() {
        call('headscale.listUsers')
        return state.users.map((u) => ({ ...u }))
      },
      async createUser(name) {
        call(`headscale.createUser:${name}`)
        state.users.push({ id: String(state.users.length + 1), name })
      },
      async createPreAuthKey(userId, expiration) {
        call(`headscale.createPreAuthKey:${userId}:${expiration}`)
        const id = String(state.keys.length + 1)
        const key = `hskey-${id}`
        state.keys.push({ id, key, userId, used: false, expiration })
        return { id, key }
      },
      async listNodes() {
        call('headscale.listNodes')
        return state.nodes.map((n) => ({ ...n, ipAddresses: [...n.ipAddresses] }))
      },
      async deleteNode(id) {
        call(`headscale.deleteNode:${id}`)
        // Off the mesh: that box reaches no voter's etcd any more.
        for (const ip of state.nodes.find((n) => n.id === id)?.ipAddresses ?? []) state.etcd.cutOff.add(ip)
        state.nodes = state.nodes.filter((n) => n.id !== id)
      },
    },
    tailscale: {
      async status() {
        call('tailscale.status')
        if (!state.running.has('tailscaled')) throw new Error('tailscaled is not running')
        return status()
      },
      async up(args, key) {
        call('tailscale.up')
        events.push(`tailscale.up.args:${args.join(' ')}`)
        const mesh = (opts.meshOf ?? fake).state
        const found = mesh.keys.find((k) => k.key === key && !k.used)
        if (found !== undefined) {
          found.used = true
          state.backend = 'Running'
          state.nodeKey = `nodekey:${found.id}`
          mesh.etcd.cutOff.delete(state.meshIp)
          const name = args[args.indexOf('--hostname') + 1] ?? ''
          mesh.nodes.push({ id: String(++mesh.nodeSeq), name, givenName: name, ipAddresses: [state.meshIp], user: 'fleet', preAuthKeyId: found.id })
        }
        if (state.upExitsNonZero) throw new Error('backend error: authkey expired (stale, fake)')
      },
      async logout() {
        call('tailscale.logout')
        // Seen in 95-leave-in-docker.sh with Tailscale 1.104.7 and Headscale
        // 0.29.7: a node Headscale has deleted cannot log out. tailscaled
        // tries to register first with its spent key, fails, and is left
        // "Stopped" with its old login still selected.
        const mesh = (opts.meshOf ?? fake).state
        if (state.backend === 'NeedsLogin' && state.nodeKey !== null && !mesh.nodes.some((n) => n.ipAddresses.includes(state.meshIp))) {
          state.backend = 'Stopped'
          throw new Error('tailscale logout failed: 500 Internal Server Error: authkey already used (fake)')
        }
        state.backend = 'NeedsLogin'
        state.nodeKey = null
      },
      async ping(ip) {
        events.push(`tailscale.ping:${ip}`)
        if (!state.pings.includes(ip)) state.pings.push(ip)
      },
    },
    openIndex(conn: IndexConnection) {
      call('index.open')
      state.connections.push({ cn: commonName(conn.certPem), endpoints: conn.endpoints })
      const ensureRunning = (): void => {
        if (!state.running.has('etcd')) throw new Error('connection refused')
      }
      const etcd = state.etcd
      const cn = commonName(conn.certPem)
      // The index as a client sees it: through any voter, as its own user.
      const reach = async (op: string): Promise<void> => {
        call(`index.${op}`)
        await etcd.before?.(op, cn)
        if (etcd.down || etcd.cutOff.has(state.meshIp)) throw new HobbyError('runtime_unavailable', 'etcd refused a call: 14 UNAVAILABLE: no connection established (fake)')
        if (/^(putKey|transact|grantLease)/.test(op) && etcd.alarms.some((a) => a.alarm === 'NOSPACE')) {
          throw new HobbyError('runtime_unavailable', 'etcd refused a write: etcdserver: mvcc: database space exceeded (fake)')
        }
      }
      const space = (): { dbSize: number; dbSizeInUse: number } => ({ dbSize: etcd.space.size, dbSizeInUse: etcd.space.inUse })
      const metaOf = (key: string): { value: string; create: number; mod: number; lease: string | null } | null => {
        const value = etcd.kv.get(key)
        if (value === undefined) {
          etcd.meta.delete(key)
          return null
        }
        const had = etcd.meta.get(key)
        if (had !== undefined && had.value === value) return had
        const revision = ++etcd.revision
        const meta = { value, create: had?.create ?? revision, mod: revision, lease: null }
        etcd.meta.set(key, meta)
        return meta
      }
      const mayWrite = (key: string): void => {
        if (cn === 'root' || cn === 'authority') return
        if (key.startsWith(`/hobby/v1/nodes/${cn}/`) || key.startsWith('/hobby/v1/names/')) return
        throw new HobbyError('runtime_unavailable', `etcd refused a transaction: etcdserver: permission denied (fake, ${cn} on ${key})`)
      }
      const write = (key: string, value: string, lease: string | null, revision: number): void => {
        if (lease !== null && !etcd.leases.has(lease)) throw new HobbyError('runtime_unavailable', 'etcd refused a transaction: etcdserver: requested lease not found (fake)')
        const had = metaOf(key)
        etcd.kv.set(key, value)
        etcd.meta.set(key, { value, create: had?.create ?? revision, mod: revision, lease })
      }
      return {
        async status(): Promise<IndexStatus> {
          call('index.status')
          const cluster = state.cluster
          // A connection to one learner's address answers for that learner.
          const only = conn.endpoints.length === 1 ? cluster.members.find((m) => conn.endpoints[0] === m.peerUrl.replace(':2380', ':2379')) : undefined
          if (only !== undefined && only.isLearner) {
            if (!only.started) throw new Error('connect ECONNREFUSED (fake learner not started)')
            if (only.behind > 0) {
              only.behind--
              return { version: '3.6.17', leader: '42', memberId: only.id, clusterId: '7', authEnabled: null, raftIndex: 2, raftAppliedIndex: 2, isLearner: true, ...space() }
            }
            return { version: '3.6.17', leader: '42', memberId: only.id, clusterId: '7', authEnabled: null, raftIndex: cluster.raftIndex, raftAppliedIndex: cluster.raftIndex, isLearner: true, ...space() }
          }
          if (only !== undefined && !only.started) throw new Error('connect ECONNREFUSED (fake member not started)')
          ensureRunning()
          return { version: '3.6.17', leader: '42', memberId: only?.id ?? '42', clusterId: '7', authEnabled: state.etcd.authEnabled, raftIndex: cluster.raftIndex, raftAppliedIndex: cluster.raftIndex, isLearner: false, ...space() }
        },
        async memberList(): Promise<IndexMember[]> {
          call('index.memberList')
          ensureRunning()
          return state.cluster.members.map((m) => ({ id: m.id, name: m.started ? m.name : '', peerUrls: [m.peerUrl], clientUrls: m.started ? [m.peerUrl.replace(':2380', ':2379')] : [], isLearner: m.isLearner }))
        },
        async addLearner(peerUrl) {
          call(`index.addLearner:${peerUrl}`)
          ensureRunning()
          const cluster = state.cluster
          if (cluster.unhealthy.add > 0) {
            cluster.unhealthy.add--
            throw new Error('etcd refused adding the learner: etcdserver: unhealthy cluster')
          }
          if (cluster.members.filter((m) => m.isLearner).length >= 2) throw new Error('etcdserver: too many learner members in cluster')
          // etcd 3.6.17, seen in 80-voters-in-docker.sh: a learner still
          // starting exits with "member count is unequal" when another is
          // added, and never comes up on the list it was given.
          for (const m of cluster.members) if (m.isLearner && m.behind > 0) m.behind = Infinity
          const id = String(cluster.nextId++)
          cluster.members.push({ id, name: '', peerUrl, isLearner: true, started: false, behind: cluster.catchUpPolls })
          cluster.raftIndex++
          return id
        },
        async promoteMember(id) {
          call(`index.promoteMember:${id}`)
          ensureRunning()
          const cluster = state.cluster
          const m = cluster.members.find((x) => x.id === id)
          if (m === undefined) throw new Error('etcdserver: member not found')
          if (cluster.unhealthy.promote > 0) {
            cluster.unhealthy.promote--
            throw new Error('etcdserver: unhealthy cluster')
          }
          if (cluster.refusePromote.has(m.peerUrl)) throw new Error('etcdserver: permission denied (fake refusal)')
          if (!m.started || m.behind > 0) throw new Error('etcdserver: can only promote a learner member which is in sync with leader')
          m.isLearner = false
          cluster.raftIndex++
        },
        async removeMember(id) {
          call(`index.removeMember:${id}`)
          ensureRunning()
          const cluster = state.cluster
          if (cluster.unhealthy.remove > 0) {
            cluster.unhealthy.remove--
            throw new Error('etcdserver: unhealthy cluster')
          }
          if (!cluster.members.some((x) => x.id === id)) throw new Error('etcdserver: member not found')
          cluster.members = cluster.members.filter((x) => x.id !== id)
          cluster.raftIndex++
        },
        async ensureAuthorityUsers() {
          call('index.ensureAuthorityUsers')
          ensureRunning()
          const made: string[] = []
          if (!state.etcd.roles.includes('authority')) {
            state.etcd.roles.push('authority')
            made.push('role authority')
          }
          for (const user of ['root', 'authority']) {
            if (!state.etcd.users.includes(user)) {
              state.etcd.users.push(user)
              made.push(`user ${user}`)
            }
          }
          if (!state.etcd.authEnabled) {
            state.etcd.authEnabled = true
            made.push('authentication')
          }
          return made
        },
        async ensureNodeUser(nodeId) {
          call(`index.ensureNodeUser:${nodeId}`)
          ensureRunning()
          const made: string[] = []
          if (!state.etcd.roles.includes(nodeId)) {
            state.etcd.roles.push(nodeId)
            made.push(`role ${nodeId}`)
          }
          if (!state.etcd.users.includes(nodeId)) {
            state.etcd.users.push(nodeId)
            made.push(`user ${nodeId}`)
          }
          return made
        },
        async removeNodeUser(nodeId) {
          call(`index.removeNodeUser:${nodeId}`)
          ensureRunning()
          if (cn !== 'root') throw new HobbyError('runtime_unavailable', `etcd refused deleting the etcd user ${nodeId}: etcdserver: permission denied (fake)`)
          const gone: string[] = []
          if (state.etcd.users.includes(nodeId)) {
            state.etcd.users = state.etcd.users.filter((u) => u !== nodeId)
            gone.push(`user ${nodeId}`)
          }
          if (state.etcd.roles.includes(nodeId)) {
            state.etcd.roles = state.etcd.roles.filter((r) => r !== nodeId)
            gone.push(`role ${nodeId}`)
          }
          return gone
        },
        async countKeys(prefix) {
          call(`index.countKeys:${prefix}`)
          ensureRunning()
          return [...state.etcd.kv.keys()].filter((k) => k.startsWith(prefix)).length
        },
        async getKey(key) {
          call(`index.getKey:${key}`)
          ensureRunning()
          return state.etcd.kv.get(key) ?? null
        },
        async putKey(key, value, lease) {
          await reach(`putKey:${key}`)
          mayWrite(key)
          write(key, value, lease?.id ?? null, ++etcd.revision)
        },
        async readPrefix(prefix) {
          await reach('readPrefix')
          return {
            clusterId: '7',
            entries: [...etcd.kv.keys()]
              .filter((k) => k.startsWith(prefix))
              .sort()
              .map((key) => {
                const meta = metaOf(key) as NonNullable<ReturnType<typeof metaOf>>
                return { key, value: meta.value, createRevision: String(meta.create), modRevision: String(meta.mod), leased: meta.lease !== null }
              }),
          }
        },
        async transact(txn) {
          await reach('transact')
          for (const p of txn.put ?? []) mayWrite(p.key)
          for (const key of txn.remove ?? []) mayWrite(key)
          const holds = txn.when.every((c) => ('absent' in c ? metaOf(c.key) === null : String(metaOf(c.key)?.mod) === c.modRevision))
          if (!holds) return { applied: false, revision: String(etcd.revision) }
          const revision = ++etcd.revision
          for (const p of txn.put ?? []) write(p.key, p.value, p.lease?.id ?? null, revision)
          for (const key of txn.remove ?? []) {
            etcd.kv.delete(key)
            etcd.meta.delete(key)
          }
          return { applied: true, revision: String(revision) }
        },
        async grantLease(seconds) {
          await reach(`grantLease:${seconds}`)
          const id = String(etcd.nextLease++)
          etcd.leases.add(id)
          return {
            id,
            lost: () => !etcd.leases.has(id),
            async revoke() {
              await reach('revoke')
              expireLease(etcd, id)
            },
            abandon: () => {},
          }
        },
        async alarms() {
          call('index.alarms')
          ensureRunning()
          return etcd.alarms.map((a) => ({ ...a }))
        },
        async compactNow() {
          call('index.compactNow')
          ensureRunning()
          etcd.space.inUse = etcd.space.live
          return String(etcd.revision)
        },
        async defragment() {
          call(`index.defragment:${conn.endpoints.join(',')}`)
          ensureRunning()
          etcd.space.size = etcd.space.inUse
        },
        async disarm(alarm) {
          call(`index.disarm:${alarm.alarm}:${alarm.memberId}`)
          ensureRunning()
          etcd.alarms = etcd.alarms.filter((a) => !(a.memberId === alarm.memberId && a.alarm === alarm.alarm))
        },
        close() {
          events.push('index.close')
        },
      }
    },
    headscaleConfigPath: join(dir, 'etc-headscale', 'config.yaml'),
    headscaleTlsDir: join(dir, 'etc-headscale', 'tls'),
    headscaleDbPath: join(dir, 'var-lib-headscale', 'db.sqlite'),
    headscaleKeyFiles: [join(dir, 'var-lib-headscale', 'noise_private.key'), join(dir, 'var-lib-headscale', 'derp_server_private.key')],
    tailscaleStatePath: join(dir, 'var-lib-tailscale', 'tailscaled.state'),
    async etcdctl(args) {
      call(`etcdctl:${args.filter((a) => !a.startsWith('--') && !a.startsWith('/') && !a.startsWith('https:')).join(' ')}`)
      state.etcdctl.push(args)
      if (args.includes('snapshot') && args.includes('save')) {
        const out = args[args.length - 1] as string
        mkdirSync(join(out, '..'), { recursive: true })
        writeFileSync(out, state.snapshotBytes)
      }
    },
    dns: {
      async resolve() {
        call('dns.resolve')
        return [...state.dns.resolved]
      },
      localAddresses: () => [...state.dns.local],
      async reachesThisBox(address) {
        call(`dns.reachesThisBox:${address}`)
        return state.dns.reachable.includes(address)
      },
    } satisfies DnsProbe,
    headscaleGroupId: () => (opts.groupId === undefined ? (process.getgid?.() ?? 0) : opts.groupId),
    timing: { pollMs: 0, headscaleReadyMs: 0, meshReadyMs: 0, etcdReadyMs: 0, membershipRetryMs: 10_000, catchUpMs: 10_000, leaveGraceMs: 0 },
    sleep: async () => {},
    async fleetHttp() {
      call('fleetHttp')
      throw new Error('no fleet listener in this fake')
    },
  }
  const fake: FakeFleet = { system, events, failAt, state, dir }
  return fake
}

// The events that change something, without the reads and closes.
export function actions(events: readonly string[]): string[] {
  return events.filter(
    (e) =>
      e.startsWith('services.') ||
      e.startsWith('headscale.create') ||
      e === 'tailscale.up' ||
      e === 'index.ensureAuthorityUsers'
  )
}
