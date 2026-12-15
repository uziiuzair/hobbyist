# 0023. Multi-node Postgres with Patroni on the fleet index

Status: ACCEPTED on 2026-12-15 for the `staging` branch, with the draft's defaults
        (failsafe on, `sync` the default mode, no rewind, asides kept until
        `hobby delete`). Not on `main` yet. The compromised-voter decision in
        Security must be settled by the owner before replication is built
Date:   2026-12-09, rewritten 2026-12-14 around Patroni

This replaces the ADR 0023 drafted on PR #225 (a standby pair), which was
never accepted. It depends on ADR 0024 (a fleet of whole boxes, PROPOSED on
PR #230) and, through it, on ADR 0025 and ADR 0026 (PR #231). Nothing here is
built. The design is
`docs/engine/specs/2026-12-09-multi-node-postgres-design.md`; the evidence,
including Patroni facts checked against its documentation and source and a
local run in Docker on 2026-12-14, is
`docs/engine/research/2026-12-09-failover-tools-for-the-fleet.md`, with the
script in `scripts/ha-h0/`.

## Context

A project in Hobbyist lives on one box. ADR 0024 lets several boxes form a
fleet with a shared index in etcd, and keeps every project on one owner node.
What a fleet still cannot do is keep a project's database serving when its
node is lost.

The #225 draft tried that with two boxes and an optional witness. Uzair's
review on 2026-11-18 found three blocking problems: split brain under a
partition, no stated order between "the standby is gone" and "stop waiting
for it", and a synchronous standby name that never matched. He then
redirected the work: a fleet rather than a pair, a majority for three or more
nodes, read replicas with their own address, a role per project rather than
per machine, and "the operator places, Hobby obeys". On PR #230 (2026-12-09)
he asked for this ADR before anything past ADR 0024's F0 is built.

## Why Patroni

The 2026-12-09 draft of this ADR built leader election, fencing, the
synchronous state machine, timelines, rewind and rebuild into the daemon, on
Patroni's published algorithm. Four independent adversarial reviews found
**7, 4, 4 and 2 blocking problems** in it, in that order, and the fourth
left 13 should-fix items open. The problems were in the places Patroni has
already spent years on: duplicate timeline numbers after a forced promotion,
the order of the degrade, a host file the root daemon could truncate through
a link planted in a data directory, an interrupted rewind, a switchover
record without its source.

On 2026-12-13 Uzair ruled: **"For anything that has a stable Open Source
tool, we use the available tools instead of rebuilding."** Patroni (MIT,
v4.1.5, 2026-08-12) is that tool. It already speaks etcd v3, which ADR 0024
runs. So Patroni decides who is primary, and Hobbyist's part shrinks to
placing copies, generating Patroni's configuration, running its container,
routing clients and keeping Hobbyist's own promises (eject, delete,
snapshots, CLI and MCP).

What it costs, measured or read, not assumed:

- **An image that adds Patroni to the official one.** Postgres's binaries are
  the stock ones; Patroni 4.1.5 comes from the PGDG apt repository the
  official image already installs Postgres from. "Postgres stays unmodified"
  holds; "the stock upstream image, unchanged" does not, for replicated
  copies only (decision 2).
- **About 42 MB resident per copy on a Debian image, 54 MB on the default
  Alpine one** (Patroni 4.1.5, Python 3.13 and 3.14, measured locally). A
  project with a standby and one replica costs about 125 to 160 MB across
  the fleet beyond the Postgres copies themselves.
- **Patroni owns the start, stop, promotion and configuration of a replicated
  Postgres.** The daemon stops doing those for that resource, and works
  through Patroni's REST API and its dynamic configuration instead.
- **Patroni releases become ours to track,** pinned per image.

## Decision

**1. Replication is per project, placed by the operator.**

```
hobby ha on shop --standby node-b [--read node-c ...] [--mode sync|strict|async]
```

The project's current owner becomes the first primary. `--standby` names the
one other node that may become primary; the two are the **pair**. `--read`
names nodes that hold read replicas, reached at their own address
(`shop-ro`), which are never promoted (Patroni tags `nofailover` and
`nosync`). Nothing moves on its own except a failover between the pair, and
there is no scheduler. Plain Postgres streaming replication, and every data
directory stays a plain PGDATA (ADR 0003). A replicated project never
sleeps: a standby must stream and a synchronous commit needs it awake (ADR
0025 decision 7 makes sleep a property of a kind). One postgres resource per
project, Linux nodes only, in this version.

**2. Patroni decides who is primary, and Hobbyist never does.** On each
placement node the resource runs as one container of an image built from the
resource's own Postgres image plus a pinned Patroni (from PGDG on Debian
images, from PyPI with hashes on the default Alpine one), with Patroni as the
container's main process under `docker run --init`, so a Patroni that exits
takes its Postgres with it. Patroni elects the leader through etcd, demotes
a primary that loses its leader key, keeps `synchronous_standby_names` and
its `/sync` key in the order that prevents loss, and refuses to promote a copy behind the cluster's timeline
(`check_timeline`). Hobbyist does not write the leader key, does not promote
or demote Postgres itself, and has no failover logic of its own. Patroni's
configuration directory lives outside the data directory (`config_dir`),
and the data directory's own `postgresql.conf` is included unchanged
(`custom_conf`); checked locally, its config files were byte-identical after
Patroni ran. Every key under `postgresql` that Patroni would otherwise take
from the store, including every one that names a command it runs, is set in
the local file, which wins (decision 7 and the spec's "Patroni's local
configuration").

**3. The fleet's etcd is Patroni's store, under a namespace of its own and
with credentials per project and node.** Keys live under
`/hobby/v1/patroni/<projectId>/` (Patroni `namespace` `/hobby/v1/patroni/`,
`scope` the project id). The authority, holding etcd `root`, creates per
project a read role on the scope, a **pair** role that may write the keys a
leader writes (`leader`, `sync`, `failover`, `history`, `initialize`,
`status`, `failsafe`, `optime/`), and per node a role that may write only
that node's own `members/<node>` key. **`/config`, Patroni's dynamic
configuration, is written only by the authority**; Patroni reads it and,
because it already exists, never needs to write it (checked locally).
Patroni speaks to etcd through etcd's HTTP gateway, which ADR 0024 rejected
for the daemon because the gateway refuses any client certificate carrying
a common name when authentication is on. So each placement node gets a
second client certificate from the fleet CA with **no common name**, used
only for TLS, and Patroni authenticates with a password per project and
node. Both behaviours were checked locally against etcd 3.6.17 run as ADR
0024 runs it.

**4. The modes are Patroni settings, and what each allows is stated.**

| Mode | Patroni dynamic configuration | What it guarantees, and what it does not |
|---|---|---|
| `sync` (default) | `synchronous_mode: on`, `synchronous_mode_strict: off` | A commit returns after the standby has flushed it, and only a standby listed in `/sync` can be promoted automatically, so an automatic failover loses no acknowledged commit. Not covered: a session, role or database that lowers `synchronous_commit`, and a commit whose wait was cancelled (Patroni's documentation names both). If the standby is lost, Patroni removes it from `/sync` first and then stops waiting: writes go on unprotected and no automatic failover is possible until it is back. |
| `strict` | as `sync`, plus `synchronous_mode_strict: on` | Writes wait while no synchronous standby is connected, instead of going on unprotected. While the standby is away Patroni sets `synchronous_standby_names` to `*`, so a connected read replica's flush can release the wait; those commits are on the replica, which is never promoted, and the standby cannot be promoted automatically until it is back in `/sync`. |
| `async` | `synchronous_mode: off`, `maximum_lag_on_failover: 1048576` | Commits never wait. A standby more than 1 MiB behind the last position the primary published is not promoted automatically. A failover can lose up to that much plus whatever was written in the last `ttl` (30 s), Patroni's stated bound. A partition, or a primary whose whole virtual machine is paused past `ttl`, can lose what the old primary acknowledged before it demoted (14 to 25 s after it lost the store, measured locally; longer for a paused machine until its Patroni runs again). Such writes are kept in an aside (decision 7), not in the live database. |

Every mode also sets `ttl: 30`, `loop_wait: 10`, `retry_timeout: 10`
(Patroni's defaults, inside its rule `loop_wait + 2 * retry_timeout <= ttl`),
`check_timeline: true`, `failsafe_mode: true` (decision 8), and
`primary_start_timeout: 30`. **`use_pg_rewind` is off in every mode**, set
in the local file: a diverged copy is set aside and recloned instead
(decision 7). In `sync` a rewind would usually discard only unacknowledged
writes, but a forced failover, a forced resume, `strict`'s `*` and a mode
change in flight each break that, and Patroni applies a changed
`postgresql` section of `/config` only after the cycle in which it may
already have rewound, so no rule written into `/config` could switch it
off in time. Watchdog is off;
decision 6 says what replaces it.

**5. Clients reach the primary through any node's proxy, routed by
Patroni's own health endpoint.** For a replicated project the proxy on every
node checks `GET /primary` on each pair node's Patroni REST API every second
(200 only while that node runs as primary *and* its own view of the leader
lock has not expired; the proxy also requires the JSON body to say the role
is `primary` and the state `running`, since Patroni answers 200 while it
holds the lock even if Postgres is still promoting or down), and routes
`shop` to the node whose check passed, using
the leader key in etcd, which the daemon watches, only to break a tie. It
closes sessions on a node after two failed checks. This is the HAProxy
pattern Patroni documents, and it needs no Hobbyist process to be right:
the answer comes from Patroni, and goes stale on its own when Patroni stops
running or loses the lock. `shop-ro` routes to replicas whose
`GET /replica` body says they are streaming. Postgres listens on the node's mesh address on a port of its
own, so proxies connect to the primary directly over the mesh. A stable
public name is still the front door ADR; until then a client lists several
nodes, or uses any one.

**6. A small guard replaces Patroni's watchdog.** Patroni's watchdog resets
the whole machine through one `/dev/watchdog`, which suits a box with one
database, not a box with ten projects and one watchdog device. Without it, a
Patroni that hangs leaves its Postgres running as a primary after the
standby is promoted (reproduced locally with `SIGSTOP`). Routing already
stops sending it clients (decision 5). The daemon on each pair node adds the
second line: if its local Postgres is a primary while the leader key names
another node for three checks 2 s apart, read linearizably from etcd, it
kills that container and marks the copy to be set aside. A daemon that is down does
nothing, which leaves exactly the risk Patroni's documentation describes for
running without a watchdog.

**7. Data is never discarded silently.** Patroni's
`remove_data_directory_on_rewind_failure` and
`remove_data_directory_on_diverged_timelines` are off. A copy that cannot
follow (a diverged old primary, in any mode, or a copy that left recovery
on its own) is stopped by the daemon, its data directory renamed
aside under a dated name (a rename, so it is cheap on every filesystem),
but only after the daemon has cloned a replacement from the leader into a
new directory, so a failed clone changes nothing. Patroni with this
configuration never reclones or removes a copy itself. The watcher that
decides this is suspended while the project is paused or has no running
leader, and "diverged" means a copy wrote past the point where its
timeline ended, or its timeline history conflicts with the cluster's for
the same timeline, never merely that entries are missing. Asides are listed in `hobby ha status`, and only
`hobby delete` removes them, so writes a failover cost are never lost
outright, only moved aside with the position they start at. Taking a copy
away (`ha off`, a replaced standby, a removed replica) sets it aside too;
only `hobby delete` deletes copies and asides, on a request the authority
signs, never on anything written in etcd. A diverged or new copy is cloned
from the leader by the daemon, not by Patroni, whose clone path would take
any member that offers itself as a source. A copy whose timeline history
disagrees with the cluster's is set aside even when the timeline numbers
match. `hobby ha failover` refuses a candidate behind
the cluster's timeline, since Patroni's manual failover to a named candidate
skips `check_timeline` and Postgres would then pick a timeline number another
copy already used (the previous draft's blocker B1); `hobby ha resume`
after a lost majority refuses the same with no override, and a copy left
only on a lower timeline leaves the cluster through `ha off --keep`.

**8. Three voters at least, and Patroni's failsafe mode on.** ADR 0024 makes
the authority a voter, so auth plus two data nodes is the smallest fleet
`ha on` accepts. When the etcd majority is lost, a primary with
`failsafe_mode` keeps serving if it reaches every member listed in the
`/failsafe` key (the members that had keys when the leader last wrote it,
in steady state every placement node) through their REST APIs, and
demotes if any one does not answer (checked
locally both ways). Without it, every replicated primary would demote within
at most about 25 s of losing etcd (also checked). After `hobby fleet recover`, the
restored etcd listens only on the authority's loopback until every
replicated project is paused and its stale leader, sync, failover, failsafe
and member keys are deleted, and the authority has rebuilt every Patroni
user, grant and placement record from its own disk, so no Patroni acts on
an hour-old leader key or an outdated placement. `hobby ha resume` then
unpauses only once every member reports reading the restored store.

**9. Every Hobbyist promise holds for a replicated project.** `hobby eject`
on the primary's node previews as today and stops nothing; with
`--release` it pauses Patroni, stops the other copies, stops Postgres
cleanly and renders the compose file; a data directory Patroni ran starts as
a primary under the stock image (checked locally). On the standby or a
replica, or with the index down, `--fork` takes an online base backup of
that copy (or clones it, if stopped), removes its standby marker so it
starts as its own primary, and changes nothing in the fleet. Snapshots
run online on the primary. `hobby delete` stops every copy and removes them,
asides included. A single-box project becomes replicated without a dump:
Patroni takes over its existing data directory (checked locally). Settings
changes go through Patroni's dynamic configuration, written by the authority,
and Patroni restarts the copies in the order Postgres needs.

**10. CLI and MCP parity.** Every `hobby ha` verb has an MCP tool of the same
name and errors. Every verb that can lose acknowledged writes or delete a
copy requires the project name as confirmation.

## Which part answers which #225 blocker

| Blocker | Answered by |
|---|---|
| 1. Split brain under a partition | Patroni (decision 2): a primary that cannot renew its leader key demotes itself, before the key can expire, by Patroni's timing rule; a standby promotes only after it expires. Routing follows Patroni's own expiry (decision 5), and the guard covers a hung Patroni (decision 6). Majority, not a witness (decision 8). |
| 2. Degrade order and no margin | Patroni's `/sync` invariant: a standby is removed from `/sync` before `synchronous_standby_names` drops it, and only a node in `/sync` may promote (decision 4). |
| 3. The standby name never matches | Patroni names standbys by member name in both `application_name` and `synchronous_standby_names`; checked locally (`"node-b"` in both, `/sync` naming it). |

## What this does not decide

- **A stable public address for a project,** and apps and workers of a
  replicated project on more than one node. That is the front door ADR.
- **Projects that hold state outside Postgres** (a queue, a Durable Object),
  **projects with more than one postgres resource**, and **branches**:
  `ha on` refuses them.
- **macOS nodes holding replicated copies.** Unverified, refused for now.
- **More than one standby,** quorum commit, and moving a project between
  nodes as a verb (possible with `ha on`, switchover and `ha off`, not
  designed as a command).
- **`identity.db`.** It stays on one node with a written restore, as ADR
  0024 decided.

## Alternatives rejected

- **The failover logic built into the daemon** (this ADR's 2026-12-09
  draft). Four reviews, 17 blocking problems, and a rule from Uzair against
  rebuilding what a stable tool does.
- **pg_auto_failover.** A monitor that is one more Postgres with an
  extension, deciding beside etcd, and not itself replicated.
- **stolon.** No release since v0.17.0 on 2021-09-03.
- **CloudNativePG.** Kubernetes.
- **A separate etcd for Patroni.** A second store with its own voters and
  recovery, beside the one ADR 0024 already runs.
- **Patroni's watchdog.** It resets the whole box, and a box has one
  watchdog device for many projects.
- **Letting Patroni write `/config`.** Whoever can write `/config` can change
  every copy's settings; it stays with the authority.
- **Routing by the leader key alone.** The key can name a node whose Postgres
  is still promoting or has hung; `GET /primary` with its body checked
  answers for both.
- **`pg_rewind` in `sync` and `strict`.** Cheaper than a reclone, but safe
  only when the discarded tail holds no acknowledged commit, which several
  operator actions break and Patroni cannot be told in time (decision 4).
- **`failsafe_mode` off.** Losing the etcd majority would stop every
  replicated primary even when every copy is healthy.
- **A witness instead of a majority.** Rejected by Uzair on 2026-11-18.
- **Letting replicated projects sleep.** A synchronous wake would need two
  boxes inside the 3 second cold start ceiling. Unmeasured, and not needed.

## Consequences accepted

- **Replicated copies run an image that adds Patroni** to the resource's
  own Postgres image, built on each node from a pinned base and a pinned
  Patroni (PGDG package on Debian, PyPI with hashes on Alpine). Every other
  resource keeps the stock image.
- **About 42 MB (Debian) to 54 MB (Alpine) more per copy,** on every node
  that holds one (measured locally).
- **A failover takes about 25 to 45 seconds** at these timings (23 to 41 s
  measured locally from a killed primary to the standby answering as
  primary), a
  switchover a few seconds. Open sessions end in both; new connections are
  held for up to `wakeTimeoutMs` (30 s by default,
  `packages/core/src/config.ts`), so some clients see an error and retry.
- **Synchronous commit costs a mesh round trip per commit.** `ha on`
  measures and prints it.
- **Losing the etcd majority takes a replicated project down** if its
  primary cannot reach every member listed in `/failsafe`. This replaces ADR 0024
  decision 10 for these projects only.
- **Whoever holds a pair node's Patroni credentials for a project can force
  a failover of it,** including to a standby that is behind, and so lose
  data from the live database in any mode (kept in an aside). That is a
  compromised pair node, and also any client with the project's superuser
  password, since every client is the superuser and can read files inside
  its container, Patroni's configuration included. As leader, such a holder
  can also make the project's other copies run a command in their
  containers, through the `restore_command` Patroni takes from the leader's
  member key. It cannot affect another project, change the project's
  settings, or add a node to the placement.
- **The same credentials can fill etcd's space quota,** which stops writes
  for every project and for ADR 0024's index. etcd has no per-user quota;
  the daemon reports a project's key volume and the authority can cut that
  project's Patroni users.
- **A compromised etcd voter can take every replicated project's data.**
  Raft lets a voter write anything, and Patroni checks no signature. The
  local configuration pins every `postgresql` setting that runs a command
  or admits a connection, but two routes cannot be pinned locally:
  `standby_cluster` in `/config` and `restore_command` in the leader's
  member key both make Patroni run a command, as the Postgres user inside
  each copy's container. The daemon stops a copy when it sees either, which
  can be one Patroni cycle late. ADR 0024 already lets such a voter corrupt
  or freeze the index; this widens it to replicated data. Closing it needs
  a Patroni change upstream or voters trusted as the authority is (the
  spec's open questions 11 and 12). It cannot delete a copy or an aside,
  since deletion needs the authority's signature.
- **A compromised replica node can deny failover** by lying in its own
  member key (Patroni's leader race trusts member keys); the daemon stops
  copies when it sees such a key.
- **The project's superuser can wipe a diverged copy** through Patroni's
  `POST /reinitialize` from inside the other pair copy before the daemon
  sets it aside. Admitted, not blocked: it is that person's own project.
- **Placement, mode and settings changes need the authority.** Failover,
  switchover and serving do not need the authority's role, but they need
  the etcd majority, and the authority is one of the voters. In the
  smallest fleet (auth, node-a, node-b as the three voters), auth down and
  then node-a lost leaves one voter of three: no failover, and node-b
  waits. Surviving the authority's loss and a primary's loss together
  needs five voters, or a third voter that holds no copy.
- **A `/config` the authority did not write stops the project.** Every
  copy is held, the leader's included, until `hobby ha resume` rewrites it.
  That turns a compromised voter's write into an outage instead of code
  execution, when the daemon wins the race.
- **A diverged copy is recloned in full, in every mode,** not rewound, so
  that whatever it held beyond the fork is kept aside. That costs a full
  base backup of the old primary after every failover (not after a
  switchover).
- **The guard depends on the daemon running.** A box without the shipped
  systemd unit has no restart.

## What would have to change to revisit

- **Reopen the routing choice** if `GET /primary` checks, at one per second
  per pair node per replicated project per node, cost measurably on the
  1 GB box.
- **Turn `failsafe_mode` off** if it is found to keep a primary serving in a
  case where a standby could also be promoted.
- **Allow sleep for replicated projects** if someone needs it and the
  two-box wake fits the 3 second ceiling, measured.
- **Delete replication** if, sixty days after H1 ships, the design partner
  runs no replicated project daily.
