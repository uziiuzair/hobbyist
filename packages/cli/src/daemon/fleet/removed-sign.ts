// The wording of the less sure of the two signs by which a data node says
// "removed from fleet" (leave.ts removedFromFleet; the spec's item 79): its
// tailscaled is logged out, which a removal does and other things do too.
// By itself, with no imports, because the CLI knows the sign by it and says
// it as "removed, or logged out some other way".
export const REMOVED_BY_MESH = "the fleet's mesh no longer knows this box, as after `hobby fleet remove` on the authority"
