// The per-install secret Better Auth signs sessions and encrypts its signing
// key with. One file in HOBBY_HOME, mode 0600.
//
// The rule this file exists for: if identity.db is there and the secret is
// not, refuse. Better Auth itself constructs and serves happily with a wrong
// or missing secret (docs/identity/research/2026-12-01-better-auth-gate.md,
// check 16), and minting a fresh one would quietly orphan every session and
// the encrypted signing key. A person who restored identity.db without the
// secret needs to be told, not helped into a worse state.

import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { HobbyError, type Paths } from '@hobby.sh/core'

const SECRET_PATTERN = /^[0-9a-f]{64}$/

export function loadOrCreateSecret(paths: Paths): string {
  if (existsSync(paths.identitySecretPath)) {
    const secret = readFileSync(paths.identitySecretPath, 'utf8').trim()
    if (!SECRET_PATTERN.test(secret)) {
      throw new HobbyError(
        'conflict',
        `the identity secret at ${paths.identitySecretPath} is not what I wrote there`,
        'restore that file from your copy. I will not replace it, because every account session depends on it'
      )
    }
    // Set on every read, not only at creation: a restore or a copy can widen it.
    chmodSync(paths.identitySecretPath, 0o600)
    return secret
  }

  if (existsSync(paths.identityDbPath)) {
    throw new HobbyError(
      'conflict',
      `identity.db exists but its secret is missing: ${paths.identitySecretPath}`,
      'restore that file from your copy. I will not make a new one, because that would end every session and lose the signing key'
    )
  }

  mkdirSync(paths.home, { recursive: true, mode: 0o700 })
  const secret = randomBytes(32).toString('hex')
  // Written beside the target and renamed, so a crash never leaves half a
  // secret that the pattern check above would then refuse forever.
  const tmp = `${paths.identitySecretPath}.tmp`
  writeFileSync(tmp, `${secret}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, paths.identitySecretPath)
  return secret
}
