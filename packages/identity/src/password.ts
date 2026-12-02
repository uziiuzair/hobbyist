// The one argon2id configuration on the box. The operator password, API
// tokens (packages/cli/src/daemon/studio/auth.ts re-exports these) and every
// account password are hashed here, so there is no second set of cost
// parameters to drift.
//
// Argon2id is the hybrid OWASP recommends for a server-side password hash.
// Cost parameters are the package's own defaults (64 MiB memory, time cost 3,
// parallelism 4), which exceed OWASP's stated minimum (19 MiB, t=2, p=1).

import argon2 from 'argon2'

type HashOptions = NonNullable<Parameters<typeof argon2.hash>[1]>

const ARGON2_OPTIONS: HashOptions = { type: argon2.argon2id }

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, ARGON2_OPTIONS)
}

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  try {
    return await argon2.verify(stored, plain)
  } catch {
    // argon2.verify throws on a malformed hash string rather than returning
    // false. A login attempt must never be able to turn that into a 500.
    return false
  }
}

// A real argon2id hash of a fixed, unguessable dummy password, computed once
// with the same options as hashPassword. Used so a login attempt against
// nothing (no credential, no such account) pays the same cost as one against
// something: ADR 0008 requires that a login failure never reveal which.
export const DUMMY_CREDENTIAL_HASH =
  '$argon2id$v=19$m=65536,p=4,t=3$/uh4FnbUEywIgWyHIMscew$WCiZZbOlwIAODlCuN2glT+Qkfa9MxgxoZFGDpDjNvBU'

// 12, not the 8 older guidance suggests: a network-exposed login is the whole
// protection, so length, the factor that matters against offline guessing, is
// required. No composition rules, per NIST SP 800-63B.
export const MIN_PASSWORD_LENGTH = 12
