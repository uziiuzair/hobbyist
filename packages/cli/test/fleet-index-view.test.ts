// The rules of the project index as functions of one read of it (ADR 0024;
// F4 of docs/fleet/specs/2026-11-23-mesh-and-membership-design.md):
// finding an owner, what reconcile would do, and what a names repair would
// change. No etcd and no store.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Project, RememberedOwner } from '@hobby.sh/core'
import type { FleetDocument } from '../src/daemon/fleet/document.js'
import type { IndexEntry } from '../src/daemon/fleet/index-client.js'
import {
  blocksOwnChanges,
  buildView,
  conflictsIn,
  goneProjects,
  labelOf,
  memoryOf,
  nameKey,
  nameValue,
  newlyConfirmed,
  ownerOf,
  planReconcile,
  planRepair,
  recordKey,
  recordValue,
  type IndexView,
  type Settlement,
} from '../src/daemon/fleet/index-view.js'

const A = 'node-a'
const B = 'node-b'
const C = 'node-c'

const DOCUMENT = {
  members: [A, B, C].map((id) => ({ id, label: id.replace('node-', 'box-'), meshAddress: '100.64.0.9', role: 'nonvoter', certFingerprints: [], joinedAt: '' })),
  removed: [],
} as unknown as FleetDocument
// The same fleet after `hobby fleet remove box-r`, whose projects stay.
const R = 'node-r'
const AFTER_REMOVAL = { ...DOCUMENT, removed: [{ id: R, label: 'box-r', removedAt: '2026-12-24T00:00:00.000Z' }] } as unknown as FleetDocument
const viewAfter = (entries: IndexEntry[]): IndexView => buildView(entries, AFTER_REMOVAL, null)

let revision = 0
function entry(key: string, value: string): IndexEntry {
  revision++
  return { key, value, createRevision: String(revision), modRevision: String(revision), leased: false }
}
const named = (name: string, id: string, node: string): IndexEntry => entry(nameKey(name), nameValue(id, node))
const record = (node: string, id: string, name: string, state: 'ready' | 'creating' = 'ready'): IndexEntry => entry(recordKey(node, id), recordValue(name, state, '2026-12-23T00:00:00.000Z'))
const view = (entries: IndexEntry[], settlement: Settlement | null = null): IndexView => buildView(entries, DOCUMENT, settlement)
const remembered = (...owners: Array<[string, string, number?]>): ReturnType<typeof memoryOf> =>
  memoryOf(owners.map(([projectId, nodeId, settledAt]): RememberedOwner => ({ projectId, nodeId, settledAt: settledAt ?? 0 })))
const NOTHING = memoryOf([])
const local = (id: string, name: string): Project => ({ id, name }) as Project

test('an owner is confirmed only when the name, the record and the membership agree', () => {
  assert.deepEqual(ownerOf(view([named('shop', 'p1', B), record(B, 'p1', 'shop')]), 'shop', NOTHING), { kind: 'owned', node: B, projectId: 'p1' })
  assert.deepEqual(ownerOf(view([]), 'shop', NOTHING), { kind: 'none' })
  assert.equal(ownerOf(view([named('shop', 'p1', B), record(B, 'p1', 'shop', 'creating')]), 'shop', NOTHING).kind, 'creating')
  const cases: Array<[string, IndexEntry[]]> = [
    ['no record behind the name', [named('shop', 'p1', B)]],
    ['a node outside the fleet', [named('shop', 'p1', 'node-z'), record('node-z', 'p1', 'shop')]],
    ['the record calls it something else', [named('shop', 'p1', B), record(B, 'p1', 'blog')]],
    ['another member has the same project', [named('shop', 'p1', B), record(B, 'p1', 'shop'), record(C, 'p1', 'other')]],
    ['another member has a ready record of the name', [named('shop', 'p1', B), record(B, 'p1', 'shop'), record(C, 'p2', 'shop')]],
    ['the name is missing', [record(B, 'p1', 'shop')]],
    ['the name is not readable', [entry(nameKey('shop'), 'rubbish'), record(B, 'p1', 'shop')]],
  ]
  for (const [what, entries] of cases) assert.equal(ownerOf(view(entries), 'shop', NOTHING).kind, 'conflict', what)
})

test('records of nodes outside the fleet document are ignored, so removing a node settles its conflicts', () => {
  const entries = [named('shop', 'p1', B), record(B, 'p1', 'shop'), record('node-gone', 'p1', 'shop'), record('node-gone', 'p2', 'shop')]
  assert.equal(ownerOf(view(entries), 'shop', NOTHING).kind, 'owned')
})

test('a different owner than the one remembered is a conflict while the old one is a member, and accepted once it is not', () => {
  const entries = [named('shop', 'p1', C), record(C, 'p1', 'shop')]
  assert.equal(ownerOf(view(entries), 'shop', remembered(['p1', B])).kind, 'conflict')
  assert.equal(ownerOf(view(entries), 'shop', remembered(['p1', 'node-gone'])).kind, 'owned')
  assert.deepEqual(newlyConfirmed(view(entries), remembered(['p1', B])), [], 'a conflict is never remembered')
  assert.deepEqual(newlyConfirmed(view(entries), remembered(['p1', 'node-gone'])), [{ projectId: 'p1', nodeId: C, settledAt: 0 }])
})

test('a repair settles a remembered owner once: an older settlement put back does nothing', () => {
  const entries = [named('shop', 'p1', C), record(C, 'p1', 'shop')]
  const settled: Settlement = { at: 50, owners: { p1: C }, passedOver: [] }
  assert.deepEqual(newlyConfirmed(view(entries, settled), remembered(['p1', B])), [{ projectId: 'p1', nodeId: C, settledAt: 50 }])
  // Settled at 50 for C. Later settled at 80 for B; the 50 one replayed.
  assert.equal(ownerOf(view(entries, settled), 'shop', remembered(['p1', B, 80])).kind, 'conflict')
})

test('repair: the oldest ready record on a member wins, the loser is passed over, and dangling names go', () => {
  const entries = [
    record(B, 'p1', 'shop'),
    record(C, 'p2', 'shop'),
    named('shop', 'p2', C),
    named('ghost', 'p9', B),
    named('soon', 'p5', A),
    record(A, 'p5', 'soon', 'creating'),
    record(A, 'p6', 'lost-name'),
    named('fine', 'p7', A),
    record(A, 'p7', 'fine'),
    record('node-z', 'p0', 'fine'),
  ]
  const plan = planRepair(view(entries), NOTHING)
  assert.deepEqual(
    plan.changes.map((c) => [c.name, c.from?.node ?? null, c.to?.node ?? null]),
    [
      ['ghost', B, null],
      ['lost-name', null, A],
      ['shop', C, B],
    ]
  )
  assert.deepEqual(plan.passedOver, [`${C}/p2`])
  assert.deepEqual(plan.owners, { p1: B, p6: A, p7: A })
})

test('after a repair the loser is no conflict, may be changed, and cannot win the name back from a newer project', () => {
  const old = record(C, 'p2', 'shop')
  const fresh = record(B, 'p3', 'shop')
  const settled: Settlement = { at: 1, owners: {}, passedOver: [`${C}/p2`] }
  const v = view([old, fresh, named('shop', 'p3', B)], settled)
  assert.equal(ownerOf(v, 'shop', NOTHING).kind, 'owned')
  assert.equal(blocksOwnChanges(v, NOTHING, C, { id: 'p2', name: 'shop' }), null)
  assert.deepEqual(planRepair(v, NOTHING).changes, [])
  assert.deepEqual(planReconcile(v, C, [local('p2', 'shop')]).nameless, [{ name: 'shop', node: B }])
  // Its rival gone, it takes the free name.
  assert.equal(planReconcile(view([old], settled), C, [local('p2', 'shop')]).recreate.length, 1)
})

test('repair warns when the winner is not where the project was last confirmed', () => {
  const plan = planRepair(view([record(C, 'p1', 'shop'), named('shop', 'p1', B)]), remembered(['p1', B]))
  assert.equal(plan.changes[0]?.lastSeenOn, B)
})

test('both sides of a dispute have their changes held, and nothing else does', () => {
  const v = view([named('shop', 'p1', B), record(B, 'p1', 'shop'), record(C, 'p2', 'shop'), record(B, 'p3', 'blog'), named('blog', 'p3', B)])
  assert.notEqual(blocksOwnChanges(v, NOTHING, B, { id: 'p1', name: 'shop' }), null)
  assert.notEqual(blocksOwnChanges(v, NOTHING, C, { id: 'p2', name: 'shop' }), null)
  assert.equal(blocksOwnChanges(v, NOTHING, B, { id: 'p3', name: 'blog' }), null)
  // The name key gone as well: still a dispute with a rival record, and only
  // reconcile's to mend without one.
  const unnamed = view([record(B, 'p1', 'shop'), record(C, 'p2', 'shop'), record(B, 'p3', 'blog')])
  assert.notEqual(blocksOwnChanges(unnamed, NOTHING, B, { id: 'p1', name: 'shop' }), null)
  assert.equal(blocksOwnChanges(unnamed, NOTHING, B, { id: 'p3', name: 'blog' }), null)
  // Never registered: another node has the name, and this copy is nobody's.
  assert.equal(blocksOwnChanges(v, NOTHING, A, { id: 'p8', name: 'shop' }), null)
  assert.deepEqual(conflictsIn(v, NOTHING).map((c) => c.name), ['shop'])
})

test('reconcile: registers what is missing, ignores creating, puts a missing name back', () => {
  const v = view([record(A, 'p1', 'one'), named('one', 'p1', A), record(A, 'p2', 'two'), record(A, 'p3', 'three', 'creating'), named('three', 'p3', A)])
  const plan = planReconcile(v, A, [local('p1', 'one'), local('p2', 'two'), local('p3', 'three'), local('p4', 'four')])
  assert.deepEqual(plan.register.map((p) => p.name), ['four'])
  assert.deepEqual(plan.recreate.map((r) => r.name), ['two'])
  assert.deepEqual(plan.candidates, [])
})

test('the mass-removal guard: one candidate goes, several go only from a store with projects and up to half the records', () => {
  const own = (n: number): IndexEntry[] => Array.from({ length: n }, (_, i) => record(A, `p${i}`, `n${i}`))
  const locals = (n: number): Project[] => Array.from({ length: n }, (_, i) => local(`p${i}`, `n${i}`))
  const held = (records: number, kept: number): boolean => planReconcile(view(own(records)), A, locals(kept)).held
  assert.equal(held(1, 0), false)
  assert.equal(held(2, 0), true, 'an empty store')
  assert.equal(held(4, 2), false, 'exactly half')
  assert.equal(held(5, 2), true, 'more than half')
})

// The review of 2026-12-24, M9: any member writes these keys, and what is
// read from them is printed to a person's terminal.
test('a name or an id with a control character in it is not read from the index', () => {
  const ESC = '\u001b'
  const seen = view([
    named(`shop${ESC}[2J`, 'p1', B),
    record(B, 'p1', `shop${ESC}[2J`),
    named('blog', 'p2', `${ESC}]0;x\u0007`),
    record(C, `p3${ESC}[1m`, 'docs'),
    named('wiki', 'p4', C),
    record(C, 'p4', 'wiki'),
  ])
  assert.deepEqual([...seen.names.keys()], ['blog', 'wiki'])
  assert.equal(seen.names.get('blog')?.target, null)
  assert.deepEqual(seen.records.map((r) => r.name), ['wiki'])
  assert.equal(JSON.stringify([...seen.names.values(), ...seen.records.map((r) => ({ ...r, createRevision: 0 }))]).includes('\\u001b'), false)
})

// KNOWN GAP, the review of 2026-12-24, S2. Not fixed here on purpose: what
// to do about it is a design question for the owner (the proposal is that
// the authority countersigns project records).
//
// The owners a node remembers are keyed by project id (memoryOf), so a voter
// that removes the real owner's record at raft level and writes the name
// under a NEW project id on itself is compared with nothing: every node,
// the ones that remember the real owner included, reads the name as owned
// by the voter, with no conflict to report, and `hobby fleet names repair`
// plans no change. Until this passes, the spec's Security section must not
// say a voter cannot redirect a name on a node that saw its real owner.
const S2_GAP = 'known gap (review S2): owners are remembered by project id, so a name moved to a new id on another node is not a conflict. Waits on the owner\'s decision about the authority countersigning project records'
test('a name redirected under a new project id is a conflict on a node that remembers the real owner', { skip: S2_GAP }, () => {
  // `shop` was project p1 on B, and this node saw it there.
  const memory = remembered(['p1', B])
  // C, a voter, deleted B's record and wrote its own under a new id.
  const redirected = view([named('shop', 'p2', C), record(C, 'p2', 'shop')])
  assert.equal(ownerOf(redirected, 'shop', memory).kind, 'conflict')
  assert.deepEqual(conflictsIn(redirected, memory).map((c) => c.name), ['shop'])
  assert.deepEqual(newlyConfirmed(redirected, memory), [], 'the new owner is not remembered')
})

// --- F6: a removed node's projects ---------------------------------------------------

test('a name left by a removed node is ownerGone, not a conflict, and only for a node the document lists as removed', () => {
  const entries = [named('shop', 'p1', R), record(R, 'p1', 'shop')]
  const v = viewAfter(entries)
  assert.deepEqual(ownerOf(v, 'shop', NOTHING), { kind: 'gone', node: R, projectId: 'p1' })
  assert.deepEqual(goneProjects(v, NOTHING), [{ id: 'p1', name: 'shop', node: R }])
  assert.equal(labelOf(v, R), 'box-r')
  assert.deepEqual(conflictsIn(v, NOTHING), [])
  // The same keys under a prefix nobody signed for stay what they were.
  assert.equal(ownerOf(view(entries), 'shop', NOTHING).kind, 'conflict')
  assert.deepEqual(goneProjects(view(entries), NOTHING), [])
  // A record whose name key went missing is still listed, once.
  assert.deepEqual(goneProjects(viewAfter([record(R, 'p1', 'shop'), record(R, 'p9', 'half', 'creating')]), NOTHING), [{ id: 'p1', name: 'shop', node: R }])
  // The name alone is not enough (the F6 review, S5): any member's etcd
  // role writes any name, so a name with no record of the removed node's
  // behind it is a conflict, which a repair clears.
  const alone = viewAfter([named('shop', 'p1', R)])
  assert.deepEqual(goneProjects(alone, NOTHING), [])
  assert.match((ownerOf(alone, 'shop', NOTHING) as { reason?: string }).reason ?? '', /box-r, which was removed from the fleet and left no record of it/)
  assert.deepEqual(planRepair(alone, NOTHING).changes.map((c) => [c.name, c.to]), [['shop', null]])
  // Nor is a name that points at another project id than the record's.
  const other = viewAfter([named('shop', 'p2', R), record(R, 'p1', 'shop')])
  assert.equal(ownerOf(other, 'shop', NOTHING).kind, 'conflict')
  assert.deepEqual(planRepair(other, NOTHING).changes.map((c) => [c.name, c.to]), [['shop', null]])
})

test('a member with the project wins over a removed node: a conflict a repair gives to the member, never ownerGone', () => {
  const v = viewAfter([named('shop', 'p1', R), record(R, 'p1', 'shop'), record(B, 'p2', 'shop')])
  assert.equal(ownerOf(v, 'shop', NOTHING).kind, 'conflict')
  assert.deepEqual(goneProjects(v, NOTHING), [])
  assert.deepEqual(planRepair(v, NOTHING).changes.map((c) => [c.name, c.to?.node ?? null]), [['shop', B]])
  // And a member that owns the name outright is not disturbed by what the removed node left.
  const owned = viewAfter([named('shop', 'p2', B), record(B, 'p2', 'shop'), record(R, 'p1', 'shop')])
  assert.equal(ownerOf(owned, 'shop', NOTHING).kind, 'owned')
  assert.deepEqual(goneProjects(owned, NOTHING), [])
})

test('a names repair leaves a removed node\'s names alone: only forget-projects frees them', () => {
  const v = viewAfter([named('shop', 'p1', R), record(R, 'p1', 'shop'), named('stale', 'p7', 'node-z')])
  assert.deepEqual(planRepair(v, NOTHING).changes.map((c) => [c.name, c.to]), [['stale', null]])
})

test('reconcile and a remembered owner treat a removed node as no member', () => {
  const v = viewAfter([named('shop', 'p1', B), record(B, 'p1', 'shop')])
  assert.equal(ownerOf(v, 'shop', remembered(['p1', R])).kind, 'owned')
  assert.deepEqual(planReconcile(viewAfter([named('shop', 'p1', R), record(R, 'p1', 'shop')]), B, []).candidates, [])
})
