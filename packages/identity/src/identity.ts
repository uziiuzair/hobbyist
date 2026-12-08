// Better Auth, configured the one way Hobbyist uses it, on its own database.
//
// Everything here follows docs/identity/research/2026-12-01-better-auth-gate.md
// ("Configuration that worked"). The version is pinned exactly in
// package.json because accounts.ts reaches into the library's internal
// adapter, which is not a public interface.
//
// What is deliberately off: signup (no route creates an account), the
// library's own rate limiter (the daemon's LoginThrottle is the one source of
// truth for who is calling), cookie caching of session data (a removed person
// must be refused on their next request), and people creating organizations.

import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { organization } from 'better-auth/plugins'
import { HobbyError, openRawDatabase, type Paths } from '@hobby.sh/core'
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from './password.js'
import { loadOrCreateSecret } from './secret.js'

// The name of the cookie an account session rides in. See `advanced` below
// for why it is spelled out.
export const ACCOUNT_SESSION_COOKIE = '__Host-hobby_account_session'

// Under this path on the network listener, and nowhere else.
export const IDENTITY_BASE_PATH = '/identity'

// Twelve hours, matching nothing in particular yet: the operator session's
// idle timeout is the number to match, and Task B6 brings them together.
const SESSION_SECONDS = 60 * 60 * 12

export interface IdentityOptions {
  paths: Paths
  // The origin people reach the box on, with no path: https://hobby.acme.com.
  // Stored configuration, never taken from a request.
  baseUrl: string
  trustedOrigins?: string[]
  // The clock one-time links expire by. Production leaves it out. A test
  // passes its own so it can let a day go by.
  now?: () => Date
}

// A plugin of our own, for one thing: it gives identity.db a table for the
// record of changes (changes.ts), created and upgraded by the same
// migrations as every other table. It adds no routes and no behaviour.
const accessLog = {
  id: 'hobby-access-log',
  schema: {
    accessChange: {
      fields: {
        at: { type: 'string', required: true },
        by: { type: 'string', required: true },
        byName: { type: 'string', required: true },
        about: { type: 'string', required: true },
        aboutName: { type: 'string', required: true },
        what: { type: 'string', required: true },
        before: { type: 'string', required: true },
        after: { type: 'string', required: true },
      },
    },
  },
} as const

function buildAuth(database: unknown, baseUrl: string, secret: string, trustedOrigins: string[]) {
  return betterAuth({
    // The runtime's own sqlite object: Better Auth picks its driver from it.
    database: database as never,
    baseURL: baseUrl,
    basePath: IDENTITY_BASE_PATH,
    secret,
    trustedOrigins,
    logger: { disabled: true },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      password: {
        hash: (password) => hashPassword(password),
        verify: ({ hash, password }) => verifyPassword(password, hash),
      },
    },
    user: {
      additionalFields: {
        // input: false means no request body can set it. Only accounts.ts does.
        isAdmin: { type: 'boolean', required: false, defaultValue: false, input: false },
        // Whether this person may use the CLI and Studio, as a small JSON
        // record (policy.ts). A record and not a boolean so it can later
        // narrow by project or by kind of action without a new column.
        cliPolicy: { type: 'string', required: false, input: false },
        // When this account's admin flag last changed, as an ISO time. Read
        // by people.ts to hold back a password reset for someone who was an
        // admin until recently.
        adminChangedAt: { type: 'string', required: false, input: false },
      },
    },
    rateLimit: { enabled: false },
    session: { cookieCache: { enabled: false }, expiresIn: SESSION_SECONDS },
    advanced: {
      cookiePrefix: 'hobby',
      // The session cookie is named by hand, below, so that it can start
      // __Host-. A browser only accepts that prefix on a cookie that is
      // Secure, has Path=/ and has no Domain, which means no other hostname
      // can set it: not a sibling subdomain, and not an app this same box
      // serves. The operator cookie is __Host- for that reason
      // (packages/cli/src/daemon/studio/session.ts), and design 17.2 asks
      // for the same here.
      //
      // useSecureCookies has to be false to get it: when true, the library
      // puts __Secure- in front of every name, this one included, and
      // __Secure- allows a Domain. Secure is set on every cookie by the
      // default attributes instead, including on http://127.0.0.1.
      useSecureCookies: false,
      defaultCookieAttributes: { sameSite: 'strict', httpOnly: true, secure: true },
      cookies: {
        session_token: {
          name: ACCOUNT_SESSION_COOKIE,
          attributes: { path: '/', sameSite: 'strict', httpOnly: true, secure: true },
        },
      },
      // The library compares a request's Origin with one configured origin.
      // Until the box's address is stored (Phase D of the plan) there is no
      // one origin to configure: Studio is reached on loopback, through the
      // front door, or over a tailnet. The daemon's own check
      // (refuseCrossOrigin in packages/cli/src/daemon/studio/routes.ts)
      // compares Origin with the host each request was addressed to, runs in
      // front of every request that gets here, and is the check that already
      // guards SQL as superuser. Anything that mounts this package without
      // that check in front of it is open to cross-site requests.
      disableCSRFCheck: true,
      disableOriginCheck: true,
    },
    plugins: [organization({ allowUserToCreateOrganization: false }), accessLog],
  })
}

export type Auth = ReturnType<typeof buildAuth>

export interface Identity {
  readonly auth: Auth
  readonly baseUrl: string
  now(): Date
  close(): void
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
}

function tightenModes(paths: Paths): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const file = paths.identityDbPath + suffix
    if (existsSync(file)) {
      chmodSync(file, 0o600)
    }
  }
}

export async function createIdentity(opts: IdentityOptions): Promise<Identity> {
  let url: URL
  try {
    url = new URL(opts.baseUrl)
  } catch {
    throw new HobbyError('usage', `the identity base URL is not a URL: ${opts.baseUrl}`)
  }
  if (url.protocol !== 'https:' && !isLoopbackHttp(url)) {
    throw new HobbyError(
      'usage',
      `the identity base URL must be https: ${opts.baseUrl}`,
      'session cookies are only safe over https. Plain http is accepted on 127.0.0.1 and localhost alone'
    )
  }
  const baseUrl = url.origin

  // Before the database is opened, so a box whose secret went missing is
  // refused without the open creating or touching anything.
  const secret = loadOrCreateSecret(opts.paths)

  mkdirSync(opts.paths.home, { recursive: true, mode: 0o700 })
  const database = openRawDatabase(opts.paths.identityDbPath) as { close(): void }
  tightenModes(opts.paths)

  const auth = buildAuth(database, baseUrl, secret, [baseUrl, ...(opts.trustedOrigins ?? [])])

  const migrations = await getMigrations(auth.options)
  await migrations.runMigrations()
  // Migrating is what creates the -wal and -shm files, so again.
  tightenModes(opts.paths)

  return {
    auth,
    baseUrl,
    now: opts.now ?? (() => new Date()),
    close: () => database.close(),
  }
}
