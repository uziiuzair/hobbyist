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
