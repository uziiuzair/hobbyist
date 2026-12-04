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
import { parseAssignment, type Assignment } from './access.js'
import { cliEnabled } from './org.js'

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
  return { accountId, enabled: cliEnabled(user.cliPolicy), scope: { projects: 'all', actions: 'all' } }
}

export async function setCliAccess(identity: Identity, accountId: string, enabled: boolean): Promise<void> {
  const ctx = await identity.auth.$context
  if ((await ctx.internalAdapter.findUserById(accountId)) === null) {
    throw new HobbyError('usage', 'there is no such person')
  }
  const stored = JSON.stringify({ enabled, scope: { projects: 'all', actions: 'all' } })
  await ctx.internalAdapter.updateUser(accountId, { cliPolicy: stored })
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
