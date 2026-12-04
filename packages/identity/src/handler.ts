// The one way a network request reaches Better Auth.
//
// The caller (the daemon's network listener) has already normalized the path
// into segments and passes the ones after "identity". This checks them against
// the allowlist, and if the request is allowed, rewrites req.url from those
// same segments before the library sees it. That rewrite is the point: the
// library then routes on exactly the path that was checked, and never on the
// raw URL the client sent.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { toNodeHandler } from 'better-auth/node'
import { isAllowedEndpoint } from './endpoints.js'
import { IDENTITY_BASE_PATH, type Identity } from './identity.js'

export type IdentityHandler = (req: IncomingMessage, res: ServerResponse, segments: string[]) => Promise<boolean>

// Returns false, having written nothing, when the request is not allowed, so
// the caller answers the way it answers any unknown path.
export function createIdentityHandler(identity: Identity): IdentityHandler {
  const library = toNodeHandler(identity.auth)
  return async (req, res, segments) => {
    if (!isAllowedEndpoint(req.method ?? 'GET', segments)) {
      return false
    }
    let search = ''
    try {
      search = new URL(req.url ?? '/', 'http://localhost').search
    } catch {
      return false
    }
    req.url = `${IDENTITY_BASE_PATH}/${segments.map(encodeURIComponent).join('/')}${search}`
    await library(req, res)
    return true
  }
}
