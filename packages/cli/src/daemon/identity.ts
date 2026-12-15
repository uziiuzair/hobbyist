// The daemon's hold on @hobby.sh/identity: when accounts are opened, and on
// what address.
//
// A box has accounts only once someone has run `hobby auth admin create` on
// it. Until then ctx.identity is undefined, identity.db does not exist, and
// the box behaves exactly as it did before accounts existed (ADR 0026: old
// contracts hold). So identity is opened in two moments and no others: at
// daemon start when identity.db is already there, and on the first admin.

import { existsSync } from 'node:fs'
import type { HobbyConfig } from '@hobby.sh/core'
import { createIdentity, type Identity } from '@hobby.sh/identity'
import type { DaemonContext } from './context.js'

// The origin the library is told it lives on. In Phase B nothing is built
// from it that leaves the box: no links, no redirects, no issuer. That
// arrives in Phase D, with an address stored by `hobby setup`. Until then
// this is the best single name the configuration already has.
export function identityBaseUrl(config: HobbyConfig): string {
  const host = config.studioHosts?.[0] ?? config.caddyStudioHost
  if (typeof host === 'string' && host.length > 0) {
    return `https://${host}`
  }
  return `http://127.0.0.1:${config.apiPort}`
}

// One open at a time, so two first-admin requests arriving together cannot
// open the database twice.
const opening = new WeakMap<DaemonContext, Promise<Identity>>()

export async function ensureIdentity(ctx: DaemonContext): Promise<Identity> {
  if (ctx.identity !== undefined) {
    return ctx.identity
  }
  let pending = opening.get(ctx)
  if (pending === undefined) {
    pending = createIdentity({ paths: ctx.paths, baseUrl: identityBaseUrl(ctx.config) })
    opening.set(ctx, pending)
  }
  try {
    ctx.identity = await pending
    return ctx.identity
  } finally {
    opening.delete(ctx)
  }
}

// At daemon start. Opens identity when the box already has accounts, and
// reports instead of throwing when it cannot: a missing secret must not take
// down the control plane, the databases and every app with it. The box keeps
// running with account sign-in refused, the box password still works, and
// the message says which file to restore.
export async function openIdentityIfPresent(ctx: DaemonContext, report: (message: string) => void): Promise<void> {
  if (ctx.identity !== undefined || !existsSync(ctx.paths.identityDbPath)) {
    return
  }
  try {
    await ensureIdentity(ctx)
  } catch (err) {
    report(`identity: accounts are unavailable. ${err instanceof Error ? err.message : String(err)}`)
  }
}
