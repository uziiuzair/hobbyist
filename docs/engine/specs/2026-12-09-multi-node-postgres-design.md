# Multi-node Postgres: design

Status: PROPOSED (ADR 0023, pending approval)
Date:   2026-12-09

**Nothing in this document is built.** Every command, key, route, setting
and message below is a proposal. It builds on ADR 0024
(`docs/decisions/0024-a-fleet-of-whole-boxes-joined-by-a-mesh-and-a-shared-index.md`)
and its spec (`docs/fleet/specs/2026-11-23-mesh-and-membership-design.md`),
neither of which is built either, and through them on ADR 0026's Phase E
for anything a signed-in person does on another node. Those parts are marked.
Evidence: `docs/engine/research/2026-11-18-ha-prior-art.md` (from the #225
draft) and `docs/engine/research/2026-12-09-failover-tools-for-the-fleet.md`.

## Goal

A project's database keeps serving when the node it lives on is lost, with
the data loss each mode allows stated plainly, and with at most one node
acknowledging writes for it. A replicated Postgres publishes no TCP port and
joins no project network: the only ways in are its node's proxy and a Unix
socket in a folder the daemon owns (H1, "Settings the daemon owns"). The
cases this does not cover are stated where they arise and in ADR 0023
decision 6: a whole virtual machine paused past its lease while in `async`,
and a session that hides the warning Postgres sends when a synchronous wait
is cancelled.

What an operator gets:

- `hobby ha on shop --standby node-b --read node-c` gives `shop` a standby on
  node-b and a read replica on node-c. Nothing else moves.
- `hobby ha switchover shop` moves the primary to the standby in a few
  seconds, with no acknowledged write lost in any mode.
- When node-a is lost, `shop` comes back on node-b: by `hobby ha failover
  shop` in H1, on its own from H3.
- `shop` is reachable through the proxy on every node, and `shop-ro` reads
  from a replica.
- `hobby eject shop` works on the primary's node, and on the standby's node
  when the primary's node is gone.

## Terms

The running example is ADR 0024's, extended: **auth** is the authority (a
voter, no projects), **node-a**, **node-b** and **node-c** are data nodes.
auth, node-a and node-b are the three voters. node-c is not a voter. `shop`
was created on node-a.

- **Replicated project.** A project with `ha on`. Every other project is as
  ADR 0024 leaves it.
- **Placement.** For one replicated project: the **pair** (the two nodes that
  may be primary) and the **replicas**. Signed by the authority (H1,
  "The signed placement").
- **Primary.** The pair node that currently holds the **leader key**. The
  other pair node is the **standby**.
- **Read replica.** An asynchronous copy on a node outside the pair, never
  promoted.
- **Term.** A number per replicated project, in `ha/<projectId>/term`, that
  goes up by one at every change of primary.
- **Lease.** The etcd lease each pair node holds, 30 s, that its leader keys
  are attached to.
- **Fence.** Stopping a primary from serving: its proxy refuses and closes
  the project's connections, Postgres is stopped, and `standby.signal` is
  written into the data directory.
- **Grant.** The daemon's permission to its own proxy process to serve a
  project as primary, valid until a deadline.
- **Fleet pg listener.** The proxy's new listener on the mesh address that
  takes Postgres traffic forwarded from other nodes.

## What already exists, and what each piece changes

| Today | File and symbol | Changes |
|---|---|---|
| The proxy routes a name to loopback | `resolveProxyTarget` and `targetFor`, `packages/cli/src/daemon/proxy-resolve.ts`; `ProxyTarget`, `packages/proxy/src/proxy.ts` | For a replicated project, a target can be another node over the mesh (H1, "Routing"). Every other project is unchanged. |
| The proxy is its own process and routes from `state.db` read-only while the daemon is down | `packages/cli/src/proxyd/host.ts`; `docs/proxy/specs/2026-11-18-proxy-outlives-the-daemon.md` | Gains the grant deadline and enforces it alone (H1, "The fence") by closing and refusing connections. It still never touches Docker, so the seam "the proxy asks, the engine acts" holds. Reads a new routing table the daemon writes. |
| The daemon and the proxy process talk over a link | `DaemonMessage`, `ProxyMessage`, `packages/cli/src/proxyd/protocol.ts` | Gains a grant message and a fence message. |
| Containers reach the host through `host.docker.internal`, mapped to the bridge gateway where a proxy listener is bound | `HOST_FROM_CONTAINER` and its comment, `packages/app/src/app.ts`; `extraHosts` in `buildCreateArgs`, `packages/core/src/docker.ts` | Postgres containers of a replicated project get the same mapping on their own network, so a standby reaches its own node's proxy on a replication listener of its own (H1, "Replication path"). |
| Postgres is published on a loopback host port and attached to the project network | `containerSpec` (`ports`, `network`), `packages/pg/src/postgres.ts` | Unchanged for every other project. A replicated one has neither (H1, "Settings the daemon owns"). |
| Postgres runs the stock image, settings as `-c` arguments, config files untouched | `containerSpec`, `packages/pg/src/postgres.ts`; `settingsCommand`, `packages/pg/src/settings.ts` | A replicated resource also gets `-c config_file=` pointing at a file outside the data directory, publishes no host port, sits on its own network instead of the project's, and has its socket folder bound to the host (H1, "Settings the daemon owns"). |
| Replication refused except over the container's socket | header of `packages/cli/src/daemon/basebackup.ts` | A daemon-owned `hba_file` admits one replication role. The data directory's own `pg_hba.conf` is not edited. |
| Online base backup inside the container | `basebackupPostgres`, `packages/cli/src/daemon/basebackup.ts`; `takeOnlineSnapshot`, `packages/cli/src/daemon/snapshots.ts` | Snapshots of a replicated project always use it. Branches of one use it too. |
| Branch and reset pause an awake source | `assertPauseAllowed`, `cloneSourceAtRest`, `branchProject`, `packages/cli/src/daemon/branch.ts` | A replicated source is never paused (H1, "Branches"). |
| In-place snapshot restore | `restoreInPlace`, `packages/cli/src/daemon/snapshots.ts` | Refused on a replicated project. |
| Eject | `ejectRoute`, `renderCompose`, `packages/cli/src/daemon/routes.ts` | Runs on the primary; on the standby it fails over first (H1, "Eject"). |
| Delete | `deleteProjectRoute`, `packages/cli/src/daemon/routes.ts` | Fences, then removes every copy. |
| Wake starts a stopped database | `buildWake`, `packages/cli/src/daemon/context.ts` | Refuses to start a replicated primary without the leader key and a grant. |
| Reconcile trusts what Docker reports | `packages/cli/src/daemon/reconcile.ts` | A running replicated resource on a node without the leader key is fenced before anything is served. |
| Pinning is `sleepAfterSeconds === null` | `Project.sleepAfterSeconds`, `packages/core/src/types.ts`; `/v1/projects/:name/sleep-policy` | `ha on` pins. Unpinning a replicated project is refused. |
| The settings allowlist leaves out replication settings | `SETTINGS`, `packages/pg/src/settings.ts` (its header, and the `synchronous_commit` entry, whose comment says one box has no synchronous standby) | Unchanged for users. `synchronous_commit` of `off` or `local` is refused at project level while the mode is `sync` or `strict`. |
| Container states | `ResourceState`, `packages/core/src/types.ts` | Unchanged. The role (primary, standby, replica, fenced) is a new field, `PostgresConfig.ha`, beside the state, not a new state. |

## Changes to ADR 0024

0024 is PROPOSED, so these are changes to fold into it before it is
accepted, not amendments to an accepted record:

1. **The term moves.** For a replicated project, the term that fences is
   `ha/<projectId>/term`, which both pair nodes may compare-and-swap. The
   `term` in `nodes/<id>/projects/<projectId>` is not read by this design.
   Proposed: drop it from 0024, so there is one term per project, not two.
2. **New keys** under `/hobby/v1/ha/<projectId>/` (H1, "The index"), with
   permissions granted per project by the authority, which holds `root`.
3. **A placement key** in the fleet document: `placementKey`, the public
   half of the key the authority signs placements with.
4. **Owner of a replicated project** is `term.primary`. `names/<name>`
   follows it (item 12), but routing and takeover read the signed spec and
   `term`, never the name. 0024 F4's rule that
   an owner change while the old owner is still a member means conflict does
   not apply to a change that comes with a higher term naming a pair node of
   a valid signed placement. Every node updates the owner it remembers for
   that project when it sees such a change.
5. **Several prefixes may hold one `projectId`.** A record
   `nodes/<id>/projects/<projectId>` gains `role: primary | standby |
   replica`, and records on nodes named in the signed placement are not a
   conflict.
6. **Decision 10 is replaced for replicated projects:** a primary that
   cannot renew its lease stops serving them (H1, "The fence").
7. **F6:** `hobby fleet leave` is refused while the node is in a placement.
   `hobby fleet remove` of a node in a placement needs `--force` (H1,
   "Removing a node"). A removed node that comes back keeps its replicated
   copies fenced, instead of "serving its projects as a single box would".
8. **F7:** after `hobby fleet recover`, every replicated project is held
   until `hobby ha resume` (H1, "Losing the majority").
   The authority keeps every spec it signed, the permissions it granted and
   the private placement key on its own disk and in every export, and
   re-applies them after `recover`, taking the newest signed spec from the
   placement nodes where they hold a higher generation than its export. F7
   step 6 (the authority restoring etcd from its export's snapshot when it
   was the only voter) also writes `held` for every replicated project: every
   restore of etcd from a snapshot does. F3: the authority refuses to go
   below three voters while a project is replicated, unless forced.
9. **Names:** `names/<name>-ro` is reserved for a read address, with value
   `{projectId, readOnly: true}`.
10. **Ports:** one more on the mesh address, the fleet pg listener
    (proposed 7439, beside 0024's `fleetPort` 7438), added to F0 item 6.
11. **F5:** two more calls the fleet makes with a node certificate alone:
    the manifest route (H1, "`ha on`"), allowed only for a node in the
    newest signed placement, and the "do you serve this project?" question
    of rejoin step 2. Both carry data only to nodes the authority placed.
    The fleet document gains `proxy: true | false` per member, and the fleet
    pg listener accepts purpose `client` only from a member marked `true`
    (H1, "The fleet pg listener"); the authority is `false`.
12. **F4 names and reconcile:** each new primary updates `names/<name>` to
    name itself; reconcile registers a standby or replica copy with its role
    and never removes one the newest spec names; `forget-projects` refuses a
    node in a live placement (H1, "Names and reconcile under ADR 0024").
13. **Platforms:** pair and replica nodes run Linux in H1 (H1, "Settings the
    daemon owns"). A macOS node can be a voter, the authority, or hold
    projects that are not replicated.
14. **Decision 11 ("leaving needs nothing from the index")** does not hold
    for a replicated project: `hobby eject --release` on its primary needs
    the index to record `released`, and is refused without it unless
    `--force` (H1, "Eject"). Eject without `--release`, and `--from-standby`
    and `--from-replica`, still need nothing from the index.

## H0. Measure and verify before building

Nothing past H0 starts until these are checked, with hardware, disk type and
versions stated, and filed in `docs/engine/research/` with a script per check
in `scripts/ha-h0/`. H0 needs ADR 0024's F0 to have passed, since it runs on
the same boxes.

**Postgres behaviour the design relies on** (local, Docker, `postgres:18`):

1. `-c config_file=/etc/hobby/ha/postgresql.conf`, whose first line includes
   the data directory's own `postgresql.conf` (path from `resolvePgdataPath`,
   `packages/core/src/config.ts`), starts under the official entrypoint, and a reload
   re-reads it. The data directory's files are unchanged afterwards.
2. **The #225 blocker 3 check.** A standby started with
   `application_name=hobby_<hex>` in `primary_conninfo` appears in
   `pg_stat_replication` under that name, and with `synchronous_standby_names
   = 'ANY 1 ("hobby_<hex>")'` shows `sync_state = quorum`, and a commit waits
   for it. A wrong name makes the commit wait, and clearing the setting with
   a reload releases it.
3. A fast shutdown of the primary sends every record up to its shutdown
   checkpoint to a connected standby before it exits, and the old primary
   then follows the promoted standby's new timeline without `pg_rewind`.
4. `pg_rewind` run as `hobby_replicator` with the grants in the
   `pg_rewind` documentation, through the proxy hop, rewinds a diverged old
   primary that was **killed and fenced** (`standby.signal` written, then
   removed before the rewind, as Rejoining says). Also on a data directory
   from an image older than 18, created without checksums, with only
   `wal_log_hints = on` (18's initdb enables checksums by default).
5. Physical replication and `pg_basebackup` work spliced through two real
   proxies and the fleet pg listener, routed by the per-resource
   replication listener they arrive on (the startup packet says
   `database=replication`), with the
   password file's database field `*` and its owner the container's
   Postgres uid.
6. A commit waiting for a synchronous standby that has been promoted stays
   waiting. A waiting commit cancelled by `statement_timeout` and by a cancel
   request produces a `NoticeResponse` whose routine field is
   `SyncRepWaitForLSN`, under two `lc_messages` values, and the proxy closes
   the client's connection before the `CommandComplete` reaches it.
7. `allow_alter_system = off` in the daemon's file refuses `ALTER SYSTEM`.

**Added after the second review** (numbered on so the references above stay
right):

17. The official image starts with its socket folder
    (`/var/run/postgresql`) bound to a host folder owned by the image's
    Postgres uid, with no published port, and a host process (the proxy, the
    daemon, `pg_basebackup` in a one-off container with the same bind) can
    connect through the socket file. Checked on Linux with Docker Engine; on
    Docker Desktop for macOS the socket is expected not to work across the
    VM, which is why pair and replica nodes are Linux in H1.
18. `client_min_messages` given in the startup packet's `options` outranks a
    role's and a database's setting (`pg_settings.source` reads `client`),
    and with it at `notice`, a cancelled synchronous wait reaches the proxy
    as a `NoticeResponse`. A session `SET client_min_messages = error` sent
    as a simple query and as an extended-protocol `Parse` is refused by the
    proxy (H1, "The synchronous state").
19. The clocks under Bun: `process.hrtime.bigint()` reads the same clock in
    the daemon and in the proxy process, whether it counts time in suspend,
    and whether a boot-time clock (`CLOCK_BOOTTIME` on Linux) is reachable
    from Bun. If it is, it replaces the wall clock in the grant.
20. A replication listener per project refuses a connection from another
    project's network (another subnet) and one with the wrong password.
21. With the HA `pg_hba.conf`, a wrong password is refused on every path:
    the proxy's TCP, TLS, `/sql` and WebSocket paths, `shop-ro`, the fleet
    pg listener with each purpose, the replication listener, and the
    socket from a one-off container. The daemon's own probes, the online
    snapshot and `pg_basebackup` succeed with the passwords they are given.
22. A setting the HA file owns, set in `postgresql.auto.conf` before `ha
    on`, is found by `pg_file_settings` and refused; one written into the
    file by hand later makes the copy fence itself at its next start.

**etcd and the client** (local, then the three F0 boxes):

8. The `etcd3` client under Bun can run one keepalive at a time on a lease
   and match each response to its own request, and a leader change extends
   rather than shortens a lease (0024's F0 saw 17 to 21 s for a 10 s lease).
   The etcd version is pinned to one where a keepalive sent to a partitioned
   old leader is refused rather than answered: the leadership check added
   for etcd issue #15247 (PR #16822), which issue #18069 reports present in
   v3.5.11, so 3.5.11 or later, and 0024's 3.6. This is a hard gate, tested
   directly: node-a's daemon sends its keepalives to the etcd member on
   node-a, that member is the leader, and node-a is then partitioned from
   the other two; the keepalive must fail. Lease checkpointing is
   off, since a checkpointed remaining TTL can make a lease expire sooner
   after a leader change than "30 s from the last keepalive". A lease
   survives a lost majority and is renewable on the same id once it
   returns (Un-fencing).
9. The takeover transaction (H1, "Failover") is refused in every case it
   should be, through the gRPC client with per-node users.

**Timing on real boxes** (auth, node-a, node-b, node-c on at least two
providers):

10. Commit latency added by `sync` between node-a and node-b, with pgbench,
    and replication throughput.
11. Failover: node-a powered off, to the first write accepted through node-c's
    proxy, at the default timings. Ten runs, worst case reported.
12. Switchover: the gap new connections see. Ten runs.
13. The fence: from the 20 s mark to the proxy closed and refusing, and to
    Postgres stopped, under write load. In half the runs the daemon is
    killed first: the proxy must still close at 20 s, and no write may
    reach Postgres after that by any route.

**The fault harness** (local, Docker networks with `iptables` and `tc`):
partitions of each node from each other node and from the voters, the
daemon killed, the proxy process killed, the daemon and the proxy process
killed together, `SIGSTOP` of the daemon for 40 s, a whole-node freeze (the
daemon, the proxy process and Postgres frozen together by the cgroup
freezer, and on a KVM host a guest paused with `virsh suspend` for 60 s,
which stops the guest's clocks), an etcd leader change, node-a returning, a
standby change and a replica turned standby in `strict`, `rebuild` with no
live primary, and `ha resume` with the pair nodes at different positions.
One writer sets `client_min_messages = error` in its role and uses
`statement_timeout`. A writer tags every acknowledged commit
with the term it was routed on and logs it. Checked after every run:

14. In `sync` and `strict`, every acknowledged commit is on the final
    primary.
15. No two nodes acknowledge writes for the project in overlapping
    intervals.
16. In `async`, the loss is reported against the bound in decision 6, and
    the whole-node freeze's overlap (check 15 is expected to fail there, in
    `async` only) is measured and reported against the bound decision 6
    states for it.

**Footprint:** no new process. The daemon's resident memory with ten
replicated projects watched, and a standby's and a replica's memory at the
default settings, on the 1 GB box.

**Exit:** items 1 to 9 and 17 to 22 hold; the fault harness passes 14 and 15 in at least
200 injected faults; failover is under 60 s in every run; the switchover gap
is under 5 s; the proxy closes within 1 s of the 20 s mark in every run,
and Postgres is stopped before the 27 s mark in every run where the daemon
is alive. If 14 or
15 fail and cannot be fixed, stop and reopen ADR 0023 (the named fallback is
Patroni in a custom image). If only timings fail, reopen the timings table.

## H1. The standby, the lease and manual failover

Needs ADR 0024 F1 to F4 built. Parts done by a signed-in person on another
node need ADR 0026 Phase E and 0024 F5, and are marked. Before Phase E,
placement changes are made by the box owner on the authority, and acts on a
node by the box owner on that node, as 0024 F5 "Before Phase E" already
does for invites and project changes.

### The index

All under `/hobby/v1/ha/<projectId>/`. Values are JSON.

| Key | Value | Written by |
|---|---|---|
| `spec` | `{document, signature}`, below | the authority only |
| `term` | `{term, primary, sync: none\|sync\|degraded\|async\|released\|off, syncStandby, switchover: {from, to, term} \| null, timeline, changedAt, reason}` | the pair, by transaction |
| `leader` | `{node, term}`, attached to that node's lease | the pair, by transaction |
| `optime` | `{term, lsn, at}`, every 10 s | the primary, by transaction |
| `members/<nodeId>` | `{role, followsTerm, timeline, receiveLsn, replayLsn, streaming, consistent, inRecovery, error, at}`, every 5 s and on change | that node |
| `access` | `{allowlist}`, the project's IP allowlist, mirrored from the primary's store | the primary, by transaction |
| `held` | `{reason, at}` | the authority only |

**Permissions.** At `ha on` and on every placement change the authority,
holding `root`, grants the etcd role `node-<id>` of each pair node read-write
on `term`, `leader` and `optime`, and every placement node read-write on its
own `members/<id>`, and the primary candidates read-write on `access`. It
revokes them when a node leaves the placement. Reads are already open to every
node (0024 F3). A voter can write anything through raft, as 0024 says, and a
pair node can write `term` and `leader` within the transactions' rules only
by convention, since etcd does not enforce them; both are in Security.

The authority also keeps, on its own disk beside the invites, every spec it
has signed and the permissions it granted for it, and puts them in every
export (0024 F7) with the private placement key. After `hobby fleet
recover` it re-applies both, so a project made replicated after the
snapshot was taken is not lost from the index (H1, "Losing the majority").

**Leases.** Each pair node grants one lease with a 30 s TTL when it first
joins a pair, attaches every leader key it holds to it, and keeps the lease's
id in its own store, so a restarted daemon renews the same lease instead of
losing its keys. The daemon keeps
exactly one keepalive in flight per lease, every 5 s, so each response
matches the send time of its own request. `lastOk` is the send time of the
newest request whose response said the lease is alive. If a response says
the lease has expired, the node fences every project whose leader key uses
it, then grants a new lease.

**Un-fencing.** A node that fenced only because keepalives were failing, and
whose next keepalive succeeds on the same lease, checks each project it
fenced, reading `spec`, `term`, `leader` and `held` at one revision: if its
leader key is still there, still its own, on this lease, at the current
term, `term.primary` names it, `term.sync` is not `released` or `off`, the
newest verified spec's mode is not `off` or `deleted` and still has it in the
pair, and no `held` exists, it serves again (removes
`standby.signal`, starts Postgres, sends a grant). That is safe: while the
key exists nobody can take over, and the key outlives the fence because a
lost majority expires no lease (etcd needs a leader to expire one, and a new
leader extends them all). Without this, a primary that fenced during an
etcd outage would hold its key forever while serving nothing.

**Claim.** A pair node takes the leader key for a term that already names
it with one transaction: it requires no leader key, no `held`,
`term.primary` to be this node, `term.sync` not to be `released`, and `term`
and `spec` unchanged since it read them; it writes the leader key on its
lease. `ha on` uses a variant that also writes `term` (below). A claim that
wins starts the copy as primary. A copy that was itself primary at this
term (its own store records the term it last served as primary, and it is
the same) restarts as it was: `standby.signal` removed, started. Any other
copy, a standby claiming after a switchover or a node chosen by `ha resume`,
starts as a standby if stopped, and becomes primary only by `pg_promote()`,
so it moves to a new timeline and its history can never be confused with
the old primary's on the same one. The claim transaction also writes the node's own `members` record
with `followsTerm` set to that term, so anyone reading the index can tell that
it claimed. Every change of primary is either a claim of a term that names
the node, or a failover transaction (below) that raises the term. Nothing
else writes the leader key, and there is no way to make a node primary
without the index.

### The signed placement

`spec.document`:

```
{ kind: "ha-spec", projectId, projectName, generation,
  mode: sync | strict | async | off | deleted,
  pair: [nodeId, nodeId], joining: nodeId | null, replicas: [nodeId...],
  readName: "shop-ro" | null,
  maxLagOnFailoverBytes, issuedAt }
```

Signed with the authority's placement key, whose public half is
`placementKey` in the fleet document. `generation` only goes up. Every node
verifies the signature against the newest fleet document it holds, keeps the
newest verified spec document per project in its own store (the whole
document, not only its generation), and ignores a lower generation, an
unsigned one, or the key's deletion, acting on the one it kept. `off` and `deleted` are
signed documents too, so turning replication off is never the absence of a
key. Only the authority signs, so a node that can write etcd cannot put
itself into a placement.

The authority writes a new spec only by a transaction that compares `term`'s
revision, and refuses a pair that leaves out `term.primary`. So the primary
can change only by a switchover or failover, never by a placement edit.

### Settings the daemon owns

A replicated resource's container gets one more argument,
`-c config_file=/etc/hobby/ha/postgresql.conf`, and a read-only bind of
`$HOBBY_HOME/ha/<resourceId>/` at `/etc/hobby/ha/`. Nothing is written to the
data directory's config files (ADR 0003, and the settings amendment in
`docs/engine/CLAUDE.md`). The file:

```
include '<PGDATA in the container>/postgresql.conf'
hba_file = '/etc/hobby/ha/pg_hba.conf'
listen_addresses = ''
allow_alter_system = off
wal_log_hints = on
wal_keep_size = '1GB'
max_slot_wal_keep_size = '<10% of the data volume, at least 2GB>'
synchronous_standby_names = ''              # the primary changes this (below)
primary_conninfo = '...'                    # standbys and replicas only
primary_slot_name = 'hobby_<hex>'           # standbys and replicas only
recovery_target_timeline = 'latest'
```

`<PGDATA in the container>` is the container's path to the real data
directory for that resource's image, derived from the image's major version
the way `resolvePgdataPath` derives the host path (for 18 it is
`/var/lib/postgresql/18/docker`, per the comment on
`POSTGRES_HOME_CONTAINER_PATH` in `packages/pg/src/postgres.ts`), not the
host path itself. `ha on` refuses an image older than 17, since
`allow_alter_system` is 17's. Every file in that folder is owned by
the uid the image runs Postgres as (999 on Debian, 70 on Alpine) with mode
0600, since libpq refuses a password file others can read.

`<hex>` is the node id's UUID without dashes, so names are at most 46
characters, under Postgres's 63, and need no quoting except in
`synchronous_standby_names`, where they are always double-quoted. The user's
own `-c` settings still come after and outrank the file; none of the
settings above is on the user allowlist (`SETTINGS`), so they cannot clash.
`allow_alter_system = off` (PostgreSQL 17 and later) stops `ALTER SYSTEM`
from overriding them. Settings per role or per database (`ALTER ROLE ... SET`,
`ALTER DATABASE ... SET`) cannot be switched off, and the primary's loop
watches for the ones that matter (below).

**`postgresql.auto.conf` is read after the included file and outranks it.**
An `ALTER SYSTEM` run before `ha on` (of `listen_addresses`, `hba_file`,
`synchronous_commit`, `primary_conninfo`, any setting the file above sets)
would quietly undo it. So `ha on` reads `pg_file_settings` on the primary
and refuses, naming each one, if `postgresql.auto.conf` sets any of them
(`shop's postgresql.auto.conf sets listen_addresses; "ALTER SYSTEM RESET
listen_addresses" first`). After `ha on`, `allow_alter_system = off` stops
new ones, and every copy checks `pg_file_settings` again at each start and
fences itself if one appears. H0 item 22.

**No way in except the proxy and a socket the daemon owns.** On every
placement node, a replicated resource's container:

- publishes **no host port** (`containerSpec` gives every other resource a
  loopback port; this one gets none), and runs with `listen_addresses = ''`
  in the HA config file, so it accepts no TCP connection at all;
- is attached to a network of its own, `hobby-ha-<resourceId>`, not to the
  project's network, so no app or worker container can reach it by name
  (the old `hobby-blog-primary:5432` route the `HOST_FROM_CONTAINER` comment
  records went straight to the container; apps reach Postgres through the
  proxy since issue #53, so nothing is lost);
- has `/var/run/postgresql` bound to `$HOBBY_HOME/ha/<resourceId>/run/`,
  a folder owned by the image's Postgres uid, inside
  `$HOBBY_HOME/ha/<resourceId>/`, which is mode 0700 for the daemon's user.
  So host users other than the daemon's user and root cannot reach the
  socket.

The proxy process, the daemon's own routes (the query route, readiness,
the activity guard) and the one-off `pg_basebackup` and `pg_rewind`
containers reach Postgres through that socket, and **every one of them
authenticates with a password** (the HA `pg_hba.conf` below admits nothing
by `trust`). So the only paths to a replicated Postgres are the proxy, which
fences (below), and the box owner (`docker exec`, or root). Everything a
client, an app or another box can reach goes through the proxy.

A bind-mounted Unix socket does not cross Docker Desktop's VM on macOS, so
in H1 every pair and replica node runs Linux, and `ha on` refuses a macOS
node (`node-b runs macOS; replicated copies need Linux nodes in this
version`). H0 item 17 checks both halves. Open question 10.

`pg_hba.conf` in that folder is written from scratch, not copied. The
image's own file trusts every local connection (`local all all trust` and
`local replication all trust`, which the header of
`packages/cli/src/daemon/basebackup.ts` and the `execStream` comment in
`packages/core/src/docker.ts` rely on today), and every path here arrives
on the local socket, so a copy would let any client through any node's proxy
in as `postgres` with any password. The file is:

```
local replication hobby_replicator scram-sha-256
local all         all              scram-sha-256
```

The proxy passes authentication through, as today, so a client still
proves its own password to Postgres. The daemon's connections use the
resource password on the primary and the standby (which hold it), and
`hobby_replicator` on a replica (which does not); `takeOnlineSnapshot` and
`pg_basebackup` inside the container read `/etc/hobby/ha/pgpass`. The data
directory's own `pg_hba.conf` is left as the image wrote it, so an ejected
copy, started without the HA file, behaves as any ejected database does
today. H0 item 21 checks that a wrong password is refused on every path.

`max_slot_wal_keep_size` is the GitLab lesson from the research: a lost
standby must not fill the primary's disk. `wal_keep_size` keeps enough WAL on
a new primary for replicas whose slots it has just created.

### Replication path and credentials

`hobby_replicator` is a role created on the primary at `ha on`, with
`REPLICATION`, a 32-character random password, and the function grants
`pg_rewind` documents for a non-superuser. The password is stored in each
placement node's store, as a resource's own password is today, and written to
`$HOBBY_HOME/ha/<resourceId>/pgpass`, mode 0600, outside the data directory.
`pg_basebackup -R` is never used, so no password lands in
`postgresql.auto.conf` (the #225 gap).

A standby's or replica's walreceiver connects to its **own node's** proxy:

```
primary_conninfo = 'host=host.docker.internal port=<replicationPort>
  user=hobby_replicator application_name=hobby_<hex>
  passfile=/etc/hobby/ha/pgpass sslmode=disable'
```

The hop from the container to its own proxy is on the container's
`hobby-ha-<resourceId>` bridge network. **A replication connection cannot be
routed by its database name:** for physical streaming the walreceiver sends
`replication` as the database, and `pg_basebackup` ignores any database name
it is given. So the proxy routes it by the port it arrived on: for each
replicated resource the daemon binds a **replication listener** in the proxy
process on a port of its own (`replicationPort`, allocated as host ports are,
`allocateHostPort` in `packages/core/src/ports.ts`), on that network's
gateway address, and writes it into `primary_conninfo`. The port names the
project; it is not an identity. A container on another network could still
reach the gateway address (Linux delivers it through INPUT, which Docker's
isolation rules do not filter), so the listener also refuses any source
address outside the `hobby-ha-<resourceId>` subnet, and the per-project
password is what authenticates. Reading the local port also works when the
proxy is bound to `0.0.0.0`, where `listenOnGateway`
(`packages/cli/src/proxyd/host.ts`) binds nothing per gateway. The password
file's database field is `*` for the same reason. H1 replicates
projects with **one postgres resource**; `ha on` refuses a project with more
(`shop has 2 postgres resources; replication covers projects with one`),
which keeps "the project" and "the resource" the same thing here (open
question 9). The proxy sends the connection to the current primary over the
fleet pg listener (below), so after a failover the same `primary_conninfo`
reaches the new primary with nothing rewritten. H0 item 5 runs through the
real proxy, not a direct connection.

**The proxy's new replication rule,** on every path (TCP, TLS, `/sql`, the
serverless WebSocket): a startup packet with a `replication` parameter, or
with user `hobby_replicator`, is refused, except on a replicated resource's
replication listener, from that resource's network, and there it is only
forwarded to the primary with purpose `replication`, `basebackup` or
`rewind`. A replication listener takes nothing else. Today nothing in the proxy checks this; `pg_hba.conf` alone
refuses it (the #225 gap). This is new code with its own tests.

### The fleet pg listener

In the proxy process, on the mesh address, port `fleetPgPort` (proposed 7439,
`HOBBY_FLEET_PG_PORT`), with TLS from the fleet CA. It accepts only a client
certificate listed for a member in the newest fleet document and not
revoked, which the daemon passes to the proxy process over the link. After
the TLS handshake the caller sends one line, at most 1 KiB, then the Postgres
protocol as a client would:

```
{"v":1,"projectId":"…","resource":"primary","term":7,"purpose":"client","clientAddr":"203.0.113.9"}
```

`clientAddr` is the address the entry proxy saw, so the far end can apply
the project's IP allowlist too (Routing).

`purpose` is `client`, `client-ro`, `replication`, `basebackup`, `rewind` or
`cancel`. The listener checks, then dials its own Postgres through the
resource's socket and splices, as the proxy does today:

- `client`: the caller's fleet document entry says it takes client
  traffic (`proxy: true`, a field 0024 gains, Changes item 11; the authority
  sets it false), this node holds a grant for the project at exactly that
  term, and `clientAddr` passes the project's allowlist as last read from
  `access`. The user is not
  `hobby_replicator`, and the packet has no `replication` parameter.
- `client-ro`: this node is a replica in the newest placement, its own
  `members` record follows the current term and is streaming, its Postgres
  answers `pg_is_in_recovery()` true, and `clientAddr` passes the allowlist.
- `replication`, `basebackup`, `rewind`: this node holds a grant at that
  term, and the caller's certificate belongs to a node in the placement. The
  user is `hobby_replicator`.
- `cancel`: forwarded to the local Postgres as a cancel request, for a
  session that was forwarded here.

On any mismatch it answers a Postgres `ErrorResponse` with the message
`hobby: stale route for <project> at term <n>` and closes. The forwarding
proxy, on that answer or on a dial failure, re-reads its routing table and
tries once more within the client's hold. **This term check is a second line,
not the fence.** The fence is the lease (below), which covers clients that
reach the old primary directly; the #225 design had only this check.

Fleet connections use TCP keepalive (10 s idle, 3 probes 5 s apart), so a
forwarded session to a box that vanished ends in about 25 s instead of
hanging.

### Routing

The daemon on every node, placement or not, watches `ha/` and `names/` and
writes a routing table into its `state.db` (new table `ha_routes`): per
replicated project, its names, the term, the primary node and its mesh
address, and each replica with whether it is serving. The proxy process reads
it, so a node whose daemon is down still routes, from the last table it
wrote. A stale route is refused by the far end, never served. A primary is
written into the table only if it is in the pair of the newest placement the
daemon has verified, and a replica only if it is in its replicas, so
nothing written into etcd can route clients to a node outside a signed
placement.

Names come from the signed spec (`projectName`, `readName`), never from the
unsigned `names/` keys, and the table carries the project's allowlist from
`access`.

**The IP allowlist** (`allowedOrRefuse` in `packages/proxy/src/proxy.ts`, over `clientAllowed` in `packages/proxy/src/access.ts`,
read through `allowlistOf`, `packages/cli/src/daemon/proxy-resolve.ts`)
applies at the entry proxy on every path, TCP, TLS, `/sql` and WebSocket,
from the table, and again at the far end from `clientAddr`. Without this a
client refused at node-a could reach `shop` through node-c, whose own store
has no allowlist for it. A change to the allowlist on the primary is written
to `access` before it is reported done, and a new primary reads `access`
into its own store before it sends its proxy the first grant, so the
allowlist it enforces is the project's, not what its store held from
before.

For routing key `shop` on node R:

1. A local project that is not replicated: as today.
2. A replicated project whose primary is R, and R's proxy holds a grant at
   the table's term: the resource's socket.
3. Primary on another node: dial that node's fleet pg listener with purpose
   `client` and the term.
4. No leader (a failover is under way): hold the client, as a wake does,
   rereading the table, for up to `wakeTimeoutMs` (default 30 s,
   `packages/core/src/config.ts`). Then refuse with `ErrorResponse` code
   `57P03` and `shop has no primary right now (failover in progress); retry`.

For `shop-ro`: R's own replica if R has one that is serving, else a serving
replica on another node with purpose `client-ro`, else refuse with `no read
replica of shop is serving`. A read address never falls back to the primary
(open question 3).

A cancel request for a forwarded session is sent to the same node with
purpose `cancel`, extending the cancel routing in
`docs/proxy/specs/2026-08-10-cancel-routing.md`.

`hobby connect shop` prints, on a fleet node, the string for the node it ran
on and a libpq multi-host form listing every node whose proxy listens beyond
loopback (ADR 0017, with TLS by ADR 0019), since each forwards to the
primary. Drivers that take one host need a name with several addresses, which
the operator manages, or the front door ADR (step 3). The password rules of
0024 F5 "Reading a connection string" are unchanged.

Projects that are not replicated are still reached only on their own node's
proxy, as ADR 0024 leaves them. Forwarding them too would be small, and is
left to the front door ADR.

### The primary's loop

Every 2 s on the primary, for each replicated project it holds:

- **Lease.** Kept alive as above. If the fence deadline has passed, fence
  (below).
- **Grant.** After each successful keepalive, send the proxy process
  `{t: "ha_grant", projectId, term, deadlineMono, deadlineWall}`: the fence
  deadline as an **absolute** time on two clocks both processes share, the
  system monotonic clock (`process.hrtime.bigint()`, which Node documents
  only as relative to "an arbitrary time in the past"; it is
  `CLOCK_MONOTONIC` on Linux in practice, and H0 item 19 checks it under
  Bun) and the wall clock (replaced by `CLOCK_BOOTTIME` if H0 item 19 finds
  it reachable). Each is `lastOk` on that clock plus 20 s. The proxy process
  serves the project locally only while **both** clocks are before their
  deadline. Absolute, so a grant delivered late, after a pause of either
  process, is already expired when it arrives. Two clocks, because the
  monotonic clock stops while a machine is suspended and the wall clock does
  not, and the wall clock can be stepped and the monotonic clock cannot. The
  daemon's own fence test uses the same two. **Neither survives a whole
  virtual machine being paused** by its hypervisor (a live-migration stun,
  host maintenance, `virsh suspend`): the guest's clocks stop with it, so on
  resume the deadline has not passed by either clock. What ends that case is
  whichever comes first: the daemon's next keepalive, due at most 5 s after
  the resume and expected to fail at once with the lease gone, or the
  grant's own deadline, at most 20 s after the last good keepalive as the
  guest's clocks count it. The honest bound is therefore up to 20 s; the
  expected case is a few seconds, and the `virsh suspend` run in the H0
  harness measures it. Patroni's watchdog does not cover it either, since an
  emulated watchdog stops with the guest. In `sync` the resumed primary
  cannot acknowledge anything (its standby now follows another term); in
  `async` it can, for that window, and ADR 0023 decision 6 says so.
  The check runs on every chunk relayed in either direction, not only on a
  timer, so bytes buffered before a pause are dropped and the connection
  closed if they are relayed after the deadline.
- **Health.** If Postgres does not answer a probe, or the link to the proxy
  process is down, for 30 s in total, **release**: fence, then delete the
  leader key by transaction (only if it is still this node's, on this
  lease). So a primary whose Postgres cannot start does not hold the project
  hostage. A node that released does not claim the same project again for
  five minutes, so a Postgres that keeps failing does not flap, and after a
  second release, or a failed promotion, it does not claim again on its own
  at all: the operator decides (Failover, `--accept-data-loss`). The health
  check is suspended while `term.switchover` names this node as `from`,
  since a switchover stops Postgres on purpose for up to 60 s.
- **Optime.** Every 10 s, put `optime` with the current WAL flush position,
  by a transaction that requires the leader key to be its own.
- **Synchronous state.** The state machine below.
  The probe connects as the superuser through the socket, so it uses the
  slots `superuser_reserved_connections` keeps, and an answer of `53300`
  (too many connections) counts as alive for up to five minutes, then as
  unhealthy. An app that exhausts `max_connections` therefore does not
  trigger a failover at once, and a postmaster that still forks but never
  serves does not hold the project for ever.
- **Overrides.** If `SHOW synchronous_standby_names` differs from what the
  daemon set, record `degraded` at once and report it. With
  `allow_alter_system = off` that should not happen; it is checked anyway.
  The loop also reads `pg_db_role_setting` every 30 s and reports any role
  or database whose `synchronous_commit` is `off` or `local`, since those
  commits are not protected (ADR 0023 decision 6), and any whose
  `client_min_messages` is `error` or above (overridden at the proxy, The
  synchronous state, but worth knowing).

### The fence

Run by the daemon when `now > lastOk + 20 s`, when told its leader key is
gone, when a transaction it needs fails because the leader key is no longer
its own, or on release:

1. Tell the proxy process `{t: "ha_fence", projectId}`: it refuses new
   connections to the project and closes every open one, local and
   forwarded, with `57P01`.
2. Write `standby.signal` into the data directory, so any later start
   comes up read-only. Postgres reads it only at start, so writing it under
   a running server is harmless, and it is done before the kill so that a
   hung Docker cannot skip it. A copy that stopped without a fence (a power
   cut, or the proxy's own fence while the daemon is dead) has no
   `standby.signal` until the daemon writes it on start, before anything
   else (below); a start by hand before that comes up as a primary nobody
   routes to, and the recovery check fences it once the daemon runs.
3. Stop Postgres: `docker kill` (immediate, no shutdown checkpoint needed,
   since this copy will rejoin as a standby).
4. Set the resource's role to `fenced` and record the term it was fenced at.

**Step 1 is the fence; the kill is the second line.** A replicated Postgres
has no published port and no network anyone else is on (Settings the daemon
owns), so once the proxy process closes and refuses the project, no client,
app or other box can reach it. The proxy process does step 1 on its own when
its deadline passes, whether or not the daemon is alive, and touches nothing
else: it never runs Docker (`packages/cli/src/proxyd/host.ts`: "the proxy
asks, the engine acts"). If the proxy process is dead, every session it was
splicing is dead with it. If the daemon and the proxy process are both dead,
nothing reaches Postgres but the box owner, and the shipped systemd unit
restarts the daemon, whose reconcile fences before the proxy process is
given anything (below). So the order of events after a node loses contact
with the majority is:

| Time after `lastOk` | What happens |
|---|---|
| 0 to 20 s | Serving. Keepalives failing. |
| 20 s | Proxy process deadline, on both clocks: connections closed and refused. Nothing reaches Postgres from here. Daemon starts the fence. |
| by 27 s | Postgres stopped (H0 item 13 measures this). |
| 30 s at the earliest | etcd can expire the lease, measured from the same send. Later if the etcd leader changed. |
| after expiry | The standby may take over (below). |

Both processes hold the same absolute deadline. The daemon's own routes that
open a connection to Postgres directly (the query route behind Studio's
Tables, SQL and Schema views, `queryRoute` in
`packages/cli/src/daemon/routes.ts`, and everything else that does not go
through the proxy) check for a live grant first on a replicated resource,
and are forwarded to the primary (0024 F5) when there is none.

**A copy that is not primary must stay in recovery.** On a standby or
replica, the daemon asks `pg_is_in_recovery()` every 2 s. A copy that has left
recovery (a superuser ran `pg_promote()` through `shop-ro`, say, or someone
started it by hand) is fenced and reported. What it wrote in the meantime is
not the project's, and nobody was routed to it for writes.

**A node never starts a replicated primary without the leader key.** `buildWake`
and reconcile refuse to start a replicated resource whose role is primary
unless the node holds the leader key for the current term, and a fenced one
starts only as a standby (with `standby.signal`). Docker restarts nothing by
itself, since containers are created with no restart policy
(`buildCreateArgs`). On daemon start, before the proxy process gets any
grant, reconcile fences every replicated resource whose container is running
while this node does not hold its leader key, **including when the index
cannot be reached**, since then it cannot know, and writes `standby.signal`
into every replicated copy it does not hold the leader key for.

**A node never acts on a term lower than one it has seen.** Each node keeps,
per replicated project, the highest term it has seen, in its own store. An
index that shows a lower one (a restored or recovered etcd) makes the node
fence that project and report `term went backwards`, and it claims nothing
and takes nothing over under that term. A copy that is not named primary by
the current term is not stuck there: it rejoins as a follower of whoever is
primary (Rejoining, with its diverged copy kept if it diverged), and only
the right to claim or take over waits for a term at least as high as its
own. `hobby ha resume` raises the term by a wide margin (below) so that a
node it could not ask is not left behind it.

### The synchronous state

Only the primary changes it, and every transaction requires its own leader
key and `term`'s revision. If one fails, the primary fences.

- **Off to sync** (mode `sync` or `strict`, the standby streaming): set
  `synchronous_standby_names = 'ANY 1 ("hobby_<standby hex>")'` and reload;
  wait up to 10 s for that `application_name` to show `sync_state` `quorum`
  in `pg_stat_replication`; take `L = pg_current_wal_flush_lsn()`; wait
  until the standby's `flush_lsn >= L`; then record `sync: sync,
  syncStandby: <standby>`. If the name never shows within 10 s, clear the
  setting, reload, record nothing, and report `standby hobby_<hex> did not
  register as synchronous`. That is the check that would have caught #225
  blocker 3.
- **Sync to degraded** (mode `sync` only): when the standby has not been
  streaming for 20 s, or is connected but its `flush_lsn` has not moved for
  20 s while the primary's flush position is ahead of it (a standby with a
  full or stalled disk), **first** record `sync: degraded, syncStandby:
  null`, **then** clear the setting and reload. Commits wait during those
  20 s.
- **`strict`** never degrades. Commits wait until the standby returns or the
  operator changes the mode.
- **Degraded to sync**: as "off to sync". While degraded, automatic failover
  is off.
- **`async`**: the setting stays empty and `sync: async`.
- **Mode `sync` or `strict` to `async`**: record `sync: async` first, then
  clear the setting. **`async` to `sync` or `strict`**: as "off to sync".
  **`sync` to `strict`**: the record is unchanged if it says `sync`; if it
  says `degraded`, the primary runs "degraded to sync" and, until it
  records `sync`, keeps waiting rather than degrading again. **`strict` to
  `sync`**: nothing changes until the next degrade.
- **A new primary in `strict`**, after a failover or switchover, sets
  `synchronous_standby_names = 'ANY 1 ("hobby_<other pair node>")'` and
  reloads before it sends its proxy the first grant, as Patroni's strict
  mode does, so no commit is acknowledged on one copy even then. Its writes
  wait until the old primary rejoins or the operator changes the mode. In
  `sync`, a new primary starts with `sync: none` and the setting empty, and
  turns synchronous on when the other node streams.
- **The standby changes**: the old standby stays synchronous until the new
  one has every acknowledged commit (H1, "Changing a placement").
- **The operator removes the standby** (`ha standby shop none`): record
  `sync: none` first, then clear the setting. One copy is what the operator
  asked for.

So the record never says `sync` for a standby that might be missing an
acknowledged commit: it says `sync` only after Postgres was already waiting
for that standby and it had caught up, and stops saying it before Postgres
stops waiting. This is #225 blocker 2's ordering, and it is Patroni's `/sync`
invariant (research note).

A session can still `SET synchronous_commit = local` or `off` for itself,
and a role or database can carry it (`pg_db_role_setting`, reported above).
Those commits are not protected, which is Postgres's meaning of that
setting, and the docs say so.

**A cancelled wait is not an acknowledgement.** When a backend waiting for
the synchronous standby is cancelled (by `statement_timeout`, which is on the
`SETTINGS` allowlist, by a driver's query timeout, or by a cancel request),
Postgres has already committed locally, sends a `WARNING` ("canceling wait
for synchronous replication due to user request", detail "The transaction
has already committed locally, but might not have been replicated to the
standby"), and then reports the `COMMIT` as done. A client that ignores the
warning believes a commit the standby may not have. So for a replicated
project in `sync` or `strict`, the proxy frames the messages Postgres sends
to the client, and when it sees a `NoticeResponse` whose routine field (`R`)
is `SyncRepWaitForLSN`, it closes the client's connection before relaying
anything after it. The routine field is not translated, unlike the message,
so `lc_messages` does not matter. The client sees a lost connection during
`COMMIT`, which it must already treat as "outcome unknown", and is never told
the commit succeeded. The same check runs on the fleet pg listener's side for
forwarded sessions. H0 item 6 covers it.

That warning only reaches the proxy if the session's `client_min_messages`
lets it through, and `SET client_min_messages = error` is a common line in
scripts and migration tools. So for a replicated project in `sync` or
`strict`:

- the proxy puts `-c client_min_messages=notice` (Postgres's default) into
  the startup packet's `options`, unless the client asked there for a level
  at or below `warning`, which it keeps. A startup option outranks a role's
  or a database's setting (H0 item 18).
- it refuses, with `hobby: client_min_messages cannot be raised above
  warning on a replicated project`, a simple `Query` or a `Parse` whose text
  contains `client_min_messages` (any case) and a level above `warning`, or
  that calls `set_config` on it. That is a text check, not a SQL parser:
  a statement that builds the name at run time (dynamic SQL in a `DO` block,
  say) gets past it, and ADR 0023 decision 6 lists that as an exception,
  beside `synchronous_commit`.

What remains: a session that hides the warning by dynamic SQL, and other
sessions on the primary, which can read a cancelled-wait commit before a
failover discards it.

### `ha on`

```
hobby ha on shop --standby node-b [--read node-c ...] [--mode sync|strict|async] [--allow-pause]
```

A placement change, so its audience is the authority: before Phase E it is
run on the authority by its box owner; after, any node forwards it with an
assertion whose audience is the authority (0024 F5). Refused, each with the
fix:

- fewer than three voters in the fleet document (`a replicated project needs
  three voters; the fleet has 1`), or the authority's own checks failing
- the project has more than one postgres resource (Replication path)
- a pair or replica node runs macOS, or the image is older than PostgreSQL
  17, or the primary's `postgresql.auto.conf` sets a setting the HA file
  owns (Settings the daemon owns)
- the project is a branch (`hobby reset` replaces a branch's data
  directory, which a standby cannot follow; Branches)
- the standby or a replica was joined with `--no-vote`, which 0024 reserves
  for laptops and boxes that sleep; a pair node must not suspend (Grant,
  above), and a replica that sleeps is only stale
- `shop` not `ready` on its owner, in conflict, or released
- the standby or a replica is the owner, is not a member, runs an older
  protocol, or the standby is also a replica
- the project has a queue or a Durable Object (state outside Postgres)
- `shop-ro` is taken (`hobby fleet` names), when `--read` is given
- the owner reports, through its fleet listener, a reason to refuse: the
  project is pinned and `--allow-pause` was not given (`ha on` restarts the
  primary once), the project-level `synchronous_commit` is `off` or `local`
  with a synchronous mode, or a node's image differs from the primary's

Then:

1. The authority grants the permissions, reserves `names/shop-ro` if asked,
   and writes the signed spec, generation 1.
2. node-a, seeing a spec that names it as the project's owner and in the
   pair: pins the project (a sleeping one is woken), creates
   `hobby_replicator`, writes `$HOBBY_HOME/ha/<resourceId>/`, recreates the
   container with the HA config file and the `host.docker.internal` mapping
   on its own network with no published port and its socket folder bound
   (one restart, held like a settings restart, `applyPostgresSettings`'s
   pattern). Between that restart and the claim the project is served as
   the ordinary project it still is, which is harmless: no other copy
   exists yet. Then it claims: a transaction that requires `term` to be absent,
   or to say `sync: off` naming node-a (a project that had replication
   before), and writes `term: {term: T+1, primary: node-a, sync: none}`
   (T is 0 when absent) and its leader key. Terms never restart, so no node
   ever sees one go backwards. From here node-a's Postgres is under the
   lease. On winning, it creates the slots for node-b and node-c (Slots).
3. node-b and node-c fetch the project's manifest from node-a's fleet
   listener (`GET /v1/fleet/ha/<projectId>/manifest`, allowed for a node
   certificate named in the newest placement): the project and resource
   rows and the replication password, and, for the standby only, the
   resource password (a replica never becomes primary, so it never needs it;
   its daemon reaches its own copy through the socket). They create their
   local rows with role `standby` or `replica`, run `pg_basebackup -X stream
   -S hobby_<hex>` (the slot exists already, so no `-C`) in a one-off
   container through their own replication listener
   (purpose `basebackup`), write `standby.signal`, write the HA config file
   with `primary_conninfo`, and start. A copy reports `consistent: true` only
   once its Postgres has reached a consistent state in recovery and streamed
   at the current term, and only a consistent standby can ever take over.
4. node-a turns synchronous on as above (mode `sync` or `strict`).
5. The CLI waits for every member to report streaming, then prints the
   measured round trip from node-a to node-b and the commit latency it adds,
   and the data loss the mode allows, in the words of ADR 0023 decision 6.

If any step on node-b or node-c fails, it reports in its `members` record,
the primary keeps serving with `sync: none`, and `hobby ha status` says
`shop is not protected: <reason>`. `hobby ha rebuild shop --on node-b`
retries, `hobby ha off shop` undoes.

### Switchover

```
hobby ha switchover shop [--to node-b] [--drain 5s]
```

Run on the primary (before Phase E, by its box owner; after, forwarded with
an assertion whose audience is the primary). Refused unless the standby is
streaming and, in `sync` or `strict`, `term.sync` is `sync`.

1. Record `switchover: {to: node-b, term: T}` in the term key (transaction,
   own leader key).
2. The proxy process holds new connections to `shop` everywhere: locally by
   the wake hold, and remotely because forwarded dials are refused while
   held, which makes the forwarding proxy wait and retry.
3. Wait up to `--drain` for open transactions to finish, then fast shutdown.
   Open sessions end.
4. Read the shutdown checkpoint's position from the stopped data directory
   (`pg_controldata`, "Latest checkpoint location", in a one-off container)
   and wait until node-b's `pg_last_wal_replay_lsn()` is past it, so node-b
   has the whole record, not only its start.
5. Write `standby.signal`, then one transaction: requires the leader key to
   be its own and `term` unchanged; writes `term: {term: T+1, primary:
   node-b, sync: none}` and deletes its own leader key.
6. node-b, seeing `term.primary` name it with no leader key, claims the
   leader key for T+1 (a claim, above), which promotes it, sends its proxy
   a grant, and creates slots for node-a and the replicas. If node-b has not
   claimed within 60 s (its daemon is down, say), node-a takes the project
   back: one transaction that requires no leader key, `term` still at T+1
   with `switchover.from` node-a, and node-b's `members` record not following
   T+1 (a claim writes it, so a node-b that claimed and then released cannot
   be missed); it writes T+2 naming node-a and its own leader key, removes
   `standby.signal`, starts as primary, and reports. Nothing was written
   after node-a's clean shutdown, so nothing is lost.
7. node-a starts as a standby following node-b. Clean shutdown means no
   rewind is needed (H0 item 3), and node-b turns synchronous on once node-a
   streams.

No acknowledged write is lost in any mode, since node-b received everything
up to the shutdown checkpoint before the term moved. The gap is steps 3 to 6.
If node-a dies between steps 3 and 5, its lease expires and this becomes a
failover; nothing was acknowledged after the shutdown, so the mode's normal
rule applies. If step 4 does not finish in 60 s, node-a starts again as
primary under the same term, removes the switchover record, and reports.

### Failover

```
hobby ha failover shop [--accept-data-loss]
```

Run on the standby node (before Phase E, its box owner; after, forwarded
with an assertion whose audience is the standby). In H1 this is the only way
a failover happens. H3 runs the same transaction on its own.

node-b reads `spec`, `term`, `leader` and `optime` at one revision, then
sends one transaction:

- **compares:** `leader` does not exist; `term`, `spec` and `optime` have the
  revisions it read; `held` does not exist
- **checks first, locally:** node-b is in the pair of the newest spec it has
  verified, and the mode is not `off` or `deleted`; `term.primary` is not
  node-b; `term.term` is not lower than the highest node-b has seen;
  `term.sync` is not `released`; node-b's own copy is `consistent`, in
  recovery, and follows `term.term`; and, unless `--accept-data-loss`:
  - `sync` or `strict`: `term.sync` is `sync` and `term.syncStandby` is
    node-b
  - `async`: `optime.term` is `term.term` and node-b's `receiveLsn` is at
    least `optime.lsn - maxLagOnFailoverBytes` (default 1 MiB)
- **writes:** `term: {term: T+1, primary: node-b, sync: none}` and `leader:
  {node: node-b, term: T+1}` on node-b's lease

If `leader` exists, the answer is `node-a holds the lease for shop; use
"hobby ha switchover", or wait for it to expire (up to 30 s after node-a was
last heard)`. `--accept-data-loss`, with the project name typed, relaxes
only the data checks, never the leader key: the mode's condition, and the
recorded `consistent` and "follows `term.term`" flags, which a node cannot
meet when the term it should follow never had a working primary. In their
place the daemon asks the node's own Postgres: it must be in recovery (or
stopped with `standby.signal`) and reach a consistent state when started.
The CLI prints what it knows: the last recorded `sync`, the last `optime`,
and every pair node's timeline and position. MCP requires `confirm:
"shop"`.

Once the transaction commits, node-b runs `pg_promote(true, 60)`, sends its
proxy a grant, creates slots for the other members, and its `members` record
follows T+1. If the promotion fails, node-b fences and deletes its leader
key, and reports, and does not claim again on its own (The primary's loop);
`term` stays at T+1 naming node-b. The way on is the operator's: fix node-b
and run `hobby ha failover shop --accept-data-loss` on node-b, or run it on
node-a. node-a cannot follow T+1 (it never had a primary), which is exactly
what `--accept-data-loss` waives, after showing both positions. The same
holds after a switchover whose new primary claimed and then released.

Why this is safe: the leader key is deleted only by lease expiry, at least
30 s after the old primary's `lastOk`, by which time the old primary fenced
itself (at 20 s); or by the old primary itself after it fenced. The
transaction needs a majority of voters, so a node cut off from the majority
cannot win it. The data checks read the record the old primary could change
only while it held the key.

### Rejoining an old primary

node-a, on start or on seeing a term above its own for a project it was
primary for:

1. Waits for the index. Until it answers, the resource stays stopped, and a
   running container is fenced (above).
2. If its leader key is still there on its lease at the current term, it
   un-fences (above). If `term.primary` is node-a and no leader key exists,
   it claims at once, unless it released the project itself in the last five
   minutes (The primary's loop). It is the only node that was ever primary at that
   term, so its copy is the newest. Nothing can make another node primary
   at that term: every other path raises the term through the index.
3. Otherwise it is now the standby (or, if removed from the pair, it waits
   for the placement to drop it). It writes `standby.signal` if missing and
   starts following the primary. If Postgres reports that its timeline has
   diverged, it:
   - keeps the data directory aside: a reflink clone where the filesystem
     has one, a copy where it has space, named
     `<resource>-diverged-<term>-<date>`, and reports the path. If there is
     not room for a copy, it stops and reports `need <n> GB to keep the
     diverged copy; free space or move the copy off this box, then run
     "hobby ha rebuild shop --on node-a"`. Hobbyist never offers to delete
     it.
   - removes `standby.signal`, then runs `pg_rewind` against the primary
     (purpose `rewind`). A fenced copy was killed, not shut down cleanly, and
     `pg_rewind` first runs crash recovery in single-user mode, which refuses
     to start while `standby.signal` exists. Single-user mode takes no
     connections and the daemon starts nothing meanwhile, so the copy cannot
     serve in that window. Then it writes `standby.signal` again and starts
     as a standby.
   - if `pg_rewind` fails, rebuilds by base backup into a new directory, as
     `hobby ha rebuild` does.

   Once it streams as a standby, it drops any `hobby_` replication slot left
   from when it was primary, which would otherwise pin WAL up to
   `max_slot_wal_keep_size`.

Hobbyist never deletes a diverged copy. In `async`, it may hold the only
copy of writes that were acknowledged and then lost in the failover, and the
report says so.

### Slots

Whenever a node becomes primary, by claim or failover, it creates a physical
slot `hobby_<hex>` for every other node in the placement that it does not
already have, with `pg_create_physical_replication_slot(name, true)`, whose
second argument (`immediately_reserve`) makes the slot hold WAL from that
moment rather than from its first use; and it drops any `hobby_` slot for a
node that is not in it. Members a little behind are covered by
`wal_keep_size`, and one further behind is rebuilt. A node that stops being
primary drops its own `hobby_` slots once it follows the new one (Rejoining).

### Rebuild

`hobby ha rebuild shop --on node-b [--discard]` is refused on the primary,
and refused unless the leader key exists at the current term, is held by a
node other than node-b, and that node's `members` record says it is serving
(`shop has no live primary to copy from; nothing was changed`). A copy is
never stopped to be replaced by one that cannot be made.

Refused in `strict` (`shop is strict; "hobby ha mode shop sync" first`),
since a strict primary never stops waiting for its standby. Then node-b
records `rebuilding` in its `members` record and `consistent: false`. The
primary watches for that: if `term.syncStandby` is node-b, it records
`degraded` and only then clears the setting, the usual order, without
waiting the 20 s, since node-b is still streaming and would never trigger
it. node-b waits until the index no longer names it as the synchronous
standby. It stops its copy, keeps it aside under a dated name,
and repeats step 3 of `ha on` into a new directory. Only when the new copy
reports `consistent` does node-b delete the old one, and only with
`--discard`; without it the old copy stays and is listed. A rebuild that
needs the room the old copy takes is refused with the space it needs, and
the operator frees it by hand. `--discard` never applies to a diverged copy
(Rejoining), which is only ever deleted by hand. Rebuild is the way back
from an invalidated slot (`max_slot_wal_keep_size` reached) or a failed
rewind.

### Changing a placement

All signed by the authority, so the audience is the authority.

- **`hobby ha standby shop node-d`**: two signed specs, so the old standby
  stays able to take over until the new one has everything.
  1. Generation N+1 keeps the pair `[primary, node-b]` and adds node-d as
     `joining`. node-d clones and streams as a replica would (if node-d is
     already a replica of `shop`, it keeps its copy: no clone, it is turned
     into the standby in place).
  2. In `sync` or `strict`, once node-d streams, the primary sets
     `synchronous_standby_names = 'ANY 2 ("hobby_<b>", "hobby_<d>")'`,
     takes `L = pg_current_wal_flush_lsn()`, and waits until node-d's
     flush position is at least `L`. From then on node-b and node-d both
     hold every acknowledged commit. If node-d stalls for 20 s the primary
     goes back to `ANY 1 ("hobby_<b>")` (the record never stopped naming
     node-b, so nothing is recorded) and the change waits and retries. If
     node-b is the one lost, the primary degrades as usual in `sync` (record
     `degraded`, then clear), or waits in `strict`. After a degrade, step 4
     does not apply: node-d becomes synchronous only by "degraded to sync"
     (set its name, wait for `quorum`, take `L`, wait for node-d's flush to
     pass `L`, then record), since the primary acknowledged commits alone
     in between.
  3. node-d's `members` record says `consistent` and caught up; the
     authority signs generation N+2 with pair `[primary, node-d]`.
  4. Only if `ANY 2` held without a break from the moment node-d's flush
     passed `L`: the primary records `sync: sync, syncStandby: node-d` (a
     transaction that compares the spec's revision), then sets `ANY 1
     ("hobby_<d>")`. Record first, clear last, as for a degrade.
  5. node-b stops its copy, keeps it, and deletes it once step 4 is
     recorded. Its permissions are revoked.

  With no live primary (the project is `held`, or nobody holds the leader
  key), steps 2 and 4 cannot run and the record is not touched: the
  authority signs N+2 as soon as node-d is `consistent`, node-b keeps its
  copy until the operator deletes it, and the next primary comes from a
  failover or `ha resume`, under their own checks. The change is refused,
  unless `--accept-data-loss` is given with the project name typed, if the
  outgoing standby does not answer, or answers and is not behind node-d by
  timeline history (as `ha resume` compares), since it may be the best copy
  and would leave the pair. This is the way to bring a
  replica into the pair when both pair nodes are lost (Stories).

  In `async`, steps 2 and 4 are skipped: node-d needs only to be
  `consistent` and within the lag bound. If node-b was already lost
  (`degraded`), steps 1, 3 and 4 run, and the record goes from `degraded`
  to `sync` by the normal "degraded to sync" order. Refused if the new pair
  leaves out `term.primary`. **`hobby ha standby shop none`** removes the
  standby: the operator chose one copy, the primary records `sync: none`
  first, and node-b keeps its copy until the operator deletes it.
- **`hobby ha read add|rm shop node-d`**: replicas join or leave, with their
  slots created or dropped. `read rm` stops the copy and keeps it, listed in
  `hobby ha status`, until the operator deletes it, as `ha standby` does.
  Removing the last replica keeps `shop-ro` reserved until `ha off`.
- **`hobby ha mode shop sync|strict|async`**: the spec's mode; the primary
  follows the state machine.
- **`hobby ha off shop`**: refused unless the primary holds its leader key
  and is serving, or `term.sync` is `released` (`shop has no live primary;
  fail over first, or "hobby delete shop"`), so turning replication off can
  never delete the only copy left. On a released project it is the
  cleanup of Eject, below: the released node forgets the project and
  touches neither its data directory nor its container, and the other
  nodes delete their copies. Then a spec with mode `off`. Every node
  that is not the primary stops its copy, and deletes it only after the
  primary has written `sync: off` to `term` (below).
  The primary records `sync: none`, clears the setting, drops the slots and
  `hobby_replicator`, removes `$HOBBY_HOME/ha/<resourceId>/` and recreates
  the container without it (one restart, `--allow-pause` as for `ha on`),
  then writes `term: {term: T+1, primary: <itself>, sync: off}` and deletes
  `leader` and `optime`. `term` stays, so a later `ha on` continues from it.
If the primary is lost after the `off` spec is signed and before it writes
`sync: off`, the project would be stuck: no takeover under `off`, no `ha on`
while not ready. So `hobby ha mode shop <previous mode>` is allowed on a
spec whose mode is `off` while `term.sync` is not yet `off`, and the
authority signs the previous placement again at the next generation; the
standby can then fail over, and `ha off` runs again from there. The authority releases
  `shop-ro` and revokes the permissions. `shop` is now a normal ADR 0024
  project owned by whichever node was primary. A standby never takes over
  under a spec whose mode is `off`, and since the spec is written before the
  leader key is deleted, every node sees it first (etcd delivers watch events
  in revision order, and the takeover transaction compares the spec's
  revision).

### Sleep and settings

- **A replicated project never sleeps.** `ha on` pins it, `hobby sleep` and
  unpinning are refused (`shop is replicated; "hobby ha off" first`), and the
  hibernator already skips a pinned project (`packages/cli/src/daemon/hibernator.ts`,
  which treats `sleepAfterSeconds === null` as pinned). Standbys and replicas
  are pinned on their nodes. ADR 0025 decision 7 makes this a property of a
  kind, not a refusal of the capability.
- **A settings change** is applied to replicas and the standby first, then to
  the primary, each by `applyPostgresSettings` as today. Postgres refuses to
  start a standby whose `max_connections`, `max_worker_processes`,
  `max_wal_senders`, `max_prepared_transactions` or
  `max_locks_per_transaction` is lower than the primary's, so a decrease is
  applied in the other order. The primary's restart is held like any
  settings restart. Doing it through a switchover instead is not decided
  here.
- **A Postgres major version change** is refused while replicated.

### Snapshots

`hobby snapshot shop` on a replicated project always takes an online
snapshot on the primary (`takeOnlineSnapshot`, which runs
`basebackupPostgres` inside the container over its own socket), so nothing
pauses. Snapshots are files on the node that took them; `hobby snapshot ls
shop` lists them from every placement node with the node named. A snapshot
on a node that is lost is lost with it.

Restore into a new project works from any of them and makes an ordinary
project on that node. **In-place restore is refused** while replicated
(`restoring shop in place would leave its standby and replicas on another
history; "hobby ha off shop" first, or restore into a new project`).

### Branches

A branch is a new, ordinary project. `hobby branch shop dev`:

- **By default,** on the primary's node, from an online base backup of the
  primary (`basebackupPostgres`, the same path snapshots use). A real copy,
  so it takes as long as the database's size needs, and nothing pauses.
  `cloneSourceAtRest`, which stops an awake source, is never used on a
  replicated primary.
- **`--from-replica node-c`**: on node-c, the replica is stopped, its data
  directory reflink-cloned as today, and started again. Instant on a reflink
  filesystem, invisible to writers, and as fresh as the replica was. The
  clone has `standby.signal` removed and is promoted alone as the new
  project, since it is a separate project from then on.

`hobby reset` of a branch whose parent is replicated takes the same paths.
A branch itself cannot be replicated (`ha on` refuses it): `hobby reset`
(`resetBranch` in `packages/cli/src/daemon/reset.ts`, through
`rebindPostgresToClone`) replaces the branch's data directory and recreates
its container, which a standby cannot follow and which would happen outside
the fence. `hobby reset` of a replicated project is refused for the same
reason.
Branching a standby is refused: stopping it would stall commits in `sync`.

### Eject

Promise 1 holds on every placement node.

- **On the primary:** exactly as today. The compose file holds the declared
  settings (`renderCompose`); the HA config file, its `pg_hba.conf` and the
  password file are outside the data directory and are not in it. Without
  `--release` the data directory still carries the `hobby_` slots, which
  under the compose file (no `max_slot_wal_keep_size`) would hold WAL
  without limit, so the eject output says to run `SELECT
  pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE
  slot_name LIKE 'hobby\_%'` after starting it elsewhere. With
  `--release`, the primary, in one transaction that requires its own leader
  key, records `sync: released` in the term key (which every pair node
  refuses to take over from) and deletes its leader key; it drops the
  resource from the HA loop (no lease use for it, no health check, no
  fence, no grant), drops its slots and `hobby_replicator`, recreates
  nothing, and releases as today. From then on the data directory is the
  user's compose stack's, and Hobbyist never writes into it. Standbys and
  replicas seeing `released` stop their copies and keep them, reported,
  until `ha off` or delete.
- **`ha off` or `hobby delete` of a released project** never fences and
  never destroys on the released node: there it does what
  `forgetReleasedProject` (`packages/cli/src/daemon/routes.ts`) does for a
  released project today, forgetting the rows and leaving the data
  directory and the compose stack alone. The other nodes delete their
  copies, as in Delete. `hobby adopt` of a released replicated project is
  not designed: `ha off` first, then adopt as today.
- **On the standby, with the primary's node alive:** refused with `shop's
  primary is node-a; run "hobby eject" there`. Promise 1 is not at risk,
  since node-a works.
- **On the standby, with no leader key:** a failover to this node first,
  under the mode's rules, then eject. `--accept-data-loss` is passed through.
- **On the standby, with the index unreachable:** there is no way to make it
  primary without the index (Losing the majority). `--from-standby` stops
  the standby (it is following nobody, and nothing waits on it), makes a
  copy of its data directory (reflink where possible), starts the standby
  again, then promotes the copy alone and ejects that, as `--from-replica`
  does. A reflink of a running data directory is not atomic across files
  (the header of `packages/cli/src/daemon/branch.ts`), hence the stop. It is a fork: in
  `sync` it holds every commit acknowledged up to the last moment node-b
  streamed, and the CLI prints when that was. The live standby is untouched,
  so nothing in the fleet changes and no second primary appears there.
- **On a replica:** refused unless `--from-replica`, which promotes a copy of
  the replica as a standalone project and ejects that. It is a fork as of the
  replica's lag, says so, and changes nothing in the fleet.
- **`--release` with the index unreachable:** refused unless `--force`, since
  without `released` in the term key the standby may take over and two copies
  would then run. The CLI says that, and to stop node-b's copy by hand.

### Delete

`hobby delete shop` on a replicated project needs the authority and the
index, since it changes the placement. In order:

1. The authority signs a spec with mode `deleted`. From this revision no
   node takes over or claims.
2. The primary fences and deletes its leader key. (A released project has
   no primary; Eject.)
3. Every placement node destroys its copy (`destroyPostgres`), every dated
   aside and every diverged copy of the project, listed in the confirmation
   before anything is removed, and deletes its local rows, its `members`
   record and its project record. A released node instead forgets the
   project as `forgetReleasedProject` does and destroys nothing.
4. Once every member has reported, or been removed from the fleet, the
   authority deletes the `ha/<projectId>/` keys, frees `shop` and `shop-ro`,
   and revokes the permissions.

A member that was down sees the `deleted` spec when it returns and destroys
its copy then. The spec stays until it has. A deleted spec is signed by the
authority, so a node that can only write etcd cannot fake one.

### Removing a node, leaving, and a removed node returning

- **`hobby fleet leave`** on a node in any placement is refused: `node-b
  holds the standby of shop; run "hobby ha standby shop none" or "hobby ha
  switchover shop" first`.
- **`hobby fleet remove node-b`** of a node in a placement is refused
  without `--force`, with the same message. The planned path is to change
  the placement first, which degrades in the right order. With `--force`
  (a dead or compromised node), 0024 F6 runs as written, cutting node-b off
  first. If node-b is a standby or replica, the primary sees it lost and
  degrades after 20 s, exactly as for a failure, and the authority then
  signs placements without node-b. If node-b is the primary, the placement
  cannot leave it out yet (the authority refuses a pair without
  `term.primary`): its lease expires once it is off the mesh, it fences,
  node-a takes over (H1 by command, H3 on its own), and only then does the
  authority sign the placement without node-b.
- **A removed node that returns** cannot reach the index or the mesh (0024
  F6). Its replicated copies stay fenced: it never starts them as primary,
  since it can never hold a leader key again. `hobby fleet status` on it
  lists them. `hobby ha detach shop`, run there by its box owner, turns a
  copy of its stopped data directory into an ordinary project under a new
  name, promoted alone. That is a fork, and the command says so.
- **Voters falling below three.** 0024 F3 demotes from three voters to one
  when a voter leaves and no non-voter qualifies. With one voter, losing the
  authority fences every replicated primary. So while any project is
  replicated, the authority refuses a change that would leave fewer than
  three voters unless given `--force`. `--force` on `fleet remove` of a
  dead voter does override this floor, since the voter is gone either way.
  In the smallest fleet (auth, node-a, node-b), removing node-b leaves two
  voters, and a majority of two is both: every replicated primary then
  fences whenever the authority or node-a cannot reach the other, even for
  a few seconds. `hobby fleet remove` prints that, `hobby fleet status` and
  `hobby ha status` both say `fewer than three voters: every replicated
  primary stops whenever one voter is unreachable; add a voter`, and the
  operator is told to add a third voter or turn replication off.
- **`hobby fleet forget-projects <node>`** refuses a project the node holds a
  copy of in a live placement: the placement is changed first.

### Names and reconcile under ADR 0024

- **Names follow the primary.** `names/shop` is written by ADR 0024 as
  `{projectId, node}`. Each claim or failover that makes a node primary also
  updates `names/shop` to name it (a transaction that requires the same
  `projectId`), so 0024's own lookups (`hobby projects`, `hobby connect`,
  forwarding in F5) find the current primary, and `forget-projects` of the
  node that created the project frees nothing. Routing still reads the
  signed spec, not the name (Routing).
- **Reconcile on a standby or replica node** registers its local copy as a
  `nodes/<id>/projects/<projectId>` record with `role: standby` or `replica`
  and claims no name. A local replicated copy is never a candidate for
  removal while the newest verified spec names this node, and never a
  conflict.
- **After `ha off`,** the primary's record becomes an ordinary `ready`
  record, `names/shop` names it, and every other node's record for the
  project is deleted with its copy.

### Losing the majority

Losing the etcd majority fences every replicated primary within 20 s, while
projects that are not replicated keep serving (0024 decision 10). Replicas
keep serving reads, going stale. No lease expires while there is no etcd
leader, so when the majority returns each primary's keepalive succeeds on the
same lease and it un-fences within seconds (above).

**There is no command to make a node primary without the index.** A
`force-primary` was drafted and removed on review: a node that cannot reach
the majority cannot tell "the other pair node is dead" from "the other pair
node is alive on the majority's side", and every rule meant to reconcile a
forced primary afterwards could be beaten by one more partition. The ways
back from a lost majority are the voters returning, or 0024 F7's `hobby fleet
recover` on the authority (restoring the authority first if it is lost too),
then `hobby ha resume` below. Leaving with the data needs none of this:
`hobby eject --from-standby` or `--from-replica` (Eject) works with the index
down, as a fork.

**`hobby fleet recover`** (0024 F7) restores etcd from a snapshot that may be
an hour old, so terms can go backwards. The authority, after restoring and
before pushing the new fleet document, writes `held` for every replicated
project. While `held` exists nobody claims or takes over, and every
primary stays fenced. **`hobby ha resume shop --primary node-b`**, on the
authority, asks each pair node over its fleet listener for the highest
term it has seen, its timeline, its position, and the newest signed spec it
holds, and shows them. It asks every node of the placement, replicas too,
since any of them may have seen a higher term. It is refused, unless
`--accept-data-loss` is given with the project name typed, when:

- a pair node does not answer, since it may hold newer writes; or
- the chosen node is not ahead of every other answering pair node,
  compared by timeline history (each node's history file says where each
  timeline branched): node X is ahead of Y only if Y's position lies on
  X's history at or before X's position. Two copies that branched apart are
  each behind the other, so either choice needs `--accept-data-loss`. A
  node that degraded and acknowledged writes alone before the majority was
  lost is the one ahead, and the stale `sync` in a restored snapshot cannot
  say so.

Then, in **one transaction**, it writes `term` as 1000 above the highest
any node reports (so that a node it could not reach, which may have seen a
few terms more, is not left above it), naming the chosen node, with `sync:
none`, deletes `leader` and `optime` (a
snapshot can hold a leader key on a lease its old holder is still renewing),
and deletes `held`. One transaction, so no node can un-fence between the
deletion of `held` and the new term. The chosen node claims as in rejoin
step 2.

Specs and permissions come back from the authority's own record, not only
from the snapshot (The index, above): after `recover` the authority writes
back every spec it signed and every permission it granted, and writes `held`
for every replicated project in that record. A project made replicated after
the snapshot is therefore held, not forgotten. The authority's record comes
from an export that may be an hour old, so before writing any spec back it
asks every placement node for the newest signed spec it holds (each is signed
by the authority's own key, so it can be trusted), keeps the highest
generation per project, and sets its own counter above it. Otherwise its next
spec would carry a generation the nodes already passed, and they would
ignore it, including an `off` or a `deleted`.

**Every restore of etcd from a snapshot writes `held`,** including 0024 F7
step 6, where the authority was the only voter and restores the export's
snapshot itself. A snapshot can hold `sync: sync` naming a standby while the
primary had since degraded and acknowledged writes alone; `held` is what
stops that standby taking over before `ha resume` compares positions.

### Who may call what

ADR 0026 classifies every route. Proposed: `hobby ha status` is readable by
anyone who may see the project; every other `ha` verb is admin-only (or the
box owner where it applies). Placement verbs have the authority as their
audience; switchover the primary; failover, rebuild and detach the node
named.

### Surface

One daemon route per verb, one CLI verb and one MCP tool with the same name
and errors (`docs/mcp/CLAUDE.md`).

| CLI | API | MCP |
|---|---|---|
| `hobby ha on <p> --standby <n> [--read <n>]... [--mode] [--allow-pause]` | `POST /v1/projects/:name/ha` | `hobby_ha_on` |
| `hobby ha off <p> [--allow-pause]` | `DELETE /v1/projects/:name/ha` | `hobby_ha_off` (requires `confirm`) |
| `hobby ha status [<p>]` | `GET /v1/ha`, `GET /v1/projects/:name/ha` | `hobby_ha_status` |
| `hobby ha standby <p> <n>\|none [--accept-data-loss]` | `PUT /v1/projects/:name/ha/standby` | `hobby_ha_standby` (`confirm` with `none`) |
| `hobby ha read add\|rm <p> <n>` | `POST`/`DELETE /v1/projects/:name/ha/replicas/:node` | `hobby_ha_read_add`, `hobby_ha_read_rm` |
| `hobby ha mode <p> <mode>` | `PUT /v1/projects/:name/ha/mode` | `hobby_ha_mode` |
| `hobby ha switchover <p> [--to] [--drain]` | `POST /v1/projects/:name/ha/switchover` | `hobby_ha_switchover` |
| `hobby ha failover <p> [--accept-data-loss]` | `POST /v1/projects/:name/ha/failover` | `hobby_ha_failover` (`confirm` with `acceptDataLoss`) |
| `hobby ha rebuild <p> --on <n> [--discard]` | `POST /v1/projects/:name/ha/rebuild` | `hobby_ha_rebuild` (`confirm` with `discard`) |
| `hobby ha resume <p> --primary <n> [--accept-data-loss]` | `POST /v1/projects/:name/ha/resume` (authority socket) | `hobby_ha_resume` (`confirm` with `acceptDataLoss`) |
| `hobby ha detach <p>` | `POST /v1/projects/:name/ha/detach` (socket only) | not exposed: it forks data on a box cut off from the fleet |

Every verb that can lose acknowledged writes or delete a copy asks for the
project name typed in the CLI and `confirm: "<project>"` in MCP: `failover`
and `resume` with `--accept-data-loss`, `rebuild --discard`, `ha off`, `ha
standby ... none`, `ha standby` with `--accept-data-loss`, `hobby eject` on
a standby with `--accept-data-loss` (passed through to its failover), and
`hobby delete` of a replicated project. `hobby_eject` gains the same
`acceptDataLoss` and `confirm` fields.

`hobby_pin` does not exist in MCP today (`packages/mcp/src/server.ts`); `ha
on` pins on its own, so it is not needed.

`hobby ha status` shows per project: mode, term, primary, `sync` state,
standby lag, each replica's lag and whether it is serving, the last
failover with its reason, anything held, forced or diverged, and the reason
the project is not protected, if it is not.

## H2. Read replicas

H1 builds the replica as a placement member, since the manifest, base
backup and slot code is shared. H2 adds routing on `shop-ro` and
`--read`. A replica:

- is never promoted, holds no lease, and keeps serving reads while the
  majority is lost.
- after a change of primary, is taken out of `shop-ro` until its `members`
  record follows the new term, is streaming and is in recovery. If its timeline diverged
  (in `async`, or by WAL the standby had not yet flushed), it is rewound as
  in "Rejoining", with its diverged copy kept.
- is async, so reads can lag. `hobby ha status` shows each replica's lag.
  `hot_standby_feedback` is left at its default (off), so a long read on a
  replica can be cancelled by replay; the docs say so.

## H3. Automatic failover

Starts only after H1 and H2 have run on the design partner's replicated
projects for 30 days, with at least ten planned switchovers and five
induced failovers on real boxes recorded, and with the fault harness passing
in CI. Then the standby's daemon runs the failover transaction on its own
when either:

- its watch saw the leader key deleted, or
- it has seen no leader key for 60 s continuously without having seen the
  deletion (its own daemon was down, or it was cut off, when the key went).
  The recorded primary claims at once when it can (Rejoining, step 2), so
  the standby's longer wait gives it the first claim in that case, and in
  `async` a newest primary that is merely slow to reconnect is not replaced
  by an older standby. A deletion the standby saw happen is a lease expiry
  or a release, and it acts at once.

Every check of H1's failover applies, without `--accept-data-loss`. A
standby that is `degraded`, behind in `async`, held, or not following the
current term does nothing and reports why. The operator can turn automatic
failover off per project (`hobby ha auto shop off`, `hobby_ha_auto`).

## Timings

| What | Default | Why |
|---|---|---|
| Lease TTL | 30 s | Patroni's `ttl`. Long enough to ride out an etcd election at 0024's raised timeouts. |
| Keepalive | every 5 s, one in flight | Six chances per TTL; matched responses. |
| Fence starts | `lastOk + 20 s` | 10 s before the earliest expiry. |
| Fence done | by `lastOk + 27 s` | Measured in H0 item 13. |
| Standby lost (degrade) | 20 s | pg_auto_failover's figure. Commits wait for it. |
| Primary unhealthy (release) | 30 s | Covers a normal crash recovery. |
| Optime published | every 10 s | Patroni's `loop_wait`. |
| Async lag bound | 1 MiB | Patroni's `maximum_lag_on_failover` default. |
| Takeover after the index returns | 60 s of no leader key | The recorded primary claims at once; this gives it the first claim. |
| Released primary waits before claiming again | 5 min | So a Postgres that keeps failing does not flap. |
| Client hold with no primary | `wakeTimeoutMs`, 30 s | The existing wake budget. |

Expected failover, node-a lost: about 30 s to expiry (more if the etcd leader
changed), plus the takeover and `pg_promote`, a few seconds. H0 item 11
measures it.

## Stories

Each with auth (voter, no projects), node-a (voter, primary of `shop`),
node-b (voter, standby), node-c (not a voter, read replica), mode `sync`
unless said.

**Enable HA.** On auth: `hobby ha on shop --standby node-b --read node-c
--allow-pause`. auth checks three voters, the names, `shop-ro` free, and asks
node-a for refusals; none. It grants permissions and signs generation 1.
node-a restarts `shop` once with the HA config; a client connecting then
waits about a second, held. node-a claims term 1. node-b and node-c fetch the
manifest, base-backup through their own proxies and node-a's fleet pg
listener, and start streaming. node-a sees node-b streaming, sets the
synchronous name, sees `quorum`, waits for node-b's flush, records `sync`.
The CLI prints, say, `node-a to node-b: 18 ms; each commit now waits about
that long`. If node-b's base backup fails at 80%, node-b reports it, `shop`
keeps serving from node-a with `sync: none`, and `hobby ha status` says
`not protected: node-b: base backup failed: <error>`.

**Planned switchover.** On node-a: `hobby ha switchover shop`. Proxies hold
new connections. A long report query is still running after 5 s, so fast
shutdown ends it; its client gets `57P01` and reconnects into the hold.
node-b receives the shutdown checkpoint. node-a writes term 2 naming node-b
and deletes its leader key. node-b claims, promotes in about a second and
gets a grant. The held connections, through any node, go to node-b. node-a
restarts as a standby without a rewind; node-b records `sync` once it
catches up. node-c's walreceiver reconnects through node-c's proxy, which
now routes to node-b, and follows timeline 2. Nothing acknowledged was lost.

**node-a dies** (power cut). Forwarded sessions from node-b's and node-c's
proxies stall, and TCP keepalive ends them within about 25 s; sessions
straight to node-a are gone. New connections through node-b or node-c are
routed to node-a, fail to dial, and are held. etcd expires node-a's lease 30
s or more after its last keepalive. H1: the operator runs `hobby ha failover
shop` on node-b; it passes (`sync` naming node-b), node-b promotes, the held
connections that have not yet given up reach node-b. H3: node-b does it on
its own at expiry. Every commit node-a acknowledged was flushed on node-b.
A commit in flight at the cut is unknown to its client, as on any crash.
auth and node-b are a majority, so the transaction commits.

**node-a partitioned but running.** node-a loses the mesh. Its own apps and
public clients keep reaching it. Commits on node-a wait, since node-b's
acknowledgements stop. At 20 s node-a wants to degrade, but recording
`degraded` needs the index, which it cannot reach, so it stays synchronous
and acknowledges nothing. A commit whose client set `statement_timeout=5s`
is cancelled at 5 s: Postgres warns that it committed locally only, and
node-a's proxy, seeing that warning, closes the client's connection instead
of relaying the `COMMIT` result, so the client never hears that it
succeeded. That client's role carried `client_min_messages = error`, but
the proxy set `notice` in its startup packet, so the warning still came. At
`lastOk + 20 s` its proxy process closes and refuses `shop`; from then on
nothing reaches node-a's Postgres, which has no published port, and the
daemon writes `standby.signal` and kills it (if the daemon is the part that
died, Postgres stays up but unreachable until systemd restarts the daemon,
which fences first). At 30 s or later, node-b (with auth) can take over: by
`hobby ha failover shop` in H1, on its own in H3. Nothing node-a acknowledged
is lost. In `async`, node-a acknowledged writes for up to 20 s after the cut,
and those are lost to the failover; they survive in node-a's diverged copy
when it returns. If node-a can reach the voters but not node-b, it degrades
by recording `degraded`, keeps serving, and node-b cannot take over: no
second primary, and clients that can only reach node-b's side see
`57P03` until the partition heals.

**Authority down during failover.** auth is down for an upgrade, then node-a
dies. node-b alone is one voter of three: no majority, so no transaction, and
`shop` is down. node-b keeps its copy and `hobby ha status` there says
`cannot reach the majority (auth, node-a)`. When auth returns, node-b takes
over (H3) or the operator runs failover (H1). If auth's box is lost too, the
way back is 0024 F7: restore the authority from its export onto a new box,
then `hobby fleet recover`, then `hobby ha resume shop --primary node-b`,
which needs `--accept-data-loss` because node-a cannot answer. There is no
way to make node-b primary while the index is down, on purpose (Losing the
majority). A user who must leave meanwhile runs `hobby eject shop
--from-standby` on node-b and takes a fork. Five voters would have carried
this case without the operator.

**etcd majority lost.** auth and node-b go down; node-a is healthy. node-a
cannot renew, fences at 20 s, and `shop` is down although node-a is fine.
node-c keeps serving `shop-ro`, going stale. With no etcd leader no lease
expires, so node-a's leader key is still there. When auth returns, auth and
node-a are a majority; node-a's next keepalive succeeds on the same lease, it
finds its key at the current term and no `held`, and un-fences within
seconds. Downtime is the outage plus a few seconds. This is the price of
automatic fencing, stated in ADR 0023, and open question 4 is the way to
soften it. If node-a's daemon had also been down for more than 30 s after
the majority came back, its lease would have expired. node-b's watch sees
the deletion: in H3 it fails over at once (the record still says `sync`
naming node-b, so nothing acknowledged is lost), as on any death; in H1 the
operator chooses, and node-a, returning first, claims at once since the
term still names it. node-b's 60 s wait matters only when node-b did not
see the deletion itself.

**node-a returns after a failover.** It boots; Docker starts nothing.
Reconcile sees `shop`'s container stopped and does not wake it, since node-a
does not hold the leader key. The index says term 2, primary node-b, above
node-a's 1. node-a starts as a standby (its fence wrote `standby.signal`
only if the fence ran; after a power cut it writes it now). Postgres reports
the timeline diverged by a few unacknowledged records. node-a reflink-clones
its data directory aside as `primary-diverged-1-2026-…`, removes
`standby.signal` so `pg_rewind` can run crash recovery on the killed copy,
rewinds against node-b, writes `standby.signal` again, starts streaming, and
node-b records `sync` naming node-a. The diverged copy stays until the
operator deletes it.

**A client mid-transaction.** A transaction on node-a at failover: its
session ends (box gone, or `57P01` from the fence), and the transaction is
rolled back unless its `COMMIT` had already reached node-b's disk, which the
client cannot know if the acknowledgement was lost. It reconnects, is held
or refused with `57P03`, retries after the failover, and must treat that one
commit as unknown, as on any Postgres crash. On a planned switchover, it
gets up to `--drain` to finish first.

**A sleeping project.** `shop` is asleep on node-a when the operator runs
`ha on`: node-a wakes it and pins it before claiming, so a replicated project
is never asleep and never fails over asleep. `hobby sleep shop` is refused
while replicated. A project that is not replicated and asleep on node-a when
node-a dies does not fail over at all: there is no copy, and it waits for
node-a, as ADR 0024 already says.

**Snapshot and branch.** `hobby snapshot shop` runs a base backup inside
node-a's container; writers notice nothing; the snapshot lives on node-a.
After node-a dies, `hobby snapshot ls shop` on node-b lists it as on node-a,
unreachable. `hobby branch shop dev` makes `dev` on node-a from a base
backup, taking as long as the copy. `hobby branch shop dev --from-replica
node-c` stops node-c's replica for the clone, restarts it, and `dev` lives
on node-c. `hobby snapshot restore <id> --in-place` is refused with the
message above.

**Eject.** node-a's box is dead and node-b has taken over (H3) or not (H1).
On node-b: `hobby eject shop`. If node-b is already primary, it ejects as on
a single box. If not, there is no leader key, so it runs the failover first
under the mode's rule, then ejects. If the index is also unreachable, it
refuses and points to `--from-standby`, which ejects a promoted copy of
node-b's data as a fork and leaves the fleet as it was. The compose file
starts Postgres on node-b's plain data directory, with no HA config file, no
slot (dropped with `--release`), and no replication password.

**Delete.** On auth, after Phase E from any node: `hobby delete shop`. auth
signs `deleted`. node-a fences; clients get `57P01`. node-a, node-b and node-c
destroy their copies. node-c was down: the keys stay until it returns, sees
`deleted`, destroys its copy and reports, and then auth frees `shop` and
`shop-ro`.

**`ha off` with node-a dead.** On auth: `hobby ha off shop` is refused,
`shop has no live primary; fail over first, or "hobby delete shop"`. Had it
run, node-b would have deleted the only copy. The operator fails over to
node-b, then `ha off` keeps node-b's copy as the project.

**Removing node-b from the fleet.** On auth: `hobby fleet remove node-b` is
refused: `node-b holds the standby of shop`. The operator runs `hobby ha
standby shop node-c`. node-c is a replica of `shop` already, so it keeps
its copy and is turned into the standby in place (spec N+1 lists it as
`joining`). node-a sets `ANY 2` over node-b and node-c and waits for
node-c's flush to pass the mark; commits wait for both meanwhile. auth signs
N+2 with pair `[node-a, node-c]`; node-a records `sync` naming node-c, then
sets `ANY 1` on node-c alone. At no moment did fewer than two nodes hold
every acknowledged commit, and node-b could take over until node-c could.
node-b deletes its copy. `shop-ro` now has no replica and refuses, which
`hobby ha status` says. Then `hobby fleet remove node-b` runs as 0024 F6
says. If node-b is dead instead, `--force` cuts it off; node-a degrades
after 20 s; the placement is then changed the same way, from `degraded`.
node-b, if it returns, cannot reach the fleet and never serves its old copy.

**Both pair nodes lost, a replica left.** node-a and node-b burn in the same
rack; auth and node-c remain, and node-c is not a voter, so auth alone is
one of three voters and nothing can be written. The way back is 0024 F7:
`hobby fleet recover` (which writes `held`), then `hobby ha standby shop
node-c` on auth, which turns node-c's replica into the standby in place,
then `hobby ha resume shop --primary node-c --accept-data-loss`, since
neither pair node answers and node-c was asynchronous. node-c's copy is
never stopped or recloned on the way.

## Failure modes

| Event | `sync` | `strict` | `async` |
|---|---|---|---|
| Standby dies | Commits wait 20 s, then `degraded`, writes go on, no automatic failover until it is back and caught up | Commits wait until it is back or the mode changes | Nothing visible |
| Primary's node dies | Failover, no acknowledged commit lost | Same | Failover if within 1 MiB of the last published position; recent writes lost |
| Primary cut off from majority and standby | Fences at 20 s; nothing acknowledged lost | Same | Fences at 20 s; writes in those 20 s lost, kept in the diverged copy |
| Primary cut off from standby only | Records `degraded`, keeps serving | Writes wait | Keeps serving |
| Primary's daemon dies | Proxy process closes and refuses at 20 s; nothing else can reach Postgres; lease expires; failover; systemd restarts the daemon, which fences first | Same | Same |
| Primary's daemon and proxy process both die | Every session ends with the proxy; nothing can reach Postgres; failover after expiry | Same | Same |
| Primary's whole VM paused past its lease, then resumed | Cannot acknowledge (the standby follows the new term); fenced within the grant's remaining time, at most 20 s, expected a few seconds | Same | Can acknowledge for that window after resuming (up to 20 s, measured in H0), lost, kept in the diverged copy (ADR 0023 decision 6) |
| Primary's daemon paused for 40 s, then resumes | Proxy process fenced at 20 s on its own clocks; a grant sent before the pause arrives already expired; the daemon finds its lease gone and fences | Same | Same |
| A commit's wait for the standby is cancelled (`statement_timeout`, a cancel) | The proxy closes the client's connection instead of relaying success: outcome unknown, not acknowledged, also with `client_min_messages = error` on the role; not with the setting raised by dynamic SQL | Same | n/a |
| A copy that is not primary leaves recovery (`pg_promote()` by a superuser) | Fenced within 2 s, reported | Same | Same |
| Primary's proxy process dies | Daemon restarts it; after 30 s, release and failover | Same | Same |
| Primary's Postgres will not start | Release after 30 s; failover | Same | Same |
| Majority lost | Every replicated primary fences; replicas serve stale reads; when it returns, each primary still holding its key un-fences | Same | Same |
| Authority down | No placement changes; failover needs the other two voters | Same | Same |
| Replica dies | Off `shop-ro`; slot keeps WAL up to the cap, then it must be rebuilt | Same | Same |
| Slot invalidated | `hobby ha status` says rebuild; nothing deleted | Same | Same |
| A role or database carries `synchronous_commit = off` | Reported every 30 s; those commits are not protected | Same | n/a |
| etcd restored from an old snapshot | Every node sees `held` or a lower term, and stays fenced until `ha resume` | Same | Same |

## Security

- **Between nodes,** every Postgres byte crosses the mesh (WireGuard) inside
  mutual TLS with node certificates from the fleet CA, checked against the
  newest fleet document. A removed node's certificate is refused at once.
- **Replication credentials** are their own: `hobby_replicator`, one random
  password per project, held in placement nodes' stores and in a 0600 file
  outside the data directory. Never printed, never in MCP output, never in
  an eject. Replication is refused on every client-facing path (new proxy
  check, above), and accepted only on the fleet pg listener from a node in
  the signed placement, with the password.
- **The manifest** carries the replication password to placement nodes,
  and the resource password to the standby. A node in a placement holds a full copy of the
  data anyway, so placing a project on a node is trusting that node with it.
  A replica gets the replication password only.
- **Placement is signed by the authority.** A node that can write etcd, even
  a voter, cannot add itself to a placement, become primary of a project it
  is not paired for, or obtain the manifest.
- **A compromised voter, or a compromised pair node,** can delete a leader
  key or rewrite `term` (a pair node holds read-write on both for its
  project, and the transactions' rules are kept by honest daemons, not by
  etcd), and so force a failover between the two pair nodes, including to a
  standby that is behind. That can lose data in any mode, and can split clients for as long
  as the old primary's grant lasts (up to 20 s). It cannot route clients to a
  node outside the placement, since every proxy checks `term.primary`
  against the signed spec. ADR 0024 already trusts voters with the index's
  contents; this is what that trust now covers.
- **A compromised pair node** also holds the data already. It cannot affect
  other projects, whose keys it has no permission on unless it is a voter.
- **A compromised replica** holds the replication password and a copy of
  the data, including `pg_authid`'s SCRAM verifiers, from which a client
  password cannot be derived. It is not given the resource password. It can
  forward client connections to the primary with purpose `client`, as any
  member can, but those still have to authenticate as a role in the
  database (the HA `pg_hba.conf` trusts nothing). Promoting its own copy is
  caught by the recovery check (The fence). It can lie about `clientAddr` (below).
- **On the box itself,** a replicated Postgres listens on no TCP port, and
  its socket sits inside a folder only the daemon's user can enter. Every
  connection on that socket, the proxy's included, authenticates by
  password: the HA `pg_hba.conf` is written from scratch with no `trust`
  line, since the image's own trusts every local connection and every path
  here is local. So a client through any node's proxy, or a fleet member
  forwarding with purpose `client`, still has to know a role's password.
  `docker exec` and root are the box owner.
- **The IP allowlist** is enforced at the entry proxy on every node and again
  at the far end from the forwarded client address, so a second node is not
  a way around it. A compromised node can lie about `clientAddr`; it is
  trusted with that as it is with the traffic.
- **Signed-in people** reach these verbs only through ADR 0026's checks and
  0024's assertions. Before Phase E, only the box owner on the right box.
- **Diverged copies and dated asides** hold real data, readable by the
  daemon's user, and are listed in `hobby ha status` until deleted.

## Testing

- **Unit:** the primary's loop, the fence clock, the synchronous state
  machine and the takeover checks, against a fake etcd and a fake clock, with
  every ordering of keepalive responses, watch events and failures.
- **Proxy:** the replication refusal on TCP, TLS, `/sql` and WebSocket; the
  fleet pg listener's checks per purpose; the grant deadline with the daemon
  gone; holds and `57P03`.
- **Integration (local, real etcd and Docker):** `ha on`, switchover both
  ways, manual failover, rejoin with and without rewind, rebuild, `ha off`,
  delete, eject on the primary, on the standby and with `--from-standby`,
  un-fencing after an etcd outage, `recover` then `resume`, and `ha off`
  refused with no live primary.
- **Clocks:** the grant with the daemon paused (`SIGSTOP`) longer than the
  deadline, the link delayed, and the wall clock stepped both ways; the
  whole node frozen (H0 harness).
- **Refusals that guard data:** `rebuild` with no live primary, `resume` of
  a node behind another, `--discard` of a diverged copy, `read rm` keeping
  the copy, a placement change in `strict` with commits running throughout
  (check 14 holds), `ha mode` on a stuck `off`, the client_min_messages
  override and refusal on every proxy path.
- **The fault harness** from H0, in CI nightly, with the same checks (14 to
  16). A failure of 14 or 15 blocks every release.
- **Parity:** every `ha` verb exists in the CLI, the API and MCP with the
  same name and errors, checked by the existing parity tests.

## Open questions

1. **The default mode.** `sync` costs a mesh round trip on every commit,
   tens of milliseconds across providers. Proposed: `sync`, with the cost
   printed at `ha on`.
2. **Timings.** 30 s lease and 20 s fence follow Patroni; 15 s would fail
   over faster and fence more often on etcd trouble. Proposed: keep 30 s
   until H0 item 11 and the F0 stability runs say otherwise.
3. **`shop-ro` with no replica serving.** Proposed: refuse. The alternative
   is to fall back to the primary, which turns a read address into a write
   address.
4. **Patroni's failsafe mode.** A primary that loses the majority but can
   reach every placement member, all of which confirm they will not take
   over, keeps serving. That avoids the "majority lost" outage on a healthy
   primary. Proposed: not in H1 to H3, revisit with H3's data.
5. **Who may run `ha` verbs.** Proposed: admin only, status for anyone who
   can see the project.
6. **Diverged copies in `sync`.** They hold only unacknowledged writes there.
   Proposed: keep them anyway, since a reflink clone is cheap and deleting
   data automatically is the GitLab lesson. The cost is disk on ext4.
7. **The 0024 term.** Proposed: drop `term` from 0024's per-node project
   record, so there is one term per project.
8. **Apps of a replicated project** wait for the front door ADR, which also
   has to move images between nodes. Is that order still right, given the
   design partner's apps?
9. **Projects with several postgres resources.** H1 refuses them. The
   replication listener and the network are already per resource; what is
   per project is the index (`ha/<projectId>/`, one term, one leader key),
   so two resources would either fail over together or need keys per
   resource. Proposed: wait for a real project that needs it.
10. **macOS pair and replica nodes.** H1 needs a Unix socket bound from the
    container to the host, which Docker Desktop does not carry across its
    VM. Proposed: Linux only for replicated copies until someone runs a Mac
    Mini as a standby; then measure whether a published loopback port plus
    a daemon kill is acceptable there.
11. **A whole VM paused past its lease, in `async`.** Up to 20 s (expected
    a few seconds) of acknowledged writes on the resumed old primary are
    lost. Proposed: state
    it (ADR 0023 decision 6) and measure it in H0; nothing short of stopping
    `async` closes it, since every clock in the guest stops with it.
