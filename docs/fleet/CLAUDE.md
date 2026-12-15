# `docs/fleet/` several boxes, one fleet

**Status:** PROPOSED. One slice is built (F1a, 2026-12-15): the fleet CA and
the peer CA, issuing every leaf certificate in F1's table, signing from a
request, and the peer revocation list in DER
(`packages/cli/src/daemon/fleet/ca.ts`, `ca-store.ts`), plus `hobby fleet
init`, which makes the CAs and exits 7 for every later step
(`packages/cli/src/daemon/fleet/init.ts` `initFleet`, the `POST v1/fleet/init`
entry in `ROUTES`). No mesh, no etcd, no joins. Everything else is not built. ADR 0024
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
| `research/2026-12-15-x509-in-bun.md` | The F1a certificate code (`@peculiar/x509`) in a compiled Bun binary, checked with openssl and real etcd. Script `scripts/fleet-f0/60-x509-in-bun.sh` |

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
  multi-node Postgres design (ADR 0023 reworked). It reads the index's term,
  but its design is filed with the engine, not here.
- **Getting public traffic to a live node:** DNS, floating IPs, Caddy
  upstreams on other nodes. That is the front door, filed under `proxy/`.
- **Placement logic.** The operator places and Hobby obeys (ADR 0024 decision
  6). A scheduler proposal needs its own ADR first.
- **Accounts, roles and sign-in.** ADR 0026 decides them, in `docs/identity/`.
  This folder only says how one node asks the identity node about a person
  and what the owner node does with the assertion it gets back. Deciding and
  signing the assertion is the identity work (Phase G of ADR 0026's plan),
  and identity data never goes into the index.
