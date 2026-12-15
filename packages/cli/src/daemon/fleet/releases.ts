// The versions of Headscale, etcd and Tailscale a fleet runs, and the
// SHA-256 of every file install.sh downloads for them
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1 "Installing"
// and F8 "Versions"). install.sh reads this file and refuses a download whose
// checksum does not match. The daemon never downloads anything.
//
// Every checksum below was taken from the project's own published list and
// checked against a download on 2026-12-15:
//
//   headscale  checksums.txt on github.com/juanfont/headscale/releases/tag/v0.29.7
//   etcd       SHA256SUMS on github.com/etcd-io/etcd/releases/tag/v3.6.17
//   tailscale  the .sha256 beside each tarball on pkgs.tailscale.com/stable/
//
// Moving a version means replacing its checksums from the same places. etcd
// moves at most one minor version per Hobbyist release (F8), and Headscale and
// the Tailscale range move together.
//
// This file imports nothing, because install.sh runs it with bun on a box
// that may not have built the rest of the tree yet.

export type FleetOs = 'linux' | 'darwin'
export type FleetArch = 'amd64' | 'arm64'
export type Platform = `${FleetOs}-${FleetArch}`

export interface ReleaseAsset {
  url: string
  // The file name the URL ends in, which is also what install.sh saves it as.
  file: string
  sha256: string
}

export interface PinnedRelease {
  version: string
  assets: Partial<Record<Platform, ReleaseAsset>>
}

function github(repo: string, tag: string, file: string, sha256: string): ReleaseAsset {
  return { url: `https://github.com/${repo}/releases/download/${tag}/${file}`, file, sha256 }
}

// Headscale runs on the authority only, which is a Linux box (F1). Its .deb
// ships headscale.service, /etc/headscale/config.yaml and the headscale user.
export const HEADSCALE: PinnedRelease = {
  version: '0.29.7',
  assets: {
    'linux-amd64': github('juanfont/headscale', 'v0.29.7', 'headscale_0.29.7_linux_amd64.deb', 'd230c5fc8db06cf1868f4ec0077b89e5e2ccf3b22a3259efa6d080db2d5f921c'),
    'linux-arm64': github('juanfont/headscale', 'v0.29.7', 'headscale_0.29.7_linux_arm64.deb', 'a68f258a2a13a87321671f8cc613500986ffc40d0d2eacfdbf0b890b8b94227e'),
  },
}

// etcd, etcdctl and etcdutl, run as a binary on the host on Linux and macOS
// alike so it can bind the mesh address (F1). v3.6.17 is the version every F0
// check ran on.
export const ETCD: PinnedRelease = {
  version: '3.6.17',
  assets: {
    'linux-amd64': github('etcd-io/etcd', 'v3.6.17', 'etcd-v3.6.17-linux-amd64.tar.gz', '5c6365e03d0c81f605458f3f9a115f6daaebca08d1fb42d3ab0f1a38fd30909c'),
    'linux-arm64': github('etcd-io/etcd', 'v3.6.17', 'etcd-v3.6.17-linux-arm64.tar.gz', 'cb49ad3c3a722957c8ddfd77870539f7db89d00c2a970c014dead2cb62792814'),
    'darwin-amd64': github('etcd-io/etcd', 'v3.6.17', 'etcd-v3.6.17-darwin-amd64.zip', '557eb3c79fe125851cb0fe70f83e430bffbe7554708254ce7aead3135ed7a10a'),
    'darwin-arm64': github('etcd-io/etcd', 'v3.6.17', 'etcd-v3.6.17-darwin-arm64.zip', '8a133f870071370311a031f3bfda1d4c0bbfe1d73c53e23223b0363957813d76'),
  },
}

// Tailscale's static Linux tarballs, which carry tailscale, tailscaled and
// Tailscale's own systemd/tailscaled.service and tailscaled.defaults. install.sh
// installs this pinned build only when the box has no tailscale; a tailscale
// already installed is refused below TAILSCALE_RANGE.min and kept otherwise,
// with a warning above TAILSCALE_RANGE.newestTested. On macOS there is no
// tarball: the operator installs Tailscale's open-source tailscaled and
// install.sh checks its version the same way.
export const TAILSCALE: PinnedRelease = {
  version: '1.104.7',
  assets: {
    'linux-amd64': {
      url: 'https://pkgs.tailscale.com/stable/tailscale_1.104.7_amd64.tgz',
      file: 'tailscale_1.104.7_amd64.tgz',
      sha256: 'e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c',
    },
    'linux-arm64': {
      url: 'https://pkgs.tailscale.com/stable/tailscale_1.104.7_arm64.tgz',
      file: 'tailscale_1.104.7_arm64.tgz',
      sha256: 'd6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484',
    },
  },
}

// The Tailscale clients the pinned Headscale is known to take. The minimum is
// what the F0 local run found Headscale v0.29.7 accepting (1.80.0 joins,
// 1.78.1 is refused), and a client below it is refused. The newest tested is
// the newest client any F0 check ran. A newer client is untested against this
// Headscale rather than known to fail, and Tailscale's own packages update
// themselves past any pin, so it is kept with a warning, not refused (the
// spec's amendment of 2026-12-15).
export const TAILSCALE_RANGE = { min: '1.80.0', newestTested: '1.104.7' } as const

function parseVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (match === null) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === null || right === null) throw new Error(`not a version: ${left === null ? a : b}`)
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] as number) - (right[i] as number)
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  return 0
}

// What install.sh and a node make of a tailscale version.
//
//   supported         from the minimum to the newest tested, inclusive
//   newer-than-tested above the newest tested: kept, with a warning
//   too-old           below the minimum: refused
//   unknown           not a version at all: refused
export type TailscaleVersionCheck = 'supported' | 'newer-than-tested' | 'too-old' | 'unknown'

// `tailscale version` prints the version on its first line, sometimes with a
// build suffix (1.104.7-t1234abcd).
export function checkTailscaleVersion(version: string): TailscaleVersionCheck {
  if (parseVersion(version) === null) return 'unknown'
  if (compareVersions(version, TAILSCALE_RANGE.min) < 0) return 'too-old'
  if (compareVersions(version, TAILSCALE_RANGE.newestTested) > 0) return 'newer-than-tested'
  return 'supported'
}

// Whether a fleet takes this tailscale at all, warning or not.
export function tailscaleVersionSupported(version: string): boolean {
  const check = checkTailscaleVersion(version)
  return check === 'supported' || check === 'newer-than-tested'
}

export function platformOf(os: string, arch: string): Platform | null {
  const o = os === 'Linux' || os === 'linux' ? 'linux' : os === 'Darwin' || os === 'darwin' ? 'darwin' : null
  const a = arch === 'x86_64' || arch === 'amd64' || arch === 'x64' ? 'amd64' : arch === 'aarch64' || arch === 'arm64' ? 'arm64' : null
  return o === null || a === null ? null : `${o}-${a}`
}

const SAFE = /^[A-Za-z0-9._:/+-]+$/

// Shell assignments for install.sh, which evals them. Every value is checked
// against a narrow character set first, so nothing in this file can turn
// into shell syntax. A tool with no build for the platform gets empty
// values, and install.sh decides what that means.
export function shellAssignments(platform: Platform): string {
  const lines: string[] = []
  const put = (name: string, value: string): void => {
    if (value !== '' && !SAFE.test(value)) throw new Error(`unsafe value for ${name}: ${value}`)
    lines.push(`${name}='${value}'`)
  }
  for (const [prefix, release] of [
    ['HEADSCALE', HEADSCALE],
    ['ETCD', ETCD],
    ['TAILSCALE', TAILSCALE],
  ] as const) {
    const asset = release.assets[platform]
    put(`${prefix}_VERSION`, release.version)
    put(`${prefix}_URL`, asset?.url ?? '')
    put(`${prefix}_FILE`, asset?.file ?? '')
    put(`${prefix}_SHA256`, asset?.sha256 ?? '')
  }
  put('TAILSCALE_MIN', TAILSCALE_RANGE.min)
  put('TAILSCALE_TESTED', TAILSCALE_RANGE.newestTested)
  return `${lines.join('\n')}\n`
}
