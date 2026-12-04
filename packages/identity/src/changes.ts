// A record of every change to who can do what.
//
// Who changed it, about whom, from what to what, and when. Append-only: this
// module can write a row and read rows, and exports nothing that changes or
// removes one. It records changes to access, not what people then did with
// it.
//
// `before` and `after` are the words access is described in everywhere else
// ("Developer, 2 projects, no secrets"), not raw records, so the record can
// be read by a person, years later, without the code that wrote it. Names
// are copied in for the same reason: a row about someone since removed still
// says who they were.

import { randomUUID } from 'node:crypto'
import type { Identity } from './identity.js'

export interface AccessChange {
  // ISO time.
  at: string
  // Who made the change: an account id, or "box-owner" for the box password
  // or a token made with it, or "box" for a command run on the box.
  by: string
  byName: string
  // Whose access changed: an account id.
  about: string
  aboutName: string
  what: 'added' | 'removed' | 'access' | 'admin' | 'password-reset'
  before: string
  after: string
}

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 1000

export async function recordChange(identity: Identity, change: Omit<AccessChange, 'at'>): Promise<void> {
  const ctx = await identity.auth.$context
  await ctx.adapter.create({
    model: 'accessChange',
    data: { id: randomUUID(), at: identity.now().toISOString(), ...change },
    forceAllowId: true,
  })
}

// Newest first.
export async function listChanges(identity: Identity, limit: number = DEFAULT_LIMIT): Promise<AccessChange[]> {
  const ctx = await identity.auth.$context
  const rows = await ctx.adapter.findMany<AccessChange & { id: string }>({
    model: 'accessChange',
    sortBy: { field: 'at', direction: 'desc' },
    limit: Math.max(1, Math.min(limit, MAX_LIMIT)),
  })
  return rows.map((row) => ({
    at: row.at,
    by: row.by,
    byName: row.byName,
    about: row.about,
    aboutName: row.aboutName,
    what: row.what,
    before: row.before,
    after: row.after,
  }))
}
