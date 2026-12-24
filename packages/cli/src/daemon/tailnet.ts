// Tailnet detection for connection strings. The proxy already answers on
// the tailnet interface because startPgProxy binds 0.0.0.0 (verified in
// docs/proxy/research/2026-08-13-postgres-over-tailnet.md); the only thing
// missing was telling the user the address. This asks the host's own
// `tailscale` CLI, the BYO model from that doc: Hobbyist never manages
// tailscaled, it only notices one.

import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// `tailscale status --json` prints BackendState and Self.DNSName. DNSName
// arrives with a trailing dot (a DNS FQDN, `box.tail1234.ts.net.`), which
// psql would technically accept but no one writes by hand, so it is
// stripped. Anything short of a running backend with a non-empty name is
// null: NeedsLogin, Stopped, a Self-less reply, or output that is not JSON
// at all (a PATH shim printing an error, say).
export function parseTailscaleStatus(stdout: string): string | null {
  let status: unknown
  try {
    status = JSON.parse(stdout)
  } catch {
    return null
  }
  if (typeof status !== 'object' || status === null) return null
  const record = status as { BackendState?: unknown; Self?: { DNSName?: unknown } }
  if (record.BackendState !== 'Running') return null
  const dnsName = record.Self?.DNSName
  if (typeof dnsName !== 'string' || dnsName === '') return null
  return dnsName.endsWith('.') ? dnsName.slice(0, -1) : dnsName
}

// The macOS app installs the CLI at /usr/local/bin (Homebrew's Apple
// Silicon prefix is /opt/homebrew/bin), and Linux packages use /usr/bin.
// A daemon started by launchd or systemd gets a minimal PATH that may hold
// none of them, so the bare name is tried first and the known homes after.
// The DNSName parser above answers "what should a connection string say".
// Binding needs an address, not a name: MagicDNS may be off, and a listener
// should not depend on the resolver of the machine it is running on.
// Self.TailscaleIPs is ordered v4 first, which is what we want to bind.
export function parseTailscaleIp(stdout: string): string | null {
  let status: unknown
  try {
    status = JSON.parse(stdout)
  } catch {
    return null
  }
  if (typeof status !== 'object' || status === null) return null
  const self = (status as { Self?: unknown }).Self
  if (typeof self !== 'object' || self === null) return null
  const ips = (self as { TailscaleIPs?: unknown }).TailscaleIPs
  if (!Array.isArray(ips)) return null
  for (const ip of ips) {
    if (typeof ip === 'string' && ip.includes('.')) return ip
  }
  return null
}

// Last is the macOS app's own executable, which is the CLI when run with
// arguments. The app does not put `tailscale` on the PATH unless asked to,
// so on most Macs this is the only candidate that answers.
const TAILSCALE_CANDIDATES = [
  'tailscale',
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
]

// The way a candidate is run, injectable so the search order can be tested
// without a real binary. Production passes nothing and gets execFile.
export type TailscaleExec = (
  file: string,
  args: string[],
  opts: { timeout: number },
  done: (err: Error | null, stdout: string, stderr?: string) => void
) => void

const realExec: TailscaleExec = (file, args, opts, done) => {
  execFile(file, args, opts, (err, stdout, stderr) => done(err, stdout, stderr))
}

// Every occurrence of each secret in `text`, replaced. For anything that
// may reach a person or a log beside a secret this process holds.
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join('[redacted]')
  }
  return out
}

// Why a tailscale command failed, from what it wrote to stderr and how it
// ended. Never from the error execFile gives: its message and its `cmd` are
// the whole command line, arguments included, and an argument may be a
// secret or the path of one (the review of 2026-12-24, S1).
function commandFailure(args: readonly string[], err: Error, stderr: string | undefined): Error {
  const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
  const said = (stderr ?? '').trim()
  const ended = e.killed === true ? 'it was stopped after its time ran out' : typeof e.code === 'number' ? `exit code ${e.code}` : typeof e.signal === 'string' ? `signal ${e.signal}` : typeof e.code === 'string' ? e.code : 'it failed'
  return new Error(`tailscale ${args[0] ?? ''} failed: ${said.length > 0 ? said : ended}`)
}

export function runTailscaleStatus(exec: TailscaleExec = realExec): Promise<string> {
  let attempt = 0
  const tryNext = (resolve: (v: string) => void, reject: (e: Error) => void): void => {
    const candidate = TAILSCALE_CANDIDATES[attempt]
    if (candidate === undefined) {
      reject(new Error('no tailscale binary found'))
      return
    }
    attempt++
    exec(candidate, ['status', '--json'], { timeout: 2000 }, (err, stdout) => {
      if (err === null) resolve(stdout)
      else tryNext(resolve, reject)
    })
  }
  return new Promise(tryNext)
}

// Runs any `tailscale` subcommand through the same candidates as
// runTailscaleStatus, for the one place the daemon drives tailscaled rather
// than noticing it: a fleet node's `tailscale up` (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F1 step 4 and F2 step 2). Unlike the status probe it moves to the next
// candidate only when a binary is missing: a `tailscale up` that ran and
// failed is an answer, and trying it again elsewhere would hide it.
export function runTailscale(args: string[], opts: { exec?: TailscaleExec; timeout?: number } = {}): Promise<string> {
  const exec = opts.exec ?? realExec
  const timeout = opts.timeout ?? 2000
  let attempt = 0
  const tryNext = (resolve: (v: string) => void, reject: (e: Error) => void): void => {
    const candidate = TAILSCALE_CANDIDATES[attempt]
    if (candidate === undefined) {
      reject(new Error('no tailscale binary found'))
      return
    }
    attempt++
    exec(candidate, args, { timeout }, (err, stdout, stderr) => {
      if (err === null) resolve(stdout)
      else if ((err as NodeJS.ErrnoException).code === 'ENOENT') tryNext(resolve, reject)
      else reject(commandFailure(args, err, stderr))
    })
  }
  return new Promise(tryNext)
}

// `tailscale up` with a pre-auth key that is never an argument, so it is in
// no process list and no error. The key goes into a 0600 file in a new 0700
// directory, the CLI is given `--auth-key=file:<path>` (its own flag: "if it
// begins with "file:", then it's a path to a file containing the authkey",
// checked against the pinned 1.104.7), and the file is removed whatever
// happens. What tailscale says on failure is scrubbed of the key as well.
export async function runTailscaleUp(args: string[], authKey: string, opts: { exec?: TailscaleExec; timeout?: number; tmpDir?: string } = {}): Promise<string> {
  const dir = mkdtempSync(join(opts.tmpDir ?? tmpdir(), 'hobby-authkey-'))
  const file = join(dir, 'key')
  try {
    chmodSync(dir, 0o700)
    writeFileSync(file, `${authKey}\n`, { mode: 0o600, flag: 'wx' })
    return await runTailscale(['up', ...args, `--auth-key=file:${file}`], opts)
  } catch (err) {
    throw new Error(redactSecrets(err instanceof Error ? err.message : String(err), [authKey]))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Cached because the caller is a daemon route: a Studio page or an MCP
// agent asking for a handful of connection strings should cost one exec,
// not one per string. Null is cached too, deliberately: a box with no
// tailscale should not pay a five-candidate spawn cascade on every
// request. 30 seconds means a freshly started tailscaled shows up within
// half a minute, which matches how often anyone joins a tailnet.
const DEFAULT_TTL_MS = 30_000

export function createTailnetDetector(opts?: {
  run?: () => Promise<string>
  ttlMs?: number
  now?: () => number
}): () => Promise<string | null> {
  const run = opts?.run ?? (() => runTailscaleStatus())
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS
  const now = opts?.now ?? Date.now
  let cached: { value: string | null; at: number } | null = null
  return async () => {
    if (cached !== null && now() - cached.at < ttlMs) return cached.value
    let value: string | null
    try {
      value = parseTailscaleStatus(await run())
    } catch {
      value = null
    }
    cached = { value, at: now() }
    return value
  }
}
