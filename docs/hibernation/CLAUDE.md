# `docs/hibernation/` idle detection and sleep

**Status:** BUILT, and in daily use. `startHibernator`
(`packages/cli/src/daemon/hibernator.ts`) sleeps idle resources on a
per-project threshold; `hobby pin` and `hobby unpin [--sleep-after N]` set it
over `POST /v1/projects/:name/sleep-policy`. See the 2026-10-30 amendment at
the end for what the threshold means and where it comes from. The body below
is the original scope guard, kept as written.

The sleep half of the pair the proxy completes. Watches instances, notices when
nothing has been connected for a while, and stops them.

## Why bother, given nobody is billed

Scale-to-zero on a managed platform exists to reduce a bill. Here there is no
bill, so the reason is different and still good: on a single small box, the
difference between five sleeping Postgres instances and five running ones is the
difference between a machine that works and one that swaps itself to death.

**We want the behavior, not the meter.** There is no usage accounting, no CU-hour
equivalent, and no billing subsystem. See `docs/decisions/0004`.

## In scope

- Activity tracking per instance, **read from the proxy**, which is on the path
  for every connection and therefore already knows the live connection count for
  free. `pg_stat_activity` is consulted once immediately before stopping, purely
  as a guard against someone who connected directly to the container, and to
  refuse sleeping mid-transaction
- The idle threshold, its default, and how a user overrides it per instance
- Graceful stop: refusing to sleep mid-transaction, draining cleanly
- Never sleeping instances that are pinned awake
- Interaction with backups, since a backup job must not be interrupted by a sleep
  and must not itself count as activity that prevents sleeping forever

## Out of scope

- Waking anything. The proxy wakes. This component only ever sleeps things.
- Container mechanics, which is `engine/`

## Reference point

Xata's CNPG scale-to-zero sidecar polls cluster activity every minute and runs in
under 15MiB of memory and 0.05 CPU. That is the cost envelope to stay inside. A
watcher that is itself a meaningful load has defeated its own purpose.

## Decisions made

- **Event-driven, sourced from the proxy.** No polling loop asking Postgres
  whether anyone is around. The proxy knows, because it is the thing they connect
  through. Zero cost, exact, and it removes the poll-interval tuning problem.
- **The pooler question is mostly dissolved.** Sleep triggers on zero live
  proxied connections for T seconds, so a pooler holding an idle connection
  correctly keeps the instance awake while it holds it, and stops mattering the
  moment it disconnects. What remains is deciding whether an *idle* proxied
  connection should eventually be evicted, which is a different and smaller
  question.

## Open questions

- Should a long-idle proxied connection be closed so the instance can sleep? A
  developer who left `psql` open on Friday should not keep a database awake all
  weekend, but killing connections is rude and surprising.
- What is the default idle threshold, and is it the same for a database someone
  is actively developing against as for one serving a deployed app?

## Amendment, 2026-10-30: what is built, and what the threshold means (issue #72)

**Built.** `startHibernator` (`packages/cli/src/daemon/hibernator.ts`) ticks
over every `running` resource, reads idle time from the proxy's
`ActivityTracker` (`packages/cli/src/daemon/context.ts`), asks the resource's
kind handler for its pre-sleep guard (`ResourceKindHandler.guard`: the
postgres guard is one `pg_stat_activity` query, the worker guard refuses when
a Durable Object alarm is about to fire, the queue consumer guard refuses
mid-batch), and stops what passes. A queue resource is exempt by kind: it
holds no process. `packages/cli/test/hibernator.test.ts` covers the schedule
against a fake clock. The open questions above about evicting a long-idle
proxied connection and about a development-versus-production default are
still open.

**The threshold is per project, and it is copied, not referenced.** The
hibernator reads `project.sleepAfterSeconds` and nothing else
(`hibernator.ts`, the `sleepAfterSeconds === null` and `idleSeconds <
sleepAfterSeconds` checks). The box-wide `sleepAfterSeconds` from
`HOBBY_SLEEP_AFTER_SECONDS` or `hobby.json` is written into the project row
once, by `createProjectRoute` (`packages/cli/src/daemon/routes.ts`), when the
request names no threshold of its own. So:

- Changing the box-wide value and restarting the daemon changes nothing for
  projects that already exist. The QA pg and ops lanes created a project under
  `HOBBY_SLEEP_AFTER_SECONDS=20`, restarted at 600, and watched it sleep at
  about 25 seconds with `hobby ls --json` still reporting 20.
- `hobby unpin <project> --sleep-after N` (`setSleepPolicyRoute`, the same
  file) is how an existing project's threshold changes; `hobby pin` writes
  `null`, which is the hibernator's word for never.
- `HOBBY_SLEEP_AFTER_SECONDS=null` means projects created from then on are
  born pinned. Any other non-number is refused by `envInteger`
  (`packages/core/src/config.ts`) rather than becoming `NaN`, which issue #71
  found had silently turned hibernation off.

This is a documentation note, not a behaviour change. Reading the box-wide
value live would be a different design (a project with no threshold of its
own inheriting the box's), and nobody has asked for it; if someone does, it
is a small change in `hibernator.ts` and a migration question for the
`projects` table, and it should get its own issue rather than slipping in
here. The configuration reference
(`site/src/content/docs/docs/reference/configuration.md`) now says all of
this where the setting is documented.

## Amendment, 2026-10-30: direct sessions, manual sleep, and a log line per sleep (issues #70, #73, #160, #162)

- **An idle direct session counts as presence (#70).** `checkActiveQuery`
  (`packages/pg/src/activity-guard.ts`) used to count only non-idle backends,
  so a GUI client or a pooler connected straight to the container's port and
  idle between queries was terminated mid-session, while the "In scope" list
  above promised the guard protected exactly that person. It now counts every
  client backend that is not hobby's own: the daemon's connections (the
  guard, the readiness probe, the SQL route, the size query) set
  `application_name = 'hobby'` and are excluded. This is the same reading a
  proxied idle session already got, since the hibernator requires zero
  proxied connections before it consults the guard at all. The cost is the
  one the "Open questions" below already name: a session left open keeps the
  database awake until it closes.
- **Queue deliveries, cron firings and alarms are activity (#160).**
  `queueDeliverFn` (`packages/cli/src/daemon/queues.ts`) touches the
  consumer's idle clock after each delivered batch, `server.ts` touches it
  after each cron firing and whenever the alarm mirror finds an alarm due.
  A consumer fed one message every 12 seconds no longer sleeps and pays a
  cold start between every pair.
- **`hobby sleep` is guarded (#162, #73).** `stopResourceRoute`
  (`packages/cli/src/daemon/routes.ts`) runs the kind's guard (`guardFor`) and
  reads the proxied connection count before stopping. In use without
  `--force` is a `conflict` naming what would be interrupted; `--force` stops
  it and the response carries `endedConnections` and `wasBusy`, which the CLI
  prints on stderr. An `unreachable` guard does not block a manual sleep,
  unlike an automatic one.
- **One log line per sleep, wake and failed wake (#73).** The hibernator
  logs `project/name (kind) slept after Ns idle (threshold Ts)`; `buildWake`
  (`packages/cli/src/daemon/context.ts`) logs `woke in Nms` and, on failure,
  the redacted reason and how long automatic wakes are refused; a manual stop
  logs too. Previously the daemon printed its listen line and nothing else.

## Amendment, 2026-11-17: autoprewarm after a wake was measured and not built

Neon prewarms a compute's cache after a restart, and stock Postgres ships the
same idea (`pg_prewarm` with `autoprewarm`). It was measured on an M2 Pro with
plain containers, stopped and started the way the hibernator does, against a
1.5 GB database with 128 MB of shared_buffers. The full numbers and method are
in `research/2026-11-17-autoprewarm-after-wake.md`. In short:

- Time to ready did not change. The worker loads blocks after Postgres accepts
  connections.
- The first 100 queries after a wake got slower at the median, by about 40 to
  70 ms, because the worker competes with them. With the page cache warm,
  every run with autoprewarm was slower than every run without.
- About 170 ms was saved over 2,000 sequential lookups with the OS page cache
  warm, which is the normal state on one box. Nothing was saved with the VM
  cache dropped.
- The worker reports as `backend_type = 'autoprewarm worker'`, so it would
  never have kept a database awake through the guard.

The first queries after a wake are the ones the wedge is about, and they got
worse, so nothing was shipped. No server argument, no config and no compose
change exist for it. The research note says what measurement would reopen
this: a Linux box whose page cache has really been evicted between sleep and
wake.

Recorded as ADR 0020
(`docs/decisions/0020-no-autoprewarm-and-no-declared-roles-or-databases.md`).

## Amendment, 2026-12-02: a sleeping app is frozen, not stopped

Until now "asleep" meant one thing for every kind: the container is stopped
and the wake is a cold start. For an `app` it now means frozen by default.
The research is
`docs/compute/research/2026-08-23-sleep-is-a-policy-not-a-runtime.md`, filed
in August and neither built nor declined until this change.

**Built.** `ComputeRuntime` (`packages/core/src/runtime.ts`) has an optional
`freeze` and `thaw`, and `ContainerStatus` has `paused`. The docker runtime
(`packages/core/src/docker.ts`) implements freeze as `docker pause` followed
by `reclaimFrozen`, which writes the container's `memory.reclaim` from a
short privileged helper container, because the daemon may not be root and on
macOS is not on the machine that has the cgroup. The helper runs an image
already on the box, never a pull, and the only image `restContainer` offers
it is hobby's own Postgres image (`HobbyConfig.image`). The app's image is
never offered: the helper is privileged and mounts the host's cgroup tree,
and an app's image has only ever run unprivileged. On a box with no Postgres
image the reclaim is skipped. The reclaim is best effort: any failure, or no
image, leaves a correctly frozen container that holds its memory.

`restContainer` (`packages/app/src/app.ts`) is the one place an app's
container is put to rest, called by `stopApp` and by the end of
`createAppResource` and of an in-place `deployApp`. `startApp` calls
`thawIfFrozen` first and starts the container only when there was nothing to
thaw. The resource state is still `sleeping` and the wake still goes through
`startApp`, so the router, the wake holds, the CLI, Studio and MCP see no new
state.

**The switch.** `HobbyConfig.sleepMode` (`HOBBY_SLEEP_MODE`), `freeze` or
`stop`, default `freeze`. Box-wide, not per project or per resource. What a
wake does is decided by what the container is, not by the mode, so a box
switched to `stop` still thaws what it froze earlier.

**Only `app`.** Postgres always stops: a cleanly stopped data directory is
what branching and snapshots clone, and a frozen postmaster is not one. A
worker always stops: its runner flushes Durable Object storage on SIGTERM
(`docs/compute/CLAUDE.md`, issue #95), and nothing has measured a frozen
workerd.

**Fallbacks, each tested against the fake runtime**
(`packages/app/test/freeze.test.ts`):

- A freeze that fails stops the container instead. The app is still asleep.
- A thaw that fails stops the container and starts it cold.
- A frozen container does not survive the host or docker restarting. It
  comes back exited, and `startApp` starts it cold, as before.
- A runtime with no `freeze` stops.

**Four rules added after the review of PR #232, each with a test in
`packages/cli/test/hibernator-frozen.test.ts`:**

- The stop after a long sleep (`stopLongFrozen`,
  `packages/cli/src/daemon/hibernator.ts`) runs under the resource's own wake
  hold (`holdResourceWakes`, `packages/cli/src/daemon/context.ts`). A request
  that arrives while docker is stopping the container waits, then starts the
  app cold. `buildWake` reads that hold a second time after waking the bound
  database, so a stop that began during that wait is seen too.
- The hour belongs to one sleep. `AsleepEntry.wokenAt` holds the resource's
  `lastActiveAt`, which every wake writes, so an app that woke and slept
  again between two ticks starts a new hour.
- A release stops an app that is asleep frozen (`stopForRelease`,
  `packages/cli/src/daemon/routes.ts`). A frozen container still holds its
  published port, and the compose file's copy of the app could not bind it.
- `freezeStopAfterSeconds` in `hobby.json` must be a whole number of seconds,
  1 or more, or null (`sanitizeFileConfig`, `packages/core/src/config.ts`).

**Reconcile** (`packages/cli/src/daemon/reconcile.ts`) has a `frozen` bucket.
Docker reports a paused container as running and its published port still
accepts a connection, so without the bucket every frozen app was relabeled
awake at daemon start and never slept again.

**Docker's behaviour with a paused container**, read off Docker 29.4.0 on
2026-12-02 rather than assumed: `docker start` refuses it, `docker rm`
refuses it (the runtime's `remove` stops it and removes it again), and
`docker stop` ends it cleanly: the process ran its SIGTERM handler and exited
0, in 140ms.

**Measured, 2026-12-02.** A node HTTP fixture holding 60MB, not a Next.js
app, so these show the mechanism and are not a cold start benchmark.

| Box | Awake | Frozen | Wake to HTTP 200 |
|---|---|---|---|
| Apple Silicon Mac, Docker 29.4.0 in OrbStack, cgroupfs driver | 150MB | 516KB | thaw p50 40ms (n=5), cold start p50 181ms |
| Ubuntu 26.04, kernel 7.0, 23GB RAM, 8GB swap, Docker 29.6.2, systemd driver | 112MB | 1.3MB | thaw 113ms to 194ms (n=5) |

The Mac row ran the real `startApp` and `stopApp` against the real docker
runtime. The Linux row ran the same docker commands and the same reclaim
script by hand, not the compiled code. On both the woken process was the
same process and its clock matched the host.

**A frozen app keeps its database awake, for at most an hour.** A frozen app
keeps its sockets open, which includes its connection pool to a bound
database. Those connections go through the proxy (issue #53), so the proxy
counts them and the hibernator (`tick`,
`packages/cli/src/daemon/hibernator.ts`) never sleeps a database with a
connection open. A stopped app closed them and its database slept after the
threshold. The frozen process cannot run its own idle timers, and the proxy
cannot tell which connections are the frozen app's on macOS, where the
source address is the VM's gateway, so the connections cannot be closed from
outside while it stays frozen.

So sleep has a second stage. `stopLongFrozen` (same file) runs at the start
of every hibernator tick and, for a `sleeping` resource whose kind declares
`deepSleep` (`ResourceKindHandler`, `packages/core/src/kinds.ts`; only `app`
does, as `deepSleepApp`), calls it once the resource has been asleep for
`HobbyConfig.freezeStopAfterSeconds` (`HOBBY_FREEZE_STOP_AFTER_SECONDS`,
default 3600, `null` for never). `deepSleepApp` stops the frozen container
cleanly and leaves the app `sleeping`; its next wake is a cold start. The
stop closes the pool, and the database then sleeps on its own threshold as
it always did. The hour was chosen by the author on 2026-12-02, not
measured.

The clock is the daemon's own memory of when it first saw the resource
asleep, since the store records no time of sleep, so a daemon restart starts
every frozen app's hour again: later than an hour, never earlier. Each sleep
gets one attempt. A stop that fails is logged and not retried, and the app
stays frozen and wakeable. A project that is released or held by an
operation is skipped and tried again on the next tick. Tested in
`packages/cli/test/hibernator-frozen.test.ts`, against the fake runtime
only: the claim that the stop lets the database sleep rests on how a stopped
app behaved before this change, and was not run end to end with a real
database.

**Also not done:**

- No box without swap was tested. There the reclaim can push out file pages
  only, so a frozen app keeps most of its memory until the hour is up.
- No Next.js app, no app with a database, and nothing above one app at a
  time, on this change. The August research measured four frozen Next.js
  apps on a 1GB droplet.
- A pinned project's frozen app (one put to sleep by hand) is stopped after
  the hour like any other. Pinning says "never auto-sleep", and this is not
  the decision to sleep, only how deep an existing sleep is.
- No CLI, Studio or MCP surface shows frozen apart from `sleeping`.
