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
// etcd reads everything from its config file (`--config-file`), which the
// daemon writes (etcd.ts renderEtcdConfig). That is why neither definition
// carries a flag of its own: launchd has no EnvironmentFile, and one file
// for both keeps the two platforms the same.
//
// This file imports nothing from the rest of the tree, because install.sh
// runs it with bun before the daemon is ever started (install-files.ts).

export const ETCD_SYSTEMD_UNIT = 'hobby-etcd.service'
export const ETCD_LAUNCHD_LABEL = 'sh.hobbyist.etcd'
export const AUTHORITY_DAEMON_UNIT = 'hobby.service'

export interface EtcdServiceOptions {
  // The etcd binary install.sh put on the box.
  etcdBin: string
  // $HOBBY_HOME/fleet/etcd/etcd.conf.yml of the daemon that runs as root.
  configFile: string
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
// ConditionPathExists keeps a node whose daemon never wrote the config (a
// non-voter, F1) from starting it at boot, and the daemon starts it with
// `systemctl enable` and `systemctl restart` once it has written one. It runs
// as root because its config, keys and data live under the root daemon's
// $HOBBY_HOME, which is mode 0700. It waits for tailscaled because it binds
// the mesh address, and keeps retrying if that address is not up yet.
export function etcdSystemdUnit(opts: EtcdServiceOptions): string {
  const bin = plainPath('etcdBin', opts.etcdBin)
  const config = plainPath('configFile', opts.configFile)
  return `# Written by install.sh for a Hobbyist fleet node (ADR 0024).
# The Hobbyist daemon writes the config file and starts, restarts and stops
# this unit. It supervises nothing itself.
[Unit]
Description=etcd for the Hobbyist fleet index
Documentation=https://etcd.io/docs/v3.6/
After=network-online.target tailscaled.service
Wants=network-online.target
ConditionPathExists=${config}
# Keep retrying while the mesh address is not up yet: never give up on it.
StartLimitIntervalSec=0

[Service]
Type=notify
User=root
ExecStart=${bin} --config-file ${config}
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
  const config = plainPath('configFile', opts.configFile)
  const log = plainPath('logFile', opts.logFile)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by install.sh for a Hobbyist fleet node (ADR 0024). The Hobbyist
     daemon writes the config file and enables, kickstarts and boots out this
     job. It supervises nothing itself. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${ETCD_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(bin)}</string>
    <string>--config-file</string>
    <string>${xml(config)}</string>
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
