# Failover tools, read against the fleet

Status: NOTES. Evidence for ADR 0023
(`docs/decisions/0023-multi-node-postgres-with-patroni-on-the-fleet-index.md`)
and `../specs/2026-12-09-multi-node-postgres-design.md`.
Date:   2026-12-09, rewritten 2026-12-14 after the decision to use Patroni

One question: should the fleet's Postgres failover be an existing tool, or
logic in the daemon? On 2026-12-09 this note pointed at the daemon, with
Patroni as the fallback. Four adversarial reviews of that design found 7, 4,
4 and 2 blocking problems, and on 2026-12-13 Uzair ruled: "For anything that
has a stable Open Source tool, we use the available tools instead of
rebuilding." So the answer is Patroni. This note now records what was checked
about Patroni, where each fact comes from, and what a local run showed. The
survey of how platforms stay up is `2026-11-18-ha-prior-art.md` beside it.

## Patroni facts, with sources

Read on 2026-12-14 from the documentation at patroni.readthedocs.io (latest),
the GitHub API, and the source at tag `v4.1.5`
(`github.com/patroni/patroni`, cloned for reading). File references below are
paths in that repository.

| Fact | Source |
|---|---|
| **Current stable: v4.1.5, released 2026-08-12** (v4.0.11 the same day on the 4.0 line). 4.1.0 was 2025-09-23. | GitHub releases API; release notes, `https://patroni.readthedocs.io/en/latest/releases.html` |
| **etcd v3 is supported by the `etcd3` section,** with `hosts`, `protocol`, `cacert`, `cert`, `key`, `username`, `password`. Patroni speaks etcd's **gRPC gateway** (HTTP/JSON), not gRPC, so a certificate's common name cannot be the etcd user. | `https://patroni.readthedocs.io/en/latest/yaml_configuration.html` (Etcdv3 section and its warning); `patroni/dcs/etcd3.py` (`call_rpc` over urllib3) |
| etcd's gateway answers `400 CommonName of client sending a request against gateway will be ignored` when client certificate auth, the gateway and authentication are all on and the verified certificate has a non-empty common name. A certificate with no common name passes. | etcd `server/embed/serve.go` (read through the GitHub code search on 2026-12-14); local check 1 |
| `namespace` (default `/service`) and `scope` place the keys. Key names: `initialize`, `config`, `leader`, `failover`, `history`, `members/`, `optime`, `status`, `sync`, `failsafe`. | YAML configuration page; `patroni/dcs/__init__.py` |
| **Leader key on a lease.** etcd3 grants a lease of `ttl` and keeps it alive each loop; `update_leader` writes the key on the lease. | `patroni/dcs/etcd3.py` (`_do_refresh_lease`, `_update_leader`) |
| Dynamic settings: `ttl` 30 (min 20), `loop_wait` 10, `retry_timeout` 10, rule `loop_wait + 2 * retry_timeout <= ttl`; `maximum_lag_on_failover`; `primary_start_timeout` 300; `synchronous_mode` (`off`, `on`, `quorum`); `synchronous_mode_strict`; `synchronous_node_count` 1; `failsafe_mode` false; `postgresql.use_pg_rewind` false; `use_slots` true; `member_slots_ttl` 30min. | `https://patroni.readthedocs.io/en/latest/dynamic_configuration.html` |
| **Local configuration outranks dynamic** for every `postgresql` key except `use_slots`, and parameters that must match on every member (`max_connections`, `max_locks_per_transaction`, `max_worker_processes`, `max_prepared_transactions`, `wal_level`, `track_commit_timestamp`) come from the store only; `max_wal_senders`, `max_replication_slots`, `wal_keep_size`, `wal_log_hints` are restricted to dynamic. Top-level keys other than `watchdog` are taken from the store when present there. | `https://patroni.readthedocs.io/en/latest/patroni_configuration.html`; `_build_effective_configuration` in `patroni/config.py` |
| Patroni writes `/config` only when it is absent: after bootstrap and when the leader finds none. | `patroni/ha.py`, the two calls to `set_config_value` |
| **Synchronous mode:** only the leader or a node in `/sync` may promote automatically; "a node must be set as the synchronous standby in PostgreSQL as long as it is published" in `/sync`. With no standby available the primary goes on unprotected. **Strict** never switches synchronous replication off. | `https://patroni.readthedocs.io/en/latest/replication_modes.html` |
| In strict mode with no suitable standby, Patroni sets `synchronous_standby_names` to `*`. | `patroni/ha.py` (`"No standbys available!"`), `patroni/postgresql/sync.py` (`set_synchronous_standby_names`) |
| Patroni's own statement of the limits: synchronous replication "does not guarantee zero lost transactions under all circumstances"; a cancelled wait can expose and lose a commit even in strict mode; `synchronous_commit` `off` or `local` can lose transactions. | replication modes page |
| **Asynchronous loss bound:** `maximum_lag_on_failover` bytes plus whatever was written in the last `ttl` seconds. | replication modes page |
| **`check_timeline`:** a member whose timeline is behind the cluster's (from `/history`) is not the healthiest and is excluded as a candidate. **A manual failover to a named candidate does not apply it.** | `_is_healthiest_node` and `is_failover_possible` in `patroni/ha.py`; `manual_failover_process_no_leader` returns true for the named candidate without a timeline check |
| **Rewind check treats an equal timeline as "no rewind needed".** | `_check_timeline_and_lsn` in `patroni/postgresql/rewind.py` |
| `remove_data_directory_on_rewind_failure` and `remove_data_directory_on_diverged_timelines`, both default false, are local settings. | YAML configuration page; `patroni/postgresql/rewind.py` |
| **DCS failsafe mode:** without it, a leader that cannot update the key is demoted at once. With it, the leader keeps running while every member listed in `/failsafe` answers `POST /failsafe`, checked every `loop_wait`; one silent member and it demotes. A replica that received `POST /failsafe` does not start a race for `ttl`. Enabled only through dynamic configuration. | `https://patroni.readthedocs.io/en/latest/dcs_failsafe_mode.html` |
| **Watchdog:** resets the whole system if Patroni misses keepalives; Linux watchdog device only (`/dev/watchdog` by default, `softdog` recommended); modes `off`, `automatic`, `required`; expires 5 s before `ttl` by default. Without it, a crashed or hung Patroni, a slow Postgres shutdown or a paused VM can leave several primaries running. The page says nothing about containers or several instances per host. | `https://patroni.readthedocs.io/en/latest/watchdog.html` |
| **REST API:** the documentation says `/primary` (and `/`, `/read-write`) returns 200 only when the node runs as primary with the leader lock. **The source is looser:** outside pause, `RestApiHandler.do_GET` returns 200 whenever `ha.is_leader()` is true, without checking Postgres's role, so it also answers 200 while Postgres is promoting or down within `primary_start_timeout`; the JSON body carries `role` and `state`, which a client can check. `/leader`, `/replica` (with `?lag=`), `/sync`, `/async`, `/health`, `/liveness` (503 if the loop has not run for `ttl` on a primary), `/readiness`. `is_leader` compares the time of the last successful lock update plus `ttl` with the clock. | `https://patroni.readthedocs.io/en/latest/rest_api.html`; `is_leader` in `patroni/ha.py` |
| **REST API auth:** `restapi.authentication` protects unsafe endpoints with basic auth; `allowlist` limits who may call them; TLS and `verify_client` optional. The read endpoints are not protected. `POST /failsafe` is checked against `allowlist` too (only the member-address check is skipped), so a replica must allow the pair nodes. | YAML configuration page (REST API section); `check_access` and `do_POST_failsafe` in `patroni/api.py` |
| **A manual failover is not checked against `/sync`.** `RestApiHandler.is_failover_possible` requires the candidate to match `/sync` only for a switchover; a failover to a named candidate in synchronous mode is accepted. | `patroni/api.py` |
| **What `/config` can set under `postgresql`:** everything except `connect_address`, `proxy_address`, `listen`, `config_dir`, `data_dir`, `pgpass`, `authentication`, including keys that name commands (`callbacks`, `pre_promote`, `before_stop`, `recovery_conf`, `create_replica_methods` and each method's `command`, `bin_dir`, `bin_name`). A local key replaces the store's whole; local `parameters` are merged over the store's. `standby_cluster` is a top-level key in the defaults, so only the store sets it. | `_safe_copy_dynamic_configuration`, `_build_effective_configuration` and `__DEFAULT_CONFIG` in `patroni/config.py` |
| **Recovery commands from a member key:** when a copy follows a member, Patroni takes `restore_command` and `archive_cleanup_command` from that member's key data if present, over the local `recovery_conf`. | `build_recovery_params` in `patroni/postgresql/config.py` |
| **Recovery settings among the server parameters replace `recovery_conf`:** Patroni rebuilds `recovery_conf` from any recovery parameter (`restore_command`, `archive_cleanup_command`, `recovery_end_command` and others) found in `parameters`, so a local `recovery_conf: {}` alone does not stop `/config` setting them; they must be pinned among the local parameters too. | `ConfigHandler._adjust_recovery_parameters` in `patroni/postgresql/config.py` |
| **Clone source:** Patroni clones a new or reinitialized replica from a random running member tagged `clonefrom`, read from that member's key, before the leader. | `Cluster.get_clone_member` in `patroni/dcs/__init__.py`; `Ha.bootstrap`, `_do_reinitialize` in `patroni/ha.py` |
| **`POST /reinitialize`** wipes and reclones a replica's data directory. | `Ha.reinitialize` in `patroni/ha.py`; `remove_data_directory` in `patroni/postgresql/bootstrap.py` |
| **A changed `postgresql` section of `/config` is applied after the HA cycle,** so a cycle acts on the previous one; global settings (`pause`, `synchronous_mode`, `failsafe_mode`, `check_timeline`, `maximum_lag_on_failover`) apply at the start of the cycle. | `Patroni._run_cycle` in `patroni/__main__.py`; `global_config.update` in `Ha._run_cycle`, `patroni/ha.py` |
| **Patroni reads etcd serializably** by default, so it can read a lagging member's state. | `Etcd3Client.range` in `patroni/dcs/etcd3.py` |
| **Failsafe checks the members named in `/failsafe`,** which the leader writes from the members with keys at the time, not a configured list. | `_failsafe_config`, `check_failsafe_topology` in `patroni/ha.py` |
| **In pause with no view of the store, `/primary` answers 200 for any Postgres running as primary,** lock or not. | `RestApiHandler.do_GET` in `patroni/api.py` |
| **With `use_pg_rewind` and both `remove_data_directory_*` off, Patroni neither rewinds nor reclones a diverged copy;** it leaves it in recovery. | `can_rewind_or_reinitialize_allowed` in `patroni/postgresql/rewind.py` |
| **Credentials:** `authentication.superuser`, `replication`, `rewind` (with `sslmode`, `sslcert` and others); the replication and rewind users are created only when Patroni runs `initdb`. `pg_hba` and `pg_ident` lists generate the files unless `hba_file` or `ident_file` is set. `use_unix_socket` and `use_unix_socket_repl`. `pgpass` must be writable. | YAML configuration page |
| `config_dir` (defaults to the data directory, must be writable) and `custom_conf` (used instead of `postgresql.base.conf`, included from its location, not monitored or backed up). Without `custom_conf`, `postgresql.conf` is renamed to `postgresql.base.conf`. | YAML configuration and Patroni configuration pages |
| **Memory:** Python 3.11+ under `vm.overcommit_memory=2` can hang on thread creation; 4.1.1+ starts every thread at startup; set `MALLOC_ARENA_MAX=1` and `PG_MALLOC_ARENA_MAX=` (empty); `thread_stack_size` default 512kB. No published resident-size figure. | `docs/index.rst` at v4.1.5 (the documentation's front page) |
| Packaging: PGDG apt ships `patroni 4.1.5-3.pgdg13+1` for Debian trixie; Debian itself ships 4.0.7. Without `python3-etcd` apt satisfies the store dependency with `python3-consul`. PGDG has no Alpine packages and Alpine 3.25 has no `patroni` package; PyPI `patroni[etcd3]==4.1.5` installs on Alpine with no compiler. | `apt-cache policy` and `apt-cache depends` in `postgres:18`; `apk search` in `postgres:18-alpine`; local builds, below |

**Could not verify:** how Patroni behaves with the watchdog inside a container
(the documentation is silent; not tried, since the design leaves it off);
whether the restore command from a leader's member key or `standby_cluster`
actually runs on a live copy before the daemon can stop it (spec H0 item 16);
whether `standby_cluster` set in `/config` converts a running cluster in place
(the standby cluster page describes configuring one, not converting); exactly
what Patroni does in pause mode with a restored stale `/leader` (spec H0 item
14).

## Local checks, 2026-12-14

`scripts/ha-h0/patroni-local.sh`, Docker Desktop 28.4 on Apple silicon
(arm64, 8 GB VM), etcd 3.6.17 run as ADR 0024 F3 runs it (TLS,
`--client-cert-auth`, authentication on, a `root` user from a certificate),
Patroni 4.1.5, Postgres 18.7. Two complete runs on the Debian image
(`postgres:18.7` plus PGDG `patroni` and `python3-etcd`, Python 3.13), 21
then 23 checks passed, none failed. Timings are from the second run, with the
first in brackets where it differed.

1. **Patroni against 0024's etcd.** Gateway `authenticate` with a client
   certificate whose common name is `pg-shop-node-a`: HTTP 400. With a
   certificate with no common name (`O=hobby-patroni`) and a password: 200.
   Patroni then ran with that certificate and a password user.
2. **Per-project roles.** node-a's Patroni user could not write
   `members/node-b`, `/config`, `/hobby/v1/patroni/blog/leader` or
   `/hobby/v1/nodes/node-a/x`. Patroni ran normally with `/config` read-only,
   written first by `root`.
3. **Upgrade path.** A data directory created by the stock image, with 100
   rows and `hobby_replicator` created by hand, was taken over by Patroni as
   primary in 2 s, every row present. `config_file` and `hba_file` pointed
   into `config_dir`. `postgresql.conf`, `pg_hba.conf` and
   `postgresql.auto.conf` in the data directory had the same SHA-256 before
   and after. The only new file in the data directory was
   `patroni.dynamic.json` (and `postmaster.pid` while running). `/history`
   showed Patroni had started it in recovery and promoted it: the take-over
   moves the copy to the next timeline.
4. **Second node and sync.** node-b cloned and streamed in 4 s and was the
   synchronous standby 3 s (9 s) later: `synchronous_standby_names` was
   `"node-b"`, `/sync` was `{"leader":"node-a","sync_standby":"node-b"}`.
   REST: node-a `/primary` 200, `/replica` 503, `/sync` 503, `/leader` 200;
   node-b the reverse, `/sync` 200. `POST /restart` without the password: 401.
   node-b's data directory held `standby.signal` and `patroni.dynamic.json`.
5. **Primary killed** (`docker kill`). node-b answered `/primary` 200 41 s
   (39 s) later, with all 300 acknowledged rows. node-b's checkpoint showed
   the next timeline. node-a, started again, rejoined as a replica in 5 s.
6. **etcd stopped, failsafe off.** The primary stopped answering `/primary`
   200 after 23 s (25 s); its log read `Demoting self (offline)` and
   `demoted self because DCS is not accessible and I was a leader`, and
   `pg_is_in_recovery()` was true. With etcd back it was primary again within
   1 s.
7. **Patroni frozen with `SIGSTOP` on the primary.** The other node was
   promoted 37 s (42 s) later. The frozen side's Postgres still answered
   `pg_is_in_recovery() = false` and accepted a commit with
   `synchronous_commit = local`: two primaries. After `SIGCONT` its Patroni
   demoted it and (first run) ran `pg_rewind` as `hobby_replicator`; the
   commit made on the frozen side was not in the final data.
8. **Eject.** After the HA container stopped, the stock image (`postgres:18.7`,
   its own entrypoint) started the same data directory as a primary with all
   301 rows. A replication slot for the other member (`node_b`) was left in
   it.
9. **Memory.** Patroni's resident set: 41.7, 41.7, 41.7 and 41.8 MB per copy
   across the two runs (the 2026-12-09 measurement on Patroni 4.1.5 with
   Python 3.13.5 from PyPI was 40.9 MB).
10. **etcd stopped, failsafe on.** `/failsafe` listed both members. With etcd
    stopped the primary was still primary 45 s later, read-write. With the
    other member also stopped it stopped being primary 9 s later.

**The Alpine image** (`postgres:18.7-alpine` plus Patroni 4.1.5,
`python-etcd` 0.4.5, `psycopg` 3.3.10 and their dependencies from PyPI into a
venv, Python 3.14.11) built without a compiler. Its run stopped at check 3:
Patroni refused etcd's certificate with `CERTIFICATE_VERIFY_FAILED ...
Missing Authority Key Identifier`. The script's throwaway certificates had no
`authorityKeyIdentifier`; the Debian image's Patroni accepted them, the
Alpine one's does not. So **every certificate the authority signs must carry
`authorityKeyIdentifier`** (the spec lists it among the changes to ADR 0024).
The script now adds it. The next run stopped at the same place on a second
strict check, `CA cert does not include key usage extension`: **the CA
certificate must carry critical `basicConstraints` and `keyUsage`
(`keyCertSign`, `cRLSign`)** as well. With both, the whole script ran on the
Alpine image, **23 checks passed, none failed** (run of 2026-12-14, after a
first full run whose check 7 froze Patroni before the other member was back
in `/sync`, so Patroni rightly promoted nobody; the script now waits for
`/sync` first). Differences from the Debian runs:

- Patroni's resident set was **53.6 to 53.9 MB** per copy (Python 3.14 in a
  venv with `psycopg[binary]`), against 41.7 MB on Debian.
- The standby was promoted 23 s after the primary's container was killed
  and 33 s after its Patroni was frozen; the primary demoted 14 to 16 s after
  etcd stopped. These are within the same `ttl` and `loop_wait` bounds as the
  Debian runs; where in the loop the fault lands decides the number.
- Check 7 again showed two primaries for a while: the frozen side's Postgres
  accepted a local commit after the other was promoted, and after `SIGCONT`
  Patroni demoted it.

**With this design's configuration** (a third Debian run, 2026-12-14:
`use_pg_rewind: false` in `/config` and locally, both
`remove_data_directory_*` false, no `bootstrap` section, no rewind
credentials): 26 checks passed, none failed.

- The take-over of the stock data directory worked with no `bootstrap`
  section (3 s).
- After the primary's container was killed (node-b promoted after 25 s),
  the old primary rejoined as a streaming replica without a rewind: it had
  not written past the fork.
- After Patroni was frozen on the primary and the other node promoted
  (32 s), the frozen side took a local commit; on `SIGCONT` Patroni demoted
  it and left it in recovery, not streaming, with that commit still in its
  data directory. Postgres logged `new timeline 5 forked off current
  database system timeline 4 before current recovery point`. Its
  `/replica` still answered 200 with an empty `replication_state`: `/replica`
  reports a running replica, not a streaming one.
- The daemon's procedure, run by the script (stop, `pg_basebackup` from the
  leader into a new directory in a one-off container, `standby.signal`,
  move the old directory aside and the new one in, start): Patroni started
  on the result as a streaming replica, and the aside was there.
- Patroni's resident set: 41.3 and 41.7 MB.

## The other tools, briefly

- **pg_auto_failover** (PostgreSQL licence, v2.2, 2025-04-03): a monitor that
  is one more Postgres with an extension, deciding beside etcd, and not
  itself replicated by the tool. Its degrade rule is the one Patroni's `/sync`
  ordering also implements.
- **stolon** (Apache-2.0): latest release v0.17.0 on 2021-09-03. Not
  maintained, and it brings its own proxy beside ours.
- **CloudNativePG** (Apache-2.0): a Kubernetes operator. Cannot run without
  Kubernetes, which the root `CLAUDE.md` rules out.
- **Built into the daemon:** the 2026-12-09 design. Four reviews, 17 blocking
  problems, most in areas Patroni handles (the spec's last table maps each
  one).

## Where this points

Patroni 4.1.5 on the fleet's etcd, in an image built from each resource's own
image, with `/config` written only by the authority, `failsafe_mode` on, the
watchdog off and a small guard in the daemon instead, rewind off with
diverged copies set aside, every command-bearing `postgresql` key pinned
locally, and routing by Patroni's `/primary` health endpoint with its body
checked. The spec's H0 lists what is still to
run.
