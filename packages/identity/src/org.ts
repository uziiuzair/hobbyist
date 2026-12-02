// The org. A box has exactly one, or none (ADR 0025). With none it is a solo
// box: Hobbyist as it always was. With one it has people, and each has a
// role.
//
// There is no "active organization" here and nothing is read from a session.
// Better Auth's organization plugin supplies the tables and is otherwise
// kept at arm's length: its own routes are all refused (endpoints.ts), an
// org is made by a command on the box, and what a person may do is worked
// out from the database every time it is asked, so a change takes effect on
// their next request.

import { randomUUID } from 'node:crypto'
import { HobbyError } from '@hobby.sh/core'
import type { Identity } from './identity.js'

export interface Org {
  id: string
  name: string
  slug: string
}

// What a person is, on a box with an org.
//
//   admin      may do what the box owner does over the network, and manage
//              people.
//   developer  may use the CLI and Studio: an admin switched that on for
//              them. This is code execution on the box, and is labelled so
//              wherever it is granted.
//   member     may open the apps they were given, and nothing in the control
//              plane.
//
// Derived, not stored as one field: admin is a flag on the account,
// developer is CLI access being on, member is everyone else in the org. So
// taking CLI access away is one write, and the next request sees it.
export type Role = 'admin' | 'developer' | 'member'

const MAX_ORG_NAME_LENGTH = 80

// A name as a slug: lowercase letters and digits, single hyphens between.
// Accents are folded to the plain letter. Returns '' when nothing usable is
// left, which callers treat as a bad name.
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

interface OrgRow {
  id: string
  name: string
  slug: string
}

export async function getOrg(identity: Identity): Promise<Org | null> {
  const ctx = await identity.auth.$context
  const rows = await ctx.adapter.findMany<OrgRow>({ model: 'organization', limit: 1 })
  const row = rows[0]
  return row === undefined ? null : { id: row.id, name: row.name, slug: row.slug }
}

// Makes the box's one org and puts every existing account in it. Refused
// when there is one already, and when there is no admin: an org nobody can
// administer is a box nobody can add people to.
export async function createOrg(identity: Identity, input: { name: string }): Promise<Org> {
  const name = input.name.trim()
  const slug = slugify(name)
  if (name === '' || slug === '' || name.length > MAX_ORG_NAME_LENGTH) {
    throw new HobbyError(
      'usage',
      'an Organization needs a name with at least one letter or digit in it',
      `and no longer than ${MAX_ORG_NAME_LENGTH} characters`
    )
  }

  const existing = await getOrg(identity)
  if (existing !== null) {
    throw new HobbyError('conflict', `this box already has an Organization, ${existing.name}`, 'a box has one Organization, or none')
  }

  const ctx = await identity.auth.$context
  const users = await ctx.adapter.findMany<{ id: string; isAdmin?: boolean | number | null }>({ model: 'user' })
  if (!users.some((user) => Boolean(user.isAdmin))) {
    throw new HobbyError('conflict', 'an Organization needs an admin first', 'run `hobby auth admin create` on the box, or let `hobby create org` ask')
  }

  const id = randomUUID()
  const now = new Date()
  await ctx.adapter.create({ model: 'organization', data: { id, name, slug, createdAt: now }, forceAllowId: true })
  for (const user of users) {
    await addMember(identity, id, user.id)
  }
  return { id, name, slug }
}

// The row that says an account is in the org. Its `role` column is the
// plugin's and is always "member": the role Hobbyist acts on is derived (see
// Role above), and keeping a second copy here would be a second answer.
export async function addMember(identity: Identity, orgId: string, accountId: string): Promise<void> {
  const ctx = await identity.auth.$context
  await ctx.adapter.create({
    model: 'member',
    data: { id: randomUUID(), organizationId: orgId, userId: accountId, role: 'member', createdAt: new Date() },
    forceAllowId: true,
  })
}

export async function roleOf(identity: Identity, accountId: string): Promise<Role | null> {
  const ctx = await identity.auth.$context
  const user = await ctx.adapter.findOne<{ id: string; isAdmin?: boolean | number | null; cliPolicy?: string | null }>({
    model: 'user',
    where: [{ field: 'id', value: accountId }],
  })
  if (user === null) {
    return null
  }
  const membership = await ctx.adapter.findOne<{ id: string }>({
    model: 'member',
    where: [{ field: 'userId', value: accountId }],
  })
  if (membership === null) {
    return null
  }
  if (Boolean(user.isAdmin)) {
    return 'admin'
  }
  return cliEnabled(user.cliPolicy) ? 'developer' : 'member'
}

// Reads the stored CLI policy (policy.ts) far enough to answer one question.
// Anything missing or unreadable is off.
export function cliEnabled(stored: string | null | undefined): boolean {
  if (typeof stored !== 'string' || stored === '') {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(stored)
    return typeof parsed === 'object' && parsed !== null && (parsed as { enabled?: unknown }).enabled === true
  } catch {
    return false
  }
}
