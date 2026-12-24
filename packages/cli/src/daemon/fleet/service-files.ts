// The service definitions install.sh writes for a fleet
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1 "Installing"):
//
//   hobby-etcd.service       systemd, Linux: etcd, Hobbyist's own unit
//   sh.hobbyist.etcd.plist   launchd, macOS: the same
//   hobby.service            systemd, the authority's daemon, with no Docker
//
// Headscale and tailscaled are not here: their vendors ship the units
// (headscale.service in Headscale's .deb, tailscaled.service in Tailscale's
// package and tarball, com.tailscale.tailscaled from `tailscaled
// install-system-daemon` on macOS), and the fleet uses those as they are.
//
// etcd reads every setting from `etcd.env`, as its own ETCD_* variables,
// which the daemon writes (etcd-config.ts renderEtcdEnv). The unit reads it
// with EnvironmentFile=; launchd has no EnvironmentFile, so the plist runs
// etcd through /bin/sh, which exports the file's variables and execs etcd.
// One file for both keeps the two platforms the same. Not --config-file:
// etcd takes the peer revocation list only as a flag or variable, and with
// --config-file it ignores both (the spec's amendment of 2026-12-15, item 2).
//
// This file imports nothing from the rest of the tree, because install.sh
// runs it with bun before the daemon is ever started (install-files.ts).

export const ETCD_SYSTEMD_UNIT = 'hobby-etcd.service'
export const ETCD_LAUNCHD_LABEL = 'sh.hobbyist.etcd'
export const AUTHORITY_DAEMON_UNIT = 'hobby.service'

export interface EtcdServiceOptions {
  // The etcd binary install.sh put on the box.
  etcdBin: string
  // $HOBBY_HOME/fleet/etcd/etcd.env of the daemon that runs as root.
  envFile: string
}

// No line of a unit may carry a newline or start a new directive, and the
// paths go into ExecStart unquoted, so they are held to plain characters.
function plainPath(label: string, value: string): string {
  if (!/^\/[A-Za-z0-9._/@+-]+$/.test(value)) {
    throw new Error(`${label} must be an absolute path of plain characters, got ${JSON.stringify(value)}`)
  }
  return value
}

// Installed on every fleet node, started only where etcd votes: the
// ConditionPathExists keeps a node whose daemon never wrote etcd.env (a
// non-voter, F1) from starting it at boot, and the daemon starts it with
// `systemctl enable` and `systemctl restart` once it has written one. It runs
// as root because its config, keys and data live under the root daemon's
// $HOBBY_HOME, which is mode 0700. It waits for tailscaled because it binds
// the mesh address, and keeps retrying if that address is not up yet.
export function etcdSystemdUnit(opts: EtcdServiceOptions): string {
  const bin = plainPath('etcdBin', opts.etcdBin)
  const env = plainPath('envFile', opts.envFile)
  return `# Written by install.sh for a Hobbyist fleet node (ADR 0024).
# The Hobbyist daemon writes etcd.env and starts, restarts and stops this
# unit. It supervises nothing itself.
[Unit]
Description=etcd for the Hobbyist fleet index
Documentation=https://etcd.io/docs/v3.6/
After=network-online.target tailscaled.service
Wants=network-online.target
ConditionPathExists=${env}
# Keep retrying while the mesh address is not up yet: never give up on it.
StartLimitIntervalSec=0

[Service]
Type=notify
User=root
# Every setting is an ETCD_* variable in this file (etcd-config.ts).
EnvironmentFile=${env}
ExecStart=${bin}
Restart=always
RestartSec=5s
LimitNOFILE=65536
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
`
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// The macOS twin of the unit. `Disabled` keeps launchd from loading it at
// boot until the daemon runs `launchctl enable system/sh.hobbyist.etcd`, which
// is how "installed but not started" reads on launchd. KeepAlive restarts
// it, every ThrottleInterval seconds at most, like Restart=always.
export function etcdLaunchdPlist(opts: EtcdServiceOptions & { logFile: string }): string {
  const bin = plainPath('etcdBin', opts.etcdBin)
  const env = plainPath('envFile', opts.envFile)
  const log = plainPath('logFile', opts.logFile)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by install.sh for a Hobbyist fleet node (ADR 0024). The Hobbyist
     daemon writes etcd.env and enables, kickstarts and boots out this job.
     It supervises nothing itself. launchd has no EnvironmentFile, so sh
     exports the file's ETCD_* variables and execs etcd; the two paths are
     sh's $0 and $1. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${ETCD_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>set -a; . "$0"; exec "$1"</string>
    <string>${xml(env)}</string>
    <string>${xml(bin)}</string>
  </array>
  <key>UserName</key>
  <string>root</string>
  <key>Disabled</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`
}

// The daemon's unit on the authority. scripts/hobby.service with one change
// the spec asks for (F1 "Installing"): no Requires=docker.service, since the
// authority runs no containers. It starts after tailscaled, whose mesh address
// it will listen on. HOBBY_FLEET_ROLE=authority starts the daemon in
// authority mode: the fleet listener, and no proxy, Caddy or containers
// (server.ts startDaemon).
export function authorityDaemonUnit(opts: { hobbyBin: string }): string {
  const bin = plainPath('hobbyBin', opts.hobbyBin)
  return `# Written by install.sh --fleet-authority. The daemon of a fleet's
# authority (ADR 0024). Unlike scripts/hobby.service it does not require
# docker.service: the authority runs no containers.
[Unit]
Description=Hobbyist daemon (fleet authority)
Documentation=https://hobbyist.sh/docs/
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
User=root
Environment=HOME=/root
ExecStart=${bin} daemon
Restart=on-failure
RestartSec=5s
TimeoutStopSec=90
KillSignal=SIGTERM
# The same stop and restart rules as scripts/hobby.service, which explains them.
Environment=HOBBY_SIGTERM=stop
Environment=HOBBY_FLEET_ROLE=authority
RestartForceExitStatus=75
KillMode=process
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
`
}
