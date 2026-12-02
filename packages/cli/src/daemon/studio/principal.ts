// Who a request on the network listener is. One type, resolved in one place
// (resolvePrincipal in routes.ts, which holds the session store and throttle
// it needs), so there is a single answer to "who is asking" and a single
// place that can be wrong.
//
// The unix socket is not here. It is never checked: reaching it means having
// a shell on the box, which is the root of trust (ADR 0008).

import type { Account } from '@hobby.sh/identity'

export type Principal =
  // The box owner, over the network: signed in with the box password, or
  // holding a token made with it (ADR 0018). Allowed everything, as today.
  | { kind: 'box-owner'; via: 'operator-session' | 'legacy-token' }
  // A person with an account (ADR 0026).
  | { kind: 'account'; account: Account }

// Phase B has no roles: the only accounts are admins made on the box, and an
// admin is allowed what the box owner is. Anything else that turns up (an
// account whose admin flag was taken away) is allowed nothing, so there is
// never a build in which an ordinary account holds the box owner's power.
// Phase C replaces this with the route table.
export function mayReachControlPlane(principal: Principal | null): boolean {
  if (principal === null) {
    return false
  }
  return principal.kind === 'box-owner' || principal.account.isAdmin
}
