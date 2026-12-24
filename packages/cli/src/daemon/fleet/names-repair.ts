// `hobby fleet names repair`, on the authority
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F4 "Repairing
// names"): every `names/` key rebuilt from the project records. Asked
// without `confirmed` it changes nothing and returns what it would change.
// Asked with the list the operator saw, it works the list out again and
// does it only if it is still the same one.
//
// Each change is a transaction on the name's own revision, so a name that
// moves while this runs is left alone and reported. The signed settlement
// (settlement.ts) goes last: it is what ends the conflict on every node, so
// it must not say so before the names are right.

import { isDeepStrictEqual } from 'node:util'
import { HobbyError } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import { requireFinishedAuthority } from './authority.js'
import { loadAuthorityCa } from './ca-store.js'
import { fleetSelf, readIndex, withIndex } from './index-node.js'
import { conflictsIn, labelOf, nameKey, nameValue, planRepair, type IndexView, type NameChange } from './index-view.js'
import { SETTLEMENT_KEY, signSettlement } from './settlement.js'

export interface NamesRepairResult {
  applied: boolean
  // With each node's label, for a person to read.
  changes: Array<NameChange & { fromLabel: string | null; toLabel: string | null; lastSeenLabel: string | null }>
  conflicts: Array<{ name: string; reason: string }>
  // Names that changed under the repair, left as they are.
  skipped: string[]
}

export async function repairNames(ctx: DaemonContext, confirmed?: readonly NameChange[]): Promise<NamesRepairResult> {
  requireFinishedAuthority(ctx.paths)
  const self = await fleetSelf(ctx)
  if (self === null) throw new HobbyError('conflict', 'this authority holds no fleet document')
  return withIndex(ctx, self, async (admin) => {
    const { view, memory } = await readIndex(ctx, self, admin)
    const plan = planRepair(view, memory)
    const result: NamesRepairResult = {
      applied: false,
      changes: plan.changes.map((c) => describe(view, c)),
      conflicts: conflictsIn(view, memory).map((c) => ({ name: c.name, reason: c.reason })),
      skipped: [],
    }
    if (confirmed === undefined) return result
    if (!isDeepStrictEqual(plan.changes, confirmed)) {
      throw new HobbyError('conflict', 'the index changed since you looked, so I changed nothing', 'run `hobby fleet names repair` again and read the new list')
    }
    for (const change of plan.changes) {
      const key = nameKey(change.name)
      const { applied } = await admin.transact({
        when: [change.modRevision === null ? { key, absent: true } : { key, modRevision: change.modRevision }],
        ...(change.to === null ? { remove: [key] } : { put: [{ key, value: nameValue(change.to.projectId, change.to.node) }] }),
      })
      if (!applied) result.skipped.push(change.name)
    }
    if (result.skipped.length === 0) {
      const at = Math.max(Date.now(), (view.settlement?.at ?? 0) + 1)
      const ca = await loadAuthorityCa(ctx.paths, 'fleet')
      await admin.putKey(SETTLEMENT_KEY, await signSettlement(ca, self.fleetId, { at, owners: plan.owners, passedOver: plan.passedOver }))
      result.applied = true
      result.conflicts = conflictsAfter(await readIndex(ctx, self, admin))
    }
    return result
  })
}

function conflictsAfter(reading: Awaited<ReturnType<typeof readIndex>>): NamesRepairResult['conflicts'] {
  return conflictsIn(reading.view, reading.memory).map((c) => ({ name: c.name, reason: c.reason }))
}

function describe(view: IndexView, change: NameChange): NamesRepairResult['changes'][number] {
  const label = (node: string | undefined | null): string | null => (node === undefined || node === null ? null : labelOf(view, node))
  return { ...change, fromLabel: label(change.from?.node), toLabel: label(change.to?.node), lastSeenLabel: label(change.lastSeenOn) }
}
