# `docs/decisions/` architecture decision records

**Numbered, dated, immutable.** An ADR records what was decided, when, and why,
using the information available at the time. It is never rewritten to match what
happened later. If a decision is reversed, write a new ADR and mark the old one
`SUPERSEDED BY`.

## Why this folder matters more here than in most repos

The main risk to this project is not competition, and it is not revenue, because
there is no revenue. **It is scope.** A platform half-built and abandoned is the
specific failure mode being guarded against.

That risk went up, not down, on 2026-08-07. ADR 0007 deliberately widened the
scope from a Postgres tool to a platform, and said so plainly rather than
pretending the original argument had been wrong. The guard did not go away, it
changed form: a shorter out-of-scope list, resource kinds that must be additive,
a wedge that breaks ties, and a 30-day daily-use gate before Phase 2. This folder
is where all four are enforced.

So this folder is disproportionately a record of things deliberately **not**
built. That record is what stops a reasonable-sounding suggestion, six months
from now, from quietly reopening a question that was already settled for good
reasons.

## Format

`NNNN-slug.md`, with a header stating status and date:

```
Status: ACCEPTED | SUPERSEDED BY NNNN | PROPOSED
Date:   YYYY-MM-DD
```

Then: context, the decision, consequences accepted, and what would have to change
for this to be revisited. That last section is the one people skip and the one
that matters, because it is the difference between a decision and a dogma.

## When a new ADR is required

- Adding anything on the out-of-scope list in the root `CLAUDE.md`
- Adding a new capability folder under `docs/`
- Choosing a foundational dependency: runtime, container engine, filesystem
  requirement, wire-protocol library
- Reversing any existing ADR

## Index

| ADR | Decision |
|---|---|
| [0001](0001-no-storage-compute-separation.md) | No Neon-style storage and compute separation |
| [0002](0002-containers-not-microvms.md) | Containers, not microVMs |
| [0003](0003-plain-postgres-data-directory.md) | The data directory is always plain Postgres |
| [0004](0004-no-metering.md) | No metering, no billing, no usage accounting |
| [0005](0005-branching-via-pg18-clone.md) | Branching via PostgreSQL 18 file clone |
| [0006](0006-typescript-everywhere.md) | TypeScript everywhere, Bun as the runtime |
| [0007](0007-hobbyist-is-a-platform.md) | Hobbyist is a platform, not a Postgres tool. Superseded by 0025 |
| [0008](0008-studio-is-network-exposed.md) | Studio is network exposed, with an operator credential |
| [0009](0009-caddy-as-http-front-door.md) | Caddy as the HTTP front door, run as a managed container |
| [0010](0010-phase-2-begins-without-the-30-day-gate.md) | Phase 2 begins without the 30-day gate |
| [0011](0011-workerd-via-miniflare-as-the-worker-runtime.md) | workerd, via Miniflare, as the `worker` runtime |
| [0012](0012-durable-objects-and-the-alarm-mirror.md) | Durable Objects as a resource kind, and the alarm mirror that lets them sleep |
| [0013](0013-queues-and-the-broker-outside-the-runtime.md) | Queues as a resource kind, with the broker held outside the runtime |
| [0019](0019-the-proxy-terminates-tls.md) | The proxy terminates TLS from operator-provided certificate files, and refuses plaintext from other machines once it does |
| [0020](0020-no-autoprewarm-and-no-declared-roles-or-databases.md) | No autoprewarm after a wake, and no declared roles or databases |
| [0021](0021-the-proxy-sees-passwords-for-serverless-driver-traffic.md) | The proxy handles passwords for serverless driver traffic only, and requires TLS for it from other machines |
| [0022](0022-no-pg-cron-and-no-preload-outside-an-allowlist.md) | No pg_cron, and no preload library outside an allowlist (`pg_stat_statements`, `auto_explain`) |
| [0023](0023-multi-node-postgres-with-patroni-on-the-fleet-index.md) | ACCEPTED (staging). Multi-node Postgres: an operator-placed standby and read replicas, with Patroni deciding the primary through the fleet's etcd |
| [0024](0024-a-fleet-of-whole-boxes-joined-by-a-mesh-and-a-shared-index.md) | ACCEPTED (staging). A fleet of whole boxes, joined by a Headscale mesh and an etcd index of who owns what |
| [0025](0025-hobbyist-is-the-infrastructure-a-business-runs-on.md) | Hobbyist is the infrastructure a business runs on: two layers, one org per box, capabilities not software. Supersedes 0007 |
| [0026](0026-accounts-and-one-org-with-better-auth-in-the-daemon.md) | Accounts and one org, with Better Auth inside the daemon. Supersedes 0008's single credential and 0018's tokens, phase by phase as each is built |

0007 supersedes the scope section of the original root `CLAUDE.md` and is the one
to read first if you are wondering why this is bigger than a database tool. 0001
through 0005 survive it unchanged.

0010 removes 0007's 30-day daily-use gate, which was the guard this folder's
own text above calls the one that matters. Read it before concluding the gate
still protects anything. 0007's other three guards are unaffected.

0020 records what was taken from Neon's compute manager and not built:
autoprewarm after a wake (measured slower for the first queries), and declared
roles and databases (they would change the routing contract or make the daemon
a user store). 0019 already records the third, proxy login throttling.

0025
and 0026 were accepted on 2026-12-02. 0025 supersedes 0007 for scope. 0026
replaces 0008's single credential and 0018's tokens only as each phase ships.
As of 2026-12-02 accounts and the org exist beside them: the operator
password and tokens of 0008 and 0018 still work, unchanged, as the box owner.

0024 is ACCEPTED for `staging` (2026-12-15) and reopens part of the root
`CLAUDE.md`'s "multi-node anything" line: mesh and membership only. 0023
builds on it, which is why 0024 skips that number.

0023 was redrafted on 2026-12-09 on top of 0024, and replaces the #225 draft,
which was never accepted. On 2026-12-14 it was rewritten to use Patroni
instead of failover logic built into the daemon, after Uzair's 2026-12-13 rule
to use a stable open source tool where one exists, and on 2026-12-15 it was
accepted for `staging` with the draft's defaults. It reopens the rest of that
line for replicated Postgres only, and lists the changes it needs from 0024 in
its spec (`docs/engine/specs/2026-12-09-multi-node-postgres-design.md`,
"Changes to ADR 0024").
