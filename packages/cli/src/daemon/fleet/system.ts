// Everything outside the daemon that `hobby fleet init` touches, in one
// object, so the whole flow runs in a unit test against fakes with no root,
// no binaries and no service manager. Production builds it with
// defaultFleetSystem; a test sets DaemonContext.fleetSystem.

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runTailscale, runTailscaleStatus, runTailscaleUp } from '../tailnet.js'
import { defaultDnsProbe, type DnsProbe } from './dns-check.js'
import { fleetRequest, type FleetHttp } from './fleet-client.js'
import { HEADSCALE_CONFIG_PATH, HEADSCALE_STATE_DIR, HEADSCALE_TLS_DIR, headscaleCli, type HeadscaleClient } from './headscale.js'
import { openIndexAdmin, type OpenIndexAdmin } from './index-client.js'
import { serviceManagerFor, type ServiceManager } from './services.js'

// What the daemon does with tailscaled: read its status, run `tailscale up`
// once (F1 step 4, F2 step 2), and `tailscale logout` (F2: `--replace-tailnet`,
// and a refused join). All through tailnet.ts.
export interface TailscaleControl {
  // `tailscale status --json`, raw.
  status(): Promise<string>
  // `tailscale up <args>` with the pre-auth key. The key is its own
  // parameter because it must never be an argument of the command, where
  // `ps` and a failure's message would show it (tailnet.ts runTailscaleUp).
  up(args: string[], authKey: string): Promise<void>
  logout(): Promise<void>
  // `tailscale ping -c 1` to a mesh IP, to warm a path before reading
  // whether it is direct (F3 "Voter count"). Resolves whatever the answer:
  // a relayed path still answers, and the status read after decides.
  ping(meshIp: string): Promise<void>
}

export interface FleetTiming {
  pollMs: number
  headscaleReadyMs: number
  // F2 step 2 polls BackendState for up to 30 seconds.
  meshReadyMs: number
  etcdReadyMs: number
  // F3: every membership call is retried every second for up to a minute
  // while etcd answers `unhealthy cluster`.
  membershipRetryMs: number
  // How long a new learner may take to catch up before the promotion is
  // given up and both learners removed.
  catchUpMs: number
  // F6: how long after a leave is answered the authority waits before it
  // deletes the node from Headscale, so the answer has arrived and the node
  // has logged out by itself (removal.ts leaveMeshDue).
  leaveGraceMs: number
}

export interface FleetSystem {
  platform: NodeJS.Platform
  services: ServiceManager
  headscale: HeadscaleClient
  tailscale: TailscaleControl
  openIndex: OpenIndexAdmin
  headscaleConfigPath: string
  headscaleTlsDir: string
  // What an export copies (F7 "Losing the authority"): Headscale's SQLite
  // database and its noise and relay keys, where renderHeadscaleConfig puts
  // them, and tailscaled's state file, where Tailscale's own unit puts it.
  headscaleDbPath: string
  headscaleKeyFiles: string[]
  tailscaleStatePath: string
  // `etcdctl <args>`, for `snapshot save` as root (F7). Rejects on a
  // non-zero exit with etcdctl's stderr.
  etcdctl(args: string[]): Promise<void>
  // The DNS check of F1 step 1 (dns-check.ts).
  dns: DnsProbe
  // The group the vendor unit runs Headscale as, which must be able to read
  // an operator-provided key. Null when Headscale is not installed.
  headscaleGroupId(): number | null
  timing: FleetTiming
  sleep(ms: number): Promise<void>
  // Calls to another node's fleet listener (fleet-client.ts), F2's join and
  // its confirmation.
  fleetHttp: FleetHttp
}

export const DEFAULT_TIMING: FleetTiming = {
  pollMs: 1000,
  headscaleReadyMs: 30_000,
  meshReadyMs: 30_000,
  etcdReadyMs: 60_000,
  membershipRetryMs: 60_000,
  catchUpMs: 120_000,
  leaveGraceMs: 30_000,
}

export function groupIdFrom(groupFile: string, name: string): number | null {
  for (const line of groupFile.split('\n')) {
    const [group, , gid] = line.split(':')
    if (group === name && gid !== undefined && /^\d+$/.test(gid)) return Number(gid)
  }
  return null
}

export const realTailscale: TailscaleControl = {
  status: () => runTailscaleStatus(),
  async up(args, authKey) {
    await runTailscaleUp(args, authKey, { timeout: 90_000 })
  },
  async logout() {
    await runTailscale(['logout'], { timeout: 30_000 })
  },
  async ping(meshIp) {
    try {
      await runTailscale(['ping', '-c', '1', '--timeout', '5s', meshIp], { timeout: 15_000 })
    } catch {
      // A path that does not answer is read as not direct by the status.
    }
  },
}

// Where Tailscale's tailscaled.service keeps its state
// (`--state=/var/lib/tailscale/tailscaled.state`).
export const TAILSCALE_STATE_PATH = '/var/lib/tailscale/tailscaled.state'

export function runEtcdctl(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('etcdctl', args, { timeout: 120_000, env: { ...process.env, ETCDCTL_API: '3' } }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`etcdctl ${args.filter((a) => !a.startsWith('--')).join(' ')}: ${String(stderr).trim() || err.message}`))
      else resolve()
    })
  })
}

export function defaultFleetSystem(platform: NodeJS.Platform = process.platform): FleetSystem {
  return {
    platform,
    services: serviceManagerFor(platform),
    headscale: headscaleCli(),
    tailscale: realTailscale,
    openIndex: openIndexAdmin,
    headscaleConfigPath: HEADSCALE_CONFIG_PATH,
    headscaleTlsDir: HEADSCALE_TLS_DIR,
    headscaleDbPath: join(HEADSCALE_STATE_DIR, 'db.sqlite'),
    headscaleKeyFiles: [join(HEADSCALE_STATE_DIR, 'noise_private.key'), join(HEADSCALE_STATE_DIR, 'derp_server_private.key')],
    tailscaleStatePath: TAILSCALE_STATE_PATH,
    etcdctl: runEtcdctl,
    dns: defaultDnsProbe(),
    headscaleGroupId() {
      try {
        return groupIdFrom(readFileSync('/etc/group', 'utf8'), 'headscale')
      } catch {
        return null
      }
    },
    timing: DEFAULT_TIMING,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    fleetHttp: fleetRequest,
  }
}
