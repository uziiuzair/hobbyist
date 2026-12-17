// How the daemon asks the service manager to act on Headscale, etcd and
// tailscaled (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1
// "Installing"). They are system services that install.sh writes; the daemon
// supervises none of them. It writes their config and then asks systemd
// (`systemctl`) or launchd (`launchctl`) to start, restart or stop them.
//
// Every command goes through a CommandRunner, so a test hands in a fake and
// checks the exact commands, with no root and no service manager.

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { HobbyError } from '@hobby.sh/core'
import { ETCD_LAUNCHD_LABEL, ETCD_SYSTEMD_UNIT } from './service-files.js'

export type FleetService = 'headscale' | 'etcd' | 'tailscaled'

export interface CommandResult {
  stdout: string
  stderr: string
}

// Runs a program and resolves with its output, or rejects with an Error whose
// message carries stderr and whose `code` is the exit status (or ENOENT).
export type CommandRunner = (file: string, args: readonly string[], opts?: { timeoutMs?: number }) => Promise<CommandResult>

export const execCommand: CommandRunner = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: opts?.timeoutMs ?? 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err === null) {
        resolve({ stdout, stderr })
        return
      }
      const detail = String(stderr).trim() || String(stdout).trim()
      const wrapped = new Error(`${file} ${args.join(' ')}: ${detail || err.message}`) as Error & { code?: unknown }
      wrapped.code = (err as NodeJS.ErrnoException).code
      reject(wrapped)
    })
  })

export interface ServiceManager {
  readonly kind: 'systemd' | 'launchd'
  // Whether install.sh installed the service on this box.
  installed(service: FleetService): Promise<boolean>
  // Enabled at boot and running, without restarting it if it already runs.
  start(service: FleetService): Promise<void>
  // Enabled at boot and restarted, so it reads a config file just written.
  restart(service: FleetService): Promise<void>
  stop(service: FleetService): Promise<void>
  // The unit or plist as installed, or null when there is none. The daemon
  // reads it to know whether install.sh has written the F3 etcd service,
  // which reads etcd.env, before it moves etcd off etcd.conf.yml
  // (etcd-member.ts migrateAuthorityEtcd).
  definition(service: FleetService): Promise<string | null>
}

export const SYSTEMD_UNITS: Readonly<Record<FleetService, string>> = {
  headscale: 'headscale.service',
  etcd: ETCD_SYSTEMD_UNIT,
  tailscaled: 'tailscaled.service',
}

// Headscale has no launchd job: it runs on the authority only, a Linux box.
export const LAUNCHD_LABELS: Readonly<Partial<Record<FleetService, string>>> = {
  etcd: ETCD_LAUNCHD_LABEL,
  tailscaled: 'com.tailscale.tailscaled',
}

function failed(service: FleetService, action: string, err: unknown, logHint: string): HobbyError {
  const reason = err instanceof Error ? err.message : String(err)
  return new HobbyError('runtime_unavailable', `I could not ${action} ${service}: ${reason}`, `look at its log (${logHint}) and run this again`)
}

export function systemdServiceManager(run: CommandRunner = execCommand): ServiceManager {
  const ctl = async (service: FleetService, action: string, args: string[]): Promise<void> => {
    try {
      await run('systemctl', args, { timeoutMs: 120_000 })
    } catch (err) {
      throw failed(service, action, err, `journalctl -u ${SYSTEMD_UNITS[service]}`)
    }
  }
  return {
    kind: 'systemd',
    async installed(service) {
      try {
        await run('systemctl', ['cat', SYSTEMD_UNITS[service]])
        return true
      } catch {
        return false
      }
    },
    async start(service) {
      await ctl(service, 'start', ['enable', '--now', SYSTEMD_UNITS[service]])
    },
    async restart(service) {
      await ctl(service, 'enable', ['enable', SYSTEMD_UNITS[service]])
      await ctl(service, 'restart', ['restart', SYSTEMD_UNITS[service]])
    },
    async stop(service) {
      await ctl(service, 'stop', ['stop', SYSTEMD_UNITS[service]])
    },
    async definition(service) {
      try {
        return (await run('systemctl', ['cat', SYSTEMD_UNITS[service]])).stdout
      } catch {
        return null
      }
    },
  }
}

export const LAUNCH_DAEMONS_DIR = '/Library/LaunchDaemons'

export function launchdServiceManager(
  run: CommandRunner = execCommand,
  opts: { daemonsDir?: string; exists?: (path: string) => boolean; read?: (path: string) => string } = {}
): ServiceManager {
  const daemonsDir = opts.daemonsDir ?? LAUNCH_DAEMONS_DIR
  const exists = opts.exists ?? existsSync
  const read = opts.read ?? ((path: string) => readFileSync(path, 'utf8'))
  const labelOf = (service: FleetService): string => {
    const label = LAUNCHD_LABELS[service]
    if (label === undefined) {
      throw new HobbyError('usage', `${service} does not run on macOS`, "a fleet's authority, which runs Headscale, is a Linux box")
    }
    return label
  }
  const plistOf = (label: string): string => `${daemonsDir}/${label}.plist`
  const ctl = async (service: FleetService, action: string, args: string[]): Promise<void> => {
    try {
      await run('launchctl', args, { timeoutMs: 60_000 })
    } catch (err) {
      throw failed(service, action, err, `launchctl print system/${LAUNCHD_LABELS[service] ?? service}`)
    }
  }
  // `launchctl enable` clears the plist's Disabled key for good, and
  // bootstrap loads the job when it is not loaded already (`print` fails for
  // a job launchd does not know).
  const load = async (service: FleetService): Promise<string> => {
    const label = labelOf(service)
    await ctl(service, 'enable', ['enable', `system/${label}`])
    try {
      await run('launchctl', ['print', `system/${label}`])
    } catch {
      await ctl(service, 'load', ['bootstrap', 'system', plistOf(label)])
    }
    return label
  }
  return {
    kind: 'launchd',
    async installed(service) {
      const label = LAUNCHD_LABELS[service]
      return label !== undefined && exists(plistOf(label))
    },
    async start(service) {
      const label = await load(service)
      await ctl(service, 'start', ['kickstart', `system/${label}`])
    },
    async restart(service) {
      const label = await load(service)
      await ctl(service, 'restart', ['kickstart', '-k', `system/${label}`])
    },
    async stop(service) {
      const label = labelOf(service)
      await ctl(service, 'stop', ['bootout', `system/${label}`])
    },
    async definition(service) {
      const label = LAUNCHD_LABELS[service]
      if (label === undefined || !exists(plistOf(label))) return null
      try {
        return read(plistOf(label))
      } catch {
        return null
      }
    },
  }
}

export function serviceManagerFor(platform: NodeJS.Platform, run: CommandRunner = execCommand): ServiceManager {
  return platform === 'darwin' ? launchdServiceManager(run) : systemdServiceManager(run)
}
