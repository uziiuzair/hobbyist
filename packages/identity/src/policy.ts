// CLI policy: whether a person may use the CLI and Studio's developer side.
//
// Uzair's decision (design 10.3): that a developer is in practice trusted
// with the box is handled as policy that extends from identity, granted by
// an admin the way an app is granted, and not as a fact baked into a token.
//
// Today it is one switch. It is stored as a record so it can later narrow by
// project or by kind of action (read, deploy, run SQL, read secrets) without
// the gate asking a different question. And it is read when a request is
// made, never copied into a session or a token, so switching it off takes
// effect on the person's next request.

import { HobbyError } from '@hobby.sh/core'
import type { Identity } from './identity.js'
import { assertAssignment, DEVELOPER_DEFAULTS, MEMBER, parseAssignment, serializeAssignment, type Assignment } from './access.js'

export interface CliPolicy {
  accountId: string
  enabled: boolean
  // Everything, for now. The shape is here so narrowing is a change of
  // values, not of structure.
  scope: { projects: 'all'; actions: 'all' }
}

export async function getCliPolicy(identity: Identity, accountId: string): Promise<CliPolicy> {
  const ctx = await identity.auth.$context
  const user = await ctx.adapter.findOne<{ id: string; cliPolicy?: string | null }>({
    model: 'user',
    where: [{ field: 'id', value: accountId }],
  })
  if (user === null) {
    throw new HobbyError('usage', 'there is no such person')
  }
  return { accountId, enabled: parseAssignment(user.cliPolicy).role !== 'member', scope: { projects: 'all', actions: 'all' } }
}

// The old switch, kept as a shorthand. On: today's developer, unless the
// person is already a developer or a viewer, in which case nothing changes,
// so switching on does not quietly undo a narrowing an admin made. Off: a
// member.
export async function setCliAccess(identity: Identity, accountId: string, enabled: boolean): Promise<void> {
  const current = await readStored(identity, accountId)
  if (!enabled) {
    await write(identity, accountId, { ...MEMBER, projects: [] })
    return
  }
  if (current.role === 'member') {
    await write(identity, accountId, { ...DEVELOPER_DEFAULTS })
  }
}

// What a person holds: their role template and what narrows it (access.ts).
// Stored in the same column CLI access always was, so a person set up before
// permissions existed reads as today's developer, or as a member.
export async function getAssignment(identity: Identity, accountId: string): Promise<Assignment> {
  const ctx = await identity.auth.$context
  const user = await ctx.adapter.findOne<{ id: string; cliPolicy?: string | null }>({
    model: 'user',
    where: [{ field: 'id', value: accountId }],
  })
  return parseAssignment(user?.cliPolicy)
}

// Sets what a person holds. Refused for an admin: an admin holds everything
// and has nothing to narrow. To limit an admin, unmake them first.
export async function setAssignment(identity: Identity, accountId: string, assignment: Assignment): Promise<void> {
  const ctx = await identity.auth.$context
  const user = await ctx.adapter.findOne<{ id: string; name: string; isAdmin?: boolean | number | null }>({
    model: 'user',
    where: [{ field: 'id', value: accountId }],
  })
  if (user === null) {
    throw new HobbyError('usage', 'there is no such person')
  }
  if (Boolean(user.isAdmin)) {
    throw new HobbyError('conflict', `${user.name} is an admin, and an admin has everything`, 'to limit what they can do, unmake them as an admin first')
  }
  await write(identity, accountId, assertAssignment(assignment))
}

// A project someone just made joins their own list, so they can see what
// they made. Nothing to do for someone who already has every project.
export async function addProjectToAssignment(identity: Identity, accountId: string, projectId: string): Promise<void> {
  const current = await readStored(identity, accountId)
  if (current.role === 'member' || current.projects === 'all' || current.projects.includes(projectId)) {
    return
  }
  await write(identity, accountId, { ...current, projects: [...current.projects, projectId] })
}

// A deleted project leaves every list. Ids are never reused, so a stale one
// could not come to mean another project, but a list should say what a
// person has, and they no longer have this.
export async function dropProjectEverywhere(identity: Identity, projectId: string): Promise<void> {
  const ctx = await identity.auth.$context
  const users = await ctx.adapter.findMany<{ id: string; cliPolicy?: string | null }>({ model: 'user' })
  for (const user of users) {
    const current = parseAssignment(user.cliPolicy)
    if (current.projects !== 'all' && current.projects.includes(projectId)) {
      await write(identity, user.id, { ...current, projects: current.projects.filter((id) => id !== projectId) })
    }
  }
}

async function readStored(identity: Identity, accountId: string): Promise<Assignment> {
  const ctx = await identity.auth.$context
  const user = await ctx.adapter.findOne<{ id: string; cliPolicy?: string | null }>({
    model: 'user',
    where: [{ field: 'id', value: accountId }],
  })
  if (user === null) {
    throw new HobbyError('usage', 'there is no such person')
  }
  return parseAssignment(user.cliPolicy)
}

async function write(identity: Identity, accountId: string, assignment: Assignment): Promise<void> {
  const ctx = await identity.auth.$context
  await ctx.internalAdapter.updateUser(accountId, { cliPolicy: serializeAssignment(assignment) })
}
