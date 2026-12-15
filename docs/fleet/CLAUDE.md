# `docs/fleet/` several boxes, one fleet

**Status:** ACCEPTED for `staging` on 2026-12-15 (PR #236 onward). Two slices are built.

- **F1a** (2026-12-15): the fleet CA and the peer CA, issuing every leaf
  certificate in F1's table, signing from a request, and the peer revocation
  list in DER (`packages/cli/src/daemon/fleet/ca.ts`, `ca-store.ts`).
- **F1b** (2026-12-15): the authority's helpers as system services, and
  `hobby fleet init` carrying on past the CAs. `install.sh --fleet-authority`
  and `--fleet` install pinned, checksum-verified Headscale, etcd and
  tailscale (`packages/cli/src/daemon/fleet/releases.ts`,
  `scripts/fleet-install.sh` `fleet_install`) and write `hobby-etcd.service`
  or `sh.hobbyist.etcd.plist` and, on the authority, a `hobby.service` with no
  docker (`service-files.ts`). `initFleet` (`init.ts`) then writes
  Headscale's config and restarts it, joins the mesh with a pre-auth key,
  issues the authority's certificates for its mesh IP, writes
  `etcd.conf.yml` (`etcd-config.ts` `renderEtcdConfig`), starts etcd as the
  only voter, and makes the `root` and `authority` users through the `etcd3`
  client (`index-client.ts` `openIndexAdmin`). Every service is reached
  through `FleetSystem` (`system.ts`) and restarted through a
  `ServiceManager` (`services.ts`), never supervised by the daemon. A failed
  step is recorded in `fleet/authority/fleet.json`, and running init again
  with the same name and host carries on from it. Checked end to end in
  Docker by `scripts/fleet-f0/70-authority-in-docker.sh`.

Not built: the DNS check of F1 step 1, the fleet document, the recovery key,
authority mode (`HOBBY_FLEET_ROLE`), the fleet listener, invites and joins
(F2), voters beyond the authority (F3), the index (F4) and everything after.
Headscale's ACME is written into its config but has not been run against a
public name (F0 item 7). `hobby fleet init` exits 7 for what is not built.

**Found while building F1b, for the spec:**

- etcd v3.6.17 cannot take the peer revocation list from its config file.
  `--peer-crl-file` is a flag only (`securityConfig` in etcd's
  `server/embed/config.go` has no CRL key), and with `--config-file` etcd
  ignores every other flag. A single voter has no peers, so the authority
  alone is unaffected, but F3 has to choose between the one config file and
  the list before a second voter is added.
- The etcd server certificate also names its node id as a DNS name, beside
  the mesh IP the spec's table gives it (`ca.ts` `PROFILES`, `nodeIdName`).
  The `etcd3` client sends the host it dials as the TLS server name, and Bun
  refuses an IP address there, so the client dials the mesh IP with
  `grpc.ssl_target_name_override` set to the node id
  (`index-client.ts` `openIndexAdmin`). That override is one name per
  client, so a client of three voters (F3) needs a client per voter or a
  shared name on every voter's certificate.

ADR 0024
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
