// One-time links for setting a password.
//
// Hobbyist sends no mail (ADR 0008, kept by ADR 0026), so there is no "we
// have emailed you a link". An admin adds a person or resets their password,
// is shown a link once, and hands it over however they like. The link is the
// whole credential until it is used, so:
//
// - the token is 32 random bytes, and only its SHA-256 is stored;
// - it works once, for 24 hours, and a newer link for the same person
//   replaces it;
// - the address is built from the box's stored address, never from a
//   request, so a forged Host header cannot point a link somewhere else;
// - the token sits after the "#" of the page address. A browser does not
//   send that part to a server, so it stays out of request lines and logs.
//
// Stored in the library's `verification` table through the plain adapter,
// under an identifier of our own.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { HobbyError } from '@hobby.sh/core'
import { checkPassword, setPassword } from './accounts.js'
import type { Identity } from './identity.js'

export interface OneTimeLink {
  url: string
  expiresAt: string
}

const LINK_LIFETIME_MS = 24 * 60 * 60 * 1000
const IDENTIFIER_PREFIX = 'hobby-set-password:'

// Where Studio's set-password page lives. Studio routes on the fragment.
export const SET_PASSWORD_ROUTE = '/#/set-password/'

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

interface VerificationRow {
  id: string
  identifier: string
  value: string
  expiresAt: Date | string | number
}

export async function issueLink(identity: Identity, accountId: string): Promise<OneTimeLink> {
  const ctx = await identity.auth.$context
  const identifier = `${IDENTIFIER_PREFIX}${accountId}`
  // The newer link replaces any older one.
  await ctx.adapter.deleteMany({ model: 'verification', where: [{ field: 'identifier', value: identifier }] })

  const token = randomBytes(32).toString('base64url')
  const now = identity.now()
  const expiresAt = new Date(now.getTime() + LINK_LIFETIME_MS)
  await ctx.adapter.create({
    model: 'verification',
    data: { id: randomUUID(), identifier, value: hashToken(token), expiresAt, createdAt: now, updatedAt: now },
    forceAllowId: true,
  })
  return { url: `${identity.baseUrl}${SET_PASSWORD_ROUTE}${token}`, expiresAt: expiresAt.toISOString() }
}

// Withdraws any link waiting for this person.
export async function revokeLinks(identity: Identity, accountId: string): Promise<void> {
  const ctx = await identity.auth.$context
  await ctx.adapter.deleteMany({ model: 'verification', where: [{ field: 'identifier', value: `${IDENTIFIER_PREFIX}${accountId}` }] })
}

const REFUSED = 'this link is not valid. It may have been used already, replaced by a newer one, or expired'

// Uses a link: sets the password and spends the link. One failure message for
// every reason, so a guess learns nothing from the answer.
export async function redeemLink(identity: Identity, token: string, newPassword: string): Promise<void> {
  // Before the link is looked at, so a password that is too short does not
  // spend it.
  checkPassword(newPassword)
  if (typeof token !== 'string' || token.length < 20) {
    throw new HobbyError('unauthorized', REFUSED)
  }
  const ctx = await identity.auth.$context
  const row = await ctx.adapter.findOne<VerificationRow>({
    model: 'verification',
    where: [{ field: 'value', value: hashToken(token) }],
  })
  if (row === null || !row.identifier.startsWith(IDENTIFIER_PREFIX)) {
    throw new HobbyError('unauthorized', REFUSED)
  }
  // Spent before it is acted on, and only the request whose delete actually
  // removed the row goes on. Two requests carrying the same token both find
  // it, and one of them deletes nothing: that one is refused.
  const spent = await ctx.adapter.deleteMany({ model: 'verification', where: [{ field: 'id', value: row.id }] })
  if (spent !== 1) {
    throw new HobbyError('unauthorized', REFUSED)
  }
  if (new Date(row.expiresAt).getTime() <= identity.now().getTime()) {
    throw new HobbyError('unauthorized', REFUSED)
  }
  const accountId = row.identifier.slice(IDENTIFIER_PREFIX.length)
  // Never an admin's password. A link is something one admin hands another
  // person, and an admin's password is only ever set on the box. Checked now,
  // not when the link was made, because what the account is can change in
  // between.
  const target = await ctx.internalAdapter.findUserById(accountId)
  if (target === null || Boolean((target as { isAdmin?: unknown }).isAdmin)) {
    throw new HobbyError('unauthorized', REFUSED)
  }
  try {
    await setPassword(identity, accountId, newPassword)
  } catch {
    // The person was removed after the link was made.
    throw new HobbyError('unauthorized', REFUSED)
  }
}
