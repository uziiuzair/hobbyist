// Everything outside the daemon that `hobby fleet init` touches, in one
// object, so the whole flow runs in a unit test against fakes with no root,
// no binaries and no service manager. Production builds it with
// defaultFleetSystem; a test sets DaemonContext.fleetSystem.

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runTailscale, runTailscaleStatus } from '../tailnet.js'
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
  up(args: string[]): Promise<void>
  logout(): Promise<void>
}

export interface FleetTiming {
  pollMs: number
  headscaleReadyMs: number
  // F2 step 2 polls BackendState for up to 30 seconds.
  meshReadyMs: number
  etcdReadyMs: number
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
  async up(args) {
    await runTailscale(['up', ...args], { timeout: 90_000 })
  },
  async logout() {
    await runTailscale(['logout'], { timeout: 30_000 })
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
