# Failover tools, read against the fleet

Status: NOTES. A comparison, not a decision. ADR 0023
(`docs/decisions/0023-multi-node-postgres-fenced-by-a-lease-and-a-term-in-the-index.md`)
and `../specs/2026-12-09-multi-node-postgres-design.md` are where it is used.
Date:   2026-12-09

One question: should the fleet's Postgres failover be an existing tool, or
logic in the daemon? The survey of how platforms stay up is
`2026-11-18-ha-prior-art.md` beside this file, filed from the PR #225 draft.
This note adds what changed since: ADR 0024 already brings etcd, a mesh and
an authority box, and the boxes are 1 GB.

Fetched on 2026-12-09. Release dates are from the GitHub API on the same day.
Nothing here was run. Footprints are not measured.

## What the fleet already fixes

These hold whichever way the decision goes, and narrow it:

- **The store that decides is etcd** (ADR 0024 decision 4): a majority of 1,
  3 or 5 voters, leases, watches, transactions that compare a key's revision.
  A second source of truth for "who is primary" would be two answers to one
  question.
- **The daemon owns the Postgres container** (`docs/engine/CLAUDE.md`): it
  runs the stock image with `docker start`, passes settings as `-c`
  arguments (`settingsCommand`, `packages/pg/src/settings.ts`) and never
  edits `postgresql.conf` or `postgresql.auto.conf`, stops it for sleep,
  clones its data directory for branches and snapshots, and renders it as a
  compose file for eject. Anything that also starts and stops Postgres is a
  second owner of the same process.
- **One Postgres per resource** (`docs/engine/CLAUDE.md`, "Decisions made"),
  so a box with ten projects has ten clusters. A per-cluster agent is ten
  agents.

## Patroni

MIT. v4.1.5, released 2026-08-12. Python.

- **Leader key with a TTL in the store.** Defaults `ttl` 30 s, `loop_wait`
  10 s, `retry_timeout` 10 s
  (https://patroni.readthedocs.io/en/latest/patroni_configuration.html).
  etcd v3 is a supported store.
- **Synchronous mode keeps a `/sync` key** naming the primary and its
  synchronous standbys, with the invariant that "a node must be set as the
  synchronous standby in PostgreSQL as long as it is published" there. Only
  the leader or a current synchronous standby may promote itself
  automatically. `synchronous_mode_strict` never switches synchronous
  replication off, so writes block while no synchronous standby is
  connected (https://patroni.readthedocs.io/en/latest/replication_modes.html).
- **`maximum_lag_on_failover`** bounds what an asynchronous failover can
  lose, to that many bytes "plus whatever was written in the last `ttl`
  seconds", and the primary's position is sampled, not live (same page).
- **`failsafe_mode`** lets a primary that cannot reach the store keep
  running only if every member answers its `POST /failsafe`; one silent
  member and it demotes. Off unless enabled
  (https://patroni.readthedocs.io/en/latest/dcs_failsafe_mode.html).
- **It runs Postgres itself.** Patroni starts `postgres` with its own
  arguments, and unless told otherwise renames `postgresql.conf` to
  `postgresql.base.conf` and writes its own `postgresql.conf` into the data
  directory (patroni_configuration page above).
- **One Patroni process and one REST API port per cluster.** The memory of a
  Patroni process is not published; a search on 2026-12-09 found no figure.

**Fit.** The algorithm is the best documented and the most used, and it
already speaks etcd. The process does not fit: it would have to be the parent
of every replicated Postgres, so it runs inside the container, which means a
custom image (Spilo is the Zalando one) instead of the stock image the engine
promises, and it owns the start, stop and configuration the daemon owns
today. On a box with ten replicated projects it is ten Python processes. It
would still need the daemon for routing, the term in the proxy, sleep rules,
snapshots, branches and eject.

## pg_auto_failover

PostgreSQL licence. v2.2, released 2025-04-03.

- A **monitor** decides: a Postgres instance with the `pgautofailover`
  extension. Each data node runs `pg_autoctl`, which creates and runs its
  Postgres. Two data nodes work, synchronous by default, with the degrade
  rule the #225 draft copied: when the standby is lost the primary clears
  `synchronous_standby_names` and failover is disabled until it catches up
  (`2026-11-18-ha-prior-art.md`, "The standard tools").
- The monitor is one more Postgres, with an extension the stock image does
  not have, and it is not itself replicated by the tool.

**Fit.** None beyond the degrade rule. It would be a second decider beside
etcd, a single point of decision on a box of its own, and another owner of
Postgres's lifecycle.

## stolon

Apache-2.0. Latest release v0.17.0 on 2021-09-03; last push to the
repository 2024-07-08 (GitHub API). A keeper per instance, sentinels and a
proxy, with etcd as one of its stores.

**Fit.** Not maintained, and it brings its own proxy beside ours.

## CloudNativePG

Apache-2.0. A Kubernetes operator. The parts worth taking are in
`2026-11-18-ha-prior-art.md`: only the holder of a lease may promote, and a
primary that cannot renew and cannot reach a peer stops itself. It cannot run
without Kubernetes, which the root `CLAUDE.md` rules out.

## Built into the daemon

What it would be: one loop per replicated project inside the daemon, using
the etcd client ADR 0024 already adds
(`packages/cli/src/daemon/fleet/index-client.ts`, proposed there, not built),
copying Patroni's algorithm where it applies (leader key on a lease, a
synchronous-state record changed in a fixed order, a lag bound for
asynchronous failover, strict mode) and CloudNativePG's isolation rule.

- **For:** no new process and no new image, so the footprint is the
  standbys themselves. One owner of the container. The term reaches the
  proxy, which no tool above knows about. etcd stays the only decider.
- **Against:** failover code is where systems lose data, and this would be
  new code with no years of production behind it. The answer has to be
  copying a published algorithm closely, a fault-injection harness that runs
  before anything is trusted, and manual failover before automatic.

## Where this points

Built into the daemon, on Patroni's algorithm, with Patroni in a custom image
per replicated project as the named fallback if the fault harness finds a
safety failure that cannot be fixed. The spec's H0 gate is where that is
decided, not this note.
