// The recovery key (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F1 "Creating a fleet" step 6, and F7 "Losing the authority"): an X25519
// key pair in the `age` format, made with `age-encryption` (typage, BSD-3),
// pinned in packages/cli/package.json, as ADR 0024 decision 12 asks.
//
// The private half, the identity (`AGE-SECRET-KEY-1...`), is made by the
// CLI that runs `hobby fleet init`, shown to the operator once or written to
// --recovery-key-out, and never sent to the daemon or stored on any box. The
// daemon is given only the public half, the recipient (`age1...`), keeps it
// in fleet/authority/fleet.json, and encrypts every export to it. So no box
// of the fleet can read an export, the authority included.
//
// The file format is age-keygen's, so the `age` command opens an export with
// it as well: `age -d -i <recovery key file> export.tar.age`.

import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption'
import { HobbyError } from '@hobby.sh/core'

// An X25519 recipient: `age1` and 58 bech32 characters. The post-quantum and
// tag recipients typage also takes (`age1pq1...`, `age1tag1...`) are refused:
// the spec's recovery key is X25519.
const X25519_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/

export interface RecoveryKey {
  identity: string
  recipient: string
}

export async function generateRecoveryKey(): Promise<RecoveryKey> {
  const identity = await generateX25519Identity()
  return { identity, recipient: await identityToRecipient(identity) }
}

// Refuses anything that is not one X25519 recipient, before the daemon
// stores it and encrypts every export to it.
export function checkRecoveryRecipient(recipient: unknown): string {
  if (typeof recipient !== 'string' || !X25519_RECIPIENT.test(recipient)) {
    throw new HobbyError('usage', 'the recovery key\'s public half must be one age X25519 recipient (age1...)')
  }
  try {
    new Encrypter().addRecipient(recipient)
  } catch (err) {
    throw new HobbyError('usage', `that is not a valid age recipient: ${err instanceof Error ? err.message : String(err)}`)
  }
  return recipient
}

// The file --recovery-key-out writes, in age-keygen's format.
export function recoveryKeyFile(key: RecoveryKey, fleetName: string, now: Date = new Date()): string {
  return [
    `# The recovery key of the Hobbyist fleet ${fleetName}, made ${now.toISOString()}.`,
    '# It opens the authority\'s exports, and nothing else does. Keep it off every',
    '# box in the fleet, with your other recovery codes.',
    `# public key: ${key.recipient}`,
    key.identity,
    '',
  ].join('\n')
}

// The identity in a recovery key file: the one line that is not a comment.
export function readRecoveryKeyFile(text: string): string {
  const keys = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
  if (keys.length !== 1 || !keys[0]?.startsWith('AGE-SECRET-KEY-1')) {
    throw new HobbyError('usage', 'a recovery key file holds one age identity (AGE-SECRET-KEY-1...)')
  }
  return keys[0]
}

export async function encryptToRecipient(recipient: string, plaintext: Uint8Array): Promise<Uint8Array> {
  const encrypter = new Encrypter()
  encrypter.addRecipient(checkRecoveryRecipient(recipient))
  return encrypter.encrypt(plaintext)
}

export async function decryptWithIdentity(identity: string, ciphertext: Uint8Array): Promise<Uint8Array> {
  const decrypter = new Decrypter()
  decrypter.addIdentity(identity)
  try {
    return await decrypter.decrypt(ciphertext, 'uint8array')
  } catch (err) {
    throw new HobbyError('usage', `that recovery key does not open this export: ${err instanceof Error ? err.message : String(err)}`)
  }
}
