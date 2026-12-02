// The operator credential (ADR 0008). One credential, no accounts, hashed
// with Argon2id, and the only two things that ever touch it are
// setOperatorPassword (which `hobby studio passwd` must call, see the task
// report for the exact CLI wiring) and the login route in routes.ts.
//
// On the argon2id-versus-scrypt decision: this task tried to add the
// `argon2` package as a real dependency before writing a single line here.
// It installed cleanly and its prebuilt native binding loaded and ran
// (verified against `argon2.hash`/`argon2.verify` directly, and prebuilds
// exist for linux-x64, the real deployment target, not just this dev
// machine's darwin-arm64). Because it installed and worked, this file uses
// it directly and does NOT fall back to node:crypto's scrypt: the brief's
// instruction was to substitute scrypt only if argon2 failed to install, not
// to hedge when it does not fail. State this plainly in the report: there is
// no scrypt code path in this file to review, because the fallback was never
// triggered.

import { HobbyError, type Paths } from '@hobby.sh/core'
import { hashPassword, MIN_PASSWORD_LENGTH } from '@hobby.sh/identity'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The hashing itself lives in @hobby.sh/identity (password.ts), so the
// operator credential, API tokens and account passwords share one argon2id
// configuration. Re-exported here because every existing caller imports these
// names from this file.
export { DUMMY_CREDENTIAL_HASH, hashPassword, verifyPassword } from '@hobby.sh/identity'

function credentialPath(paths: Paths): string {
  return join(paths.home, 'studio-credential')
}

export function hasOperatorCredential(paths: Paths): boolean {
  return existsSync(credentialPath(paths))
}

// Reads the raw stored argon2 hash, or null if `hobby studio passwd` has
// never been run. Never throws for "not set yet": that is the expected
// state of a fresh install, not an error.
export function readOperatorCredential(paths: Paths): string | null {
  const path = credentialPath(paths)
  if (!existsSync(path)) {
    return null
  }
  return readFileSync(path, 'utf8').trim()
}

// mode is only honored by writeFileSync when the file does not already
// exist (POSIX open() ignores the mode argument on an existing inode), so a
// second `hobby studio passwd` run rewriting the same path would silently
// keep whatever permissions the file already had without the explicit
// chmodSync below. Owner-only, always, on every write: this file holds the
// one secret that gates the largest surface in the project.
function writeOperatorCredential(paths: Paths, hash: string): void {
  const path = credentialPath(paths)
  writeFileSync(path, `${hash}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
}

// The floor on the operator password's length (issue #127), shared with
// account passwords: one constant, in @hobby.sh/identity.
export { MIN_PASSWORD_LENGTH }

// The single function that can create or change the operator credential
// (ADR 0008: "can only be created or changed by running `hobby studio
// passwd` on the box"). Nothing reachable over the network calls this; see
// the task report for exactly what the CLI's `hobby studio passwd` verb
// must call and where paths.home is expected to already exist (`hobby init`
// creates it, same precondition cmdInit/cmdDaemon already have).
export async function setOperatorPassword(paths: Paths, plain: string): Promise<void> {
  if (plain.length === 0) {
    throw new HobbyError('usage', 'password must not be empty')
  }
  if (plain.length < MIN_PASSWORD_LENGTH) {
    throw new HobbyError(
      'usage',
      `password must be at least ${MIN_PASSWORD_LENGTH} characters (got ${plain.length})`,
      'this credential gates a network-exposed control plane (ADR 0008); a passphrase of a few words is fine'
    )
  }
  const hash = await hashPassword(plain)
  writeOperatorCredential(paths, hash)
}

// --- login throttling --------------------------------------------------

// A HobbyError with the one extra fact a 429 needs: how long to wait, so
// the response can carry a Retry-After header (routes.ts's sendJson reads
// it). Everything else about it is an ordinary HobbyError('too_many_attempts').
export class ThrottledError extends HobbyError {
  constructor(readonly retryAfterSeconds: number) {
    super(
      'too_many_attempts',
      `too many attempts, retry in ${retryAfterSeconds}s`,
      'each failed login or bearer token from this address doubles the wait; a successful one clears it'
    )
  }
}

interface ThrottleState {
  failures: number
  blockedUntil: number
}

const BASE_DELAY_MS = 1000
const MAX_DELAY_MS = 5 * 60_000

// A defensive cap on the number of distinct keys tracked at once. Spraying
// login attempts from many source addresses to avoid ever re-hitting a
// throttled key is a real attacker strategy; without a cap, that same spray
// would also grow this table without bound. Eviction is coarse (oldest
// insertion order, which Map preserves) rather than a real LRU, which is
// good enough for a bound whose entire job is "never grows forever," not
// "always evict the least useful entry."
const MAX_TRACKED_KEYS = 10_000

// Exponential backoff per source address (per the brief's `key`), never a
// single global counter: a global counter would let one attacker's failures
// lock out every legitimate login attempt from every other address, which
// is a denial-of-service handed to anyone who wants one. Keying state by
// `key` and only ever touching that key's entry is also what satisfies the
// brief's explicit requirement that "the backoff cannot be reset by an
// attacker simply by succeeding on a different address": succeed(key) only
// ever deletes state.get(key), never anything else in the map, so a fresh
// address starting clean has no effect on any other address's state.
//
// Shared by the password routes (login, token) and the bearer-token gate
// (studio/routes.ts's isAuthenticated, issue #118): a bogus bearer token
// counts as a failed attempt from its source address exactly as a wrong
// password does, so neither path can be used to make the daemon do argon2
// work without limit.
export class LoginThrottle {
  private readonly state = new Map<string, ThrottleState>()

  // Seconds left in the key's backoff window, or 0 when it may try now.
  retryAfterSeconds(key: string, now: number = Date.now()): number {
    const entry = this.state.get(key)
    if (entry === undefined || now >= entry.blockedUntil) {
      return 0
    }
    return Math.ceil((entry.blockedUntil - now) / 1000)
  }

  // `too_many_attempts` (429), never `unauthorized` (issue #117): the CLI
  // mapped every 401 to "invalid credentials", so a throttled user with the
  // right password was told it was wrong. The wait is in the message, where
  // every client prints it, and on the error as a number so the HTTP layer
  // can send Retry-After.
  check(key: string, now: number = Date.now()): void {
    const seconds = this.retryAfterSeconds(key, now)
    if (seconds > 0) {
      throw new ThrottledError(seconds)
    }
  }

  fail(key: string, now: number = Date.now()): void {
    const entry = this.state.get(key) ?? { failures: 0, blockedUntil: 0 }
    entry.failures += 1
    const delayMs = Math.min(BASE_DELAY_MS * 2 ** (entry.failures - 1), MAX_DELAY_MS)
    entry.blockedUntil = now + delayMs

    if (!this.state.has(key) && this.state.size >= MAX_TRACKED_KEYS) {
      const oldestKey = this.state.keys().next().value
      if (oldestKey !== undefined) {
        this.state.delete(oldestKey)
      }
    }
    this.state.set(key, entry)
  }

  // check() and fail() with nothing in between, for a caller about to run an
  // await (the argon2 verify) whose outcome it does not know yet. Every
  // attempt counts the moment it starts, so concurrent attempts see each
  // other; a correct password then clears the key with succeed().
  reserve(key: string, now: number = Date.now()): void {
    this.check(key, now)
    this.fail(key, now)
  }

  succeed(key: string): void {
    this.state.delete(key)
  }

  // --- per account ------------------------------------------------------
  //
  // The key above is where a request came from. That is the wrong key when
  // everyone arrives from one address: behind `tailscale serve`, or an ssh
  // tunnel, there is no front door secret and every person in an org is
  // 127.0.0.1, so one person's typos would lock out all of them. Account
  // sign-in is therefore also keyed by the email being tried, and this key
  // only ever delays. It never refuses, because refusing by email would hand
  // anyone who knows a colleague's address a way to lock them out.
  //
  // The delay depends only on how many times this email has failed, whether
  // or not an account exists for it, so it says nothing about which emails
  // are real.
  private readonly accounts = new Map<string, number>()

  accountDelayMs(email: string): number {
    const failures = this.accounts.get(email.trim().toLowerCase()) ?? 0
    if (failures === 0) {
      return 0
    }
    return Math.min(ACCOUNT_BASE_DELAY_MS * 2 ** (failures - 1), ACCOUNT_MAX_DELAY_MS)
  }

  accountFail(email: string): void {
    const key = email.trim().toLowerCase()
    if (!this.accounts.has(key) && this.accounts.size >= MAX_TRACKED_KEYS) {
      const oldest = this.accounts.keys().next().value
      if (oldest !== undefined) {
        this.accounts.delete(oldest)
      }
    }
    this.accounts.set(key, (this.accounts.get(key) ?? 0) + 1)
  }

  accountSucceed(email: string): void {
    this.accounts.delete(email.trim().toLowerCase())
  }
}

const ACCOUNT_BASE_DELAY_MS = 250
const ACCOUNT_MAX_DELAY_MS = 5000
