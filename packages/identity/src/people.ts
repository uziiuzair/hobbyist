// The people in the org, and what an admin may do to them.
//
// Every function here is called from an admin-only route. None of them asks
// who is calling, except resetPassword, which needs to know so an admin
// cannot use it on an admin.

import { HobbyError } from '@hobby.sh/core'
import { assertPersonInput, clearPassword, hasPassword, toAccount, type Account, type UserRow } from './accounts.js'
import type { Identity } from './identity.js'
import { issueLink, revokeLinks, type OneTimeLink } from './links.js'
import { clearAssignment } from './policy.js'
import { describeAccess, parseAssignment, type Access, type Assignment } from './access.js'
import { addMember, getOrg, type Role } from './org.js'

export interface Person extends Account {
  role: Role
  // What they hold, in a few words: "Developer, 2 projects, no secrets".
  access: string
  // The template and what narrows it. Null for an admin, who has no
  // assignment: an admin holds everything.
  assignment: Assignment | null
  // False for someone who was added and has not used their link yet.
  hasPassword: boolean
}

type PersonRow = UserRow & { cliPolicy?: string | null; adminChangedAt?: string | null }

// How long after someone stops being an admin before their password can be
// reset by link.
const RESET_HOLD_MS = 24 * 60 * 60 * 1000

async function allUsers(identity: Identity): Promise<PersonRow[]> {
  const ctx = await identity.auth.$context
  return ctx.adapter.findMany<PersonRow>({ model: 'user' })
}

async function findUser(identity: Identity, accountId: string): Promise<PersonRow> {
  const ctx = await identity.auth.$context
  const row = await ctx.adapter.findOne<PersonRow>({ model: 'user', where: [{ field: 'id', value: accountId }] })
  if (row === null) {
    throw new HobbyError('usage', 'there is no such person')
  }
  return row
}

async function assertNotLastAdmin(identity: Identity, row: PersonRow, doing: string): Promise<void> {
  if (!Boolean(row.isAdmin)) {
    return
  }
  const admins = (await allUsers(identity)).filter((user) => Boolean(user.isAdmin))
  if (admins.length <= 1) {
    throw new HobbyError('conflict', `${row.name} is the only admin, so I cannot ${doing}`, 'make someone else an admin first')
  }
}

export async function listPeople(identity: Identity): Promise<Person[]> {
  const people: Person[] = []
  for (const row of await allUsers(identity)) {
    const isAdmin = Boolean(row.isAdmin)
    const assignment = isAdmin ? null : parseAssignment(row.cliPolicy)
    const held: Access = assignment === null ? { kind: 'everything' } : { kind: 'assigned', assignment }
    people.push({
      ...toAccount(row),
      role: assignment === null ? 'admin' : assignment.role,
      access: describeAccess(held),
      assignment,
      hasPassword: await hasPassword(identity, row.id),
    })
  }
  return people.sort((a, b) => Number(b.isAdmin) - Number(a.isAdmin) || a.name.localeCompare(b.name))
}

// Adds a person to the org as a member, with no password. The link that
// comes back lets them set one, and is shown to the admin once.
export async function addPerson(identity: Identity, input: { name: string; email: string }): Promise<{ account: Account; link: OneTimeLink }> {
  const { name, email } = assertPersonInput(input)
  const org = await getOrg(identity)
  if (org === null) {
    throw new HobbyError('conflict', 'this box has no Organization, so there is nobody to add people to', 'run `hobby create org` on the box first')
  }
  const ctx = await identity.auth.$context
  if ((await ctx.internalAdapter.findUserByEmail(email)) !== null) {
    throw new HobbyError('conflict', `there is already an account for ${email}`)
  }
  const user = await ctx.internalAdapter.createUser({ name, email, emailVerified: true, isAdmin: false }, { method: 'admin' })
  await addMember(identity, org.id, user.id)
  return { account: toAccount(user as UserRow), link: await issueLink(identity, user.id) }
}

// Makes or unmakes an admin. Admins manage admins, in Studio (Uzair,
// 2026-12-04): a company cannot be asked to find a shell to promote or
// offboard one. The route that calls this lets an admin's own account do it,
// and the unix socket, and nobody else.
//
// What that opens, and what closes it again. An admin who could unmake
// another, reset their password with a link, redeem it and make them an
// admin again would hold that person's account. Admins are peers and can
// remove each other outright, so this is about doing it quietly under
// someone else's name. Three things stop it:
//
// - an admin's password is never reset by link, and a link never sets one
//   (resetPassword below, redeemLink in links.ts);
// - someone unmade as an admin cannot be reset by link for a day
//   (RESET_HOLD_MS), a day in which they, signed out and no longer an admin,
//   and every other admin can see what happened;
// - making someone an admin withdraws any link waiting for them, and is
//   refused for someone who has not set a password.
//
// The last admin cannot be unmade: a box with an org and nobody to run it
// could only be fixed from a shell.
export async function setAdmin(identity: Identity, accountId: string, isAdmin: boolean): Promise<void> {
  const row = await findUser(identity, accountId)
  if (!isAdmin) {
    await assertNotLastAdmin(identity, row, 'take that away')
  } else {
    if (!(await hasPassword(identity, accountId))) {
      throw new HobbyError(
        'conflict',
        `${row.name} has not set a password yet, so I cannot make them an admin`,
        'have them use their link and choose a password first'
      )
    }
    await revokeLinks(identity, accountId)
  }
  const ctx = await identity.auth.$context
  await ctx.internalAdapter.updateUser(accountId, { isAdmin, adminChangedAt: identity.now().toISOString() })
  // Unmade, they are a member. Whatever access was stored for them from
  // before they were an admin does not quietly come back.
  if (!isAdmin) {
    await clearAssignment(identity, accountId)
  }
  // Their sessions end either way: what they are has changed.
  await ctx.internalAdapter.deleteUserSessions(accountId)
}

// The same, finding the person by email, for the command on the box.
export async function setAdminByEmail(identity: Identity, email: string, isAdmin: boolean): Promise<Account> {
  const ctx = await identity.auth.$context
  const found = await ctx.internalAdapter.findUserByEmail(email.trim().toLowerCase())
  if (found === null) {
    throw new HobbyError('usage', `there is no account with the email ${email.trim().toLowerCase()}`)
  }
  await setAdmin(identity, found.user.id, isAdmin)
  return { ...toAccount(found.user as UserRow), isAdmin }
}

// Resets a person's password: their old one stops working and their sessions
// end now, and the link that comes back lets them choose a new one.
//
// Not for admins, and not for someone who was one within the last day. An
// admin's password is set on the box, by someone with a shell there, so that
// one admin's stolen session cannot be turned into another admin's account.
export async function resetPassword(identity: Identity, actor: Account | null, accountId: string): Promise<OneTimeLink> {
  const row = await findUser(identity, accountId)
  if (Boolean(row.isAdmin)) {
    const whose = row.id === actor?.id ? 'your own password' : `${row.name}'s password, because they are an admin`
    throw new HobbyError('conflict', `I cannot reset ${whose} from here`, 'an admin\'s password is set on the box itself, with `hobby auth admin passwd`')
  }
  // Not for someone who was an admin until recently: see setAdmin.
  const changedAt = typeof row.adminChangedAt === 'string' ? Date.parse(row.adminChangedAt) : Number.NaN
  if (Number.isFinite(changedAt)) {
    const until = changedAt + RESET_HOLD_MS
    if (identity.now().getTime() < until) {
      throw new HobbyError(
        'conflict',
        `${row.name} was an admin until recently, so I will not reset their password yet`,
        `this is possible after ${new Date(until).toISOString()}. Until then their own password still works, and it can be set on the box`
      )
    }
  }
  const ctx = await identity.auth.$context
  await clearPassword(identity, accountId)
  await ctx.internalAdapter.deleteUserSessions(accountId)
  return issueLink(identity, accountId)
}

// Removes a person: their sessions, their password, their place in the org,
// any link waiting for them, and the account. What they already saw
// (database passwords, env values) is not changed by this, and the screen
// that calls it says so.
export async function removePerson(identity: Identity, accountId: string): Promise<void> {
  const row = await findUser(identity, accountId)
  await assertNotLastAdmin(identity, row, 'remove them')
  const ctx = await identity.auth.$context
  await ctx.internalAdapter.deleteUserSessions(accountId)
  await revokeLinks(identity, accountId)
  await ctx.adapter.deleteMany({ model: 'member', where: [{ field: 'userId', value: accountId }] })
  await ctx.internalAdapter.deleteAccounts(accountId)
  await ctx.internalAdapter.deleteUser(accountId)
}
