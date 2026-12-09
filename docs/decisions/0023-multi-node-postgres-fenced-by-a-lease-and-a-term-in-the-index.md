# 0023. Multi-node Postgres, fenced by a lease and a term in the index

Status: PROPOSED
Date:   2026-12-09

This replaces the ADR 0023 drafted on PR #225 (a standby pair), which was
never accepted. It depends on ADR 0024 (a fleet of whole boxes, PROPOSED on
PR #230) and, through it, on ADR 0025 and ADR 0026 (PR #231). Nothing here is
built. The design is
`docs/engine/specs/2026-12-09-multi-node-postgres-design.md`, and the tool
comparison behind decision 2 is
`docs/engine/research/2026-12-09-failover-tools-for-the-fleet.md`.

**This is a direction draft for the owner, not a finished design.** Four
independent reviews have run (7, 4, 4 and 2 blocking issues). The core held
in every one: the term compare-and-swap in etcd (decision 3), the fence
driven by the lease with 10 s of margin (decision 4), and the degrade
ordering (decision 6). The latest review's two blocking issues are fixed
(timeline numbers, decision 7; a symlink in the data directory, decision 4);
its should-fix items are listed in the spec under "Known open issues".
Whether to build the failover logic into the daemon at all, or run Patroni
beside each replicated Postgres, is left to the owner as the spec's open
question 1, and the spec's "Changes to ADR 0024" is the list to fold into
0024 before it is accepted.

## Context

A project in Hobbyist lives on one box. ADR 0024 lets several boxes form a
fleet with a shared index in etcd, and keeps every project on one owner node.
What a fleet still cannot do is keep a project's database serving when its
node is lost.

The #225 draft tried that with two boxes and an optional witness. Uzair's
review on 2026-11-18 found three blocking problems:

1. **Split brain under a partition.** The term was checked only on
   connections one proxy forwarded to the other. An old primary cut off from
   its standby kept serving its own clients, degraded to asynchronous on its
   own, and kept acknowledging writes while the standby promoted.
2. **The degrade order was not stated.** A primary must record that it is
   degraded somewhere outside itself before it stops waiting for its standby,
   or the standby can be promoted while missing acknowledged writes. And
   "failover starts immediately" at lease expiry left the old primary no time
   to stop.
3. **The synchronous standby name never matched.** `pg_basebackup -S` names
   a slot, not the `application_name` that `synchronous_standby_names`
   matches, so every commit would have waited forever.

He then redirected the work: a fleet rather than a pair, a majority for three
or more nodes with a witness only as a two-node fallback, read replicas with
their own address, a role per project rather than per machine, and "the
operator places, Hobby obeys". On PR #230 (2026-12-09) he asked for this ADR
before anything past ADR 0024's F0 is built, to show that the index and the
term are what failover needs.

They are, with one correction to ADR 0024: its term sits in
`nodes/<owner>/projects/<projectId>`, a key only the owner may write. A
standby that has to take over cannot compare-and-swap a key it may not write.
So for a replicated project the term moves into a key of its own, which both
candidates may write. Decision 4 and the spec's "Changes to ADR 0024" list
every such change.

## Decision

**1. Replication is per project, placed by the operator.**

```
hobby ha on shop --standby node-b --read node-c [--mode sync|strict|async]
```

The project's current owner stays primary. `--standby` names the one node
that may take over. `--read` names nodes that hold read replicas, reached at
their own address, `shop-ro`. Nothing moves on its own except a failover to
the standby the operator chose. There is no scheduler. Plain Postgres
streaming replication, stock image, and every data directory stays a plain
PGDATA (ADR 0003). A replicated project never sleeps: a standby must stream
and a synchronous commit needs it awake, and ADR 0025 decision 7 already
makes sleep a property of a kind rather than of every project.

**2. Failover is logic in the daemon, on Patroni's published algorithm, not
an external tool.** Patroni, pg_auto_failover and stolon each start and stop
Postgres themselves, which the daemon already does for sleep, settings,
snapshots, branches and eject, and Patroni would also need a custom image and
one Python process per replicated copy. pg_auto_failover adds a second
decider beside etcd. stolon has had no release since 2021, and
CloudNativePG needs Kubernetes. The daemon gains no new process: it holds a
lease in the etcd ADR 0024 already runs. What is copied is named in the
spec: Patroni's leader key on a lease and its synchronous-state invariant,
its lag bound for asynchronous failover and strict mode, pg_auto_failover's
degrade rule, and CloudNativePG's rule that an isolated primary stops itself.
Patroni in a custom image is the named fallback if the fault harness (H0)
finds a safety failure that cannot be fixed. **This choice is reopened for
the owner** (spec, open question 1), with Patroni's measured memory and
which review findings it already handles.

**3. Who is primary is decided only by a compare-and-swap in etcd that
raises the project's term.** Per replicated project the index holds:

- `ha/<projectId>/spec`: the placement (the two nodes that may be primary,
  the replicas, the mode), **signed by the authority** with a placement key
  listed in the fleet document, so a node that can write etcd cannot add
  itself to a placement.
- `ha/<projectId>/term`: `{term, primary, sync, syncStandby}`.
- `ha/<projectId>/leader`: `{node, term}`, attached to the primary node's
  lease (30 s).
- `ha/<projectId>/timelines/<tli>`: the history file of each promotion, with
  the node and term that made it, written before that primary's first
  client write (decision 7).

A node becomes primary in one transaction that requires the leader key to be
absent, the term and spec unchanged since it read them, and, unless the
operator passes `--accept-data-loss`, the data-safety condition of the mode
(decision 6). It writes `term + 1` and its own leader key together. The only
other way to hold the leader key is to claim a term that already names the
node. The leader key is deleted only by lease expiry, by the primary itself
after it has stopped serving or as the last step of `ha off` (under a signed
`off` spec no node takes over), or by `ha resume` while the project is held
and every copy fenced. **There is no command that makes a node
primary without the index**, not even by hand: a node cut off from the
majority cannot tell a dead peer from one that is alive on the majority's
side.

**4. The old primary stops before anyone else can start.** A replicated
Postgres publishes no TCP port and is on no network an app or another box
can reach: its only ways in are its node's proxy and a Unix socket in a
folder only the daemon's user can enter, and every connection on that
socket proves a password (its `pg_hba.conf` is the daemon's, with no
`trust` line, unlike the image's). So closing it at the proxy closes it. The primary's
daemon renews its lease every 5 s. If 20 s pass from the send of the last
keepalive that succeeded, it fences: its proxy refuses and closes the
project's connections, `standby.signal` is written into the data directory
so a later start comes up read-only, and Postgres is killed. Every client is
the superuser and can make links inside the data directory, and the daemon
runs as root, so **the daemon never opens a path inside the data directory
or the socket folder from the host**: `standby.signal` and every other act
on those folders run inside a container that binds the same folder as
Postgres, as the Postgres uid, where a link cannot reach the host. etcd cannot
expire the lease before 30 s from that same send, so the fence has 10 s of
margin and the standby cannot win the transaction before it. The proxy
process holds the same deadline on its own, as an absolute time on two
clocks (the system monotonic clock, which a process pause cannot fool, and
the wall clock, which keeps counting through a suspend), and checks it on
every chunk it relays, so a primary whose daemon has died or stalled is
still cut off. The proxy never touches Docker; the kill stays with the
daemon, as a second line. A whole virtual machine paused by its hypervisor
stops both clocks; that case ends at the daemon's first keepalive after the
resume, and decision 6 states what it costs. A primary that
fenced only because etcd was unreachable, and still holds its leader key
when etcd returns, serves again, since nobody could have taken over. A node never starts a replicated
project as primary without holding the leader key for the current term, and
never acts on a term lower than one it has already seen.

**5. Clients reach the primary through any node's proxy.** The proxy on every
node routes `shop` to the current primary across the mesh, and `shop-ro` to a
replica. Between nodes it speaks mutual TLS with the node certificates of ADR
0024, and sends the term it routed on. The receiving node serves only if it
holds the leader key for that term, so a stale route is refused, never
served. A stable public name for the database is the front door, ADR 0024's
"what this does not decide" and step 3 of the order Uzair set; until then a
client lists several nodes, or uses any one.

**6. The data loss each mode allows is stated, not implied.**

- **`sync` (default):** a commit returns after the standby has flushed it.
  Automatic failover only to a standby recorded as synchronous, so no
  acknowledged commit is lost, unless a session, role or database lowers
  `synchronous_commit` for itself. Postgres reports a commit as done when its
  wait for the standby is cancelled (by `statement_timeout`, say), after a
  warning; the proxy turns that into a dropped connection, so the client
  never hears it succeeded. To keep that warning visible the proxy sets
  `client_min_messages` to `notice` at connection start and refuses a
  statement that raises it; a session that raises it through dynamic SQL is
  the second exception, beside `synchronous_commit`. If the standby is lost
  for 20 s, the primary first records
  `degraded` in the term key by compare-and-swap, and only then stops waiting
  for it. While degraded, automatic failover is off. Turning sync back on
  happens in the reverse order: Postgres first, the record last.
- **`strict`:** never degrades. Writes wait while the standby is gone,
  and also after a failover: the new primary waits for the other pair node
  before it acknowledges anything, as Patroni's strict mode does.
- **`async`:** commits never wait. Automatic failover only when the standby
  was within 1 MiB of the primary's last published position. A failover can
  lose writes acknowledged in roughly the last 30 s before it, and a
  partition can lose what the old primary acknowledged before it fenced.
  A primary whose whole virtual machine was paused past its lease can, on
  resuming, acknowledge writes while the standby is already primary, until
  its next keepalive fails or its grant runs out: at most 20 s, expected a
  few seconds, measured in H0; those are lost too, and kept in its diverged copy. This
  is the one case where two nodes acknowledge writes at once, and only in
  `async`: in `sync` the resumed node's commits wait for a standby that no
  longer follows it.

**7. A returning old primary is rewound, or recloned, and never discarded
silently.** It comes back only as a standby. Before `pg_rewind` throws away
its divergent tail, the old data directory is kept aside under a dated name;
Hobbyist never deletes it automatically.

Postgres numbers a new timeline from the history files the promoted copy
happens to hold, so two copies can pick the same number, and both Postgres
and `pg_rewind` treat an equal number as no divergence. So: every promotion
first copies every history file recorded in the index into the copy, so it
picks a number above all of them, and records its own before any client
writes; a copy is followed or rewound only if its history (timelines and
switch points) matches the index, and otherwise is set aside and rebuilt;
and a copy that ever left recovery on its own (a replica promoted by a
superuser, say) is always rebuilt.

**8. Two-node fleets use the authority as the third vote.** ADR 0024 already
makes the authority, which holds no projects, a voter. Auth plus two data
nodes is three voters, which is the smallest fleet `ha on` accepts. A fleet
with one voter is refused, since losing that one voter would fence every
primary.

**9. Every Hobbyist promise holds for a replicated project.** `hobby eject`
runs on the primary as today. On the standby it is refused while the primary
is alive (eject there instead); when the primary's box is dead, it fails
over to the standby first; with the index down too, it ejects a promoted copy
of the stopped standby (`--from-standby`), as a fork, and changes nothing in
the fleet. A replica can do the same (`--from-replica`). So you
can leave even when the primary's box is dead.
Snapshots are taken online on the primary. A branch is made from an online
base backup of the primary, or from a stopped read replica. In-place restore
is refused while replication is on. Delete fences first, then removes every
copy.

**10. CLI and MCP parity.** Every `hobby ha` verb has an MCP tool of the same
name and errors. Every verb that can lose acknowledged writes or delete a
copy (`failover` and `resume` with `--accept-data-loss`, `rebuild --discard`,
`ha off`, `ha standby ... none`, and delete) requires the project name as
confirmation. No verb deletes a copy before a newer copy is consistent, and
no verb but `hobby delete` deletes a diverged copy; delete removes every copy
of the project, diverged ones included, and lists them before it does.

## Which part answers which #225 blocker

| Blocker | Answered by |
|---|---|
| 1. Split brain under a partition | Decisions 3 and 4: the standby can be promoted only by a compare-and-swap that needs a majority and an expired lease, and the old primary stops itself 10 s before its lease can expire, in the daemon and in the proxy, whoever its clients are. Majority, not a witness, decides (decision 8). |
| 2. Degrade order and no margin | Decision 6: `degraded` is recorded by compare-and-swap before `synchronous_standby_names` is cleared, and failover requires the record to say `sync`. Decision 4: 10 s between the fence and the earliest expiry. |
| 3. The standby name never matches | The spec sets `application_name` in `primary_conninfo` per node, quotes it in `synchronous_standby_names`, and `ha on` checks `pg_stat_replication.sync_state` before it records `sync`, rolling back if it never matches. The same class of bug, a replication connection whose database name is not what it looks like, is handled by routing replication on a listener of its own per resource, and both are H0 checks through the real proxy. The same review found the same class again (a `client_min_messages` setting hiding the warning the fence relies on), now handled and an H0 check. |

## What this does not decide

- **A stable public address for a project,** and apps and workers of a
  replicated project running on more than one node. That is the front door
  ADR. Apps are built on their own node today (`buildAppImage`,
  `packages/app/src/build.ts`) and there is no registry, so an app on a dead
  node stays down until then.
- **Projects that hold state outside Postgres.** `ha on` refuses a project
  with a queue or a Durable Object.
- **Projects with more than one postgres resource.** Refused for now, since
  the index holds one term per project.
- **Replicating a branch.** Refused, and `hobby reset` of a replicated
  project too: reset replaces the data directory under the standby.
- **macOS nodes holding replicated copies.** Refused for now: the socket
  that makes the proxy the only way in does not cross Docker Desktop's VM.
- **More than one standby,** quorum commit, and moving a project between
  nodes as a verb. Moving becomes possible with what is here (`ha on`,
  switchover, `ha off`), but is not designed as a command.
- **Rolling settings changes through a switchover.** A settings change on a
  replicated project restarts the primary as it does today.
- **`identity.db`.** It stays on one node with a written restore, as ADR
  0024 decided. It is SQLite, not a project's Postgres.

## Alternatives rejected

- **Patroni.** Best algorithm, wrong shape here: it must be the parent of
  Postgres, so a custom image and a second owner of the container, and one
  Python process per replicated copy on 1 GB boxes (about 40 MB RSS each,
  measured for this draft). Its algorithm is what decision 3 copies.
  Reopened for the owner as the spec's open question 1.
- **pg_auto_failover.** A monitor that is one more Postgres with an extension,
  deciding beside etcd.
- **stolon.** No release since v0.17.0 on 2021-09-03.
- **CloudNativePG.** Kubernetes.
- **A witness instead of a majority.** Rejected by Uzair on 2026-11-18. The
  authority is the third vote.
- **The term in the owner's record, as ADR 0024 placed it.** The standby
  cannot write it, so it cannot fence anything.
- **Failover that only the authority performs.** The authority would become
  the one box whose loss stops every failover.
- **A term check in the proxy as the only fence.** That was the #225 design.
  It does not cover clients that reach the old primary directly.
- **Read and write split inside the proxy.** The proxy does not parse SQL,
  so it cannot tell a read from a write. Replicas get their own address.
- **Letting replicated projects sleep.** The standby and replicas would sleep
  with it, and a synchronous wake would need two boxes inside the 3 second
  cold start ceiling. Unmeasured, and not needed by anyone yet.
- **A command to force a primary while the index is down.** Drafted and
  removed after review: whatever it did, a second partition could leave two
  primaries. The ways back from a lost majority are the voters returning,
  or ADR 0024's `hobby fleet recover`, then `hobby ha resume`.
- **Patroni's failsafe mode (a primary keeps serving while etcd is down if
  it can reach every member).** It would keep projects up through a lost
  majority. Left as an open question rather than built first, since it adds a
  second way to decide.

## Consequences accepted

- **A replicated primary that cannot reach the etcd majority stops serving.**
  This replaces ADR 0024 decision 10 for these projects only. Losing two of
  three voters, for example the authority and one data node, takes every
  replicated project down even on a healthy primary, until a voter returns
  (it then serves again within seconds) or the operator recovers the index.
  Five voters remove that case.
- **A failover takes about 30 to 40 seconds** at the default timings, and a
  planned switchover a few seconds. Open sessions end in both. New
  connections are held for up to `wakeTimeoutMs` (30 s by default,
  `packages/core/src/config.ts`), so many clients see an error and must
  retry.
- **Synchronous commit costs a mesh round trip per commit,** which across
  providers can be tens of milliseconds. `ha on` measures and prints it.
- **Every standby and replica is a full running Postgres** on another node,
  awake all the time. On 1 GB boxes that is real memory taken from other
  projects.
- **A compromised voter, or a compromised node of a project's pair, can force
  a failover** of that project, including to a standby that is behind, and
  so can cause data loss in any mode. It cannot make a node outside the
  signed placement primary. A compromised pair node also holds the data and
  the replication password already; a compromised voter that is not in the
  pair gets neither.
- **Changing a replicated project's placement needs the authority,** and so
  does `ha off` and delete. Failover, switchover and serving do not.
- **Asynchronous failover loses data,** bounded only roughly. The CLI says so
  when the mode is chosen.
- **A replicated Postgres has no published port,** unlike every other
  resource, so tools on the box that used `127.0.0.1:<port>` reach it
  through the proxy instead. The box owner can still reach it through its
  socket or `docker exec`, which the fence does not cover; the daemon's own
  direct routes check for a live grant first.
- **The fence depends on Hobbyist's own processes being supervised.** If the
  daemon and the proxy process both die, nothing reaches Postgres until the
  shipped systemd unit restarts the daemon, which fences before it serves.
  A box run without that unit has no restart.
- **New failover code is where data gets lost.** Automatic failover ships
  only after manual failover has run on the design partner's projects, and
  only behind the fault harness.

## What would have to change to revisit

- **Adopt Patroni in a custom image** if the fault harness finds a safety
  failure in the daemon's logic that cannot be fixed within the H0 gate, or
  if the logic keeps needing fixes after H3 ships.
- **Drop automatic failover and keep manual** if, after H3, false failovers
  (a healthy primary fenced by etcd trouble) happen more than once a month
  on the design partner's fleet.
- **Allow sleep for replicated projects** if someone needs it and the
  two-box wake fits the 3 second ceiling, measured.
- **Delete replication** if, sixty days after H1 ships, the design partner
  runs no replicated project daily.
