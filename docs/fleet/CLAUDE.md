# `docs/fleet/` several boxes, one fleet

**Status:** ACCEPTED for `staging` on 2026-12-15, being built (PR #236 onward). ADR 0024
(`docs/decisions/0024-a-fleet-of-whole-boxes-joined-by-a-mesh-and-a-shared-index.md`)
argues for the folder and is awaiting approval. The design is
`specs/2026-11-23-mesh-and-membership-design.md`, and the evidence it rests on
is `research/2026-11-23-mesh-and-membership-prior-art.md`.

| File | What |
|---|---|
| `specs/2026-11-23-mesh-and-membership-design.md` | The design, including the F0 gate |
| `research/2026-11-23-mesh-and-membership-prior-art.md` | Prior art and the evidence behind the choices, and the tools chosen on 2026-12-15 |
| `research/2026-12-09-f0-local-results.md` | F0 checks run locally in Docker, per claim, with what the spec must change. Scripts in `scripts/fleet-f0/` |
| `research/2026-12-14-f0-footprint-real-box.md` | F0 item 1 on a real 1 GB VPS: resident memory, CPU and disk writes of etcd, Tailscale and Headscale over an hour |

## The one thing this capability is for

**Letting whole Hobbyist boxes find each other and agree on who owns what.**
A small authority box that runs the mesh coordinator (Headscale) and signs
node certificates, a private network between the boxes (the Tailscale
client), and a small shared index (etcd) holding which node owns each
project, the node list and fleet-wide names. Every node stays a complete Hobbyist, and the index
holds pointers, never data.

**Use the tool, not a rebuild** (ADR 0024 decision 12). Headscale, etcd and
`tailscaled` run as system services (systemd, launchd), not as children of
the daemon. Certificates and revocation lists come from `@peculiar/x509`,
signed documents and assertions are JWTs from `jose`, and exports are tars
encrypted with `age-encryption`. The reasons and the rejected tools (step-ca,
Vault, restic) are in the research doc's "Tools, 2026-12-15" section.

## What belongs here

- The authority: creating a fleet, invites, signing, export and restore.
- The mesh: joins, `tailscaled` bring-up, Headscale.
- Membership: etcd, voters, permissions, leases, recovery.
- The index: its keys, the term, reconcile.
- The fleet listener, assertions from the identity node, and forwarding a
  change to the owning node.

## What does not belong here

- **Replicating Postgres, standbys, read copies, failover.** That is the
  multi-node Postgres design, ADR 0023 (PROPOSED 2026-12-09), filed at
  `docs/engine/specs/2026-12-09-multi-node-postgres-design.md`. It runs Patroni
  with this folder's etcd as its store, under `/hobby/v1/patroni/`, and
  lists the changes it needs from ADR 0024 in its section "Changes to ADR
  0024".
- **Getting public traffic to a live node:** DNS, floating IPs, Caddy
  upstreams on other nodes. That is the front door, filed under `proxy/`.
- **Placement logic.** The operator places and Hobby obeys (ADR 0024 decision
  6). A scheduler proposal needs its own ADR first.
- **Accounts, roles and sign-in.** ADR 0026 decides them, in `docs/identity/`.
  This folder only says how one node asks the identity node about a person
  and what the owner node does with the assertion it gets back. Deciding and
  signing the assertion is the identity work (Phase G of ADR 0026's plan),
  and identity data never goes into the index.
