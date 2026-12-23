# INDEX

The repo-wide map. If you are looking for something and do not know where it
lives, start here.

## The two halves

| Half | Location | Holds |
|---|---|---|
| The workshop | `claude_docs/` | Current state, running history, unfiled thinking |
| The shelf | `docs/` | Everything filed under a named capability |

The routing rule is in `docs/CLAUDE.md`. The project context is in the root
`CLAUDE.md`, which should be read at the start of every session.

## claude_docs/

| File | What |
|---|---|
| `INDEX.md` | This file. |
| `ACTIVE_CONTEXT.md` | What is happening right now. Current state, in-flight work, immediate next step. |
| `PROGRESS.md` | Append-only history. What shipped, when, and what it cost. |
| `plans/` | Implementation plans, one per milestone, `YYYY-MM-DD-<name>.md`. Working state, deleted or left stale once the milestone lands. The durable record of what a milestone was for lives in its `docs/<capability>/specs/` file, not here. |

## docs/

| Folder | Capability | When |
|---|---|---|
| `cli/` | The `hobby` binary, config, the daemon and its control API | M1 |
| `engine/` | Postgres instance lifecycle. Also multi-node Postgres, ACCEPTED for staging 2026-12-15 (ADR 0023), not built | M1; multi-node step 2 |
| `portability/` | `hobby eject` and the right to leave | M1 |
| `proxy/` | The wake router (the keystone) | M2 |
| `hibernation/` | Idle detection and sleep | M3 |
| `studio/` | The web UI and its auth | M4 |
| `mcp/` | The MCP server | M5 |
| `branching/` | Copy-on-write branches | Phase 1.5 |
| `backups/` | Whole-project snapshots and restore. Designed 2026-08-16 (ADR 0015), not built. PITR deliberately cut | Phase 1.5 |
| `compute/` | Stateless workers and apps. `app` and `worker` kinds, built 2026-08-10. Resource creation split from deploy, 2026-08-13 (ADR 0014) | Phase 2 |
| `durable-objects/` | Durable Objects: alarms across sleep, catalog, storage lifecycle | Phase 2 |
| `queues/` | Queues: the broker outside the runtime. Designed 2026-08-13, built and verified against real Docker 2026-08-14 | Phase 2 |
| `storage/` | S3-compatible buckets, volumes | Phase 3 |
| `sdk/` | Client libraries, React first | Phase 3 |
| `fleet/` | Several boxes, one fleet: mesh and membership. ACCEPTED for staging 2026-12-15 (ADR 0024). Built: the CAs (F1a), and Headscale, the mesh join and a single-voter etcd as system services from `install.sh --fleet-authority` and `hobby fleet init` (F1b, 2026-12-15), invites and joins (F2), voters (F3) and the project index (F4, 2026-12-23) | Multi-node, step 1 |
| `decisions/` | Architecture decision records, numbered and immutable | n/a |
| `identity/` | Accounts, the org, the portal, Hobbyist as the login for products. Decided by ADR 0026. Accounts, the org, people, roles, permissions and project scope built. The login provider, apps and CLI sign-in not | n/a |

## The decisions that define the project

Read these before proposing anything structural. **Start with 0007**, which is
what makes this a platform rather than a database tool, and which supersedes the
scope section of the original root `CLAUDE.md`. Then read 0010, which removes
0007's phase gate, because 0007 on its own now describes a guard that is no
longer in force.

| ADR | Decision |
|---|---|
| `docs/decisions/0001` | No Neon-style storage and compute separation |
| `docs/decisions/0002` | Containers, not microVMs |
| `docs/decisions/0003` | The data directory is always plain Postgres |
| `docs/decisions/0004` | No metering, no billing, no usage accounting |
| `docs/decisions/0005` | Branching via PostgreSQL 18 file clone |
| `docs/decisions/0006` | TypeScript everywhere, Bun as the runtime |
| `docs/decisions/0007` | Hobbyist is a platform, not a Postgres tool. Superseded by 0025 |
| `docs/decisions/0008` | Studio is network exposed, with an operator credential |
| `docs/decisions/0009` | Caddy as the HTTP front door, run as a managed container |
| `docs/decisions/0010` | Phase 2 begins without the 30-day gate |
| `docs/decisions/0011` | workerd, via Miniflare, as the `worker` runtime |
| `docs/decisions/0012` | Durable Objects as a resource kind, and the alarm mirror that lets them sleep |
| `docs/decisions/0013` | Queues as a resource kind, with the broker held outside the runtime |
| `docs/decisions/0014` | Resource records exist before code: creating an `app` or `worker` and deploying code into it are two acts, not one |
| `docs/decisions/0016` | Project snapshots by quiesce and clone, and no point-in-time recovery |
| `docs/decisions/0023` | ACCEPTED (staging). Multi-node Postgres with Patroni on the fleet index (replaces the #225 standby-pair draft) |
| `docs/decisions/0024` | ACCEPTED (staging). A fleet of whole boxes, joined by a mesh and a shared index |
| `docs/decisions/0025` | Hobbyist is the infrastructure a business runs on. Supersedes 0007 |
| `docs/decisions/0026` | Accounts and one org, with Better Auth inside the daemon |

**The numbering was reserved, not sequential.** Three sessions were filing an
ADR at once against a `main` that topped out at 0012: `record-before-code`, a
parallel branch adding a `queue` resource kind, and a third adding a Tailscale
ingress lane. The three agreed in writing to take 0013, 0014 and 0015
respectively rather than collide. 0013 and 0014 are both here now; 0015 lands
when the Tailscale branch merges.

**0015 is still held for Tailscale**, which is why snapshots took 0016 on
2026-08-16 rather than the next free number. The reservation outlives the
branch: taking a held number because the holder is slow is how two documents end
up with one identity.

## The one number

**Cold start: under 1 second target, 3 seconds hard ceiling.** Everything sleeps,
so this is what the project is judged on.

| Path | p50 | p95 | Measured |
|---|---|---|---|
| Postgres wake | 170ms | 186ms | 2026-08-07, `docs/proxy/research/` |
| `app` HTTP wake | 121ms | 133ms | 2026-08-10, `docs/compute/research/` |
| `worker` HTTP wake | 299ms | 321ms | 2026-08-10, `docs/compute/research/` |
| Queue wake to first delivery, batch ready | 514ms | 600ms | 2026-08-14, `docs/queues/research/` |
| Queue wake to first delivery, one message, default config | 1569ms | 1728ms | 2026-08-14, `docs/queues/research/` |
| Queue enqueue, `send()` in container to row on host | 1ms | 12ms | 2026-08-14, `docs/queues/research/` |

The two queue wake rows differ by `max_batch_timeout`, which defaults to 1
second: a lone message is not a ready batch until it has waited that long, so
the default configuration cannot beat the 1 second target for a single message
by construction. The wake itself is the 514ms row. Neither is near the 3 second
ceiling. Enqueue's p95 is one cold binding; steady state is 0 to 1ms.

Every one of those is from a Mac. **The five dollar VPS half of the matrix has
never been run**, and it is the machine the project is actually aimed at.

---

Last Updated: 2026-08-14
