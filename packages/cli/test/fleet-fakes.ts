// A FleetSystem (packages/cli/src/daemon/fleet/system.ts) made of fakes, for
// the fleet init tests: a service manager, Headscale, tailscaled and etcd
// that keep just enough state to behave like the real ones, and record every
// call in order in `events`. `failAt` makes one named call throw, once or
// until cleared.

import { X509Certificate } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DnsProbe } from '../src/daemon/fleet/dns-check.js'
import type { FleetSystem } from '../src/daemon/fleet/system.js'
import type { FleetService } from '../src/daemon/fleet/services.js'
import type { IndexConnection, IndexStatus } from '../src/daemon/fleet/index-client.js'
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
    // What `tailscale status --json` reports.
    backend: 'NoState' | 'NeedsLogin' | 'Running'
    meshIp: string
    upExitsNonZero: boolean
    etcd: { users: string[]; roles: string[]; authEnabled: boolean; kv: Map<string, string> }
    connections: { cn: string; endpoints: readonly string[] }[]
    // What the fake resolver answers for any name, and the box's addresses.
    dns: { resolved: string[]; local: string[]; reachable: string[] }
    // Every etcdctl argv, and what `snapshot save` writes.
    etcdctl: string[][]
    snapshotBytes: string
  }
  dir: string
}

// The common name of the client certificate a connection was opened with,
// which is the etcd user it acts as.
function commonName(certPem: string): string {
  return /CN=([^,\n]+)/.exec(new X509Certificate(certPem).subject.replace(/\n/g, ','))?.[1] ?? ''
}

// `meshOf` is the authority's fake for a data node's: its `tailscale up`
// spends a key from that fake's Headscale and appears in its node list.
export function fakeFleet(opts: { platform?: NodeJS.Platform; groupId?: number | null; meshIp?: string; meshOf?: FakeFleet } = {}): FakeFleet {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-fleet-sys-'))
  const events: string[] = []
  const failAt = new Set<string>()
  const state: FakeFleet['state'] = {
    installed: new Set<FleetService>(['headscale', 'etcd', 'tailscaled']),
    running: new Set<FleetService>(),
    users: [],
    keys: [],
    nodes: [],
    backend: 'NeedsLogin',
    meshIp: opts.meshIp ?? MESH_IP,
    upExitsNonZero: false,
    etcd: { users: [], roles: ['root'], authEnabled: false, kv: new Map() },
    connections: [],
    dns: { resolved: ['203.0.113.7'], local: ['127.0.0.1', '203.0.113.7'], reachable: [] },
    etcdctl: [],
    snapshotBytes: 'fake etcd snapshot',
  }
  const call = (name: string): void => {
    events.push(name)
    if (failAt.has(name)) throw new Error(`${name} failed (fake)`)
  }
  const status = (): string =>
    JSON.stringify({
      BackendState: state.backend,
      Self: state.backend === 'Running' ? { DNSName: 'authority.', TailscaleIPs: [state.meshIp, 'fd7a:115c:a1e0::1'] } : { TailscaleIPs: [] },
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
      },
      async restart(service) {
        call(`services.restart:${service}`)
        state.running.add(service)
      },
      async stop(service) {
        call(`services.stop:${service}`)
        state.running.delete(service)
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
        state.nodes = state.nodes.filter((n) => n.id !== id)
      },
    },
    tailscale: {
      async status() {
        call('tailscale.status')
        if (!state.running.has('tailscaled')) throw new Error('tailscaled is not running')
        return status()
      },
      async up(args) {
        call('tailscale.up')
        events.push(`tailscale.up.args:${args.join(' ')}`)
        const key = args[args.indexOf('--authkey') + 1]
        const mesh = (opts.meshOf ?? fake).state
        const found = mesh.keys.find((k) => k.key === key && !k.used)
        if (found !== undefined) {
          found.used = true
          state.backend = 'Running'
          const name = args[args.indexOf('--hostname') + 1] ?? ''
          mesh.nodes.push({ id: String(mesh.nodes.length + 1), name, givenName: name, ipAddresses: [state.meshIp], user: 'fleet', preAuthKeyId: found.id })
        }
        if (state.upExitsNonZero) throw new Error('backend error: authkey expired (stale, fake)')
      },
      async logout() {
        call('tailscale.logout')
        state.backend = 'NeedsLogin'
      },
    },
    openIndex(conn: IndexConnection) {
      call('index.open')
      state.connections.push({ cn: commonName(conn.certPem), endpoints: conn.endpoints })
      const ensureRunning = (): void => {
        if (!state.running.has('etcd')) throw new Error('connection refused')
      }
      return {
        async status(): Promise<IndexStatus> {
          call('index.status')
          ensureRunning()
          return { version: '3.6.17', leader: '42', memberId: '42', clusterId: '7', authEnabled: state.etcd.authEnabled }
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
        async putKey(key, value) {
          call(`index.putKey:${key}`)
          ensureRunning()
          state.etcd.kv.set(key, value)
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
    timing: { pollMs: 0, headscaleReadyMs: 0, meshReadyMs: 0, etcdReadyMs: 0 },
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
