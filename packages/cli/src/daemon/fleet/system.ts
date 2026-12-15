// Everything outside the daemon that `hobby fleet init` touches, in one
// object, so the whole flow runs in a unit test against fakes with no root,
// no binaries and no service manager. Production builds it with
// defaultFleetSystem; a test sets DaemonContext.fleetSystem.

import { readFileSync } from 'node:fs'
import { runTailscale, runTailscaleStatus } from '../tailnet.js'
import { HEADSCALE_CONFIG_PATH, HEADSCALE_TLS_DIR, headscaleCli, type HeadscaleClient } from './headscale.js'
import { openIndexAdmin, type OpenIndexAdmin } from './index-client.js'
import { serviceManagerFor, type ServiceManager } from './services.js'

// The two things the daemon does with tailscaled: read its status, and run
// `tailscale up` once (F1 step 4). Both through tailnet.ts.
export interface TailscaleControl {
  // `tailscale status --json`, raw.
  status(): Promise<string>
  up(args: string[]): Promise<void>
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
  // The group the vendor unit runs Headscale as, which must be able to read
  // an operator-provided key. Null when Headscale is not installed.
  headscaleGroupId(): number | null
  timing: FleetTiming
  sleep(ms: number): Promise<void>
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
    headscaleGroupId() {
      try {
        return groupIdFrom(readFileSync('/etc/group', 'utf8'), 'headscale')
      } catch {
        return null
      }
    },
    timing: DEFAULT_TIMING,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}
