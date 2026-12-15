// Which of Better Auth's own endpoints are reachable at all.
//
// The library ships far more routes than Hobbyist uses: signup, social
// sign-in, emailed resets, self-service organizations and invitations. Each
// is a door. So nothing reaches the library unless it is on ALLOWED_ENDPOINTS,
// and every other endpoint the library has is written out on
// REFUSED_ENDPOINTS. Two lists, not one, because of what an upgrade does: a
// new library endpoint is on neither, and test/handler.test.ts fails until a
// person decides which list it belongs on. An upgrade cannot open a door
// quietly.
//
// Entries are "METHOD /path", the path relative to /identity, exactly as the
// library names it. Matching is on the method and the whole path. There is no
// prefix match anywhere in this file, on purpose: a gate that reads a path
// differently from the thing that routes it is how the bypass fixed in
// packages/cli/src/daemon/studio/routes.ts (pathSegments) happened.

// As of Phase B the daemon does not mount handler.ts at all: it serves one
// identity route, sign-in, through its own handler
// (packages/cli/src/daemon/studio/routes.ts, accountSignInHandler), which
// owns the throttle. So ALLOWED_ENDPOINTS is not yet a list of what the
// network can reach. It is what handler.ts would pass through if mounted,
// which Phase D does for the OpenID Connect endpoints. Anything added to it
// before then must be mounted behind the daemon's throttle, never bare.

import type { Identity } from './identity.js'

export const ALLOWED_ENDPOINTS: readonly string[] = [
  'POST /sign-in/email',
  'POST /sign-out',
  // GET only. The library also answers POST /get-session, which is refused
  // below: one way to ask is enough.
  'GET /get-session',
  'POST /change-password',
]

export const REFUSED_ENDPOINTS: readonly string[] = [
  // Signup and anything that creates or deletes an account from the network.
  'POST /sign-up/email',
  'POST /delete-user',
  'GET /delete-user/callback',
  // Changes to an account that Hobbyist makes on the box or through its own
  // routes, never through the library's.
  'POST /update-user',
  'POST /change-email',
  'POST /update-session',
  'POST /verify-password',
  // Emailed flows. No mail is ever sent (ADR 0008, kept by ADR 0026).
  'POST /request-password-reset',
  'POST /reset-password',
  'GET /reset-password/:token',
  'POST /send-verification-email',
  'GET /verify-email',
  // Signing in with another provider. Not offered.
  'POST /sign-in/social',
  'GET /callback/:id',
  'POST /callback/:id',
  'POST /link-social',
  'POST /unlink-account',
  'GET /list-accounts',
  'GET /account-info',
  'POST /get-access-token',
  'POST /refresh-token',
  // Session management Hobbyist does not expose yet.
  'POST /get-session',
  'GET /list-sessions',
  'POST /revoke-session',
  'POST /revoke-sessions',
  'POST /revoke-other-sessions',
  // The library's own pages.
  'GET /ok',
  'GET /error',
  // The organization plugin. The org is made by a command on the box, and
  // people are added by an admin through Hobbyist's own routes.
  'POST /organization/create',
  'POST /organization/update',
  'POST /organization/delete',
  'POST /organization/check-slug',
  'POST /organization/set-active',
  'POST /organization/leave',
  'GET /organization/list',
  'GET /organization/get-organization',
  'GET /organization/get-full-organization',
  'GET /organization/get-active-member',
  'GET /organization/get-active-member-role',
  'GET /organization/list-members',
  'POST /organization/remove-member',
  'POST /organization/update-member-role',
  'POST /organization/has-permission',
  'POST /organization/invite-member',
  'POST /organization/accept-invitation',
  'POST /organization/reject-invitation',
  'POST /organization/cancel-invitation',
  'GET /organization/get-invitation',
  'GET /organization/list-invitations',
  'GET /organization/list-user-invitations',
]

interface LibraryEndpoint {
  path?: unknown
  options?: { method?: unknown }
}

// Every endpoint the library has with the plugins this box loads, read from
// the library itself and not from its documentation.
export function listLibraryEndpoints(identity: Identity): string[] {
  const found = new Set<string>()
  for (const value of Object.values(identity.auth.api as Record<string, unknown>)) {
    const endpoint = value as LibraryEndpoint | null
    if (endpoint === null || typeof endpoint.path !== 'string') {
      continue
    }
    const methods = endpoint.options?.method
    const list = Array.isArray(methods) ? methods : [methods]
    for (const method of list) {
      // An endpoint with no stated method would answer anything. Named with
      // a star so it lands on neither list and the test stops the build.
      found.add(`${typeof method === 'string' ? method : '*'} ${endpoint.path}`)
    }
  }
  return [...found].sort()
}

function matches(entry: string, method: string, segments: string[]): boolean {
  const space = entry.indexOf(' ')
  if (entry.slice(0, space) !== method) {
    return false
  }
  const pattern = entry
    .slice(space + 1)
    .split('/')
    .filter((part) => part.length > 0)
  if (pattern.length !== segments.length) {
    return false
  }
  return pattern.every((part, index) => part.startsWith(':') || part === segments[index])
}

// segments are the normalized path segments after "identity".
export function isAllowedEndpoint(method: string, segments: string[]): boolean {
  if (segments.length === 0) {
    return false
  }
  return ALLOWED_ENDPOINTS.some((entry) => matches(entry, method, segments))
}
