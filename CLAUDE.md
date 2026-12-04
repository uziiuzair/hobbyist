# Hobbyist

Read this first, every session. It is the standing context for the whole repo.

## What this is

**A self-hosted platform that feels like Neon and Supabase, on hardware you own.**

Managed platforms sell convenience: instant provisioning, branching, scale to
zero, a connection string that just works, a dashboard that makes a database
legible, a deploy that happens on push. Every primitive underneath that
convenience is already free and mature. The convenience itself is what people
pay for, and it is the only thing missing from the self-hosted world.

Hobbyist is that convenience layer. One command gives you a project with a
Postgres in it. A studio you would actually choose to open. Everything sleeps
when nothing is using it and wakes when something connects. It runs on one box,
with no Kubernetes, and you can walk away from it at any time with a single
command.

**One-liner:** Your stack. Your box. Their convenience.

### Two layers (ADR 0025, accepted 2026-12-02)

Since ADR 0025 that is the first of two layers, not the whole product.
**Hobbyist is the infrastructure a business runs on: easy to install, easy to
use, on hardware the business owns.**

| Layer | For | Wedge | Built? |
|---|---|---|---|
| Developer primitives: databases, workers, containers, queues | Developers | Everything that can sleep does, and wakes on demand | Yes |
| Business capabilities: identity, mail, drive, chat, meet | People who never open a terminal | Nothing is installed alone. Shared login is the floor, working together is the product | **Identity only.** A box can have an Organization, with admins, people and CLI access (`hobby create org`, the People screen). No apps, and Hobbyist is not yet the login for anything |

A box is **solo**, which is Hobbyist as described above, or it has **exactly
one org**. An org brings accounts, a portal, and a Studio where an admin adds
people and decides who can open what. Products need the org. A solo box has
none and loses nothing.

The business layer is **capabilities, not software**: `hobby add mail`, never
`hobby add roundcube`. Hobbyist offers a short catalogue, chooses the software
behind each entry, and writes an extension inside that software so the
products work together instead of sitting side by side. Identity is not a
product you add: the org is identity, and Hobbyist is the login for every
product over OpenID Connect (ADR 0026).

Do not describe any of the business layer as existing. The design and its
phases are in
`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`.

## The wedge

**Everything sleeps, and everything wakes on demand.**

This is the wedge of the developer layer, and every design decision in that
layer serves it. It is also the one thing no self-hostable alternative does:

- **Self-hosted Supabase never sleeps.** It is a large multi-container stack that
  runs at full cost whether or not anything is using it.
- **Xata's open-source scale-to-zero plugin cannot wake a database.** In their
  own words, it "can't handle reactivation because the cluster is no longer
  running once it's hibernated." Automatic reactivation on connection is what
  they kept in the paid cloud.
- **Coolify and Dokploy deploy apps well and do not sleep them.**

Sleep is what makes ten projects fit on one small box. Wake is what makes sleep
invisible. Neither is useful without the other, and the pair is the product.

When a feature of the developer layer conflicts with the wedge, the wedge
wins.

**Sleep is a property of a resource kind, not the identity of the project**
(ADR 0025). Some kinds are long lived, and a business capability is not
refused for being unable to sleep. In the business layer the tie-break is
working together: a product that cannot be made to work with the others does
not enter the catalogue.

## What this is not

This is **not a business.** Nobody is expected to pay. There is no cloud offering,
no hosted tier, no paid feature, no metering, no billing, and no roadmap toward
one. Nothing is held back behind a paid guard. The product exists so that people
who want this option have it, and we are happy knowing it helps people.

**We provide no warranty and take on no liability.** That is stated plainly in
the licence and it is not a throwaway. It is why we do not ship anything whose
failure mode is someone else getting owned or losing data quietly.

That not-a-business fact is load-bearing, not a disclaimer. It removes
multi-tenancy across owners, usage accounting, and quota enforcement from
scope, and those removals are what make the project buildable by one person.
ADR 0025 does not change it: an org adds people to one owner's box, it does
not add a second owner, and nothing in it adds a hosted tier, billing or
metering.

What ADR 0025 does change is the audience. People who never see a terminal
will use what Hobbyist installs, so copy, error messages and the portal are
product surface, and an org's accounts are a security boundary we own.

**Success metric:** the author is still using it daily in six months. That is the
only one. Stars, forks and issue count are noise. For the business layer the
same test has a deadline: if, six months after the first real capability
ships, the author is not using an org on his own box daily, the catalogue is
deleted and the project stops at identity and the developer layer.

## Assets

| Asset | Value | Status |
|---|---|---|
| Domain | `hobbyist.sh` | Owned |
| NPM namespace | `@hobby.sh/*` | Owned. Registry showed the scope unclaimed as of 2026-08-06 |
| Repository | `github.com/uziiuzair/hobbyist` | Live, `main` |
| CLI binary | `hobby` | The primary user-facing entry point |
| Parent | Ooozzy Ltd (product studio) | This is studio infrastructure, not a studio product |

Six packages under the namespace:

```
@hobby.sh/core     Project and Resource model, state, config, ComputeRuntime interface
@hobby.sh/pg       the postgres resource kind: lifecycle, data directories, readiness
@hobby.sh/proxy    the wake router. Postgres wire protocol, HTTP from Phase 2
@hobby.sh/cli      the hobby binary and the daemon
@hobby.sh/studio   the web UI and its auth
@hobby.sh/mcp      MCP tools over the daemon API
```

Small, composable, independently versioned. A package that cannot be used without
three siblings is a module, not a package.

## Direction

The stance the whole project serves: **developer ownership over platform
dependence.** Infrastructure should be something you can leave.

Concretely, three promises, in priority order when they conflict:

1. **You can always leave.** The data directory is a plain Postgres data
   directory. `pg_dump` always works. `hobby eject` hands you a
   `docker-compose.yml` and the data, and gets out of the way. One stated
   exception: **identity does not eject.** Accounts and the org live in
   Hobbyist's own `identity.db` (ADR 0026), and there is no compose file that
   reproduces a login provider.
2. **It runs on one box.** A five dollar VPS, a Mac Mini, an old ThinkPad under a
   desk. If a feature requires a cluster, it is out of scope. A solo box keeps
   the five dollar promise. An org with several long lived products will not
   fit in one gigabyte, and the documentation has to say so per capability.
3. **It feels good.** The reason people pay for managed platforms is ergonomics.
   Matching the primitives is not enough; matching the feel is the entire job.

## Scope

A **Project** is a namespace holding typed resources. Phase 1 registers one kind,
`postgres`. Later phases register more by implementing an interface, and earlier
phases do not change. That shape is the reason the phases below are additive
rather than successive rewrites. See ADR 0007.

| Phase | Ships |
|---|---|
| **1** | Studio, Postgres, CLI, MCP |
| **1.5** | Copy-on-write branching |
| **2** | Compute: workers and apps, stateless, arbitrary runtimes via containers |
| **3** | S3-compatible object storage, volumes for compute, React SDK |

Phase 2 compute is deliberately **stateless**. It gets its persistence from
Postgres. Volumes arrive in Phase 3, which keeps volume lifecycle out of the
hardest phase.

After Phase 3, by ADR 0025 and 0026, the org and identity arrive in their own
phases. D and E are not built:

| Phase | Ships |
|---|---|
| **0** | The record: ADR 0025 and 0026, the design, a gate proving Better Auth runs in the daemon. Done |
| **A** | The new CLI shape: `hobby setup`, `create project`, `auth`, `add`, mostly as stubs. Done |
| **B** | Accounts: box-created admins only. Done |
| **C** | The org, roles, CLI policy, default deny. Done |
| **C+** | Permissions under the role templates (admin, developer, viewer, member), access limited to a list of projects, and a record of every change. Done |
| **D** | The login provider, the portal, app access, the address adapters |
| **E** | The CLI signs in as a person |

No real capability (mail, drive) is started until identity is in daily use.

Backups, restore and `hobby eject` are not phased. Eject is a Phase 1 obligation
because it is the promise that makes everything else honest.

### Explicitly out of scope

Not to be added without an ADR that argues the case:

- **Kubernetes and clustering.** One box. Running on more than one node is a
  separate question owned by Fahed, in ADR 0024 (PR #230), and is not decided
  in this file.
- **Multi-tenancy across different owners.** One org per box, or none, which
  makes this structural rather than a discipline.
- **A hosted cloud, a paid tier, billing, metering, usage accounting.**
- **An auth service for other people's applications.** Accounts for an org's
  own people are in scope (ADR 0026). A GoTrue equivalent that other people's
  applications sign their users in with is not.
- **Supporting every product.** The catalogue is short on purpose. Each entry
  is standing maintenance, so its size is the real budget.
- **Realtime subscriptions, global edge execution, AI compute, Terraform
  providers, Helm charts.**
- **DNS management and secrets management as general services.** Hobbyist
  telling a person which DNS record to create, and handing a product its own
  login settings, are not those services.
- **Requiring Tailscale.** A tailnet is preferred when one is present and is
  never a condition. A custom domain and local names with a local certificate
  must both work without it.

This list is shorter than it once was, because the project deliberately got
wider. It is not weaker. **The failure mode for this project is not competition
and not lack of revenue, since there is no revenue. It is a half-finished
platform abandoned at 40 percent.** Every item above is individually reasonable
and collectively fatal. They earn their way in by being demanded by real daily
use, never by appearing on a whiteboard.

## Architecture in one page

```
  psql / ORM / app                     browser
        |                                 |
        | :5432                           | :443
        v                                 v
  hobby proxy  <------ wake ------>  caddy (managed container)
        |            (the router)         |
        |                                 v
        |                            hobby daemon
        |                            unix socket for cli + mcp
        |                            loopback tcp for studio
        v                                 |
  postgres container                      |
        |          <---- start/stop ------+
        v
  data directory     a plain PGDATA on a reflink-capable filesystem
```

The **daemon** owns state and lifecycle. The **proxy** owns the illusion, and is
also the activity sensor that hibernation reads. **Caddy** owns TLS and HTTP
routing. The **data directory** owns the escape hatch.

Three seams that are not negotiable:

- **The proxy asks, the engine acts.** The proxy never starts a container. It
  calls `wake(resource)` and waits, which is what makes wake logic testable
  against a fake engine with no Docker in the loop.
- **`core` knows nothing about Docker.** The `ComputeRuntime` interface is the
  ADR 0002 escape hatch, and the seam Phase 2's `app` and `worker` kinds plug in
  through.
- **The daemon API is the only control surface.** CLI, Studio and MCP are three
  clients of one HTTP API and none of them touches Postgres or Docker directly.
  That turns "the CLI and MCP must never diverge" from a discipline problem into
  a structural one.

## The keystone

**The wake router is the single component that decides whether this project
works.** Everything else is orchestration around mature tools. It is the piece
that turns "your database is stopped" into "your first query was a bit slow," and
it is the piece every comparable project holds back.

**Cold start budget: under 1 second target, 3 seconds hard ceiling.** Three
seconds is roughly where common ORM and pool connect timeouts begin firing, so
anything above it is a release blocker rather than a slow path. Measure on a five
dollar VPS and a Mac Mini, file results with the hardware stated, and publish
them.

Build it second, immediately after basic instance lifecycle. Not last. If the
router cannot be made to feel good, the project has no reason to exist and it is
better to learn that in week two than month six.

## Prior art

Read these before building anything.

| Project | What to take from it |
|---|---|
| **Neon** | The architecture writeups are the best available explanation of serverless Postgres. Read them to understand precisely what we are choosing not to build. |
| **Xata** | Closest prior art on the database half. Apache 2.0: SQL gateway, branch operator, cluster and project services, scale-to-zero plugins, on CloudNativePG and OpenEBS. **Read their code before writing ours.** |
| **Supabase** | The Studio is the reference for what a database dashboard should feel like, and the self-hosted stack is the reference for how heavy this gets if you are not careful. |
| **Coolify / Dokploy / CapRover** | Now genuinely adjacent, since Phase 2 deploys apps. They deploy well and never sleep. Read them before writing compute. |
| **PostgresAI DBLab Engine** | Thin clones via ZFS and LVM, in production for years. The fallback branching path if reflinks disappoint. |
| **pgcat / PgDog / Supavisor** | Reference implementations of the Postgres wire protocol in a proxy. None do wake-on-connect. |
| **pgBackRest / Barman** | Backups are solved. We are wrapping, not reimplementing. |

## Hard constraints

- **TypeScript everywhere**, shipped as a compiled single binary. See ADR 0006.
  Extensions written inside a catalogue product are the carve-out: they use
  whatever language that product's plugin system demands (ADR 0025).
- **Postgres stays unmodified.** No fork, no patched binaries, no required
  extensions for core function. If a feature needs a patched Postgres, the
  feature is wrong.
- **A reflink-capable filesystem for instant branching:** XFS with reflinks, ZFS,
  or APFS. **ext4 does not support reflinks**, and ext4 is the default image on a
  lot of the cheap VPS providers our audience uses. Branching degrades to a real
  copy there. Document it loudly, detect it at `hobby init`, warn rather than
  fail.
- **PostgreSQL 18 or newer is required only for cloning a database that is
  awake.** Cloning a cleanly stopped data directory is version independent, and
  hibernation means most instances are already stopped. This relaxes what was
  previously a floor. It is a claim that needs benchmarking before it is relied
  on: see `docs/branching/research/`.
- **Studio is exposed to the network**, so its auth is a security boundary rather
  than a formality. See ADR 0008. ADR 0026 replaces its single operator
  credential with accounts, phase by phase: until a phase ships, 0008
  describes the code.

## Working agreements

- **No em-dashes anywhere**, in docs, code comments, commit messages or output.
  Use commas, colons, parentheses, or restructure.
- **Ground claims in code.** Cite `path/to/file.ts` with a symbol name instead of
  describing what you believe the code does.
- **Mark what is not real yet.** A reader must never execute an aspiration.
- **Every deliberate non-build gets an ADR.** The record of what we chose not to
  build is more valuable here than the record of what we did, because scope is the
  main risk.
- **Prefer deleting a feature to deferring it.** A deferred feature still occupies
  attention. A deleted one does not.
- **New CLI output speaks as a friendly neighbour.** Warm, plain sentences,
  Hobby is "I", no emoji, no running joke. Errors say what happened, why, and
  what to do. `--json` and output that is not going to a terminal stay plain.
  Existing commands keep their wording, because real users script against
  them.
- **Old CLI contracts hold.** Hobbyist has real users. A command, flag or exit
  code that exists today keeps working while new shapes are added beside it.

## Where things live

| Location | What |
|---|---|
| `CLAUDE.md` | This file. Standing project context. |
| `docs/` | The filed half. Per-capability folders, decisions, cross-cutting reference. Read `docs/CLAUDE.md` before adding anything. |
| `claude_docs/` | The workshop. Current state, running history, the repo-wide map. |
| `README.md` | Public-facing. Currently empty. |

---

Last Updated: 2026-12-02
