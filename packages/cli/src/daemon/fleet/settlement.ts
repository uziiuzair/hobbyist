// The authority's signed record of a names repair
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F4 "Repairing
// names", and the amendment's "Building F4").
//
// Rebuilding the `names/` keys is not enough to end a conflict on the other
// nodes: each remembers the owner it last confirmed, and refuses a different
// one while the old owner is still a member, exactly so that a rewritten
// index cannot redirect it. Nor does it end one where two nodes each have a
// ready record for a name, since only the node itself may remove its record.
// So a repair also publishes who owns what and which records lost, signed
// with the fleet CA, in the one key `/hobby/v1/settled`. A voter can delete
// it or put an older one back, which can bring a conflict back but can never
// name an owner the authority did not.
//
// A JWT through `jose`, like the fleet document (document.ts), with its own
// `typ`, so neither is ever taken for the other.

import { randomUUID } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'
import type { CertificateAuthority } from './ca.js'
import { FLEET_DOCUMENT_ALG, fleetCaVerifyKey } from './document.js'
import { INDEX_PREFIX } from './index-client.js'
import type { Settlement } from './index-view.js'

export const SETTLEMENT_KEY = `${INDEX_PREFIX}settled`
const TYP = 'hobby-settlement+jwt'

export async function signSettlement(ca: CertificateAuthority, fleetId: string, settlement: Settlement): Promise<string> {
  return new SignJWT({ at: settlement.at, owners: settlement.owners, passedOver: settlement.passedOver })
    .setProtectedHeader({ alg: FLEET_DOCUMENT_ALG, typ: TYP })
    .setAudience(fleetId)
    .setIssuedAt()
    .setJti(randomUUID())
    .sign(ca.privateKey)
}

// Null for anything the pinned fleet CA did not sign for this fleet.
export async function verifySettlement(jwt: string, opts: { fleetCa: string; fleetId: string }): Promise<Settlement | null> {
  try {
    const { payload } = await jwtVerify(jwt, await fleetCaVerifyKey(opts.fleetCa), { algorithms: [FLEET_DOCUMENT_ALG], audience: opts.fleetId, typ: TYP })
    const { at, owners, passedOver } = payload
    if (typeof at !== 'number' || typeof owners !== 'object' || owners === null || !Array.isArray(passedOver)) return null
    return { at, owners: owners as Record<string, string>, passedOver: passedOver.filter((p): p is string => typeof p === 'string') }
  } catch {
    return null
  }
}
