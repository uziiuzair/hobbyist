// Accounts. Created by a command on the box, never by a request: there is no
// signup, and this file is the only thing that writes a user row.
//
// It reaches into Better Auth's internal adapter (auth.$context), which is
// not a public interface. That is why the library version is pinned exactly,
// and why every use of it is in this file and nowhere else.

import { randomUUID } from 'node:crypto'
import { HobbyError } from '@hobby.sh/core'
import type { Identity } from './identity.js'
import { ACCOUNT_SESSION_COOKIE } from './identity.js'
import { DUMMY_CREDENTIAL_HASH, hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from './password.js'

export interface Account {
  id: string
  name: string
  email: string
  isAdmin: boolean
}

export interface UserRow {
  id: string
  name: string
  email: string
  isAdmin?: boolean | number | null
}

export function toAccount(row: UserRow): Account {
  return { id: row.id, name: row.name, email: row.email, isAdmin: Boolean(row.isAdmin) }
}

export function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new HobbyError(
      'usage',
      `a password needs at least ${MIN_PASSWORD_LENGTH} characters`,
      'a few words in a row is fine, and easier to remember than symbols'
    )
  }
}

// What a person's name and email must look like. Returns them tidied.
export function assertPersonInput(input: { name: string; email: string }): { name: string; email: string } {
  const name = input.name.trim()
  const email = input.email.trim().toLowerCase()
  if (name === '') {
    throw new HobbyError('usage', 'a person needs a name')
  }
  // Not a full address check: no mail is ever sent, so the address only has
  // to be something a person can type again at sign-in.
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new HobbyError('usage', `that does not look like an email address: ${input.email}`)
  }
  return { name, email }
}

// What an admin's details must look like, checked with no database in hand,
// so a caller can refuse bad input before creating anything. Returns the
// tidied name and email.
export function assertAdminInput(input: { name: string; email: string; password: string }): { name: string; email: string } {
  const tidy = assertPersonInput(input)
  checkPassword(input.password)
  return tidy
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
  // On a box that already has its org, a new admin is in it from the start.
  // (Before the org exists there is nothing to join; createOrg in org.ts
  // puts every account that exists then into it.)
  const org = await ctx.adapter.findMany<{ id: string }>({ model: 'organization', limit: 1 })
  if (org[0] !== undefined) {
    await ctx.adapter.create({
      model: 'member',
      data: { id: randomUUID(), organizationId: org[0].id, userId: user.id, role: 'member', createdAt: new Date() },
      forceAllowId: true,
    })
  }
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
// reset is also the recovery from a stolen session. Works for a person who
// has never had a password (added by an admin, link not yet used) as well as
// one who has.
export async function setPassword(identity: Identity, accountId: string, password: string): Promise<void> {
  checkPassword(password)
  const ctx = await identity.auth.$context
  if ((await ctx.internalAdapter.findUserById(accountId)) === null) {
    throw new HobbyError('usage', 'there is no such account')
  }
  const hash = await hashPassword(password)
  if (await hasPassword(identity, accountId)) {
    await ctx.internalAdapter.updatePassword(accountId, hash)
  } else {
    await ctx.internalAdapter.linkAccount({ userId: accountId, providerId: 'credential', accountId, password: hash })
  }
  await ctx.internalAdapter.deleteUserSessions(accountId)
}

export async function hasPassword(identity: Identity, accountId: string): Promise<boolean> {
  const ctx = await identity.auth.$context
  const accounts = await ctx.internalAdapter.findAccounts(accountId)
  return accounts.some((account) => account.providerId === 'credential' && typeof account.password === 'string' && account.password !== '')
}

// Takes a person's password away, so the old one cannot be used while a
// reset link is waiting to be redeemed.
export async function clearPassword(identity: Identity, accountId: string): Promise<void> {
  const ctx = await identity.auth.$context
  for (const account of await ctx.internalAdapter.findAccounts(accountId)) {
    if (account.providerId === 'credential') {
      await ctx.internalAdapter.deleteAccount(account.id)
    }
  }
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
  let response: Response | null = null
  try {
    response = await identity.auth.handler(
      new Request(`${identity.baseUrl}/identity/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
      })
    )
  } catch {
    response = null
  }
  if (response !== null && response.status === 200) {
    const setCookies = response.headers.getSetCookie()
    return setCookies.length === 0 ? { ok: false } : { ok: true, setCookies }
  }
  // 401 is the library's answer after it has compared a hash (a real one, or
  // its own dummy for an unknown email). Anything else means it refused
  // before hashing: an email it would not parse, a password past its length
  // limit, or it threw. Those came back in under a millisecond against twenty
  // for every other failure, which told a stranger this box has accounts
  // (a box without them always pays for a comparison). So pay for one here.
  if (response === null || response.status !== 401) {
    await verifyPassword(password, DUMMY_CREDENTIAL_HASH)
  }
  return { ok: false }
}

// A Set-Cookie value that removes the account session cookie from a browser.
export function clearAccountCookie(): string {
  return `${ACCOUNT_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
}

// Every value a Cookie header gives for the account session cookie, as
// single-cookie headers ready to hand to whoIs or signOut, in the order they
// were sent. Normally there is one. More than one means something else put a
// second cookie of that name in the jar, and the caller tries each: taking
// only the first would let whoever planted it decide that nobody is signed
// in. Capped, so a header stuffed with copies cannot buy a database read
// apiece.
export function accountCookieCandidates(cookieHeader: string | undefined): string[] {
  if (cookieHeader === undefined) {
    return []
  }
  const found: string[] = []
  for (const pair of cookieHeader.split(';')) {
    const trimmed = pair.trim()
    if (trimmed.startsWith(`${ACCOUNT_SESSION_COOKIE}=`) && trimmed.length > ACCOUNT_SESSION_COOKIE.length + 1) {
      found.push(trimmed)
      if (found.length === MAX_COOKIE_CANDIDATES) break
    }
  }
  return found
}

const MAX_COOKIE_CANDIDATES = 4

// True when a Cookie header carries an account session cookie at all, valid
// or not.
export function hasAccountCookie(cookieHeader: string | undefined): boolean {
  return accountCookieCandidates(cookieHeader).length > 0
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

// Sets an admin's password, by email. For the admin who has lost theirs: the
// only way back in is a shell on the box, which is the root of trust. The
// caller is a socket-only route. Ends that admin's sessions.
export async function setAdminPassword(identity: Identity, email: string, password: string): Promise<Account> {
  checkPassword(password)
  const ctx = await identity.auth.$context
  const found = await ctx.internalAdapter.findUserByEmail(email.trim().toLowerCase())
  const row = found === null ? null : (found.user as UserRow)
  if (row === null || !Boolean(row.isAdmin)) {
    throw new HobbyError('usage', `there is no admin with the email ${email.trim().toLowerCase()}`)
  }
  await setPassword(identity, row.id, password)
  return toAccount(row)
}
