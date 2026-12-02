// The people in the org, and what an admin may do to them.
//
// Every function here is called from an admin-only route. None of them asks
// who is calling, except resetPassword, which needs to know so an admin
// cannot use it on an admin.

import { HobbyError } from '@hobby.sh/core'
import { assertPersonInput, clearPassword, hasPassword, toAccount, type Account, type UserRow } from './accounts.js'
import type { Identity } from './identity.js'
import { issueLink, revokeLinks, type OneTimeLink } from './links.js'
import { addMember, cliEnabled, getOrg, type Role } from './org.js'

export interface Person extends Account {
  role: Role
  // False for someone who was added and has not used their link yet.
  hasPassword: boolean
}

type PersonRow = UserRow & { cliPolicy?: string | null }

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
    const role: Role = Boolean(row.isAdmin) ? 'admin' : cliEnabled(row.cliPolicy) ? 'developer' : 'member'
    people.push({ ...toAccount(row), role, hasPassword: await hasPassword(identity, row.id) })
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

// Makes or unmakes an admin. The last admin cannot be unmade: a box with an
// org and nobody to run it could only be fixed from a shell.
export async function setAdmin(identity: Identity, accountId: string, isAdmin: boolean): Promise<void> {
  const row = await findUser(identity, accountId)
  if (!isAdmin) {
    await assertNotLastAdmin(identity, row, 'take that away')
  }
  const ctx = await identity.auth.$context
  await ctx.internalAdapter.updateUser(accountId, { isAdmin })
}

// Resets a person's password: their old one stops working and their sessions
// end now, and the link that comes back lets them choose a new one.
//
// Not for admins. An admin's password is reset on the box, by someone with a
// shell there, so that one admin's stolen session cannot be turned into every
// admin's account.
export async function resetPassword(identity: Identity, actor: Account | null, accountId: string): Promise<OneTimeLink> {
  const row = await findUser(identity, accountId)
  if (Boolean(row.isAdmin)) {
    const whose = row.id === actor?.id ? 'your own password' : `${row.name}'s password, because they are an admin`
    throw new HobbyError('conflict', `I cannot reset ${whose} from here`, 'an admin\'s password is reset on the box itself')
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
