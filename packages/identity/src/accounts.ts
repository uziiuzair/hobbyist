// Accounts. Created by a command on the box, never by a request: there is no
// signup, and this file is the only thing that writes a user row.
//
// It reaches into Better Auth's internal adapter (auth.$context), which is
// not a public interface. That is why the library version is pinned exactly,
// and why every use of it is in this file and nowhere else.

import { HobbyError } from '@hobby.sh/core'
import type { Identity } from './identity.js'
import { hashPassword, MIN_PASSWORD_LENGTH } from './password.js'

export interface Account {
  id: string
  name: string
  email: string
  isAdmin: boolean
}

interface UserRow {
  id: string
  name: string
  email: string
  isAdmin?: boolean | number | null
}

function toAccount(row: UserRow): Account {
  return { id: row.id, name: row.name, email: row.email, isAdmin: Boolean(row.isAdmin) }
}

function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new HobbyError(
      'usage',
      `a password needs at least ${MIN_PASSWORD_LENGTH} characters`,
      'a few words in a row is fine, and easier to remember than symbols'
    )
  }
}

// What an admin's details must look like, checked with no database in hand,
// so a caller can refuse bad input before creating anything. Returns the
// tidied name and email.
export function assertAdminInput(input: { name: string; email: string; password: string }): { name: string; email: string } {
  const name = input.name.trim()
  const email = input.email.trim().toLowerCase()
  if (name === '') {
    throw new HobbyError('usage', 'an admin needs a name')
  }
  // Not a full address check: no mail is ever sent, so the address only has
  // to be something a person can type again at sign-in.
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new HobbyError('usage', `that does not look like an email address: ${input.email}`)
  }
  checkPassword(input.password)
  return { name, email }
}

export async function createAdmin(
  identity: Identity,
  input: { name: string; email: string; password: string }
): Promise<Account> {
  const { name, email } = assertAdminInput(input)

  const ctx = await identity.auth.$context
  if ((await ctx.internalAdapter.findUserByEmail(email)) !== null) {
    throw new HobbyError('conflict', `there is already an account for ${email}`)
  }

  const hash = await hashPassword(input.password)
  // The second argument says how this account came to be. "admin" is the
  // library's word for an account made by an administrator and not by the
  // person themselves, which is what a command on the box is.
  const user = await ctx.internalAdapter.createUser({ name, email, emailVerified: true, isAdmin: true }, { method: 'admin' })
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: hash,
  })
  return toAccount(user as UserRow)
}

export async function countAdmins(identity: Identity): Promise<number> {
  const ctx = await identity.auth.$context
  return ctx.adapter.count({ model: 'user', where: [{ field: 'isAdmin', value: true }] })
}

// Who a request belongs to, or null. The session says which account; what
// that account is (its name, whether it is an admin, whether it still exists)
// is read from the database on every call, so a change takes effect on the
// person's next request and nothing rides in a cookie.
export async function whoIs(identity: Identity, headers: Headers): Promise<Account | null> {
  let session: { user: { id: string } } | null
  try {
    session = await identity.auth.api.getSession({ headers })
  } catch {
    return null
  }
  if (session === null) {
    return null
  }
  const ctx = await identity.auth.$context
  const row = await ctx.internalAdapter.findUserById(session.user.id)
  return row === null ? null : toAccount(row as UserRow)
}

// Sets a new password and ends every session that account had open, so a
// reset is also the recovery from a stolen session.
export async function setPassword(identity: Identity, accountId: string, password: string): Promise<void> {
  checkPassword(password)
  const ctx = await identity.auth.$context
  if ((await ctx.internalAdapter.findUserById(accountId)) === null) {
    throw new HobbyError('usage', 'there is no such account')
  }
  await ctx.internalAdapter.updatePassword(accountId, await hashPassword(password))
  await ctx.internalAdapter.deleteUserSessions(accountId)
}

export type SignInResult = { ok: true; setCookies: string[] } | { ok: false }

// Email and password in, session cookies out. The caller is the daemon's
// sign-in route, which owns the throttle and the wording of the answer: this
// deliberately returns no reason for a failure, because the only honest
// answer to give the network is that it did not work.
//
// It goes through the library's own handler, not around it, so an unknown
// email still costs a hash comparison (gate result, check 6) and the session
// is created exactly as the library creates one.
export async function signInWithPassword(identity: Identity, email: string, password: string): Promise<SignInResult> {
  let response: Response
  try {
    response = await identity.auth.handler(
      new Request(`${identity.baseUrl}/identity/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
      })
    )
  } catch {
    return { ok: false }
  }
  if (response.status !== 200) {
    return { ok: false }
  }
  const setCookies = response.headers.getSetCookie()
  return setCookies.length === 0 ? { ok: false } : { ok: true, setCookies }
}

// The name of the cookie an account session rides in. Fixed by the cookie
// prefix and the always-secure setting in identity.ts; test/accounts.test.ts
// fails if the library ever names it differently.
export const ACCOUNT_SESSION_COOKIE = '__Secure-hobby.session_token'

// A Set-Cookie value that removes the account session cookie from a browser.
export function clearAccountCookie(): string {
  return `${ACCOUNT_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
}

// True when a Cookie header carries an account session cookie at all, valid
// or not. Used to notice a request that presents two kinds of session.
export function hasAccountCookie(cookieHeader: string | undefined): boolean {
  if (cookieHeader === undefined) {
    return false
  }
  return cookieHeader.split(';').some((pair) => pair.trim().startsWith(`${ACCOUNT_SESSION_COOKIE}=`))
}

// Ends the session a Cookie header belongs to, in the database, so the
// cookie is worthless even if a copy of it was kept.
export async function signOut(identity: Identity, cookieHeader: string): Promise<void> {
  try {
    await identity.auth.handler(
      new Request(`${identity.baseUrl}/identity/sign-out`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookieHeader },
        body: '{}',
      })
    )
  } catch {
    // Nothing to end.
  }
}
