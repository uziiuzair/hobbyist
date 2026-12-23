---
title: CLI reference
description: Every verb the hobby binary accepts, with its flags and what it talks to.
sidebar:
  order: 1
---

<p class="state state--running">checked against the binary in CI</p>

Every verb below appears in `printHelp` (`packages/cli/src/cli/main.ts`). A
script in `site/scripts/check-cli-reference.mjs` runs in CI and fails if this
page lists a verb the binary does not have, omits one it does, leaves out a
flag a verb's `parseArgs` spec accepts, or leaves an exit code defined in
`packages/cli/src/cli/exit.ts` out of the table at the bottom.

Three conventions apply throughout:

- **`<target>`** is `project` when the project holds exactly one resource, and
  `project/resource` otherwise. In a directory linked with `hobby link`, a verb
  given no target acts on the linked project, and a bare name is tried first as
  one of that project's resources (see `hobby link` below).
- **`--json`** is accepted by every command that returns data, and prints the
  same object the human output was rendered from, so the two cannot drift.
  Under `--json`, a failure is one JSON line on stderr in the daemon API's own
  envelope, `{"error":{"code","message","hint"}}`, whatever raised it; the
  exit code is the same as without the flag. A daemon that cannot be reached
  has the code `daemon_unreachable`.
- **`--help`** (or `-h`) after any verb prints that verb's usage lines and exits
  0, the same text `hobby help <verb>` prints. `-h` is the only short flag:
  any other single-dash token (`-j`, `-x`) is a usage error, never a target.

A malformed `hobby.json` (the per-directory config `hobby link` writes) is a
usage error naming the file's absolute path and the parse error, from every
verb, since every verb reads it.

### `hobby help [verb]`

The full usage with no argument, or the lines for one verb. `hobby <verb>
--help` is the same thing.

### `hobby version`

This binary's version, and the daemon's. They can differ when the CLI talks to
a remote box (`hobby login`), which is why both are printed. A daemon that
cannot be reached is reported as such with exit 0: the question has an answer
without one. Accepts `--json`, which gives `{ cli, daemon, daemonReachable }`
with `daemon` null when nothing answered or the daemon predates the
`GET /v1/version` route.

## Host and daemon

### `hobby setup [--no-org | --org <name> --addressing <tailnet|domain|local> [--hostname <name>]]`

The first-run wizard, and the command to change its answers later. It asks
whether this box should have an Organization and, if so, how the box is
reached: over Tailscale when it finds a tailnet signed in, at a custom domain,
or by local names such as `studio.localhost` that only this machine can open.
The answers are saved to `config.json` in `HOBBY_HOME`, mode `0600`.

Typing `hobby` with nothing after it starts the same wizard, but only at a
terminal and only when `HOBBY_HOME` does not exist or is empty. In a script or
a pipe, on any box that already has state, and on a machine that is logged in
to another box, bare `hobby` prints help and exits `2` as it always has.

Run it again at any time: it shows what is recorded and asks before changing
anything. Nothing is written unless every question was answered.

To run it without a terminal, answer with flags. `--no-org` sets up a box for
your own projects. `--org <name>` with `--addressing tailnet`, `domain` or
`local` records an Organization; `--addressing domain` needs `--hostname`.
With no terminal and no flags it exits `2` rather than wait for input.

**What it does not do.** It records that an Organization is wanted and does
not create one: `hobby create org` does, once the daemon is running, and uses
the name recorded here when given none. It does not install
Tailscale, check the DNS record it prints, or issue a certificate. It does not
run the host checks `hobby init` runs.

Accepts `--json`, with the flag form, and prints what it saved.

### `hobby init`

Prepares the host. Creates `~/.hobby`, checks that Docker is reachable, and
inspects the filesystem for reflink support and the host networking Caddy would
need. Warns rather than failing on either.

It then checks what `hobby daemon` is about to do, and says `host is ready`
only when the daemon would start (`runPreflight`,
`packages/cli/src/daemon/preflight.ts`; `preflightBlockers`,
`packages/cli/src/cli/output.ts`):

- Every port the daemon binds, on the address it binds it on: `proxyPort` on
  the resolved `proxyHost`, and `apiPort` (the daemon API, which also serves
  Studio), `httpPort` and `queuePort` on loopback. With Caddy enabled, 80 and
  443 as well. Each line reads `free`, `already in use`, or `cannot bind
  (EADDRNOTAVAIL)` for an address this machine does not have. `studioPort` is
  no longer checked; nothing listens on it.
- `proxyHost`, resolved exactly as the daemon resolves it: `tailnet` with no
  tailscaled, or a hostname that does not resolve, is reported with the
  daemon's own refusal.
- Whether a daemon already holds the machine-wide lock
  (`/tmp/hobby-daemon.lock`). If one does, init names its pid and
  `HOBBY_HOME` and ends with `nothing to start`, since the ports it found
  in use are that daemon's.
- What Studio exposes: `served on 127.0.0.1:<apiPort>, loopback only` and
  how to reach it off the box, or `published by caddy at https://<host>`
  when `caddyStudioHost` is set.
- Free space. Under a gigabyte, a note that a snapshot or a build is likely
  to hit `no space left on device`.

A taken port or an unusable `proxyHost` prints `host is not ready` and exits
`4`; the lines above it say which. Nothing is bound or started.

It refuses a `HOBBY_HOME` so deep that the daemon's socket path
(`$HOBBY_HOME/hobby.sock`) would exceed 103 bytes, the most a unix socket path
can hold on macOS, and says what the length is and to use a shorter
`HOBBY_HOME`. `hobby daemon` makes the same check before it binds.

Accepts `--json`.

### `hobby init project <name>`

**Planned, not built.** Will start a project from the current folder and write
its `hobby.json`. Today it prints that it is not built and exits `7`. Bare
`hobby init` is unaffected.

### `hobby daemon`

Runs the daemon in the foreground. It owns all state and all lifecycle, listens
on a unix socket for the CLI and MCP, and on loopback TCP for Studio. Only one
may run at a time, and that is enforced rather than assumed.

The Postgres proxy runs as its own process, which the daemon starts the first
time and adopts on every later start, so restarting the daemon (SIGTERM,
Ctrl-C, `hobby daemon restart`) leaves open database sessions up. Under the
shipped systemd unit SIGTERM is a full stop instead (`HOBBY_SIGTERM=stop`),
because systemd sends the same SIGTERM for `systemctl stop` and `systemctl
restart`; there, `hobby daemon restart` is the restart that keeps sessions. If
the proxy process dies while the daemon runs, the daemon starts a new one. A
restart after an upgrade that changed the proxy's code restarts the proxy too,
which ends its sessions, and the daemon's log says so. Its own log is
`~/.hobby/proxy.log`. `HOBBY_PROXY_MODE=in-process` runs it inside the daemon
instead, as before.

Takes no flags.

### `hobby daemon restart`

Restarts the daemon and keeps the proxy process and its open sessions. It asks
the running daemon for a restart (a request file naming its pid, then
SIGTERM); the daemon shuts down as on any restart and exits with code 75, which
the systemd unit's `RestartForceExitStatus=75` turns into a new start, and the
new daemon adopts the proxy. It waits for the new daemon and prints its pid.
With no supervisor to start one (a `hobby daemon` you ran by hand), it says so
and exits non-zero; start `hobby daemon` again and it adopts the proxy. It acts
on this machine's processes, so it has no API route and no MCP tool.

Takes no flags.

### `hobby daemon stop`

The full stop: the daemon stops its resources as on any shutdown, and stops
the proxy process too, ending every proxied session. With no daemon running,
it stops a proxy left behind by one. Run it before leaving hobby for good, so
nothing keeps the proxy's port. It acts on this machine's processes, so it has
no API route and no MCP tool.

Takes no flags.

## Projects and resources

### `hobby new <name> [--empty] [--pin] [--on <node>] [--extension <ext>...] [--setting <name=value>...]`

Creates a project, puts a `postgres` resource named `primary` in it, boots that
database once so it is initialised, and prints a connection string. The new
database is then left `sleeping`, deliberately: a clean stop is what keeps its
first real start out of crash recovery (`createPostgres`,
`packages/pg/src/postgres.ts`). The first connection wakes it.

`--empty` creates the project with nothing in it.

`--on <node>` is for a box in a [fleet](#fleets): the node to make it on, by
label or id. Only the box you are on works for now; naming another is refused
(exit `4`), telling you to run it there. `hobby create project` takes it too.

`--pin` creates the project pinned, so it never auto-sleeps, the same state
`hobby pin` puts an existing project in. Without it the project takes the
box-wide `sleepAfterSeconds` at the moment it is created; see
[configuration](/docs/reference/configuration/#settings) for what that means
when the default later changes.

`--extension <ext>`, repeatable, declares an extension and creates it during
that first boot (`CREATE EXTENSION IF NOT EXISTS ... CASCADE`), so it costs no
extra start. An extension the image does not ship is refused, naming the
image, and nothing is left behind. See `hobby pg ext` below.

`--setting <name=value>`, repeatable, declares a Postgres server setting, so
the first boot already runs with it. Only allowlisted settings are accepted;
see `hobby pg config` below. `pg_stat_statements` needs
`--setting shared_preload_libraries=pg_stat_statements` in the same command.

Accepts `--json`.

### `hobby ls`

Every project, with every resource and its sleep state. A released project is
still listed, marked `(released, not managed)`. A pinned project is marked
`(pinned)`, and one whose idle threshold differs from the daemon's default is
marked `(sleeps after Ns)`; a project on the default says nothing. A branch
is marked with the project it came from, `(branch of blog)`, and with its
expiry when it has one, `(branch of blog, expires in 6d)`; in `--json` these
are the project's `parentId` and `expiresAt`. An `undeployed` app or worker is
marked `(no code yet)`.

A Postgres line ends with how to reach it, `connect: hobby connect
<project>/<name>`, rather than a port. The container's own host port is in
`--json` as `config.hostPort`, and only there: a connection to it bypasses the
wake router, so it fails while the database sleeps and an idle session on it
is terminated by hibernation. Dial the proxy (the connection string `hobby
connect` prints) instead.

A resource whose last automatic wake failed is marked with when the daemon
will try it again and a short form of the error. Until then a connection or
request is answered with an error instead of starting it again. The wait
starts at 30 seconds and doubles with each failure in a row, up to 15 minutes.
A successful wake resets it. `hobby wake` retries at once, and `hobby logs`
shows why the start failed.

```
blog  (pinned)
  primary  postgres  running  connect: hobby connect blog/primary
  site     app       sleeping  site.blog.example.com
  api      app       failed  api.blog.example.com  (wake refused, retry in 3m 12s: docker start failed)
```

The port is the resource's own host port, allocated from a range that tells
you the kind: 15432 to 25432 for postgres, 25433 to 35432 for apps, 35433 to
45432 for workers. See
[port allocation](/docs/reference/configuration/#port-allocation).

With `--json`, the same thing is the resource's `wakeRefusal` field:
`{ failures, retryAt, lastError }`, or `null`.

Accepts `--json`.

### `hobby create <postgres|app|worker> <name> --project <p>`

Creates a resource row with no code deployed to it, resting in the state
`undeployed`. Deliberately takes no `--port`: a port describes code that does
not exist yet.

Accepts `--json`.

### `hobby create project <name> [--empty] [--pin] [--on <node>] [--extension <ext>...] [--setting <name=value>...]`

The same command as `hobby new <name>`, under the name the newer commands
use. Same flags (`--empty`, `--pin`, `--on`, `--extension`, `--setting`), same output,
same exit codes. `project` has to be the first word after `create`.

Accepts `--json`.

### `hobby create org [name] [--admin-name <name>] [--admin-email <email>] [--password-stdin]`

Gives this box its Organization. A box has one, or none: with none it is a
box for your own projects, exactly as it always was, and with one it has
people, each with a role an admin decides.

Run it in a shell on the box itself. It talks to the daemon over the unix
socket only, and refuses to run while this machine is logged in to another
box. A second `hobby create org` is refused, exit `4`. There is no command to
go back to no Organization.

If the box has no admin yet, it creates one first, asking for a name, an
email and a password the way `hobby auth admin create` does. With no name it
offers the one `hobby setup` recorded. With no terminal it needs the name,
and on a box with no admin `--admin-name`, `--admin-email` and
`--password-stdin`.

Accepts `--json`, which prints `{ org: { id, name, slug }, admin }`, with
`admin` null when one already existed, and never a password.

What exists after it: people are added, made and unmade admins, given
access and removed in Studio, by an admin. Access is a role (developer,
viewer or member), which projects it covers, and for a developer whether
secrets and running code are included. A developer or a viewer uses Studio. A member can sign in and reach nothing
in the control plane. Apps are not built, so there is nothing for them to open
yet.

### `hobby pg create --project <p> <name> [--extension <ext>...] [--setting <name=value>...]`

The explicit form, for creating a second database. An alias for
`hobby create postgres`, not a second implementation. `--extension` and
`--setting` work as they do on `hobby new`.

Accepts `--json`.

### `hobby pg ext [ls|add|rm] <target>`

The extensions a postgres resource declares, and what its database actually
has installed, with versions.

```
hobby pg ext blog                     # same as: hobby pg ext ls blog
hobby pg ext add blog pg_trgm hstore  # declare, then CREATE EXTENSION IF NOT EXISTS ... CASCADE
hobby pg ext rm blog hstore           # undeclare only
```

`ls` and `add` wake a sleeping database, because only a running Postgres can
say what it has installed. The daemon's session does not count as activity,
so the database sleeps again on its usual schedule. `add` applies the whole
declared list, which also recreates a declared extension someone dropped by
hand. `ls` lists such an extension as declared but not installed.

An extension the image does not ship is refused, the error names the image,
and the declaration is left unchanged. The image is box-wide today
(`HOBBY_IMAGE`); choosing one per project is issue #2.

`rm` never drops anything. `DROP EXTENSION` also drops whatever depends on
the extension, columns included, so run it from psql if you mean it.

Extensions live in the data directory, so they survive sleep, branches,
snapshots and `hobby eject` with nothing re-applied.

An extension that only works with a preloaded library (`pg_stat_statements`
in the stock image) is refused by `add` until the library is in
`shared_preload_libraries`, and the error prints the `hobby pg config set`
that adds it. `ls` marks one that is installed while its library is not
preloaded. `pg_cron` is refused outright: its jobs run only while the
database is awake.

In a linked directory, `hobby pg ext add <ext>` with one argument acts on the
linked project. Accepts `--json`.

### `hobby pg config [ls|set|unset] <target>`

Postgres server settings for a postgres resource, from an allowlist.

```
hobby pg config blog                                  # declared settings; never wakes anything
hobby pg config ls blog --all                         # plus every allowed setting, range and default
hobby pg config set blog shared_buffers=256MB work_mem=16MB
hobby pg config set blog shared_preload_libraries=pg_stat_statements
hobby pg config unset blog work_mem                   # back to the Postgres default
```

Settings are passed to Postgres as server arguments (`postgres -c
name=value`) and never written into `postgresql.conf` or
`postgresql.auto.conf`, so the data directory stays plain. That means every
change replaces the container, even for a setting Postgres could reload:

- **Asleep:** the container is replaced and nothing is woken. The settings
  take effect on the next wake.
- **Awake:** the database is restarted, which is a pause of a second or two.
  A pinned project needs `--allow-pause`, as `hobby branch` does. A database
  with a query or transaction running is waited for, then refused if it stays
  busy. If Postgres will not start with the new settings, the previous ones
  are restored and it is started again, and the error carries its log lines.
  Sessions open at the restart end. A new connection made during it, through
  the proxy on any of its paths (plain, TLS, the serverless driver), waits
  for the restarted database instead of being refused, for up to the wake
  timeout (`HOBBY_WAKE_TIMEOUT_MS`), and gets the error if it does not come
  back.

Anything not on the allowlist is refused, and so is a value outside its
range. `shared_preload_libraries` accepts `pg_stat_statements` and
`auto_explain`. `pg_prewarm` is left out (ADR 0020: autoprewarm made the first
queries after a wake slower), and `pg_cron` is refused because its schedule
silently stops while the database sleeps; worker cron triggers wake what they
run instead. A setting that belongs to a library (`pg_stat_statements.max`,
`auto_explain.log_min_duration`) needs that library preloaded.

Branches and snapshot restores carry the settings. `hobby reset` takes the
parent's, as it takes the parent's data. `hobby eject` writes them into the
compose file's `command:`.

In a linked directory the target can be left out. Accepts `--json`.

### `hobby branch <project> <name> [--allow-pause]`

Makes a new project, `<name>`, from a copy of `<project>`'s Postgres data, so
you can experiment against real data without risking it. On a filesystem with
reflinks (XFS, ZFS, APFS) the copy is instant; on ext4 it is a real copy, and
the command says so.

The branch gets its own container, port, network and data directory, and keeps
the source's database user and password, which live inside the copied data. It
starts asleep, like `hobby new`, and is never pinned, whatever the source was.

An asleep source is copied as it is. An awake one is paused for the length of
the copy and then resumed, and the command prints how long the pause was. A
pinned source that is awake is refused unless you pass `--allow-pause`, because
pinning it said it must stay up. A project holding apps, workers or queues
cannot be branched yet. Remove a branch with `hobby rm`.

The branch records which project it came from, which is what `hobby reset` and
`hobby diff` use. `--expires <duration>` (for example `7d`, `36h`, `1d12h` or
`90m`) gives it an expiry: once that time has passed, the daemon deletes the
branch on its next sweep, but only while it is asleep and unpinned. A pinned or
awake branch is skipped, with a line in the daemon log, and deleted once it is
neither. Branches do not expire unless you ask.

Accepts `--json`.

### `hobby reset <branch> [--allow-pause] [--yes]`

Replaces the branch's data with a fresh copy of its parent's current data, the
way Neon resets a branch from its parent. Everything written to the branch is
lost, so it asks you to type the branch's name, as `hobby rm` does; `--yes`
skips the prompt. The branch keeps its name, port, container and resources, so
anything pointed at it keeps working; its database user and password become the
parent's, which live inside the copied data.

The parent is copied exactly as `hobby branch` copies a source: asleep as it
is, awake paused for the copy and resumed. The branch is then stopped for the
swap and started again if it was running, and both pauses are printed. A pinned
parent or branch that is awake is refused unless you pass `--allow-pause`. A
branch with a session in use is refused rather than cut off. Refused too: a
project that was not made with `hobby branch` (or was branched before hobby
recorded parents), a branch whose parent has been removed, and a branch whose
postgres resources no longer match its parent's by name. The old data is kept
beside the new until everything has come back up, and its path is printed if
anything did not. Accepts `--json`.

### `hobby expire <branch> <duration>`

Sets when the daemon may delete a branch, counted from now: `hobby expire
blog-exp 7d`. `hobby expire <branch> --never` clears it. Only a project made
with `hobby branch` can expire. The same skip rules as `hobby branch --expires`
apply: a pinned or awake branch is never deleted by its expiry. Accepts
`--json`.

### `hobby diff <branch>`

Compares the branch's database schema with its parent's and prints a unified
diff per postgres resource. `hobby diff <project> <other>` compares any two
projects, with lines only in `<other>` marked `+`. Each schema comes from
`pg_dump --schema-only` run inside the database's own container, and resources
are matched by name; one that exists on only one side is listed, not compared.

It wakes every database it compares that is asleep, and says so on stderr.
They go back to sleep after the usual idle time: the dump itself is invisible
to the activity check, so a diff does not keep anything awake. Exits 0 whether
or not anything differs. Accepts `--json`, which gives each resource's status,
its diff text and its hunks as data.

### `hobby rm <target> [--yes]`

Destroys a resource, or a project, with confirmation. `--yes` skips the prompt.
Every image tag an app or worker built goes with it, not only the one it was
last serving from, and the resource's now-empty directory under
`projects/<project>/<resource>/` is removed (a worker's deliberately kept
`do/` and `state/` are not, so its directory stays while they do). Accepts
`--json`, which prints `{ deleted: true }`.

## Code

### `hobby deploy [path]`

Builds what is in the directory and serves it. The kind is detected from the
contents: a `Dockerfile` means an [app](/docs/guides/apps/), a `wrangler.toml`,
`wrangler.jsonc` or `wrangler.json` means a [worker](/docs/guides/workers/).
Both present is an error rather than a guess.

| Flag | What |
|---|---|
| `--project <p>` | Which project it belongs to |
| `--name <n>` | The resource name. For a worker it defaults to the manifest's `name`, as wrangler names it, then to the directory |
| `--port <n>` | The port your process listens on inside the container. Apps only. On a redeploy it replaces the stored port |
| `--env-file <f>` | Variables from a dotenv file, replacing the resource's current set |
| `--env K=V` | One variable, repeatable. Wins over the same key in `--env-file` |
| `--dockerfile <f>` | The Dockerfile, relative to `[path]`, when it is not `<path>/Dockerfile`. Apps only |
| `--build-arg K=V` | A `docker build --build-arg`, repeatable, persisted for redeploys. Apps only |
| `--context <dir>` | The build context when it is not `[path]`: a workspace root the worker's install needs. Workers only |
| `--database <r>` | A Postgres resource in the same project to bind as `DATABASE_URL` (apps) or the `DB` hyperdrive binding (workers). On a redeploy it replaces the stored binding |
| `--kind app\|worker` | Only needed when the directory is ambiguous |
| `--verbose` | Print the build output on stderr when the build succeeds too |
| `--json` | Machine-readable output |

The URL printed is the one that answers: `https://<hostname>` when Caddy is
on, otherwise `http://<hostname>:<httpPort>` on the daemon's own HTTP router,
which is the only listener on a box with Caddy off (the default). The daemon
computes it and returns it as `url` on the create and deploy responses.

When a build fails, its output is printed on stderr as a block before the
error, which then points at it. A successful build is quiet unless
`--verbose` is passed. After a successful deploy the newest three image tags
under the resource's repository (`hobby/<project>-<resource>`, workers with a
`-worker` suffix) are kept for rollback and older ones removed.

Redeploying an app that is awake starts the new version beside the old one
and moves traffic only once it answers; the old one drains for
`deployDrainMs` (10 seconds) and is then stopped, and the app stays awake. If
the new version fails to start, the old one keeps serving and the deploy
fails. An app that is asleep is replaced in place and left asleep. See
[Apps](/docs/guides/apps/#redeploying-a-live-app).

Redeploying a worker that is awake holds new requests, lets the ones in flight
finish (up to `deployDrainMs`), stops the old version, starts the new one and
then serves the held requests from it, so no request fails; it stays awake. If
the new version fails to start, the old one is started again and serves them,
and the deploy fails. A worker that is asleep is replaced in place and left
asleep. See [Workers](/docs/guides/workers/#redeploying-a-live-worker).

A deploy that had to create its project and then fails before putting a
resource in it removes that project again, so a refused name or a build error
does not leave an empty project behind. A project that did get a resource,
even a `failed` one, is kept for the retry.

`[path]` is the build context for an app, so a monorepo deploys each app from
the root with `--dockerfile` and `--name`. For a worker, `[path]` is the
directory holding the wrangler manifest and `--context` is the root to install
from. A redeploy that names none of these keeps the Dockerfile, build args and
context the resource was last built with. Build arg values are redacted on
every API response, like env values, but they are baked into the image by
whatever `ARG` reads them, so they are not a place for a secret.

Without `--project`, the project is the one this directory is linked to
(`hobby link`), and failing that the directory's own name.

A worker deployed with neither `--env` nor `--env-file` takes its secrets from
a `.dev.vars` beside its manifest when there is one, the same file
`wrangler dev` reads. Either flag replaces that outright. A redeploy with no
variables given keeps what the resource already has. Only a count is printed.

### `hobby env set|ls|unset <target>`

Variables and secrets on an app or a worker after it exists, over
`POST /v1/resources/:id/env`. Nothing is rebuilt: the values are read at the
next start. A resource that is running is stopped so the next request wakes it
with the new values, and the command says so.

```sh
hobby env set blog/web API_KEY=sk-... MODE=prod
hobby env set blog/web --env-file .env.production   # merged in, under any K=V given
hobby env ls blog/web                               # names only, never values
hobby env unset blog/web MODE
```

In a linked directory the target can be left out: `hobby env set K=V`,
`hobby env ls`, `hobby env unset K`. A worker's `ls` also lists the names from
`[vars]` in its wrangler config, apart, since those live in the file and
`unset` cannot remove them. A postgres has no variables to set and is refused.

Values are never printed by any of the three, and the daemon redacts them on
the wire, so there is no path from the CLI or MCP back to a value once set. Set
a variable again to change it. Accepts `--json`.

A worker deploy prints one `ignoring <key>: <reason>` line for every key in
the wrangler manifest that hobby read and did not act on, on the first deploy
and on every redeploy, and includes the same list as `ignored` under `--json`.
The reasons live in `IGNORED_WITH_REASON` (`packages/worker/src/manifest.ts`);
the [workers guide](/docs/guides/workers/) lists the ones that come up most.
An app deployed with `--kind app` from a directory that also holds a wrangler
manifest gets a note on stderr that the manifest, including its `vars`, is not
read.

## Lifecycle

### `hobby projects`

Project names, one per line. On a box in a [fleet](#fleets) it lists every
project in the fleet with the node it is on, says when that node is not
answering, and names any whose ownership is in conflict. If the fleet's index
cannot be read, it lists this box's own projects, says why, and exits `1`.
Signed in to a box as a person, a fleet-wide list is refused. `hobby ls`
stays about this box, with resources and sleep states. Accepts `--json`.

### `hobby connect <target>`

Opens `psql` against a Postgres resource. The connection string never becomes an
argv element: credentials are passed through the child's environment, so nothing
reading a process list can see the password.

`--json` prints `connectionString` and, when the daemon has a tailnet address,
`tailnetConnectionString`.

If `psql` is not on `PATH`, the connection string is printed instead, with a
hint on installing it (`brew install libpq` and link or add it to `PATH` on
macOS, `apt install postgresql-client` on Debian and Ubuntu), and the exit
code is 1.

In a [fleet](#fleets), a project on another node is not opened: you get the
node and its address, never a password, and exit code 1. Run the command on
that node.

### `hobby sleep <target> [--force]`

Stops the resource now, rather than waiting for it to go idle. Refused while
the resource is in use: a database with a running query or an open session
(proxied or direct), a worker with a queue batch in flight or an alarm due
within 30 seconds. `--force` stops it anyway and reports what it interrupted;
an interrupted queue batch is redelivered. Accepts `--json`.

### `hobby wake <target>`

Starts it now. Rarely necessary: a resource wakes by itself when something
connects, which is the whole point. `wake` is for when you want it warm before
something else needs it, or when its last wake failed, you have fixed the cause,
and you do not want to wait for the daemon's own retry (see `hobby ls`). Accepts
`--json`.

### `hobby pin <project>`

Stops this project ever being put to sleep automatically. Useful for the one
thing on the box that has to answer instantly, or anything whose first request
genuinely cannot afford to wait.

Pinning is per project, not per box, so pinning your status page does not keep
nine other projects awake with it. It wakes nothing: a project with anything
asleep is told `pinned: it will not sleep once woken`, and the first
connection still pays the cold start. Accepts `--json`.

### `hobby unpin <project> [--sleep-after <seconds>]`

Lets it sleep again. Without the flag it goes back to the box-wide default,
meaning the daemon's: the CLI sends no value and the daemon fills in its own
`sleepAfterSeconds`, so the result does not depend on the environment the
CLI happened to run in.

If the daemon's default is itself "never sleep", `unpin` refuses rather than
writing a value that would make it a no-op reporting success, and asks you for
an explicit number.

Accepts `--json`.

:::note
`sleep` and `wake` act on something right now. `pin` and `unpin` change what
the hibernator is allowed to do from now on. Different tense, different verb.
:::

### `hobby allow [ls] <project>`

Shows which client addresses the Postgres proxy accepts for this project's
databases. With no allowlist (the default) it is any address that can reach
the proxy, which is what `proxyHost` decides.

### `hobby allow add <project> <address|cidr>...`

Restricts the project to these IPv4 or IPv6 addresses and CIDR ranges, plus
the box itself. Entries are stored canonical, so `192.168.1.7/24` is shown and
removed as `192.168.1.0/24`. The list covers every postgres in the project,
over plain TCP, TLS, cancel requests and the serverless driver's `/sql` and
WebSocket endpoints. A refused client gets `FATAL 28000` naming the project
and its address (HTTP 403 on `/sql`), and never wakes a sleeping database.

Connections from the box itself are always accepted: loopback, and the
docker gateway addresses its own apps and workers dial. A change applies to
the next connection; sessions already open are not ended. `hobby branch`
copies the list to the branch. Refusals are logged in the daemon log, at
most one line per address per minute. Accepts `--json`.

The proxy judges the address of the TCP connection it accepted. A tunnel or
forwarder on the box (an SSH tunnel, `tailscale serve`) makes every client
look like loopback, and loopback is always accepted.

### `hobby allow rm <project> <address|cidr>...`

Removes entries. Removing the last one leaves the project accepting this box
only, never every address. Accepts `--json`.

### `hobby allow off <project>`

Lifts the restriction: any address that reaches the proxy may connect again.
Accepts `--json`.

### `hobby logs <target> [--tail N]`

Tails the resource's logs.

## Queues

### `hobby queue ls [project]`

Every queue, with depth, oldest message age, its bound consumer (or a note that
it has none), dead letter queue and retention. Under a queue with a consumer, a
second line shows the tuning in force: batch size and timeout, retries, retry
delay.

### `hobby queue create <name> --project <p>`

A queue with no consumer bound yet. Bind one through a worker's own
`wrangler.toml`.

### `hobby queue peek <target> [--limit n]`

The oldest messages, **without leasing them**, so looking does not change what
the consumer will receive. A message out with the consumer is marked `leased`,
one not yet visible is marked `delayed` with the time until it is, and a dead
letter says how many deliveries failed before it landed.

### `hobby queue send <target> <json>`

Enqueues one message. Works on Linux and macOS, unlike
[producing from inside a container](/docs/guides/queues/#the-linux-producer-gap).

### `hobby queue purge <target> [--yes]`

Deletes every message, with confirmation.

### `hobby queue rm <target> [--yes]`

Destroys the queue, with confirmation.

### `hobby queue set <target> --retention <seconds>`

Changes how long messages are kept, from 60 seconds to 14 days, and echoes the
value applied. Applies to every queue, including dead letter queues and queues
with no consumer.

## Cron triggers

### `hobby cron ls [project]`

Every worker cron trigger (`[triggers] crons` in the wrangler manifest), with
when it next fires and when it last did. One project when named, or the
linked one; every project with at least one schedule otherwise. Read-only:
the schedules come from each worker's manifest at deploy time, and the daemon
fires them (`packages/cli/src/daemon/crons.ts`). Accepts `--json`.

## Connecting from another machine

These are the commands that make the CLI work from your laptop against a box.
See [ADR 0018](/docs/decisions/0018-the-cli-talks-to-a-remote-daemon/) for the
reasoning, and [the remote guide](/docs/guides/remote/) for a walkthrough.

### `hobby login <url>`

Exchanges the operator password for an API token and stores it. Every command
afterwards runs against that box instead of the local socket.

```sh
hobby login https://your-box.tailnet.ts.net
```

The password is read without echoing and never becomes a command-line argument.
`--name` labels the token, so you can tell one machine's from another's when
revoking; it defaults to your hostname.

It refuses to send a token to a plain `http://` origin unless it is loopback. A
token can create and destroy every database on the box, and that is not a thing
to send in cleartext.

A wrong password is `invalid credentials`, exit 1. Failures are throttled per
address with a doubling backoff, and inside that window the daemon answers
`429` rather than `401`, so the CLI prints the daemon's own `too many attempts,
retry in Ns` (code `too_many_attempts`, also exit 1) instead of calling a
password wrong that may well be right.

### `hobby logout [url]`

Forgets a remote on this machine. The token stays valid on the box until you
revoke it there with `hobby token rm`, and the output says so. Accepts
`--json`, which prints `{ forgotten, tokenStillValid: true }`.

### `hobby auth signin <url> [--name <name>]`

The same command as `hobby login <url>`: same prompt, same `--name`, same
token, same output.

### `hobby auth signout [url]`

The same command as `hobby logout [url]`.

### `hobby auth whoami`

Says who this machine is acting as, and on which box. Until people can sign
in as themselves there is one answer to "who", the box operator, so today this
is a quick way to see whether your commands go to this machine or to a remote.
Accepts `--json`, which prints `{ principal, remote }`, with `remote` null on
a machine with no remote.

### `hobby auth admin create [--name <name>] [--email <email>] [--password-stdin]`

Creates an admin account on this box: a person who signs in to Studio with an
email and a password of their own. The first one also creates the box's
account database, `identity.db`, beside `state.db` in `HOBBY_HOME`.

Run it in a shell on the box itself. It talks to the daemon over the unix
socket only, and refuses to run while this machine is logged in to another
box. There is no way to create an admin over the network, with any
credential.

At a terminal it asks for a name, an email and a password (12 characters or
more, typed twice, never shown). With no terminal, pass `--name` and
`--email`, and `--password-stdin` to have the password read as one line from
stdin. Accepts `--json`, which prints `{ admin: { id, name, email } }` and
never the password.

Nothing existing changes. The box password set by `hobby studio passwd` and
every token from `hobby login` keep working exactly as before.

### `hobby auth admin passwd [--email <email>] [--password-stdin]`

Sets an admin's password, for the admin who has lost theirs. Run it in a
shell on the box itself: nobody can reset an admin's password over the
network, not another admin and not the box password. It asks which admin by
email, then for the new password twice. That admin is signed out everywhere.

### `hobby auth admin make [--email <email>]` and `hobby auth admin unmake [--email <email>]`

Makes someone who already has an account an admin, or takes admin away from
one, from a shell on the box. Admins normally do this in Studio, on the
People screen. These are for when no admin can: the only one has left, or
nobody can sign in.

The person is signed out so the change takes effect. The last admin cannot be
unmade (exit `4`). Someone who has not set a password yet cannot be made an
admin.

Two things hold wherever the change is made. The box password and tokens made
with it cannot make, unmake or remove an admin over the network, so a leaked
one cannot create an admin that outlives it. And someone just unmade as an
admin cannot have their password reset by link for a day.

Both ask for the email at a terminal, and accept `--email` and `--json`.

### `hobby remote ls`

Which boxes this machine is logged in to, with the current one marked.

Set `HOBBY_REMOTE=<url>` to aim a single command at a different one without
changing the default.

### `hobby link <project>`

Writes the project name into the `hobby.json` in the current directory, so
commands run from there default to it and stop needing `--project`.

```sh
cd ~/code/blog
hobby link blog
hobby create worker api      # no --project needed
hobby deploy                 # into blog, not into a project named after the directory
hobby logs                   # blog's one resource, or an ambiguity error naming them
hobby logs api               # blog/api: a bare name is first a resource of the linked project
hobby sleep other            # a project named other, since blog has no resource called that
```

Three things follow from a link, in `packages/cli/src/cli/commands.ts`:

- `hobby deploy` and the `create` verbs use it when `--project` is absent.
- `connect`, `sleep`, `wake`, `logs`, `pin`, `unpin`, `allow`, `eject`, `adopt`,
  `snapshot` and `snapshot ls` act on it when given no target
  (`targetOrLinked`).
- A bare name is resolved against the linked project's resources before it is
  read as a project name (`resolveTarget`). `project/resource` never consults
  the link.

`hobby rm`, `hobby snapshot restore`, `hobby snapshot rm` and the `queue`
verbs still take their target explicitly: the first three are destructive or
take a second positional, and a queue target names a queue, not a project.

An explicit `--project` or an explicit target always wins over the linked one.
The project must already exist: link checks, rather than writing a file that
points at nothing.

### `hobby token create <name>`

Issues an API token. **Local only**, over the unix socket, so tokens are minted
by someone with shell access to the box rather than by anyone already holding
one. Shown once and never recoverable: only an argon2id hash is stored.

### `hobby token ls`

Names, creation dates, and the last six characters of each token, which is
enough to match one against a value a machine is holding without the file
containing anything usable.

### `hobby token rm <name>`

Revokes it. Any machine holding it is locked out on its next request. Accepts
`--json`, which prints `{ revoked: name }`.

## Updating

### `hobby update`

Moves the checkout to the newest release tag and rebuilds it by re-running
`install.sh`, which is the same path a fresh install takes.

```sh
hobby update           # update to the newest tag
hobby update --check   # print the newest tag and change nothing
```

The checkout it updates is `HOBBY_SRC_DIR` when set, otherwise the checkout
the `hobby` launcher runs from (a hand install's clone, or the web installer's
`~/.hobby/src`). `--check` exits `6` when a newer release exists and `0` when
you are current, so a script can test it without parsing.

Accepts `--json`: `--check` and "already on" both print
`{ current, latest, updateAvailable }` (`current` is null on a checkout that
is not on a tag), and an update prints `{ updated: true, from, to }`, both as
tags, or a short commit for a checkout that was not on one.

It refuses if the checkout has *tracked* modifications rather than discarding
them. Untracked files do not block it, which matters because `bun install`
leaves a `bun.lock` in every built checkout. If the rebuild fails it says the
checkout has already moved, because believing you are still on the old version
would be worse than the failure. Restart the daemon afterwards.

:::caution[On v0.1.0-alpha.1, use the installer instead]
`hobby update` in alpha.1 counted untracked files, so it refuses on any box
that has ever been built. Re-run the install one-liner once to get past it:

```sh
curl -fsSL https://hobby.sh/install | bash
```

That does the same work and is safe to re-run. Every version after alpha.1
updates normally.
:::

## Studio

### `hobby studio`

Prints the Studio URL and opens it. Prints the public host instead of the
loopback URL when one is configured through Caddy. Accepts `--json`, which
prints `{ url }` and opens nothing.

### `hobby studio passwd`

Sets the operator password. The prompt never echoes. A password shorter than
12 characters is refused before the confirm prompt, and nothing is changed.

## Agents

### `hobby mcp`

Serves the [MCP tools](/docs/reference/mcp/) over stdio, for an agent client
to start as a subprocess. It talks to this box's daemon over the unix socket
and never to the remote from `hobby login`
([ADR 0018](/docs/decisions/0018-the-cli-talks-to-a-remote-daemon/)); when a
remote is active it says so on stderr. stdout carries the protocol, so the
verb prints nothing else there. It starts without a daemon, and each tool call
then fails with the daemon-unreachable error. It exits when the client closes
its stdin. Registering it with a client:

```sh
claude mcp add hobby -- hobby mcp
```

## Snapshots

A snapshot is a copy of a whole project's data, taken on this box. It is local:
it does not survive losing the disk, and the command reminds you of that. There
is no point-in-time recovery (see ADR 0016).

### `hobby snapshot <project> [--allow-pause]`

Takes a snapshot. The project is held asleep for the length of the copy, so
nothing can wake it halfway through, and whatever was running is started again
afterwards. A pinned project that has something running is refused unless you
pass `--allow-pause`, because pinning it said it must stay up; if it holds only
Postgres, `--online` (below) snapshots it without stopping anything. Prints the
snapshot's id.

Accepts `--json`.

### `hobby snapshot <project> --online`

Takes a snapshot with no pause at all, for a project whose resources are all
Postgres; a project with an app, worker or queue is refused, because their
state has no online copy mechanism. A running database is copied with
Postgres's own online backup, `pg_basebackup`, run inside its container, and a
sleeping one is copied as it rests. Nothing is stopped, so a pinned project
needs no `--allow-pause`, and the two flags cannot be combined.

A database restored from an online snapshot runs recovery on its first start,
replaying the write-ahead log that came with the backup, before it accepts
connections. Each database is consistent on its own; two databases in one
project are copied one after the other rather than at one instant. There is
still no point-in-time recovery.

Accepts `--json`.

### `hobby snapshot ls <project>`

The project's snapshots, newest first. Snapshots outlive their project, so this
still works after the project is deleted. Accepts `--json`.

### `hobby snapshot restore <project> <id> [--as <name> | --in-place] [--allow-pause] [--yes]`

Without `--in-place`, restores into a new project, `<project>-restored` or the
name given with `--as`, and leaves the original untouched.

`--in-place` replaces the project's own data and keeps its connection strings.
The snapshot is copied first while the project stays up, then the project is
stopped, the data swapped, and whatever was running started again. The old data
is kept until everything has come back, and its path is printed if anything did
not. It asks you to type the project name unless `--yes` is given, and it
refuses if the project's resources have changed since the snapshot. It restores
data, not configuration.

Accepts `--json`.

### `hobby snapshot rm <project> <id> [--yes]`

Deletes one snapshot, with confirmation. `--yes` skips the prompt.

## Moving a database in

### `hobby import <project> [--from-file <path> | --from-env <NAME>] [--resource <name>] [--schema <s>]... [--exclude-schema <s>]... [--strict]`

Copies an existing Postgres database (Neon, Supabase, RDS, a server on your
laptop, anything this box can reach) into a Hobbyist project, with stock
`pg_dump` and `pg_restore`. The project, and a postgres resource named
`primary`, are created when they do not exist. `--resource` names the postgres
resource to import into, created when absent. An existing database must be
empty: an import never restores over data, and there is no flag that makes it.

The connection string is a password, so it is never an argument (an argument
lands in shell history and in the process list). It is read from stdin by
default, with a hidden prompt on a terminal or from a pipe; from a file with
`--from-file`; or from an environment variable with `--from-env`, which takes
the variable's name.

```sh
hobby import shop                                  # prompts, input hidden
op read op://dev/neon/url | hobby import shop      # from a pipe
hobby import shop --from-file ~/.config/neon-url   # chmod 600 first
hobby import shop --from-env NEON_DATABASE_URL --schema public
```

`--schema` keeps only the named schemas (repeatable, `pg_dump` patterns), and
`--exclude-schema` leaves some out. With `--schema`, the source's extensions
that this box's image ships are copied too, into their own schemas. `--strict`
restores in one transaction, so any error rolls the whole restore back; without
it, `pg_restore` restores everything it can and the errors are summarised.

`pg_dump` runs inside a container from the target's own image, so it cannot
dump a server newer than that image's Postgres; that is refused before
anything is copied, as are extensions the image does not ship. `sslmode` in the
connection string is honoured. Prints tables, rows (estimated by `ANALYZE`),
bytes, the duration and any restore errors. Exits 1 when `pg_restore` reported
errors, like `pg_restore` itself. The guide is
[Move a database into Hobbyist](/docs/guides/import/).

Accepts `--json`.

## Leaving

### `hobby eject <project> [--release]`

Emits a `docker-compose.yml` plus the data. `--release` also stops Hobbyist
managing the project.

### `hobby adopt <project>`

Manages a released project again.

## Organizations

`hobby create org` (above) and the People screen in Studio are built. Apps
are not: everything under `hobby add` is planned.

### `hobby add`

Lists what can be added to an organization. Today that is a list of planned
names (`mail`, `drive`, `chat`, `meet`) and a plain statement that none is
built. Exits `0`. Accepts `--json`, which prints `{ planned, built }`.

### `hobby add <capability>`

**Planned, not built.** For a planned name it prints that it is not built and
exits `7`. On a box with no Organization it says that first, and points at
`hobby create org`, still with exit `7`. Any other name is a usage error,
exit `2`.

## Fleets

Several boxes joined into one fleet (ADR 0024) are being built. Making the
fleet's authority, inviting a box, joining it, and making joined boxes voters
in the fleet's index are built, and so is the index of which box has each
project, so a project name is unique across the fleet. Commands are not passed
on to another box yet, a joined box's certificates are not renewed yet, and a
box cannot leave or be removed yet: those come in later phases.

On a joined box, making or deleting a project needs the fleet's index: while
it is out of reach both are refused, and everything already running carries
on. A command for a project on another box is refused, saying which box has
it.

### `hobby fleet init --name <fleet> --host <dns name>`

Run on the box that will be the fleet's authority, a Linux box installed
with `./install.sh --fleet-authority` (as root), which puts Headscale, etcd
and tailscale on it as system services and runs the daemon in authority
mode. It refuses a box that is not Linux, is missing those services (exit
`2`), or already has a project, an Organization or a fleet (exit `4`).

It checks that `<dns name>` resolves, and warns, without stopping, when it
cannot confirm the name points at this box (behind a provider's NAT it
often cannot tell). It makes the fleet's two certificate authorities under
`$HOBBY_HOME/fleet/authority/ca/`, writes Headscale's config and restarts
it, brings the box onto the fleet's mesh, starts etcd as the fleet's only
voter with authentication on, and publishes the first fleet document,
signed by the fleet's certificate authority, with this box as its only
member. It prints the fingerprints, the mesh address, etcd's address and
the fleet listener's address (`https://<mesh address>:7438`).

Last it prints the fleet's **recovery key**, once. It is kept nowhere: not on
this box, not on any other. Write it down somewhere safe. Without it the
fleet's exports cannot be opened, and a lost authority cannot be rebuilt.
With `--recovery-key-out <file>` the key is written to that new file (mode
`0600`, in the format the `age` command reads) instead of the terminal.

Headscale gets its certificate from its built-in ACME, which needs
`<dns name>` to point at this box and port 443 open to the internet. With
`--tls-cert <file> --tls-key <file>` it uses that certificate and key
instead, which must name `<dns name>`.

If a step fails, it says which and exits non-zero. Running it again with the
same `--name` and `--host` carries on from that step, and a recovery key
already made is not made again. Another name or host, or a fleet whose steps
are all done, is refused (exit `4`). Works on the box itself only, like
`hobby create org`. Accepts `--json`, which needs `--recovery-key-out`, since
the key never goes into JSON.

### `hobby fleet invite [--expires 1h] [--no-vote] [--identity]`

Run on the fleet's authority. Makes an invite for one box and prints its
**join token** once. The token works once, and only until it expires: an
hour by default, or what `--expires` says (minutes, hours or days, such as
`30m` or `2d`, from 5 minutes to 7 days). The authority keeps only a hash of
its secret, so a lost token is replaced by a new invite, never shown again.
With `--out <file>` the token is written to that new file (mode `0600`)
instead of the terminal. Move it to the new box as a file, never through a
chat. `--no-vote` records that the box should never vote in the fleet's
index (voting is not built yet). `--identity` lets a box that has an
Organization join as the fleet's identity node; without it such a box is
refused, and joining with an Organization needs a later identity phase, so
it is refused for now either way. Works on the authority itself only.
Accepts `--json`, which needs `--out`, since the token never goes into JSON.

### `hobby fleet join --token-file <file> [--name <label>]`

Run on a box installed with `./install.sh --fleet`, which puts tailscale and
etcd on it. It brings the box onto the fleet's private network with the
token, checks that the authority it reaches is the one the token names (its
certificate must come from the fleet's certificate authority in the token),
and gets the box's own certificates and the fleet's signed member list.
`--name` is the label people see for the box; it defaults to the box's host
name and must be unique in the fleet. It refuses a box that is already in a
fleet, is a fleet's authority, or has an Organization (exit `4`). If the
box's tailscale is logged in to another network, it refuses (exit `4`)
rather than move it off; `--replace-tailnet` logs it out first.

If the authority refuses the join (the label or a project name is taken,
the invite expired or was used, among others), it lists every reason, takes
the box off the network and undoes what the join wrote, and the invite is
spent: ask for a new one. If a step fails for any other reason, it says which
and exits non-zero, and `hobby fleet join --resume` carries on from that
step with the same invite. After joining, `hobby create org` is refused on
the box. Works on the box itself only. Accepts `--json`.

### `hobby fleet status`

Shows the fleet this box is in: each member, its role in the fleet document,
whether its etcd is a voter, a learner or not running, whether it is healthy,
and why a node that could vote does not (it joined with `--no-vote`, it has no
direct path to a voter, it was demoted, or it waits for a second node). On the
authority it also shows a voter change left half done, the voters that have
not got the latest peer revocation list, the last two-voter windows, and when
each of the box's fleet certificates expires. From the index it adds how many
projects each node has, nodes not heard from lately, names in conflict, names
that went missing and were put back, records this box has no project for, and
whether the data folder belongs to this node. Works on the box itself only.
Accepts `--json`.

### `hobby fleet reconcile [--apply]`

Compares this box's projects with the fleet's index now, which the box also
does by itself at start and once a minute: missing records and names are put
back, and records with no project here are removed. If there is
more than one such record, and they are over half of the box's records or the
box has no projects at all, it lists them and leaves them, since that usually
means the box is looking at the wrong data; `--apply` removes them. Refused when the
data folder does not belong to this node. Works on the box itself only.
Accepts `--json`.

### `hobby fleet names repair [--yes]`

Run on the fleet's authority. Points every project name at the node that has
the project, and settles names in conflict. It prints every change first and
asks you to type `repair`; anything else changes nothing and exits `1`.
`--yes` skips the question. It does only what it printed: if the index changed
in between, it stops. With `--json` and no `--yes` it prints the plan and
changes nothing. Works on the box itself only.

### `hobby fleet voters promote`

Run on the fleet's authority. The authority does this by itself once a
minute; this runs it now. Voters are added two at a time, so the count stays
odd (one, three, five at most): both nodes start etcd as learners, and once
both have caught up they are promoted one after the other. If either does not
catch up or a promotion fails, both are taken out again. Prints the nodes
promoted and how long the fleet had two voters, or why no node qualifies.
Works on the box itself only. Accepts `--json`.

### `hobby fleet voters demote <node>`

Run on the fleet's authority. Stops `<node>` (a label or node id) voting.
To keep the count odd it first promotes a node that qualifies in its place,
or, with none, demotes a second voter too. etcd's `member remove` comes first,
then the node's etcd is stopped and its data removed, then its peer
certificate is revoked and the list sent to every voter. The node stays out of
voting until `hobby fleet voters allow <node>`. The authority is always a
voter. Works on the box itself only. Accepts `--json`.

### `hobby fleet voters allow <node>`

Run on the fleet's authority. Lets a demoted node vote again; the next
promotion pass may pick it. Works on the box itself only. Accepts `--json`.

### `hobby fleet authority export --out <file>`

Writes everything the authority holds to `<file>`, which must be a new file
given as an absolute path: both certificate authorities and their keys, the
authority's certificates, the fleet document, a copy of Headscale's database
and its keys, the box's Tailscale state and a snapshot of etcd, in one tar
encrypted to the fleet's recovery key (mode `0600`). Open it with
`age -d -i <recovery key file> <file> | tar -x`. Restoring an authority from
it is not built. Works on the authority itself only. Accepts `--json`.

## Exit codes

Seven codes a script can branch on. The mapping from the daemon's error codes to
these lives in one table, `EXIT_CODE_BY_ERROR` in `packages/cli/src/cli/exit.ts`,
which TypeScript refuses to compile if the daemon grows an error code with no
exit code.

| Code | Means | Daemon error codes that produce it |
|---|---|---|
| `0` | Success | |
| `1` | The daemon tried and the operation did not succeed | `wake_failed`, `wake_timeout`, `not_ready`, `runtime_unavailable`, `unauthorized`, `forbidden`, `too_many_attempts`, `disk_full`, `unknown_kind`, `internal` |
| `2` | Usage: something you typed, or wrote in a Dockerfile or wrangler manifest, has to change | `usage`, `invalid_name`, `ambiguous_target`, `build_failed`, plus an unknown flag or a missing argument caught before any request is made |
| `3` | Not found | `project_not_found`, `resource_not_found`, `not_found` |
| `4` | Conflict: the name or state is already taken | `name_taken`, `conflict`, and `hobby init` when a port the daemon needs is taken or `proxyHost` cannot be bound |
| `5` | The daemon could not be reached at all | none: this is a client-side condition, the socket refused or does not exist |
| `6` | `hobby update --check` found a newer release. Not a failure: `0` from the same command means you are current | none |
| `7` | The command is planned and not built yet. Nothing was done. `hobby --help` lists these under "planned, not built" | none: this is decided before any request is made |

A daemon that cannot be reached says so and suggests `hobby init` then
`hobby daemon`, rather than failing with a bare status. Two verbs return `1`
for a reason of their own rather than through that table: `hobby snapshot
restore` when something that was running did not come back on the restored
data, and a confirmation prompt that did not match.
