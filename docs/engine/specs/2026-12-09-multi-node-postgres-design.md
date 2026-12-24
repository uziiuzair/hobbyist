# Multi-node Postgres with Patroni: design

Status: ACCEPTED (ADR 0023, accepted 2026-12-15 for `staging`, with the defaults the ADR lists)
Date:   2026-12-09, rewritten 2026-12-14 around Patroni

**Nothing in this document is built.** Every command, key, route, setting
and message below is a proposal. It builds on ADR 0024
(`docs/decisions/0024-a-fleet-of-whole-boxes-joined-by-a-mesh-and-a-shared-index.md`)
and its spec (`docs/fleet/specs/2026-11-23-mesh-and-membership-design.md`),
neither of which is built either, and through them on ADR 0026's Phase E for
anything a signed-in person does on another node. The decision is ADR 0023
(`docs/decisions/0023-multi-node-postgres-with-patroni-on-the-fleet-index.md`).
Evidence: `docs/engine/research/2026-12-09-failover-tools-for-the-fleet.md`
(Patroni facts with sources, and the local checks run on 2026-12-14 with
`scripts/ha-h0/patroni-local.sh`) and `docs/engine/research/2026-11-18-ha-prior-art.md`.

## Goal

A project's database keeps serving when the node it lives on is lost, with
the data loss each mode allows stated plainly, and with at most one node
acknowledging writes for it except in the cases stated below. **Patroni
decides who is primary.** Hobbyist places copies where the operator says,
runs Patroni beside each copy, routes clients to whichever copy Patroni
reports as primary, and keeps every Hobbyist promise (eject, delete,
snapshots, CLI and MCP parity) for a replicated project.

What an operator gets:

- `hobby ha on shop --standby node-b --read node-c` gives `shop` a standby on
  node-b and a read replica on node-c. Nothing else moves.
- `hobby ha switchover shop` moves the primary to the standby in a few
  seconds, with no acknowledged write lost in any mode.
- When node-a is lost, Patroni promotes node-b within about 30 to 40 s.
- `shop` is reachable through the proxy on every node, and `shop-ro` reads
  from a replica.
- `hobby eject shop` works on any node that holds a copy.

## Terms

The running example is ADR 0024's: **auth** is the authority (a voter, no
projects), **node-a**, **node-b** and **node-c** are data nodes. auth,
node-a and node-b are the three voters; node-c is not a voter. `shop` was
created on node-a.

- **Replicated project.** A project with `ha on`. Every other project is as
  ADR 0024 leaves it.
- **Placement.** For one replicated project: the **pair** (the two nodes that
  may be primary) and the **replicas**. Chosen by the operator, recorded by
  the authority.
- **Copy.** One Postgres data directory of the project on one placement
  node, run by one Patroni.
- **Member.** Patroni's word for a copy. Member names are node ids
  (`node-<uuid>`), so they are unique and under Postgres's 63-character
  limit for `application_name` and slot names.
- **Primary, standby, replica.** The member Patroni reports as leader; the
  other pair member; a member tagged `nofailover` and `nosync`.
- **Scope.** Patroni's cluster name: the project id. Its keys live under
  `/hobby/v1/patroni/<projectId>/`.
- **Aside.** A data directory the daemon renamed out of the way instead of
  deleting it, under `<dataDir>.aside-<UTC date>`.

## Who does what

| Concern | Patroni | Hobbyist |
|---|---|---|
| Which copy is primary | Leader key on an etcd lease, `ttl` 30 s | Nothing. Never writes the leader key. |
| Stopping an old primary | Demotes when it cannot renew the key; `/primary` turns 503 when its own view of the lock expires | Routing follows `/primary`; the guard kills a primary whose Patroni has hung (H1, "The guard") |
| Synchronous replication | `synchronous_standby_names` and `/sync`, in the order that loses nothing | Chooses the mode; writes it into `/config` |
| Timelines, reclone | `/history`, `check_timeline`, base backup from the leader (`pg_rewind` is turned off) | Refuses manual failover to a copy behind the cluster timeline; sets diverged copies aside and has them recloned (H1, "Divergence and asides") |
| etcd outage | `failsafe_mode` | Nothing |
| Placement, credentials, config files, containers | Reads what it is given | Generates and owns them |
| Client routing, connection strings, `shop-ro` | REST health endpoints | The proxy |
| Eject, delete, snapshots, branches, settings, sleep | Nothing | As today, adapted (H1) |
| CLI, API, MCP | `patronictl` is not exposed | `hobby ha ...` |

## What already exists, and what each piece changes

| Today | File and symbol | Changes |
|---|---|---|
| Postgres runs the stock image, settings as `-c` arguments | `containerSpec`, `packages/pg/src/postgres.ts`; `settingsCommand`, `packages/pg/src/settings.ts` | A replicated resource runs the HA image instead, with Patroni as its entrypoint, and its settings go into Patroni's dynamic configuration (H1, "Settings"). Every other resource is unchanged. |
| The default image is `postgres:18-alpine` | `image` in the defaults of `packages/core/src/config.ts` | The HA image is built from the resource's own image, so libc, collation and the Postgres uid do not change (H1, "The image"). |
| Postgres is published on a loopback host port | `containerSpec` (`ports`), `packages/pg/src/postgres.ts`; `allocateHostPort`, `packages/core/src/ports.ts` | A replicated copy publishes Postgres and Patroni's REST API on the node's mesh address instead, each on a port from `allocateHostPort` probed on that address. |
| The proxy routes a name to loopback | `resolveProxyTarget` and `targetFor`, `packages/cli/src/daemon/proxy-resolve.ts`; `ProxyTarget`, `packages/proxy/src/proxy.ts` | For a replicated project a target is the pair member whose `/primary` check passes (H1, "Routing"). |
| The proxy is its own process and routes while the daemon is down | `packages/cli/src/proxyd/host.ts`; `docs/proxy/specs/2026-11-18-proxy-outlives-the-daemon.md` | Runs the health checks itself, so routing needs no daemon. Still never touches Docker. |
| Replication refused except over the container's socket | header of `packages/cli/src/daemon/basebackup.ts` | Patroni's `pg_hba.conf` admits `hobby_replicator` from placement nodes' mesh addresses. The local socket stays `trust`, so `basebackupPostgres` works unchanged. |
| Online snapshots | `takeOnlineSnapshot`, `packages/cli/src/daemon/snapshots.ts` | Always used for a replicated project, on the primary. |
| In-place restore | `restoreInPlace`, `packages/cli/src/daemon/snapshots.ts` | Refused while replicated. |
| Eject | `ejectRoute`, `renderCompose`, `packages/cli/src/daemon/routes.ts` | Stops Patroni first; on a non-primary copy it ejects a fork (H1, "Eject"). |
| Delete | `deleteProjectRoute`, `packages/cli/src/daemon/routes.ts` | Stops and removes every copy and aside (H1, "Delete"). |
| Wake starts a stopped database | `buildWake`, `packages/cli/src/daemon/context.ts` | A replicated resource is never asleep; wake never starts it. |
| Reconcile trusts what Docker reports | `packages/cli/src/daemon/reconcile.ts` | Starts a placement node's Patroni container if it is not running; never starts Postgres directly. |
| Pinning is `sleepAfterSeconds === null` | `Project.sleepAfterSeconds`, `packages/core/src/types.ts` | `ha on` pins. Unpinning a replicated project is refused. |
| The settings allowlist leaves out replication settings | `SETTINGS`, `packages/pg/src/settings.ts` | Unchanged for users. `synchronous_commit` of `off` or `local` is refused at project level in `sync` and `strict`. |
| Container states | `ResourceState`, `packages/core/src/types.ts` | Unchanged. The role is a new field, `PostgresConfig.ha`, beside the state. |

## Changes to ADR 0024

The previous draft needed 14 changes to ADR 0024, most of them for its own
term key, signed placement, fleet pg listener and resume logic. With Patroni,
it needs these, and 0024 is PROPOSED, so they are folded in before it is
accepted:

1. **Patroni's namespace and per-project credentials.** Keys under
   `/hobby/v1/patroni/<projectId>/`. The authority, holding `root`, creates
   per project a read role, a pair role and a role per node, and an etcd user
   per project and node with a password (H1, "etcd"). These are the only
   etcd users with passwords; 0024's node users stay certificate users.
2. **The gateway stays on, for Patroni.** Patroni speaks etcd's HTTP/JSON
   gateway, which refuses any client certificate with a common name when
   authentication is on (`server/embed/serve.go` in etcd; checked locally).
   So the authority signs one more client certificate per placement node,
   from the fleet CA, with **no common name** and `O=hobby-patroni`, used
   only for TLS. It grants nothing without a password, and a fleet listener
   refuses it, since its common name names no member. The daemon itself
   keeps the gRPC client as 0024 F3 says.
3. **Decision 10 is replaced for replicated projects:** a primary that
   cannot reach the etcd majority keeps serving only under Patroni's failsafe
   rule (it reaches every member), and demotes otherwise.
4. **The owner of a replicated project is whoever Patroni reports as
   primary,** and records on several nodes' prefixes for one project are not
   a conflict when they name a role (`role: primary | standby | replica`)
   and the node is in the placement. `names/<name>` is updated by the
   primary's daemon after each change of primary, and routing never reads
   it (H1, "Names and reconcile"). Two F4 rules need an exception for a
   replicated project, or every failover becomes a conflict: **"the owner
   it last confirmed"** (a changed owner while the previous owner is still a
   member is reported as a conflict) accepts a change of owner to another
   node of the authority's placement record for that project, and
   **`hobby fleet names repair`** (lowest create revision wins) takes a
   replicated project's owner from its Patroni leader key, not from the
   oldest record, which would point the name back at the creator or a
   replica.
5. **F3:** the authority refuses to go below three voters while a project is
   replicated, unless forced. **F6:** `hobby fleet leave` is refused while the
   node holds a copy; `hobby fleet remove` of such a node needs `--force`, and
   takes it off the mesh before deleting that node's Patroni users. **F7:**
   `hobby fleet recover` brings the restored etcd up listening on loopback
   only, pauses every replicated project's Patroni and deletes its stale
   keys, rebuilds Patroni's users, grants and placement records from the
   authority's disk (and leaves them out of "make etcd's users match the
   fleet document"), and only then listens on the mesh, advertising its
   mesh client URL, and pushes the new fleet document (H1, "Losing the
   majority"); and F7 reports to the authority when every old voter has
   stopped its etcd or been removed, since `hobby ha resume` waits for
   that. **F3/F4 records:** a `removed` tombstone in a node's
   `nodes/<id>/projects/<projectId>` record makes its daemon set the copy
   aside; deleting a copy or an aside needs a request the authority signs
   with F4's key, sent over the fleet listener (H1, "etcd").
6. **Names:** `names/<name>-ro` is reserved for a read address.
7. **The term in `nodes/<id>/projects/<projectId>` is not used** by this
   design. It can stay as 0024 wrote it ("nothing reads it yet") or be
   dropped; nothing here depends on it.
8. **F1: every certificate carries `authorityKeyIdentifier`** (and
   `subjectKeyIdentifier`), **and the CA certificate critical
   `basicConstraints` and `keyUsage` (`keyCertSign`, `cRLSign`).** Patroni
   on the Alpine image (Python 3.14) refused etcd's certificates without
   each (`Missing Authority Key Identifier`, `CA cert does not include key
   usage extension`), where the Debian image's did not (research note,
   "Local checks").

The previous list's signed placement key, term key, fleet pg listener,
manifest route, `proxy: true` flag, F5 exceptions and release semantics are
gone, because the design no longer has those parts.

## H0. Verify before building

Results go in `docs/engine/research/`, dated, with a script per check in
`scripts/ha-h0/`. H0 needs ADR 0024's F0 to have passed.

**Checked locally on 2026-12-14** (Docker Desktop 28.4, arm64, etcd 3.6.17,
Patroni 4.1.5, Postgres 18.7; `scripts/ha-h0/patroni-local.sh`; results in
the research note). The first two Debian runs and the Alpine run used
`use_pg_rewind: true` and a `bootstrap: {}` section; **the last Debian run
used this design's configuration** (rewind off, both
`remove_data_directory_*` off, no `bootstrap` section) and passed all 26
checks, so items 3, 5, 7 and 13 below hold for the design as written. On Alpine, Patroni's Python 3.14 refused
certificates that lacked `authorityKeyIdentifier` or a CA `keyUsage`
(Changes to ADR 0024, item 8):

1. Patroni's `etcd3` client works against etcd run as 0024 runs it (TLS,
   `--client-cert-auth`, authentication on) with a client certificate that
   has no common name and a password. A certificate with a common name gets
   `400` from the gateway.
2. Per-project roles hold: a node's Patroni user cannot write another node's
   member key, `/config`, another project's keys, or 0024's node prefix.
   Patroni runs with `/config` read-only when the authority wrote it first.
3. Patroni takes over a data directory the stock image created (the single
   box upgrade path), as primary, with every row, and with `config_dir`
   outside the data directory and `custom_conf` naming the data directory's
   own `postgresql.conf`, that file, `pg_hba.conf` and `postgresql.auto.conf`
   are byte-identical afterwards. Patroni adds `patroni.dynamic.json` to the
   data directory, and `standby.signal` on a standby. No `bootstrap`
   section is needed for the take-over.
4. A second node clones from it, becomes the synchronous standby
   (`synchronous_standby_names` is `"node-b"`, `/sync` names it), and the
   REST endpoints answer as documented. An unsafe call without the REST
   password gets `401`.
5. Killing the primary's container: the standby is promoted after 23 to
   41 s, with every acknowledged row. With rewind off, the old primary
   rejoined as a streaming replica in that run, since it had not written
   past the fork; one that has is item 7.
6. etcd stopped, failsafe off: the primary demotes to read-only after 14 to
   25 s, and serves again within a second of etcd returning.
7. Patroni frozen with `SIGSTOP` on the primary: the standby is promoted
   after 33 to 42 s, and the frozen side's Postgres is still a primary that
   accepts a local commit. This is what decision 6's guard is for. On
   `SIGCONT`, with rewind off, Patroni demoted it and left it in recovery,
   not streaming (Postgres: "new timeline 5 forked off current database
   system timeline 4 before current recovery point"), with its data
   directory and that commit kept; `/replica` still answered 200, since it
   reports a running replica, not a streaming one (so routing reads the
   body's `replication_state`). The daemon's procedure (clone from the
   leader into a new directory, then move the old one aside and the new one
   in) was run by the script: Patroni started on the result and streamed,
   and the old directory was kept aside. (In the runs with rewind on,
   Patroni rewound it and the commit was lost.)
8. Eject: the stock image starts a data directory Patroni ran, as a primary,
   with every row. The replication slot Patroni made for the other member is
   left behind.
9. Patroni's resident memory: 41.7 to 41.8 MB per copy on Debian, 53.6 to
   53.9 MB on Alpine.
10. Failsafe on, etcd stopped: the primary keeps serving while it reaches
    every member; with the other member stopped too, it demotes 9 s later.

**Still to run, locally:**

- An empty copy waiting, not running `initdb`, when there is no leader,
  with no `bootstrap` section (H1, "Patroni's local configuration"). The
  design never starts Patroni on an empty data directory, so this is a
  safety net only.
11. A replica with `nosync` connected while the standby is away in `strict`:
    does `synchronous_standby_names = '*'` let the replica's flush release
    commits (expected yes, from Patroni's source; ADR 0023 decision 4 says
    so).
12. `pg_promote()` run by a client on a replica: Patroni demotes it, and the
    daemon's divergence check (H1) catches it before it streams again.
13. (The diverged old primary staying in recovery with rewind off was
    checked under item 7.) Still to run: the daemon's divergence rules as
    written (switch-point comparison, conflicting history entries, no
    action while paused or leaderless, the leader re-read before the swap).
14. `hobby fleet recover` with Patroni paused: with `/leader` deleted, a
    running primary takes the key again in pause and no copy changes role
    until `ha resume`; a second running primary is reported by `/primary`
    as 503 and stopped by the guard.
15. Manual failover (`POST /failover` with a candidate) to a member behind
    the cluster timeline is not refused by Patroni (from its source,
    `manual_failover_process_no_leader` in `patroni/ha.py`), so Hobbyist's
    refusal is needed; reproduce the duplicate timeline number without it.
16. The local file outranks a hostile `/config`
    (`_build_effective_configuration` in `patroni/config.py` says so):
    write `archive_command`, a `trust` line, `callbacks.on_role_change`,
    `pre_promote`, `recovery_conf.restore_command`,
    `parameters.archive_cleanup_command`, `parameters.recovery_end_command`,
    a custom `create_replica_methods` entry and `bin_name` into `/config` as
    root, and see none take effect. Then `parameters.hba_file` as an
    absolute path, and a replica member key with `clonefrom`, and see the
    daemon stop the copies. Then write `standby_cluster` with a
    `restore_command`, and a `restore_command` into the leader's member key,
    and measure how often the daemon's stop beats Patroni's next cycle (it
    is expected to lose sometimes; Security).

**Still to run, on real boxes** (auth, node-a, node-b, node-c on at least
two providers):

17. (Local, before the rest.) The daemon's own clone (`pg_basebackup`
    from the leader in a one-off container) followed by Patroni starting on the result as a replica,
    and `ha resume` refusing a candidate behind the highest timeline.
18. A container on its own bridge network reaches etcd and peers over the
    mesh, and peers see it arrive from its node's mesh address (the
    `pg_hba` lines depend on it). Docker publishes on the mesh address after
    a reboot.
19. Commit latency `sync` adds between node-a and node-b, with pgbench.
20. Failover: node-a powered off, to the first write accepted through
    node-c's proxy. Ten runs, worst case. Switchover: the gap new
    connections see. Ten runs.
21. The proxy's `/primary` checks: CPU and memory on the 1 GB box with ten
    replicated projects.
22. A whole virtual machine paused past `ttl` and resumed (KVM, `virsh
    suspend` for 60 s): time from resume to `/primary` 503 and to demotion,
    in `async`, with a writer counting acknowledged commits. Also whether
    the guest's wall clock resumes behind real time, which would keep
    Patroni's `is_leader` true for longer; routing then still has the
    leader key as its tiebreak, and the guard its etcd read.
23. The HA image's footprint on the 1 GB box: Patroni plus Postgres, idle and
    under pgbench.

**The fault harness** (local, Docker networks with `iptables` and `tc`):
partitions of each node from each other and from the voters, a container
killed, Patroni frozen, the daemon killed, the proxy process killed, a
standby change and a replica turned standby in `strict`. A writer tags every
acknowledged commit with the node it was routed to. Checked after every run:

- in `sync` and `strict`, every acknowledged commit is on the final primary;
- no two nodes acknowledge writes for the project in overlapping intervals,
  except in `async` after a frozen Patroni or a paused machine, where the
  overlap is measured against the bound ADR 0023 decision 4 states.

**Exit:** every item still to run holds, the fault harness passes in at least 200
injected faults, failover is under 60 s in every run and the switchover gap
under 5 s. If a safety check fails, it goes to Patroni's issue tracker with a
reproduction, and the project waits for or contributes the fix; it does not
reopen building our own.

## H1. The pair, switchover and failover

Needs ADR 0024 F1 to F4 built. Parts done by a signed-in person on another
node need ADR 0026 Phase E and 0024 F5. Before Phase E, placement changes
are made by the box owner on the authority, and acts on a node by the box
owner on that node, as 0024 F5 "Before Phase E" already does.

Failover is automatic from the first release: it is Patroni's, not new code.
`hobby ha auto shop off` sets the standby's `nofailover` tag, and the
choice is stored in the placement record. Patroni then also refuses a
switchover or failover to it, so `ha switchover` and `ha failover` clear
the tag for the length of the command and set it again afterwards; if the
command is interrupted, the daemon's reconcile sets the tag again from the
placement record, so automatic failover does not come back on silently.

### The image

For each image a replicated resource uses, the daemon on each placement node
builds `hobby-pg-ha:<image tag>-patroni4.1.5` from a Dockerfile compiled into
the binary:

- **Alpine images** (the default, `postgres:18-alpine`): `FROM` the
  resource's image, `apk add python3 procps`, then Patroni 4.1.5, its `etcd3`
  extra and `psycopg[binary]` into `/opt/patroni` with pinned versions and
  `--require-hashes`. PGDG has no Alpine packages; every dependency installs
  from a wheel or a pure-Python source package with no compiler (checked
  locally, Python 3.14).
- **Debian images:** `FROM` the resource's image, `apt-get install
  patroni=4.1.5-3.pgdg13+1 python3-etcd`, from the PGDG repository the image
  already uses for Postgres. Without `python3-etcd` apt satisfies Patroni's
  store dependency with `python3-consul` and the `etcd3` module fails to
  import (checked locally).

Both add an empty `/var/lib/hobby-pgconf` owned by the image's Postgres uid.
Postgres's binaries are the image's own. Building from the resource's own
image matters: an Alpine copy and a Debian copy sort text differently (musl
and glibc), so a standby on the other libc would have indexes that do not
match its data. `ha on` refuses a placement whose nodes would build from
different image digests. **The digest is recorded in the placement**, and
every later copy (`ha standby`, `ha read add`, a rebuild) builds from that
digest, never from the floating tag, so a newer `postgres:18-alpine` cannot
bring different collation rules into a running cluster. Moving a
replicated project to a newer image or Patroni release is a rolling
rebuild that is not designed yet (open question 15).

The build needs the package mirrors once per node and image. Publishing a
prebuilt image instead is open question 3.

### The container

On every placement node a copy is one container,
`hobby-<project>-<resource>-ha` (a name of its own, so the stock container
`ha on` keeps for rollback and the HA container never clash), run by the
daemon with:

- the HA image, `--init` (so Patroni is not PID 1, and Docker's init reaps
  its children; a Patroni that exits ends the container, and Postgres with
  it), `--user <the image's Postgres uid>`, entrypoint Patroni with
  `/etc/hobby/patroni/patroni.yml`;
- binds: the resource's `dataDir` at `/var/lib/postgresql` (as `containerSpec`
  binds it today), `$HOBBY_HOME/ha/<resourceId>/pgconf/` read-write at
  `/var/lib/hobby-pgconf` (Patroni's `config_dir`), and
  `$HOBBY_HOME/ha/<resourceId>/patroni/` **read-only** at
  `/etc/hobby/patroni/`;
- network `hobby-ha-<resourceId>`, a bridge of its own, not the project's
  network, so no app container reaches it by name;
- published ports on the node's mesh address only: `<mesh>:<pgPort>` to
  5432 and `<mesh>:<apiPort>` to 8008, both from `allocateHostPort` probed on
  the mesh address. Nothing is published on loopback;
- restart policy `no`: the daemon restarts it (reconcile), so a copy it set
  aside is not restarted by Docker behind its back;
- environment `MALLOC_ARENA_MAX=1` and `PG_MALLOC_ARENA_MAX=` (empty), as
  Patroni's documentation advises for Python 3.11 and later on boxes with
  strict overcommit.

**Folders and owners.** `$HOBBY_HOME/ha/<resourceId>/` is the daemon user's,
mode 0700. Inside it, `patroni/` is the daemon user's, mode 0711, and its
files are owned by the image's Postgres uid, mode 0600, so Patroni can read
them and nothing in the container can change them (the bind is
read-only). `pgconf/` is owned by the Postgres uid, mode 0700. A daemon
that does not run as root (`scripts/hobby.service` allows that) cannot
chown, so it writes a new file by streaming it into a one-off container
that mounts `patroni/` and runs as root: the container creates it with
`O_CREAT | O_EXCL | O_NOFOLLOW`, sets its owner and mode, and renames it
over the old one. Docker access is already root on the host, so this
grants nothing new, and it is safe because no copy's container can write
that folder, and **never opens
a path inside `pgconf/` or the data directory from the host**: every client
is the superuser and can make links in both. That rule is the previous
draft's blocker B2, and it still applies to everything the daemon does to a
data directory (H1, "Divergence and asides", "Eject").

### Patroni's local configuration

Generated per copy by the daemon, from the placement, into
`patroni/patroni.yml`. Patroni copies every key under `postgresql` in
`/config` except seven (`connect_address`, `proxy_address`, `listen`,
`config_dir`, `data_dir`, `pgpass`, `authentication`;
`_safe_copy_dynamic_configuration` in `patroni/config.py`), including keys
that name commands it runs. A key under `postgresql` in the local file
replaces the store's key whole, except `use_slots`, and local `parameters`
are merged over the store's (`_build_effective_configuration`, same file).
So the local file sets **every** `postgresql` key Patroni reads, and the
only things `/config` still decides under `postgresql` are `use_slots` and
the parameters not pinned here:

```yaml
scope: <projectId>
namespace: /hobby/v1/patroni/
name: <nodeId>
restapi:
  listen: 0.0.0.0:8008
  connect_address: <mesh address>:<apiPort>
  authentication: {username: hobby, password: <REST password>}
  allowlist: [<the other pair node's mesh address>, <this node's bridge gateway>]   # a pair copy
  # a replica's: [<both pair nodes' mesh addresses>, <its bridge gateway>], for POST /failsafe
etcd3:
  hosts: <voters' mesh addresses>:2379      # from the fleet document
  protocol: https
  cacert: /etc/hobby/patroni/ca.pem
  cert: /etc/hobby/patroni/etcd-client.pem  # no common name
  key: /etc/hobby/patroni/etcd-client.key
  username: pg-<projectId>-<nodeId>
  password: <etcd password>
# no bootstrap section: Patroni never runs initdb (below)
postgresql:
  listen: 0.0.0.0:5432
  connect_address: <mesh address>:<pgPort>
  data_dir: <the image's PGDATA>             # /var/lib/postgresql/18/docker on 18, /var/lib/postgresql/data on 17
  config_dir: /var/lib/hobby-pgconf
  custom_conf: /var/lib/postgresql/<major>/docker/postgresql.conf
  bin_dir: <the image's>
  bin_name: {}
  pgpass: /tmp/pgpass
  pg_ctl_timeout: 60
  use_unix_socket: true
  use_pg_rewind: false                        # every mode (below)
  remove_data_directory_on_rewind_failure: false
  remove_data_directory_on_diverged_timelines: false
  callbacks: {}
  pre_promote: ''
  before_stop: ''
  recovery_conf: {}
  create_replica_methods: [basebackup]
  basebackup: [{checkpoint: fast}]
  pg_ident: []
  authentication:
    superuser: {username: postgres}           # over the socket, by trust
    replication: {username: hobby_replicator, password: <replication password>}
  pg_hba:
    - local all all trust
    - local replication all trust
    - host replication hobby_replicator <each placement node's mesh address>/32 scram-sha-256
    - host all hobby_replicator all reject
    - host replication all all reject
    - host all all all scram-sha-256
  parameters:
    allow_alter_system: 'off'
    archive_mode: 'off'
    archive_command: ''
    archive_library: ''
    restore_command: ''
    archive_cleanup_command: ''
    recovery_end_command: ''
    ssl_passphrase_command: ''
    local_preload_libraries: ''
    session_preload_libraries: ''
    dynamic_library_path: '$libdir'
watchdog: {mode: 'off'}
tags: {nofailover: <true on replicas>, nosync: <true on replicas>}
```

Notes:

- **The superuser connects over the socket by `trust`**, so Patroni holds no
  copy of the user's password, and a routine `ALTER ROLE postgres PASSWORD`
  does not lock Patroni out (the previous draft's S5). The local socket is
  reachable only from inside the container, where every process is already
  the Postgres uid. `takeOnlineSnapshot`'s `basebackupPostgres` relies on
  the same `local replication all trust` line it relies on today.
- **`hobby_replicator`** does replication over TCP, with a random password
  per project. It needs no other grant, since nothing is rewound.
- **`pg_hba`** admits replication only from placement nodes' mesh
  addresses. Every client still proves a role's password, as today. What
  reaches port `<pgPort>` at all is the mesh, so only fleet members, whose
  proxies forward clients.
- **`use_pg_rewind` is off in every mode.** A copy that diverged is set
  aside and recloned, never rewound (H1, "Divergence and asides"). Rewinding
  is only safe when the discarded tail holds no acknowledged commit, and
  whether it does depends on how the copy's successor became primary (a
  forced failover, a `resume` with `--accept-data-loss`, a replica that
  released commits under `strict`'s `'*'`, a mode change mid-flight), which
  Patroni does not know and the daemon cannot tell Patroni in time: Patroni
  applies a changed `postgresql` section of `/config`, where
  `use_pg_rewind` lives, only after the cycle in which it may already have
  rewound (`Patroni._run_cycle` in `patroni/__main__.py`; global settings
  such as `pause` apply at the start of a cycle, `global_config.update` in
  `Ha._run_cycle`, `patroni/ha.py`). The cost is a
  full base backup of the old primary after a failover; a switchover needs
  none, since the old primary stops cleanly and follows without diverging.
- **Every command Patroni would run is pinned empty**: `callbacks`,
  `pre_promote`, `before_stop`, `recovery_conf` (which carries
  `restore_command`, `archive_cleanup_command` and `recovery_end_command`),
  `create_replica_methods` with only the built-in `basebackup`, and
  `bin_dir` and `bin_name`, which name the binaries it runs. The recovery
  commands are also pinned as `parameters` (`restore_command`,
  `archive_cleanup_command`, `recovery_end_command`), because Patroni
  rebuilds `recovery_conf` from whatever recovery settings appear among the
  server parameters (`ConfigHandler._adjust_recovery_parameters`,
  `patroni/postgresql/config.py`), which would replace the local
  `recovery_conf: {}`. **The local file does not close every route**, and
  this design does not claim it does: `standby_cluster` is a top-level key
  Patroni takes only from `/config`, and its `restore_command` and
  `archive_cleanup_command` run on the leader; `build_recovery_params`
  (same file) takes the same two commands from the member key of the copy
  being followed; and parameters the local file does not pin (`hba_file`
  given as an absolute path, which turns the pinned `pg_hba` list off,
  among others) still come from `/config`. Writing `/config` needs an etcd
  voter; the member key route needs the leader's own key. The daemon's
  check is in H1, "etcd", and what is left is in Security.
- **`allow_alter_system = off`** (PostgreSQL 17 and later, known to Patroni
  4.1.5) stops `ALTER SYSTEM` overriding Patroni's settings from
  `postgresql.auto.conf`, which Postgres reads after Patroni's file. `ha on`
  refuses a copy whose `postgresql.auto.conf` already sets anything Patroni
  manages (read through `pg_file_settings`, never a host read), and an image
  older than 17.
- **No `bootstrap` section.** Patroni runs `initdb` only when the data
  directory is empty, `/initialize` is absent and the configuration has a
  `bootstrap` section (`bootstrap` in `patroni/ha.py`). Every Hobbyist
  cluster starts from an existing copy, so leaving the section out means a
  copy with an empty data directory can only ever clone from a leader, and
  waits when there is none. The local check ran with `bootstrap: {}`; H0
  repeats the take-over without it.
- **Changes** to this file are made by the daemon when the placement or the
  voters change, followed by `POST /reload` on the member.

### The dynamic configuration and the modes

`/config` is written only by the authority, by etcd `root`, at `ha on` and on
every mode or settings change, before any copy's Patroni starts. Patroni
writes `/config` only when it is absent (`patroni/ha.py`, both calls to
`set_config_value`), so it never needs write access to it (checked locally).

| Key | `sync` | `strict` | `async` | Why |
|---|---|---|---|---|
| `ttl` / `loop_wait` / `retry_timeout` | 30 / 10 / 10 | same | same | Patroni's defaults, inside its rule `loop_wait + 2 * retry_timeout <= ttl`. Long enough to ride out an etcd election at 0024's raised timeouts. |
| `synchronous_mode` | `on` | `on` | `off` | |
| `synchronous_mode_strict` | `off` | `on` | `off` | |
| `synchronous_node_count` | 1 | 1 | n/a | One standby. |
| `maximum_lag_on_failover` | 1048576 | 1048576 | 1048576 | Patroni's default. Binds `async`; harmless in the others. |
| `check_timeline` | `true` | `true` | `true` | A copy behind the cluster's timeline never wins a leader race. |
| `failsafe_mode` | `true` | `true` | `true` | Decision 8. |
| `primary_start_timeout` | 30 | 30 | 30 | A primary whose Postgres crashed gets 30 s to come back before failover. Patroni's default 300 s is five minutes of downtime. |
| `postgresql.use_pg_rewind` | not written | | | Pinned `false` in the local file in every mode (above). |
| `postgresql.use_slots` | `true` | `true` | `true` | A slot per member, which Patroni manages. |
| `postgresql.parameters` | the user's declared settings (`SETTINGS`), plus `wal_log_hints: on`, `max_wal_senders: 10`, `max_replication_slots: 10`, `wal_keep_size: 1GB`, `max_slot_wal_keep_size: <10% of the data volume, at least 2GB>`, `hot_standby: on`, `wal_sender_timeout: 15s` | same | same | `max_slot_wal_keep_size` is the GitLab lesson: a lost standby must not fill the primary's disk. `wal_sender_timeout` (default 60 s) bounds how long a partitioned standby still counts as connected, during which `sync` commits wait. |

**What each mode guarantees** is ADR 0023 decision 4, in full. In short:
`sync` loses no acknowledged commit on an automatic failover except a
session that lowered `synchronous_commit` or a commit whose wait was
cancelled; `strict` adds that writes wait instead of going on unprotected,
with the replica caveat; `async` can lose up to 1 MiB plus the last `ttl` of
writes, and what an old primary acknowledged before it demoted.

**A cancelled wait.** Postgres reports a commit as done, with a warning,
when its wait for the standby is cancelled (by `statement_timeout`, say).
Patroni's documentation names this case. The previous draft had the proxy
turn that warning into a dropped connection. That is proxy work Patroni does
not do, and it is kept: the proxy sets `client_min_messages` to `notice` at
connection start, refuses a statement that raises it, and closes the
client's connection instead of relaying a `CommandComplete` that follows a
`NoticeResponse` from `SyncRepWaitForLSN`. A session that raises
`client_min_messages` through dynamic SQL is still an exception, as is a
role or database that lowers `synchronous_commit`; the daemon reports the
latter every 30 s from `pg_db_role_setting`. The same check reads the
effective values of the settings Patroni manages (`pg_settings`, `setting`
and `sourcefile`) and reports any that come from somewhere other than
Patroni's file: a superuser can write `postgresql.auto.conf` directly
through `COPY ... TO PROGRAM`, which `allow_alter_system = off` does not
stop, and so override `synchronous_standby_names` or `synchronous_commit`.
It is reported, not undone: it is that person's own project.

### etcd

For project `p` (its id) the authority, as `root`, creates at `ha on`:

| Role | Permission |
|---|---|
| `pg-p-read` | read, prefix `/hobby/v1/patroni/p/` |
| `pg-p-pair` | read-write on `leader`, `sync`, `failover`, `history`, `initialize`, `status`, `failsafe`, and prefix `optime/`, each under that prefix |
| `pg-p-<nodeId>` | read-write on `members/<nodeId>` only |

and a user `pg-p-<nodeId>` per placement node, with a random password,
granted `pg-p-read`, its own node role, and, for the two pair nodes only,
`pg-p-pair`. A replica cannot write any key a leader writes, so it cannot
take the lock even if compromised. The password reaches the node's daemon
over 0024's fleet listener, with the replication and REST passwords and the
Patroni client certificate (0024 change 2), and is stored in the node's
store and in `patroni/patroni.yml`.

On a placement change the authority adds or removes the node's user and
grants. On `ha off` and delete it deletes the users, roles and the prefix.
On `hobby fleet remove` of a node it deletes that node's Patroni users first,
which cuts its Patroni off at once.

The daemon on every node watches `/hobby/v1/patroni/` (read, through its
node user, which 0024 F3 already lets read everything) for routing hints
and status.

**What the authority wrote, and how a daemon knows it.** etcd cannot be
the reference, since a voter could forge both the value and any copy of it
there. So before every write of a project's `/config` (`ha on`, `ha mode`,
a settings change, the `pause` writes of `ha off`, `eject --release`,
`delete`, `fleet recover` and `ha resume`), the authority sends every
placement node's daemon, over 0024's fleet listener, the SHA-256 of the
exact value it is about to write, signed with 0024 F4's key and carrying
a sequence number, and writes only after every reachable node has
acknowledged. Each daemon accepts only the digest with the highest
sequence number it holds, and the one before it while that write is in
flight (until the authority confirms the write), so an older legitimate
value replayed into `/config` is treated as foreign. A daemon that was unreachable
during a write, and every daemon after its own restart, asks the authority
for the current signed digest before it acts on a mismatch; when the
authority is unreachable it compares with the digests it stored. A
legitimate write is therefore known to every reachable daemon before it
can be seen, and a daemon that missed one asks before holding anything.
The one case left is a node that missed a write while the authority is now
down: it holds its copy until the authority returns, a denial on the safe
side, reported as such.

**Holds, not rebuilds.** Since the local pins cannot close every route
(above), each daemon checks, on every change it sees:

- **`/config` whose digest it does not hold** (and the authority, when
  reachable, does not confirm): the daemon **holds** its copy: `pg_ctl stop
  -m fast` inside it, then `docker stop`, and marks it `held` so reconcile
  does not start it. This includes the leader's copy, since
  `standby_cluster` runs its command on the leader. The data directory is
  untouched. The project is down, which is the denial Security admits.
- **The leader's member key holds `restore_command` or
  `archive_cleanup_command`:** every copy that follows it is held; the
  leader's own copy is not, since those keys run only where they are
  followed.
- **A replica's member key carries `clonefrom`, lacks `nofailover` or
  `nosync`, or sets `sync_priority`:** that replica is **fenced**: the
  authority deletes its Patroni etcd user for the project (its node's daemon
  asks it to, and so may any other placement node's daemon), so its key
  expires and it can write nothing more; its own daemon holds it. No other
  copy is touched. (Patroni's own clone path, which `clonefrom` targets, is
  never used: H1, "Divergence and asides".)

Every hold is listed in `hobby ha status` with the trigger. **The exit is
`hobby ha resume shop`** on the authority. Which path it takes is decided
from the authority's own disk, never from `/config` in etcd, which may be
the forged value: a scope the authority did not pause takes this path. For
holds (no majority was lost), it rewrites `/config` from its own disk, unpaused, pushing the
digest first; deletes the offending member keys and `/failover` (as
`root`); recreates a fenced replica's user only if the operator says so;
then has each daemon lift its hold and start its copy as it was, with no
aside and no clone: the copy that last held the leader key first, the
others once it serves as primary, so a lagging standby cannot win the
race. Every copy was stopped cleanly, so Patroni elects a
leader by its usual rules (`/sync`, `check_timeline`), and the guard and
the watcher run as usual. `hobby ha rebuild` refuses a held copy (`node-a
is held: <trigger>; run "hobby ha resume shop"`). Pause is not used here:
in pause, "when Postgres is stopped, Patroni does not try to start it"
(Patroni's pause documentation, `docs/pause.rst`).
This is a race with Patroni's next cycle (up to `loop_wait`, 10 s), so it
narrows the window and does not close it (Security).

**Taking a copy away never destroys data on an etcd record alone.** When
the authority takes a copy away (`delete`, `ha off`, `ha standby`
replacing a standby, `ha read rm`), it first re-reads the leader key and
refuses if the node it is removing holds it (`node-b is shop's primary;
switch over first`), then rewrites the node's
`nodes/<id>/projects/<projectId>` record as a tombstone, `{role:
"removed", reason, at}`. On a tombstone the node's daemon stops its copy
and **sets it aside** (H1, "Divergence and asides"), never deletes it, and
then deletes the record (its own prefix, which 0024 F3 lets it write). If
the copy is a primary or its Patroni holds the leader key when the
tombstone arrives (a failover between the authority's check and the
write), the daemon ignores the tombstone and reports it. Deleting data,
the copy on `hobby delete` and asides at all, happens only on a request
the authority signs with 0024 F4's key and sends over the fleet listener,
never because of anything in etcd, so a compromised voter can stop copies
but cannot delete them. A copy whose record is simply missing (after an
export that predates the placement) is stopped and kept, listed as
`orphaned` in `hobby fleet status` and `hobby ha status`.

### Routing

The proxy process on every node, for each replicated project in the routing
table the daemon writes into its `state.db` (new table `ha_routes`: the
project's names, its pair and replicas with their mesh addresses and ports,
and the allowlist):

- checks `GET /primary` on each pair member's REST API every second, with a
  1 s timeout, and `GET /replica` on each replica;
- counts a check as passed only when the status is 200 **and** the JSON
  body Patroni sends with it says `"role": "primary"` and `"state":
  "running"`; for `/replica`, which answers 200 for any running replica,
  streaming or not (a diverged copy is running too: H0 item 13), the body
  must also say `"replication_state": "streaming"`. `/primary` alone
  answers 200 whenever Patroni believes it holds the lock (`ha.is_leader()`
  in `RestApiHandler.do_GET`, `patroni/api.py`), which includes the moments while Postgres is still
  promoting, or is down within `primary_start_timeout`;
- routes `shop` to the pair member whose last check passed within the
  last 2 s. If both do (a transition), it uses the one the leader key names,
  from the table; if neither, it holds the client as a wake does, rechecking,
  for up to `wakeTimeoutMs`, then refuses with `ErrorResponse` code `57P03`
  and `shop has no primary right now (failover in progress); retry`;
- closes every session it relays to a member after two consecutive failed
  checks of that member;
- holds every client of a scope the table marks `held`, which the daemon
  sets whenever the authority pauses the scope (`ha off`, `eject
  --release`, `delete`, `fleet recover` until `ha resume`): in pause with
  no view of the store `/primary` answers 200 for any Postgres running as
  primary, lock or not (`RestApiHandler.do_GET`, `patroni/api.py`), so the
  check cannot be trusted then;
- routes `shop-ro` to a replica whose `/replica` check passes on this node if
  there is one, else on another node, else refuses with `no read replica of
  shop is serving`. A read address never falls back to the primary (open
  question 6).

Why `/primary` and not the leader key alone: Patroni answers 200 on
`/primary` only while its own record of holding the lock has not expired
(`is_leader` in `patroni/ha.py` compares the time of its last successful
update plus `ttl` with the clock), and the body check above adds that
Postgres is running as primary. So the answer turns to 503 on its own when
the lock lapses, even if the loop that
would demote Postgres has hung, and a frozen Patroni does not answer at all.
The leader key can name a member whose Postgres has not finished promoting,
or has hung. The previous draft's grant and fleet pg listener existed to get
exactly this property and are gone. Because the check runs in the proxy
process, routing is right while the daemon is down.

The connection goes from the entry proxy straight to `<mesh>:<pgPort>` of
the chosen member, through the mesh (WireGuard). The IP allowlist
(`allowedOrRefuse` in `packages/proxy/src/proxy.ts`, over `clientAllowed` in
`packages/proxy/src/access.ts`) applies at the entry proxy from the table,
on every path (TCP, TLS, `/sql`, WebSocket). The allowlist of a replicated
project is part of its placement record at the authority, so every node's
table carries the same list (the previous draft's S6). A missing allowlist
in the table means refuse, not allow, for a replicated project.

**Client connections are capped** per replicated project at the entry proxy
of each node, so that together they stay below `max_connections` minus the
slots Patroni and replication need (the previous draft's S5: every client is
the superuser, so `superuser_reserved_connections` protects nothing). The
cap per node is `(max_connections - 10) / <fleet nodes>`, counting every
node, since a proxy that listens only on loopback still serves that box's
own clients.

`hobby connect shop` on a fleet node prints the string for the node it ran
on and a libpq multi-host form listing every node whose proxy listens beyond
loopback (ADR 0017, with TLS by ADR 0019), since each forwards to the
primary. The password rules of 0024 F5 "Reading a connection string" are
unchanged.

### The guard

Patroni's watchdog is off: it resets the whole box through one
`/dev/watchdog`, and a box holds many projects. Without it, a Patroni that
hangs leaves Postgres running as a primary after the other member is
promoted (H0 item 7). Routing has already stopped sending it clients by
then. The daemon on each pair node adds a second line, every 2 s per
replicated project:

- if the local copy's Postgres is a primary (`pg_is_in_recovery()` false,
  asked over the socket with `docker exec`, not through Patroni), **and** the
  leader key in etcd, read linearizably (etcd's default for a range read,
  so a lagging voter cannot answer from stale state), names another member,
  for three checks in a row (so within about 6 s), it
  kills the container (`docker kill`) and marks the copy as having been
  primary outside the lock. A marked copy is set aside and recloned, not
  restarted as it was (H1, "Divergence and asides"), since its last
  commits were made after another copy had been promoted.

The guard acts only on what Patroni already decided (the leader key), so it
cannot cause a failover. It covers clients that bypass the proxy: the
daemon's own routes (`queryRoute`, `packages/cli/src/daemon/routes.ts`) and a
box owner on the mesh. The daemon's own direct routes also check the local
`/primary` before writing (the previous draft's S12). A daemon that is down
guards nothing, which leaves the risk Patroni's documentation describes for
running without a watchdog.

### `ha on`

```
hobby ha on shop --standby node-b [--read node-c ...] [--mode sync|strict|async] [--allow-pause]
```

A placement change, so its audience is the authority: before Phase E it is
run on the authority by its box owner; after, any node forwards it with an
assertion whose audience is the authority (0024 F5). Refused, each with the
fix:

- fewer than three voters (`a replicated project needs three voters; the
  fleet has 1`);
- the project has more than one postgres resource, a queue or a Durable
  Object, or is a branch;
- a pair or replica node runs macOS; the image is older than PostgreSQL 17;
  the nodes would build the HA image from different digests;
- the standby or a replica was joined with `--no-vote` (0024 reserves it for
  boxes that sleep), is the owner, is not a member, or the standby is also a
  replica;
- `shop` is not `ready` on its owner, is in conflict, or is released;
- `shop-ro` is taken, when `--read` is given;
- the owner reports a reason: the project is pinned and `--allow-pause` was
  not given (`ha on` restarts the primary once), the project-level
  `synchronous_commit` is `off` or `local` with a synchronous mode, or
  `postgresql.auto.conf` sets a setting Patroni manages.

Then:

1. The authority creates the etcd users and roles, writes `/config` for the
   mode (in `strict`, it first writes `sync` and switches to `strict` only
   once `/sync` names the standby in step 4, since strict with no streaming
   standby would block every write for the whole clone), records the placement (on its own disk, in its exports, and as
   `nodes/<id>/projects/<projectId>` records with their roles), reserves
   `names/shop-ro`, and sends each placement node its credentials and
   Patroni client certificate over the fleet listener.
2. **node-a**, the owner: pins the project (waking it if asleep), creates
   `hobby_replicator` with its grants, builds the HA image if missing,
   writes `patroni/patroni.yml`, stops the plain container held like a
   settings restart (`applyPostgresSettings`'s pattern,
   `packages/cli/src/daemon/pg-settings.ts`), and starts the HA container on
   the same `dataDir`. Patroni finds an existing data directory and no
   `/initialize` key, takes the initialize and leader keys, and runs it as
   primary: in the local check it started it in recovery and promoted it,
   so the copy moves to the next timeline (H0 item 3). The user's settings
   move from `-c` arguments to `/config` (step 1), so nothing changes for
   the database. The old stock container is kept stopped until step 4, so
   `ha on` can roll back to it.
3. **node-b and node-c** get the project and resource rows, which node-a
   sent to the authority in step 2 and the authority relays without storing
   them. The standby's rows carry the resource password, since it may
   become primary and print connection strings; a replica's do not. They
   create their rows with role `standby` or `replica`, build the image, and
   clone their `dataDir` from the leader as in "Divergence and asides" (step
   3), then start their HA container; Patroni follows and streams.
4. The CLI waits for every member to report `streaming` (and, in `sync` and
   `strict`, for `/sync` to name node-b), removes node-a's old stock
   container, writes the `strict` `/config` if that was the mode asked
   for, then prints the measured round trip node-a to node-b, the
   commit latency it adds, and the data loss the mode allows, in the words
   of ADR 0023 decision 4.

If step 2 fails, node-a stops the HA container, removes `standby.signal`
and `patroni.dynamic.json` inside a one-off container as the Postgres uid
(Patroni starts a taken-over directory in recovery, so a failure before it
promotes would otherwise leave a standby with no upstream), and starts the
old container again: the data directory is unchanged apart from Patroni's
files and possibly the new timeline, and the stock image runs it (H0 item
8). If step 3 fails on a node,
`hobby ha status` says `shop is not protected: <reason>`, and `hobby ha
rebuild shop --on node-b` retries. A rollback also has the authority delete
`/initialize`, `/leader` and `/history` for the scope, so a later `ha on`
starts clean. `ha rebuild --on` the current primary is refused (`node-a is
shop's primary; switch over first`).

### Switchover

`hobby ha switchover shop [--to node-b]` calls `POST /switchover` on the
leader's REST API with the REST password and the candidate. Patroni stops the
old primary cleanly, so the standby has every record, promotes it, and the
old primary follows it without a rewind. Refused in `sync` and `strict` when
the standby is not in `/sync` (Patroni refuses it too), and in `async`
unless the candidate is streaming with zero replay lag: Patroni would
accept a candidate within `maximum_lag_on_failover`, and a candidate that
is not connected when the old primary stops does not get its last records.
In-flight sessions
end; new connections are held by the proxy until `/primary` answers on the
new member. A clean stop sends every record to every connected standby
first. In `async` a candidate that disconnects during the shutdown is
still accepted within `maximum_lag_on_failover`, so afterwards the daemon
compares the new primary's switch point (from `/history`) with the old
primary's shutdown checkpoint; if the old primary is ahead, it has
diverged, is set aside with those records as usual, and the CLI says how
many bytes were moved aside. In `sync` and `strict` the candidate is in
`/sync`, so it has every acknowledged commit.

### Failover

**Automatic,** by Patroni, when the leader key expires: the standby, if it
is allowed (in `/sync` for `sync` and `strict`; within
`maximum_lag_on_failover` for `async`; not behind the cluster timeline),
takes the key and promotes. Replicas never do (`nofailover`).

**`hobby ha failover shop --to node-b [--accept-data-loss]`** for the case
Patroni will not act on alone, through `POST /failover` with the candidate
(skipped, with `node-b is already shop's primary`, when node-b already holds
the leader key, since Patroni rejects a candidate that is the leader).
Hobbyist refuses it, before Patroni sees it:

- if node-b's timeline (from its `GET /patroni`) is below the cluster's
  (from `/history`): Patroni's manual failover to a named candidate skips
  `check_timeline` (`manual_failover_process_no_leader`, `patroni/ha.py`),
  and Postgres would pick its new timeline number from the history files it
  holds, which can equal one another copy already used (the previous draft's
  blocker B1, H0 item 15). Not waivable. The way out when that copy is all
  that is left is `hobby ha off shop --keep node-b --accept-data-loss`
  (below), which leaves the cluster and rebuilds HA from it;
- in `sync` and `strict` without `--accept-data-loss` when node-b is not in
  `/sync`. Patroni itself checks `/sync` only for a switchover, not for a
  failover to a named candidate (`RestApiHandler.is_failover_possible` in
  `patroni/api.py`), so this check is Hobbyist's;
- in `async` without `--accept-data-loss` when node-b is not streaming
  with zero replay lag.

`--accept-data-loss` requires the project name typed. A failover needs the
etcd majority (Patroni writes `/failover` and the leader key) but not the
authority. Whatever the old primary held beyond the fork is kept aside, not
rewound (below).

### Divergence and asides

Patroni's own removal of data directories and its rewind are off (local
configuration above). A copy can end up unable to follow:

- **a diverged old primary,** in any mode: its Postgres refuses the new
  timeline because it forked before its own position, and it stays a
  replica that streams nothing (H0 item 13);
- **a copy that left recovery on its own**, a replica or standby promoted by
  a client's `pg_promote()` (every client is the superuser). Patroni demotes
  it; its own timeline may then carry a number a later real promotion also
  uses, which no timeline check can tell apart (H0 item 12).

**When the watcher runs.** Only while the scope is not paused, a leader key
exists, the member it names reports `role: primary` and `state: running`,
and `/history` matches that leader: its `GET /patroni` timeline is the
last `/history` entry plus one, or the leader is on timeline 1 and
`/history` is absent, which is then read as an empty history (Patroni
never writes `/history` on timeline 1: `update_cluster_history` in
`patroni/ha.py` only clears it there). In pause, with no leader, or while
`/history` is missing or older than a leader beyond timeline 1 (as after
`fleet recover`, which deletes it), the watcher does nothing and `hobby ha
status` says it is suspended.

**What counts as diverged.** The daemon reads each local copy's
`GET /patroni` every 5 s and its timeline history (its `.history` files,
read inside the container) every minute. A copy is diverged when any of:

- its own history and `/history` both have an entry for the same timeline
  with a different switch position or parent. Missing entries are not a
  conflict (a copy behind has fewer). This is how a duplicated timeline
  number shows, even when the numbers are equal;
- it is on a timeline `T` below the leader's, and its position on `T` is
  past the position where `/history` says `T` ended: it wrote beyond the
  fork, so Postgres will never follow (H0 item 13). A copy on an older
  timeline that has not passed the switch point is not diverged: Postgres
  follows it to the new timeline by itself (`recovery_target_timeline`
  `latest`);
- it reported role `primary` while the leader key, read linearizably at
  three checks 2 s apart, named another member (its store keeps that mark
  across restarts, and the guard sets it too).

Separately, a copy that is **not diverged but has not streamed for 5
minutes** while the leader runs (its WAL was removed past
`max_slot_wal_keep_size`, say) is recloned the same way: it holds nothing
the leader lacks, and the old directory still goes aside, which costs only
a rename.

**What the daemon does, in this order:**

1. **clones first.** It creates `<dataDir>.new-<UTC time>-<n>` beside the
   data directory, and in a one-off container of the HA image, as the
   Postgres uid with that folder mounted where the data directory would be,
   creates the data directory inside it and runs `pg_basebackup` as
   `hobby_replicator` from the mesh address of the member the leader key
   names, then writes `standby.signal`. If the clone fails, the new folder
   is removed and nothing else changes; the copy stays as it was and is
   retried.
2. **stops the copy**: `pg_ctl stop -m fast` inside it, then `docker
   stop`;
3. **re-reads the leader key, linearizably.** If this copy's member now
   holds it, if there is no leader, or if the leader changed since step 1,
   it starts the copy again unchanged, deletes the new folder and stops
   here;
4. renames the resource's `dataDir` to
   `<dataDir>.aside-<UTC time to the second>-<n>`, then the new folder to
   `dataDir`. Both are renames of entries in a daemon-owned folder, which
   follow no link inside a data directory and cost the same on ext4 as on
   XFS. The aside is reported to the authority, which keeps the list of
   every node holding an aside of the project;
5. starts the container. Patroni finds a data directory and follows.

**The daemon never starts Patroni on an empty or partial data directory**,
so Patroni's own clone path never runs: it picks any running member with a
`clonefrom` tag over the leader (`Cluster.get_clone_member`,
`patroni/dcs/__init__.py`, used by `Ha.bootstrap` in `patroni/ha.py`), and a
member key is all a compromised replica needs to offer itself. The same
clone-then-start is how a copy is first made at `ha on`, `ha standby` and
`ha read add`. With `use_pg_rewind` and both `remove_data_directory_*`
settings off, Patroni itself never reclones or removes a diverged copy
(`can_rewind_or_reinitialize_allowed` in `patroni/postgresql/rewind.py`); it
leaves it running in recovery, not streaming, which is what the daemon
looks for. `POST /reinitialize` would use Patroni's clone path; Security
says who can call it.

Asides are listed in `hobby ha status` with their size, why each was made,
and the position it diverged at, which is where its own acknowledged-but-lost
commits start. Only `hobby delete` removes them (open question 4). An aside
is a plain data directory, which the stock image starts as it starts an
ejected one, so the operator can read those commits back.

`hobby ha rebuild shop --on node-b` runs the same steps on request, and is
refused on the current primary and on a held copy.

### Changing a placement

All need the authority.

- **`hobby ha standby shop node-d`**: the authority adds node-d as a member
  with the pair role, writes its config through its daemon, and node-d
  clones. Patroni keeps a healthy synchronous standby rather than swap it,
  so once node-d streams the authority has node-b's daemon set node-b's
  `nosync` tag (`POST /reload`); Patroni then names node-d in `/sync`. Only
  after that (in `async`, once node-d streams with zero lag) is node-b's
  pair grant removed and its record turned into a tombstone (H1, "etcd"),
  on which node-b sets its copy aside. If node-b became primary meanwhile
  (node-a died during the change), the authority's re-check refuses the
  tombstone, and node-b's daemon would ignore one that raced it. `node-d` must not be a
  replica of the same project; to promote a replica to standby, `read rm`
  it first.
- **`hobby ha standby shop none`**: leaves the project with no standby;
  Patroni then has no failover candidate.
- **`hobby ha read add|rm shop node-c`**: adds or removes a replica member;
  `rm` ends in a tombstone like the above.
- **`hobby ha mode shop async`**: the authority rewrites `/config`. Patroni
  clears `/sync` and `synchronous_standby_names` at its next loop, and the
  CLI prints the loss `async` allows. `async` to `sync`: Patroni adds the
  standby to `/sync` once it is connected and caught up; until then no
  automatic failover candidate exists, which is the safe side. No copy is
  ever rewound, so a mode change cannot turn a kept tail into a discarded
  one.
- **`hobby ha off shop [--keep node-x] [--accept-data-loss]`**, in order:
  the guard for `shop` is turned off on every placement node; the authority
  writes `pause: true` into `/config`, so no copy changes role; every copy
  but the kept one is stopped (`pg_ctl stop -m fast` inside it, since a
  paused Patroni leaves Postgres running, then `docker stop`) and confirmed
  stopped, or the command stops there and says which node did not answer;
  only then does the kept copy (the primary by default) stop its HA
  container the same way and start the stock container on its `dataDir`
  (its `standby.signal` removed inside a one-off container as the Postgres
  uid, if it was not the primary). The other copies get tombstones and are
  set aside, not deleted, so a primary's writes beyond the kept copy stay
  on disk; they are listed; then the authority deletes the scope's
  keys, users and roles and records the project as an ordinary one on the
  kept node. Keeping a copy that is not the primary needs
  `--accept-data-loss`.

### Sleep and settings

- **A replicated project never sleeps.** `ha on` pins it, and `hobby sleep`
  and unpinning are refused (`shop is replicated; "hobby ha off" first`).
  The hibernator already skips a pinned project
  (`packages/cli/src/daemon/hibernator.ts`). Standbys and replicas are pinned
  on their nodes.
- **A settings change** (`hobby pg config set shop ...`) on a replicated
  project is validated against `SETTINGS` as today, then written into
  `/config` by the authority. Patroni reloads every copy, and marks
  `pending_restart` where Postgres needs a restart. The daemon then restarts
  the replicas and the standby through `POST /restart`, switches over, and
  restarts the old primary, so no restart of the primary is visible beyond a
  switchover. Patroni takes `max_connections` and the other settings that
  must match on every member from `/config` only. A decrease of one of them
  is applied by restarting the primary in place first (`POST /restart` on
  it, a few seconds held like a settings restart today), then the other
  copies, since Postgres pauses replay on a standby whose value is below
  the primary's. An increase goes standbys first, then a switchover, as
  above. Values below Patroni's own floors (`max_connections` 25,
  `max_worker_processes` 2, and the others in `CMDLINE_OPTIONS`,
  `patroni/postgresql/config.py`), which Patroni would silently replace,
  are refused for a replicated project, though `SETTINGS` allows them
  elsewhere.
- **A Postgres major version change** is refused while replicated.

### Snapshots and backups

`hobby snapshot shop` takes an online snapshot on the primary
(`takeOnlineSnapshot`, which runs `basebackupPostgres` inside the container
over its socket), so nothing pauses. Snapshots are files on the node that
took them; `hobby snapshot ls shop` lists them from every placement node with
the node named. Restore into a new project works from any of them and makes
an ordinary project on that node. **In-place restore is refused** while
replicated (`restoring shop in place would leave its standby and replicas on
another history; "hobby ha off shop" first, or restore into a new project`).
A restored or branched copy has `hobby_replicator` and Patroni's slots
dropped before it starts.

### Branches and reset

A branch is a new, ordinary project. `hobby branch shop dev` takes it on the
primary's node from an online base backup of the primary
(`basebackupPostgres`); `cloneSourceAtRest`, which stops an awake source, is
never used on a replicated primary. `--from-replica node-c` stops nothing:
it takes the base backup from the replica. A branch cannot be replicated,
and `hobby reset` of a replicated project is refused, since reset replaces
the data directory under Patroni. `hobby reset` of a branch whose parent is
replicated takes its source from the parent's current primary, as `hobby
branch` does (the previous draft's S13).

### Eject

Promise 1 holds on every placement node, and with the index down.

- **On the primary's node, without `--release`:** a preview, as today
  (`ejectRoute` renders with `'preview'` and stops nothing). The compose file
  is rendered as today (`renderCompose`), with the user's settings as
  `command:` arguments, and the output says it starts only once the HA
  container is stopped, which `--release` does. Nothing in Patroni or etcd
  changes, so a preview never causes a failover.
- **On the primary's node, with `--release`:** this needs the authority,
  since only it writes `/config`; with the authority down it is refused
  with the same `--force` instruction as below. The authority writes `pause:
  true` so no other copy promotes, and turns the guard off for `shop`; every
  other copy is stopped (`pg_ctl stop -m fast` inside it, then `docker
  stop`, as in `ha off`) and marked `held` on its node, so reconcile does
  not start it, and kept, listed, until `ha off` or delete; then
  the local HA container is stopped the same way, `patroni.dynamic.json` is
  deleted inside a one-off container as the Postgres uid, and the compose
  file is rendered. The stock image runs that data directory as a primary
  (H0 item 8). Patroni's configuration folder is outside the data directory
  and is not part of the eject. The data directory still holds the slots
  Patroni made for other members, so the eject output says to run `SELECT
  pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE NOT
  active` after starting it. Without the index, `--release` is refused
  unless `--force`, with the instruction to stop the standby by hand, since
  its Patroni would otherwise promote it.
- **On the standby's or a replica's node** (`--fork`): the daemon takes an
  online base backup of the local copy over its socket
  (`basebackupPostgres`, as `hobby branch --from-replica` does), so the copy
  keeps running and nothing in Patroni notices. If the copy is not running
  (its node cut off, say), it clones the stopped data directory instead, as
  branches do (`createContainerTreeOps`'s `clone` in
  `packages/core/src/docker.ts`, which copies links as links). It removes
  `standby.signal` and `patroni.dynamic.json` from the result inside a
  one-off container as the Postgres uid and renders a compose file for it.
  It registers no project and writes nothing to the index (the previous
  draft's S8), so it works with the index down. The result holds what that
  copy had replayed, and the output says how far behind the primary that
  was. Started under the stock image it ends recovery and becomes its own
  database. Without `--fork`, eject on a non-primary copy is refused with
  `shop's primary is node-a; run "hobby eject" there, or "--fork" for a
  copy of this node's data`.

### Delete

`hobby delete shop` on a replicated project needs the authority and the
index, and the project name typed. The guard for `shop` is turned off, the
authority writes `pause: true`, then sends every placement node a delete
request it signs (0024 F4's key) over the fleet listener; each node stops
its copy (`pg_ctl stop -m fast` inside it, then `docker stop`) and removes
it (`destroyPostgres`), every aside of the project (listed before anything
is removed) and its local rows, and confirms. The request also goes to
every node on the authority's list of nodes holding an aside of the
project (H1, "Divergence and asides"), placement or not, such as a
replaced standby or a removed replica. The authority deletes the
scope's keys, users, roles and names once every node confirmed; for a node
that was down it keeps the signed request and sends it again when the
node returns, which then lists and removes its copy. Nothing in etcd alone
deletes a copy or an aside (H1, "etcd").

### Removing a node, leaving, and a removed node returning

- **`hobby fleet leave`** on a node that holds a copy is refused: `node-b
  holds the standby of shop; run "hobby ha standby shop none" or "hobby ha
  switchover shop" first`.
- **`hobby fleet remove node-b`** of such a node is refused without
  `--force`. With it, 0024 F6 runs, which takes node-b off the mesh first;
  then the authority deletes node-b's Patroni users and turns its record
  into a tombstone. Deleting the users alone would not be enough: a primary
  that loses etcd keeps serving under failsafe while it reaches every
  member. Cut off the mesh, node-b reaches neither etcd nor node-a, so if
  it was primary it demotes at its next cycle after `ttl`, and node-a is
  promoted once the leader key expires.
- **A removed node that returns** reaches neither the mesh nor etcd. Its
  Patroni cannot reach the store or any member, so it runs its copy
  read-only (failsafe needs every member) and never as primary. `hobby fleet
  status` on it lists the copy, and `hobby eject --fork` there gives the
  operator its data.
- **Voters below three.** While any project is replicated, the authority
  refuses a change that would leave fewer than three voters unless forced.
  With two voters every replicated primary depends on both; `hobby ha status`
  says so.

### Names and reconcile under ADR 0024

- **Names follow the primary.** After every change of primary, the new
  primary's daemon updates `names/shop` to name its node (a transaction that
  requires the same `projectId`), so 0024's own lookups (`hobby projects`,
  `hobby connect`, F5 forwarding) find it. Routing never reads names.
- **Reconcile on a placement node** registers its copy as
  `nodes/<id>/projects/<projectId>` with its role and claims no name, never
  removes a copy, and starts the HA container when it is not running,
  unless the copy is being set aside, is marked `held` (eject `--release`,
  `ha off`, a guard kill), or was stopped by the daemon's `/config` check.

### Losing the majority

With `failsafe_mode`, a primary that cannot reach etcd keeps serving while
every member listed in the `/failsafe` key answers its `POST /failsafe`,
and demotes if one does not (H0 item 10). That list is the members that
had keys when the leader last wrote it (`_failsafe_config` and
`check_failsafe_topology` in `patroni/ha.py`), which in steady state is
every placement node. Replicas keep serving reads, going stale. A member
that receives `POST /failsafe` does not start a leader race for `ttl`
seconds, so no second primary appears while the first is confirmed alive by
all. Patroni's documentation states the limit: a member terminated while
etcd is down stops the primary until etcd returns.

**There is no command to make a copy primary without the index.** The way
back from a lost majority is the voters returning, or 0024 F7's `hobby fleet
recover` on the authority, then `hobby ha resume`. Leaving with the data
needs none of this: `hobby eject --fork`.

**`hobby fleet recover`** restores etcd from a snapshot that may be an hour
old (with `etcdutl snapshot restore --bump-revision --mark-compacted`, so
no watcher resumes from a revision the restore reused), so Patroni's keys
can be stale, and a restored leader key's lease is renewed by etcd on
restore. Every Patroni already holds the voters' addresses and a password
the snapshot still accepts, and Patroni does not check etcd's cluster id,
so it would act on the stale keys the moment it can connect. So the
restored etcd first listens for clients **on loopback only** on the
authority, where no Patroni can reach it. Through that, as `root`, the
authority, for every replicated project, writes the `/config` it holds on
its own disk with `pause: true` (pushing its digest first, H1, "etcd"), and
deletes `/leader`, `/sync`, `/failover`, `/failsafe`, `/history`,
`/status` and `members/`. `/history` goes too: an hour-old one would make
every copy that has since moved to a newer timeline look diverged; the
next leader rewrites it, and the divergence watcher is suspended until it
has. It also **rebuilds every Patroni user, role and grant and every
placement record from its own disk**, since the snapshot may predate an
`ha on` or `ha standby`, or hold a tombstone for a node added back since;
the users are kept out of 0024 F7's "make etcd's users match the fleet
document", which would otherwise delete them. The authority's restored
etcd advertises its mesh client URL, not the loopback one, once it moves
to the mesh, so Patroni's member list never hands out `127.0.0.1`. Only
then does etcd listen on the mesh and the new fleet document go out. In
pause, Patroni changes no copy's role (H0 item 14), and the routing table
marks every paused scope `held`, so proxies hold its clients instead of
trusting `/primary`, which in pause with no store answers 200 for any
running primary (`RestApiHandler.do_GET`, `patroni/api.py`).

**`hobby ha resume shop [--primary node-b] [--accept-data-loss]`**, on the
authority, is the exit from every pause and every hold. When the scope is
not paused it only clears holds, as H1, "etcd" says. After `fleet recover`
it reads every member's role, timeline,
position, `pause` and timeline history (relayed by each node's daemon),
shows them, and refuses unless:

- every pair member answered;
- every member that answered reports `pause: true`, **and** 0024 F7 has
  confirmed that every old voter has stopped its etcd or been removed.
  Patroni reads etcd serializably (`Etcd3Client.range` in
  `patroni/dcs/etcd3.py`), so a member could read a lagging or old-cluster
  voter, and it only warns on a changed cluster id
  (`_check_cluster_raft_term` in `patroni/dcs/etcd.py`); with every old
  voter's etcd stopped, `pause: true` can only come from the restored
  store;
- the chosen member is ahead of or equal to every other. A copy whose
  timeline history conflicts with another's (a replica that ran
  `pg_promote()`, say) is shown, excluded from this comparison, and set
  aside after the resume.

`--accept-data-loss` (with the project name typed) waives the position
check only: **a chosen member whose timeline is below the highest timeline
any non-conflicting copy reports, replicas included, is refused with no
override**, as in `ha failover`, since Postgres would give its promotion a
timeline number another copy already used. The way out then is `ha off
--keep <node> --accept-data-loss`. Resume then has the chosen node's daemon
ask its Patroni to take the lead (`POST /failover` with the candidate,
which Patroni allows in pause; skipped if that member already holds the
key, which Patroni would reject), pushes the digest of the unpaused
`/config`, writes `pause: false`, and clears the routing hold. A copy that
turns out to be behind or diverged is handled as in "Divergence and
asides". This replaces the previous draft's `held` key and its 1000-term
jump (the previous draft's S1).

### Who may call what

ADR 0026 classifies every route. Proposed: `hobby ha status` is readable by
anyone who may see the project; every other `ha` verb is admin-only (or the
box owner where it applies). Placement, mode, settings, `off`, `resume` and
delete have the authority as their audience; switchover and failover a
pair node's daemon. **Every unsafe REST call is made by a pair node's
daemon on its own copy**, to the container's bridge address, so it comes
from the bridge gateway that the allowlist names; a CLI or the authority
on another node asks that daemon over 0024's fleet listener. No other
node's address is in a pair copy's allowlist.

### Surface

One daemon route per verb, one CLI verb and one MCP tool with the same name
and errors (`docs/mcp/CLAUDE.md`).

| CLI | API | MCP |
|---|---|---|
| `hobby ha on <p> --standby <n> [--read <n>]... [--mode] [--allow-pause]` | `POST /v1/projects/:name/ha` | `hobby_ha_on` |
| `hobby ha off <p> [--keep <n>] [--accept-data-loss]` | `DELETE /v1/projects/:name/ha` | `hobby_ha_off` (requires `confirm`) |
| `hobby ha status [<p>]` | `GET /v1/ha`, `GET /v1/projects/:name/ha` | `hobby_ha_status` |
| `hobby ha standby <p> <n>\|none` | `PUT /v1/projects/:name/ha/standby` | `hobby_ha_standby` (`confirm` with `none`) |
| `hobby ha read add\|rm <p> <n>` | `POST`/`DELETE /v1/projects/:name/ha/replicas/:node` | `hobby_ha_read_add`, `hobby_ha_read_rm` |
| `hobby ha mode <p> <mode>` | `PUT /v1/projects/:name/ha/mode` | `hobby_ha_mode` |
| `hobby ha auto <p> on\|off` | `PUT /v1/projects/:name/ha/auto` | `hobby_ha_auto` |
| `hobby ha switchover <p> [--to <n>]` | `POST /v1/projects/:name/ha/switchover` | `hobby_ha_switchover` |
| `hobby ha failover <p> --to <n> [--accept-data-loss]` | `POST /v1/projects/:name/ha/failover` | `hobby_ha_failover` (`confirm` with `acceptDataLoss`) |
| `hobby ha rebuild <p> --on <n>` | `POST /v1/projects/:name/ha/rebuild` | `hobby_ha_rebuild` |
| `hobby ha resume <p> [--primary <n>] [--accept-data-loss]` | `POST /v1/projects/:name/ha/resume` (authority) | `hobby_ha_resume` (`confirm` with `acceptDataLoss`) |

`hobby eject` gains `--fork`, and `hobby_eject` a `fork` field. Every verb
that can lose acknowledged writes or delete a copy asks for the project name
typed in the CLI and `confirm: "<project>"` in MCP: `failover` and `resume`
with `--accept-data-loss`, `ha off`, `ha standby` (either form, since it
ends in deleting the old standby's copy), `ha read rm`, and `hobby delete`
of a replicated project.

`hobby ha status` shows per project: mode, primary, members with role,
timeline, lag and whether each streams, `/sync`, the last failover with its
reason, whether the cluster is paused, asides, a `/config` that differs from
the authority's, and the reason the project is not protected, if it is not.
`patronictl` is never needed; the box owner may still run it inside a
container (`docker exec`), which bypasses every check here.

## H2. Read replicas

H1 builds replicas as members tagged `nofailover` and `nosync`, since the
clone path is Patroni's. H2 adds routing on `shop-ro` and the `--read` flag.
A replica:

- is never promoted, holds no write permission on any key but its own
  member key, and keeps serving reads while the majority is lost;
- follows a new primary on its own (Patroni), and is set aside and
  recloned if it diverged, as in "Divergence and asides";
- is asynchronous, so reads can lag. `hobby ha status` shows each lag.
  `hot_standby_feedback` stays off, so a long read can be cancelled by
  replay; the docs say so.

## Timings

| What | Default | Source |
|---|---|---|
| Leader key TTL | 30 s | Patroni `ttl` |
| Patroni loop | 10 s | Patroni `loop_wait` |
| Store and Postgres retries | 10 s | Patroni `retry_timeout` |
| Crashed primary restart before failover | 30 s | Patroni `primary_start_timeout`, lowered from 300 |
| Async lag bound | 1 MiB | Patroni `maximum_lag_on_failover` |
| Proxy health checks | every 1 s, 1 s timeout, 2 misses close sessions | Hobbyist |
| Guard | every 2 s, 3 checks | Hobbyist |
| Divergence check | every 5 s, 60 s not streaming | Hobbyist |
| Client hold with no primary | `wakeTimeoutMs`, 30 s | `packages/core/src/config.ts` |

Expected failover, node-a lost: `ttl` (30 s, more if the etcd leader changed)
plus up to `loop_wait` for the standby's next loop and the promotion. 37 to
42 s locally.

## Stories

The owner asked for every flow as a story. auth, node-a, node-b are voters;
node-c is not; `shop` was created on node-a, and `shop-ro` reads node-c.

**Enabling HA.** On auth: `hobby ha on shop --standby node-b --read node-c`.
auth checks three voters, one postgres resource, no queue, Linux nodes,
matching image digests; creates `pg-<id>-read`, `pg-<id>-pair` and three node
roles and users; writes `/config` for `sync`; records the placement; sends
credentials. node-a pins `shop`, creates `hobby_replicator`, builds
`hobby-pg-ha:18-alpine-patroni4.1.5`, stops the stock container (held, so
connecting clients wait), starts the HA container on the same data
directory. Patroni takes `/initialize` and `/leader`, starts Postgres in
recovery and promotes it onto the next timeline; `/primary` turns 200 on
node-a; every proxy routes `shop` there; the held clients connect. node-b and
node-c's daemons clone from node-a, start Patroni, and stream; node-a's Patroni writes `/sync` naming node-b, then sets
`synchronous_standby_names = "node-b"`. The CLI prints the round trip and
"no acknowledged commit is lost on an automatic failover, unless a session
lowers synchronous_commit". Ends well. If node-a's HA container had failed
to start, node-a would start the old stock container again on the same
data directory.

**Normal writes.** An app on node-c connects to node-c's proxy as `shop`.
node-c's proxy has seen node-a's `/primary` check pass within 2 s, checks the
allowlist, and connects to node-a's `<mesh>:<pgPort>`. The client proves its
password to Postgres. A commit waits for node-b's flush. Ends well.

**Planned switchover.** `hobby ha switchover shop`. node-a's Patroni stops
Postgres cleanly; node-b has every record; node-b takes the key, promotes;
node-a follows without a rewind. Proxies see node-a's `/primary` fail twice
and close sessions to node-a (already ended by the stop); new connections
are held about two seconds, then go to node-b. node-b's daemon updates
`names/shop`. No acknowledged commit lost. Ends well.

**Primary box dies.** node-a loses power. Its leader key expires 30 s after
its last renewal. node-b, in `/sync`, on the cluster timeline, takes the key
and promotes; `/history` records it. Proxies on node-b and node-c had marked
node-a down after two missed checks (2 s) and held new clients; they route to
node-b once its `/primary` check passes, within about 40 s of the loss. Clients
held longer than `wakeTimeoutMs` saw `57P03` and retried. `/sync` is now
empty (node-a is gone), so node-b acknowledges alone, as Patroni's sync mode
does with no standby available; `hobby ha status` says `shop is not
protected: node-a is not streaming`. When node-a returns, Patroni on it
sees node-b as leader and starts it as a replica. If node-a's last records
came after the fork (usual after a crash), Postgres cannot follow and
Patroni leaves it in recovery; node-a's daemon sees it wrote past the
point where its timeline ended, clones a new directory from node-b, stops
node-a, checks node-b still holds the key, moves the old directory aside
and the new one in, and starts it. node-b's Patroni adds it to `/sync`
once it streams. Ends well. In `sync`
the aside holds only commits nobody was told succeeded; in `async` it holds
the writes node-a acknowledged that node-b never received, and `hobby ha
status` gives the position they start at.

**Network partition, primary side cut off.** node-a loses the mesh to auth
and node-b, but its proxy still has local clients. node-a's Patroni cannot
reach etcd; failsafe needs every member and node-b and node-c do not answer,
so Patroni demotes node-a within about 25 s (H0 item 6) and `/primary` turns
503; node-a's proxy closes sessions and holds new ones. In `sync`, commits on
node-a during those seconds wait for node-b, which is not streaming, and
Patroni cannot change `/sync` without etcd, so they are never acknowledged.
On the majority side, node-a's key expires at 30 s and node-b is promoted.
Ends well in `sync` and `strict`; in `async`, commits acknowledged on node-a
in the seconds before it demoted are lost, and kept in an aside when node-a
returns, as ADR 0023 decision 4 states.

**Network partition, standby side cut off.** node-b loses the mesh. node-a
keeps the key (etcd majority is auth plus node-a). Commits wait until
node-a's Patroni notices node-b gone at its next loop, removes node-b from
`/sync`, then clears `synchronous_standby_names`; commits go on unprotected,
and no automatic failover is possible. In `strict`, `synchronous_standby_names`
becomes `*` and node-c's flush releases commits (H0 item 11). node-b runs its
copy read-only. When the mesh heals node-b streams again and returns to
`/sync`. Ends well.

**etcd loses quorum.** auth and node-b go down together (two of three
voters). node-a cannot renew its key. Its failsafe check reaches node-c but
not node-b, so it demotes: `shop` is down until a voter returns, then node-a
or node-b is elected within seconds. If only auth is down, node-a and node-b
still make a majority and nothing happens. If the three voters are up but
cannot reach each other while every member of `shop` can reach every other
member, failsafe keeps node-a primary. Ends as stated in ADR 0023's
consequences: losing two voters can stop a healthy primary.

**Standby box replaced.** node-b's disk dies. `hobby ha standby shop node-d`
on auth: node-d gets the pair role and clones from node-a. Once node-d
streams, node-b is tagged `nosync` (if its daemon answers; a dead node-b is
not streaming and is dropped from `/sync` by Patroni anyway), Patroni names
node-d in `/sync`, and only then are node-b's grants and user deleted and
its record turned into a tombstone. If node-b is gone for good, `hobby fleet
remove node-b --force` takes it off the mesh and deletes its Patroni users.
Until node-d is in `/sync`, `shop` is not protected, and `hobby ha status`
says so. Ends well.

**Mode change sync to async.** `hobby ha mode shop async` on auth: auth
rewrites `/config` with `synchronous_mode: off`.
node-a's Patroni clears `/sync`, then `synchronous_standby_names`. Commits
stop waiting. The CLI prints the loss `async` allows. Ends well.

**Eject.** On node-a, `hobby eject shop` writes the compose file and stops
nothing: a preview, as today. `hobby eject shop --release`: auth pauses
Patroni and the guard, node-b and node-c stop their copies, then node-a
stops Postgres cleanly, the stock image starts the data directory as a
primary, and the operator drops the leftover slots. On node-b with node-a's
box dead and the index down: `hobby eject shop --fork` takes a base backup
of node-b's running copy (or clones it if stopped), removes
`standby.signal`, and writes a compose file; nothing in the fleet changes.
Ends well.

**Delete.** `hobby delete shop` on auth, name typed: guard off, `pause:
true`, and a delete request auth signs, sent to every placement node; each
stops and removes its copy and asides, after listing them, and confirms.
node-c was down: when it returns auth sends the request again, and node-c
lists and removes its copy; then the keys, users, roles and names go. A
compromised voter writing tombstones for every node instead would get
every copy stopped and set aside, and nothing deleted. Ends well.

**Upgrade from a single box.** `shop` ran on node-a alone for a year. `ha
on` (above) makes Patroni take over its data directory in place: no dump,
the same files, one restart held like a settings restart, one timeline
increment. Ends well.

**A compromised node.** node-c (a replica, non-voter) is taken over. It holds
`shop`'s data (it is a replica), the replication and REST passwords, and its
own Patroni user, which may write only `members/node-c`. It cannot take the
lock, write `/sync` or `/config`, or touch another project's keys. It can
lie in its member key, which affects nothing: replicas are not candidates.
It can refuse `POST /failsafe`, which demotes node-a during an etcd outage:
a denial. It cannot call unsafe REST endpoints on node-a or node-b (their
allowlists name only each other). If node-b (pair) is taken over, it can
also delete the leader key or write `/sync` naming itself and force a
failover to itself, losing data in any mode (kept in an aside on node-a),
and, as leader, put a `restore_command` in its member key that node-a's
and node-c's Patroni then run in their containers: the pair is trusted with
`shop`, as ADR 0023 states, and gains nothing of another project. If a
voter is taken over, it can write anything, and through `standby_cluster`
or a member key run code in every replicated project's containers; the
daemons stop copies when they see it, which can come one cycle late. Ends
badly for every replicated project's data, which ADR 0023's consequences
accept and open question 11 asks about.

## Failure modes

| Event | `sync` | `strict` | `async` |
|---|---|---|---|
| Standby dies | Commits wait until Patroni's next loop drops it from `/sync`; then unprotected, no automatic failover | Commits wait until it returns (or a replica's flush releases them, H0 item 11) | Nothing visible |
| Primary's node dies | Failover in about 40 s, no acknowledged commit lost; when the old primary returns, the daemon reclones it and sets the old directory aside if it wrote past the fork | Same | Failover if within 1 MiB; recent writes lost from the live copy, kept in the aside |
| Primary cut off from majority and members | Demotes in about 25 s; nothing acknowledged lost | Same | Demotes in about 25 s; writes acknowledged meanwhile lost, kept in an aside |
| Primary cut off from standby only | Drops it from `/sync`, keeps serving | Writes wait | Keeps serving |
| Primary's Patroni crashes | Container exits, Postgres with it; daemon restarts it; failover if it does not return within `ttl` | Same | Same |
| Primary's Patroni hangs | Routing stops at once (`/primary` unanswered); failover after `ttl`; the guard kills the old Postgres | Same | Same, and commits made directly on it after the failover are lost |
| Primary's whole VM paused past `ttl`, then resumed | Its commits wait for a standby that no longer follows it; `/primary` is 503 on resume; demoted at the next loop | Same | Commits made before Patroni's next loop by sessions still open are lost (H0 item 22) |
| Primary's daemon dies | Nothing: Patroni and the proxy do not need it; no guard until it returns | Same | Same |
| Primary's proxy process dies | Daemon restarts it; other nodes still route | Same | Same |
| Primary's Postgres will not start | Failover after `primary_start_timeout` (30 s) | Same | Same |
| Majority lost, every member reachable | Failsafe keeps the primary serving | Same | Same |
| Majority lost, a member unreachable | Primary demotes; replicas serve stale reads | Same | Same |
| Authority down | No placement, mode or settings changes. Failover still works while the other voters are a majority; in a three-voter fleet whose authority is a voter, losing the primary's node as well leaves one voter of three and no failover | Same | Same |
| Replica dies | Off `shop-ro`; its slot keeps WAL up to `max_slot_wal_keep_size`, then it must be rebuilt | Same | Same |
| A client runs `pg_promote()` on a replica | Patroni demotes it; the daemon sets it aside and reclones | Same | Same |
| `/config` rewritten outside the authority | Every copy held, leader included, data untouched, unless Patroni ran a command first; `hobby ha resume` rewrites `/config` and starts them as they were | Same | Same |
| A replica's member key lies (`clonefrom`, no `nofailover`) | That replica fenced (its etcd user deleted) and held; the rest unaffected | Same | Same |
| A placement record missing (old snapshot restored) | The copy is stopped and kept as `orphaned`, never deleted | Same | Same |

## Security

- **Between nodes,** Postgres and Patroni's REST API travel over the mesh
  (WireGuard). Neither is published anywhere else.
- **Credentials per project:** the replication password, the REST password,
  and an etcd password per node, all random, held in placement nodes' stores
  and in each copy's `patroni/patroni.yml` (Postgres uid, 0600, read-only
  bind). Never printed, never in MCP output, never in an eject.
- **What the project's superuser can do.** Every client of a project is its
  superuser (`SUPERUSER` in `packages/pg/src/postgres.ts`) and can run
  commands in its container as the Postgres uid (`COPY ... TO PROGRAM`), so
  it can read `patroni.yml`: the project's replication, REST and etcd
  credentials for that node. With them it can force failovers of its own
  project, which is the same person's project (root `CLAUDE.md`: every
  tenant here is the same person). It cannot change `/config`, reach another
  project's keys, or write a host file: Patroni runs as the Postgres uid in
  the container, and no Hobbyist host process opens a path in a folder that
  uid can write (H1, "The container"). From inside the container it can
  reach the mesh, where every service it could talk to (etcd, other
  Postgres copies, fleet listeners, REST APIs' unsafe endpoints) needs
  credentials it does not have for other projects.
- **What the same credentials can do to the fleet.** The etcd password lets
  its holder write its own member key and, on a pair node, the pair's keys,
  as often and as large as etcd's request limit allows, and open leases.
  Enough of that fills etcd's space quota, and etcd then refuses writes for
  every project and for 0024's index, which is a fleet-wide denial from one
  project's superuser. etcd has no per-user quota. With writes refused,
  member keys, `/sync`, `/history` and any new leader key cannot be
  written, so no failover can complete anywhere in the fleet; whether a
  leader's lease keepalive (`_do_refresh_lease` in `patroni/dcs/etcd3.py`)
  still succeeds under etcd's `NOSPACE` alarm is unverified (H0). The daemon reports a project whose keys under the prefix
  exceed 1 MiB, and the authority can delete that project's Patroni users
  at once; recovery then also needs the offending keys deleted, a
  compaction, a defragmentation of every voter and the `NOSPACE` alarm
  disarmed, which `hobby fleet` would have to run (open question 13).
- **What a compromised pair node can do:** force a failover of the projects
  it is a pair node of, including to itself while behind, and so lose data
  in any mode (the lost commits stay in an aside). It holds their data
  already. As leader it can also put `restore_command` into its own member
  key, which Patroni on every copy that follows it runs
  (`build_recovery_params`, `patroni/postgresql/config.py`): that is code as
  the Postgres uid inside the other copies' containers of the same project,
  which hold the same data and that project's credentials for those nodes,
  and nothing of another project or of the host. The daemon's check (H1,
  "etcd") stops copies when it sees that key, racing Patroni.
- **What a compromised replica node can do:** read its replicated projects'
  data, which it holds; refuse failsafe calls (a denial during an etcd
  outage). It cannot take a lock or change `/sync`, and no copy follows it,
  so the recovery commands in its member key are never run. It cannot
  reach a pair copy's unsafe REST endpoints (`restapi.allowlist`). It
  **can** lie in its member key: a `clonefrom` tag would make Patroni pick
  it as the source of the next clone (`Cluster.get_clone_member` in
  `patroni/dcs/__init__.py`), which is why no copy is ever cloned by Patroni
  (H1, "Divergence and asides": the daemon clones from the leader itself);
  and dropping `nofailover` with a high reported position can make the
  standby defer to it in a leader race (`_is_healthiest_node`,
  `patroni/ha.py`), a denial of failover. The daemon stops copies when it
  sees either (H1, "etcd").
- **What a compromised voter can do:** write anything into etcd through raft
  (ADR 0024 already says so), including any project's `/config`, leader key
  and member keys. Patroni checks no signature. The local configuration pins
  every `postgresql` key that runs a command or loads code, and `pg_hba`,
  and they outrank `/config` (H0 item 16). Routes stay: `standby_cluster`
  and unpinned parameters in `/config`, and `restore_command` in the
  leader's member key (H1, "Patroni's local configuration"). Through them, **a compromised voter
  can run code as the Postgres uid inside every replicated project's
  containers, on every node**, and so read and change every replicated
  project's data. The daemon stops a copy when it sees either, but Patroni
  may act first, within one cycle. Inside the container that code holds
  what the project's superuser already holds, and no more (above). Beyond
  that: failovers, pausing, a lower `ttl`, or slots that hold WAL until
  `max_slot_wal_keep_size`, all reported by the daemon's `/config`
  comparison and undone by the authority rewriting `/config`. ADR 0024
  already lets a compromised voter corrupt or freeze the index; this design
  widens that to the data of every replicated project, and ADR 0023's
  consequences say so. Closing it needs either a Patroni change upstream (a
  local switch that refuses `standby_cluster` and member-supplied recovery
  commands) or replicated projects only on fleets whose voters are trusted
  as the authority is (open question 12). It cannot delete copies or
  asides: deletion needs a request signed by the authority (H1, "etcd").
- **`POST /reinitialize`.** Anyone holding the REST password and reaching a
  copy from an allowed address (the project's superuser, from inside the
  other pair copy's container, whose traffic leaves from that node's mesh
  address) can make Patroni wipe and reclone that copy
  (`Ha.reinitialize`, `patroni/ha.py`), before the daemon sets a diverged
  copy aside. So writes a failover cost are kept aside unless that same
  person deletes them this way. This is the same person's project (root
  `CLAUDE.md`), and is admitted rather than blocked.
- **The REST API's unsafe endpoints** need the REST password and come only
  from the other pair node's mesh address and the node's own bridge gateway
  on a pair copy, and also from the pair nodes' on a replica, which must
  answer their `POST /failsafe` (`restapi.allowlist`; Patroni applies it to
  `/failsafe` too, `check_access` in `patroni/api.py`). Its read endpoints
  are open on the mesh, and expose roles, positions and member names, no
  data.
- **Signed-in people** reach these verbs only through ADR 0026's checks and
  0024's assertions. Before Phase E, only the box owner on the right box.
- **Asides** hold real data, readable by the daemon's user, and are listed in
  `hobby ha status` until deleted.

## Testing

- **Unit:** the routing state machine (checks, misses, ties, holds), the
  guard, the divergence watcher, config generation (golden files of
  `patroni.yml` and `/config` per mode), against a fake REST API and a fake
  etcd.
- **Proxy:** `client_min_messages` handling on every path; per-project
  connection caps; holds and `57P03`.
- **Integration (local, real etcd and Docker,** extending
  `scripts/ha-h0/patroni-local.sh`): `ha on` from a single box, switchover,
  killed primary, rejoin through an aside and reclone, `ha off --keep`,
  delete with a node down (tombstone) and with a record missing (orphaned,
  kept), eject preview, `--release` and `--fork`, etcd outage with failsafe,
  `fleet recover` then `resume`, and H0 item 16's hostile `/config`.
- **The fault harness** from H0, nightly in CI; a failure of either check
  blocks every release.
- **Parity:** every `ha` verb exists in the CLI, the API and MCP with the
  same name and errors, checked by the existing parity tests.

## The previous draft's open issues

The 2026-12-09 draft ended its fourth review with two blocking issues it had
fixed in its own logic (B1, B2) and 13 should-fix items (S1 to S13). With
Patroni:

| Item | Who handles it | What this design does |
|---|---|---|
| B1. Two copies could pick the same timeline number | **Partly Patroni.** `/history` and `check_timeline` keep a copy behind the cluster timeline out of every automatic race. Manual failover to a named candidate skips that check. | Hobbyist refuses `ha failover --to` a copy behind the cluster timeline, with no override; a copy that promoted itself is set aside and recloned, never rewound (H1, "Failover", "Divergence and asides"). H0 items 12 and 15. |
| B2. A root host process writing through a link planted in a data directory | **Moot by shape** for HA: Patroni runs as the Postgres uid inside the container and does every data directory act there. | Hobbyist keeps the rule for what it still does: asides are a rename of the `dataDir` entry, eject and fork edits run in a one-off container, `pgconf/` is never opened from the host, `patroni/` is read-only in the container (H1, "The container"). |
| S1. Two primaries after `fleet recover` and an immediate resume, in `async` | **Partly Patroni** (a lease per leader key, failsafe, pause). | The restored etcd listens on loopback only until `fleet recover` has paused every scope and deleted the stale `/leader`, `/sync`, `/failover`, `/failsafe` and `members/`; `ha resume` compares every member before unpausing (H1, "Losing the majority"). H0 item 14. |
| S2. An interrupted `ha off` could leave two primaries | **Hobbyist,** simpler. | `ha off` turns the guard off, pauses Patroni, and stops every other copy before the kept one leaves Patroni; it is idempotent from any step (H1, "Changing a placement"). |
| S3. `ha standby` with `ANY 2` had a gap and a stall | **Patroni.** It manages `synchronous_standby_names` and `/sync` itself. | A new standby is added as a member; once it streams the old one is tagged `nosync` so Patroni moves `/sync` to it; the old one's grants go only after that. |
| S4. "Both pair nodes lost, a replica left" was stuck | **Neither, by choice.** Replicas are `nofailover`. | `hobby eject --fork` on the replica, or `ha off --keep node-c --accept-data-loss` once the index is back. |
| S5. Health probes and superuser connections | **Partly Patroni:** it connects over the socket by `trust`, so a password change does not lock it out. | The entry proxy caps client connections per project below `max_connections` (H1, "Routing"). |
| S6. A missing `access` key meant allow all | **Hobbyist.** | The allowlist is part of the authority's placement record; a missing one refuses (H1, "Routing"). |
| S7. The switchover record had no `from` | **Patroni.** Its `/failover` key names leader and candidate. | Nothing. |
| S8. Eject escape hatches created a project, which needs the index | **Hobbyist.** | `--fork` registers nothing and writes nothing to the index (H1, "Eject"). |
| S9. Voter count rules disagreed with 0024 F3 | **Hobbyist.** | One rule: 1, 3 or 5 voters as 0024 F3 says, and at least three while a project is replicated, unless forced (Changes to ADR 0024, item 5). |
| S10. HA folder ownership and modes | **Hobbyist,** smaller. | Two folders, `patroni/` (read-only in the container) and `pgconf/` (the Postgres uid's), stated in H1, "The container"; checked by the integration tests. |
| S11. An interrupted `pg_rewind` | **Moot:** nothing is rewound (`use_pg_rewind: false`), and Patroni's data directory removal is off. | A diverged copy is set aside and recloned (H1, "Divergence and asides"). |
| S12. The daemon's direct routes checked once, not per write | **Hobbyist.** | `queryRoute` checks the local `/primary` before each statement; the guard kills a primary that should not be one (H1, "The guard"). |
| S13. `hobby reset` of a branch whose parent failed over | **Hobbyist.** | Reset takes its source from the parent's current primary (H1, "Branches and reset"). |

## Open questions

1. **`failsafe_mode` on by default.** It keeps replicated projects up through
   a lost etcd majority when every member is reachable, at the cost of a
   second path Patroni uses to decide. Proposed: on, since it is Patroni's,
   documented and tested since 3.0. Revisit if H0's fault harness finds a
   case where it keeps a primary that should have stopped.
2. **The default mode.** `sync` costs a mesh round trip on every commit.
   Proposed: `sync`, with the cost printed at `ha on`.
3. **Build the HA image on each node, or publish one.** Building needs the
   package mirrors once per node and image, and pinning with hashes. A
   published image (`ghcr.io/...`) would be one artifact to trust instead,
   and a registry Hobbyist does not have today. Proposed: build on the node.
4. **Asides fill disks.** Only `hobby delete` removes them. Proposed: keep
   that rule and report size; add `hobby ha aside rm` if the design partner
   asks.
5. **No rewind in any mode.** A diverged copy is always set aside and
   recloned, which costs a full base backup of the old primary after every
   failover (not after a switchover). Rewinding in `sync` and `strict` would
   be cheaper, but is only safe when the discarded tail holds no
   acknowledged commit, and forced failovers, `resume --accept-data-loss`,
   `strict`'s `'*'` and mode changes all break that in ways Patroni cannot
   be told in time (H1, "Patroni's local configuration"). Proposed: never
   rewind; revisit if reclone time on a real database hurts.
6. **`shop-ro` with no replica serving.** Proposed: refuse. The alternative
   turns a read address into a write address.
7. **Who may run `ha` verbs.** Proposed: admin only, status for anyone who
   can see the project.
8. **Apps of a replicated project** wait for the front door ADR. Is that
   order still right, given the design partner's apps?
9. **Projects with several postgres resources.** Each resource would be its
   own Patroni scope, so this is now mostly routing and placement work.
   Proposed: wait for a real project that needs it.
10. **macOS nodes.** Whether Docker Desktop publishes on the mesh address
    reliably is unverified. Proposed: Linux only until someone runs a Mac
    Mini as a standby.
11. **The leader's member key and `standby_cluster` can run commands.** A
    compromised pair node can run code in the other copies of its own
    project; a compromised voter in every replicated project's copies
    (Security). The daemon's stop races Patroni. Options: accept and state
    it; propose a Patroni setting upstream that refuses both (a small,
    reviewable change to `build_recovery_params` and the standby cluster
    check); or allow replication only on fleets whose voters the operator
    trusts as the authority. Proposed: state it, and open the upstream
    issue during H0.
12. **Who may be a voter of a fleet with replicated projects.** Follows from
    11. Proposed: say in `hobby ha on`'s output that every voter can read
    and change the project.
13. **One project's superuser can fill etcd** (Security). etcd has no
    per-user quota. Proposed: the daemon's size report and the authority
    cutting the project's Patroni users; a per-project write rate limit
    would need a proxy in front of etcd, which this design avoids.
14. **Two-node clusters in `strict` with replicas.** A replica's flush can
    release commits while the standby is away (decision 4). If that is not
    wanted, `strict` could refuse replicas. Proposed: allow, and state it.
15. **Upgrading a replicated project's image or Patroni.** The placement
    pins one image digest and one Patroni release. A rolling rebuild
    (replicas, then the standby, then a switchover and the old primary) is
    the obvious shape, but it is not designed, and a collation change
    between digests needs a reindex. Proposed: design it before H1 ships,
    since "Patroni releases become ours to track" is already a consequence.
16. **The mesh address is reachable from the public side.** Postgres and
    Patroni's REST API publish on the node's mesh address; Linux accepts
    packets for a local address on any interface, so a neighbour on the
    provider's network could reach them. SCRAM and the REST password still
    apply. Proposed: the daemon adds a host firewall rule that accepts those
    ports only on the WireGuard interface; it needs 0024's mesh spec to say
    who owns host firewall rules.
17. **The routing tie-break while the daemon is down.** When both pair
    members pass the `/primary` check (a paused machine resuming, in
    `async`), the proxy breaks the tie with the leader key from its table,
    which the daemon writes and which is stale while the daemon is down.
    Proposed: the proxy refuses both until the tie clears, rather than
    guess, if the table is older than `ttl`.
18. **Three voters, one of them the authority.** In the smallest fleet the
    pair nodes are two of the three voters, so the authority down and then
    the primary's node lost leaves one voter and no failover. Proposed:
    allow it and print it at `ha on`, and recommend a third data voter that
    holds no copy, or five voters, for anyone who needs to survive both.
19. **A hold stops the whole project.** A `/config` the authority did not
    write holds every copy, the primary's included, which turns a
    compromised voter's write into an outage instead of code execution when
    the daemon wins the race, and leaves a project down until someone runs
    `hobby ha resume`. Proposed: accept; the alternative, keeping the
    primary running, keeps it exposed to `standby_cluster`.
