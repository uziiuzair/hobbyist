# `docs/fleet/` several boxes, one fleet

**Status:** ACCEPTED for `staging` on 2026-12-15 (PR #236 onward). F1 is built, in three slices, F2's invites and joins, F3's voters and permissions, F4's index, and the part of F5 that works before ADR 0026 Phase E, and F6's leaving and removing.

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

- **F1c** (2026-12-15): the rest of F1. `hobby fleet init` checks the
  name with a warning only (`dns-check.ts` `checkDns`), publishes the first
  fleet document at `/hobby/v1/fleet`, epoch 1 with the authority its only
  member, a JWT signed EdDSA by the fleet CA with jose and verified by
  `document.ts` `verifyFleetDocument`, and kept at `fleet/document.json`.
  The CLI makes the recovery key with age-encryption, prints it once (or
  writes it to `--recovery-key-out`) and sends the daemon only the public
  half (`recovery.ts`). `hobby fleet authority export --out <file>`
  (`export.ts` `exportAuthority`) writes an age-encrypted tar of the CA keys,
  certificates, the fleet document, Headscale's database (`VACUUM INTO`) and
  keys, Tailscale's state and an `etcdctl snapshot save`. With
  `HOBBY_FLEET_ROLE=authority` the daemon starts without its data plane
  (`server.ts` `startDataPlane` skipped), refuses projects, and serves the
  fleet listener on the mesh IP, port 7438 (`listener.ts`), over the proxy's
  TLS terminator with client certificates checked against the fleet
  document after the handshake. The authority renews its own certificates
  60 days before expiry, hourly, the listener's with no restart
  (`renewal.ts`). Tailscale above the newest tested version now warns
  instead of refusing. Checked in Docker by `70-authority-in-docker.sh`, and
  the libraries in a compiled Bun 1.3.14 binary by `65-f1c-in-bun.sh`.

- **F2** (2026-12-15): invites and joins. `hobby fleet invite` on the
  authority (`invites.ts` `createInvite`) makes a single-use Headscale
  pre-auth key that expires with the invite, keeps the invite secret's
  SHA-256 in `fleet/authority/invites.json` (open, claimed, joined or
  refused) and prints the join token once (`token.ts`), or writes it to a
  0600 file with `--out`. `hobby fleet join --token-file <file>` on a box
  installed with `install.sh --fleet` (`join.ts` `joinFleet`) refuses a box
  in a fleet, the authority, one with an Organization or on another tailnet
  (`--replace-tailnet` logs it out), makes P-256 keys and signing requests,
  runs `tailscale up` with the key, and calls the join endpoint on the
  authority's fleet listener, the one route with no client certificate
  (`listener.ts` `authorityRoutes`), after checking the listener chains to
  the CA in the token, names its mesh IP and is `authority`
  (`fleet-client.ts`). The authority (`invites.ts` `claimJoin`) binds the
  invite to the box that spent its key (the caller's mesh address in
  Headscale), lists every reason it refuses, signs the certificates with
  `signRequest` for a new `node-<uuid>` and the mesh IP, makes the node's
  etcd user and role, and publishes the next fleet document with the node
  as a non-voter. The node checks all of it against the pinned CA, keeps
  it, and confirms with its new client certificate. Each step is recorded in
  `fleet/join.json`, and `--resume` carries on; a refused join is undone on
  the box. Every minute the authority takes off the mesh nodes that joined
  nothing (`sweepMeshNodes`). Checked in two Docker containers by
  `scripts/fleet-f0/75-join-in-docker.sh`.

- **F3** (2026-12-17): voters beyond the authority. etcd now runs from
  `fleet/etcd/etcd.env` (`etcd-config.ts` `renderEtcdEnv`) so that
  `ETCD_PEER_CRL_FILE` applies, and every etcd server certificate carries
  the shared name `hobby-etcd` that every `etcd3` client checks; an F1
  authority is moved over at daemon start (`etcd-member.ts`
  `migrateAuthorityEtcd`). The authority's minute sweep, or `hobby fleet
  voters promote`, adds qualifying nodes two at a time (`voters.ts`
  `promoteVoters`): through each node's own fleet listener (`listener.ts`
  `startNodeListenerManager`, `nodeRoutes`; `voter-node.ts`) it gets signing
  requests, issues an etcd server and a `hobby-voter` peer certificate, runs
  `member add --learner`, starts the node's etcd, waits for both learners to
  catch up and promotes them back to back, timing the two-voter window, then
  publishes and pushes the fleet document with them as voters. A node
  qualifies unless it joined `--no-vote`, was demoted, or lacks a direct
  mesh path to a voter. `hobby fleet voters demote <node>` keeps the count
  odd, runs `member remove` first, stops and wipes the node's etcd, revokes
  its peer certificate and rolls the DER list out voter by voter, checking
  each voter's peer port and rolling back one that refuses. Failed and
  unfinished changes are undone or finished from `fleet/authority/voters.json`.
  `hobby fleet status` (`status.ts` `fleetStatus`) lists members, etcd roles,
  health and certificate expiry. Checked in three Docker containers by
  `scripts/fleet-f0/80-voters-in-docker.sh` (38 checks, passing on
  2026-12-23): three voters over mutual TLS, a node's permissions (its own
  prefix and names, not another's, no snapshot, no membership), ten
  demote and promote cycles with a worst two-voter window of 11 ms (24 ms
  across four runs), and a demoted voter's peer certificate refused by etcd
  from the rolled-out list.

- **F4** (2026-12-23): the index of which node has which project, and F5
  "Before Phase E". Every path that makes a project (new, branch, restore to
  a new name, import) goes through `index-node.ts` `createInFleet`: the name
  and a `creating` record reserved in one etcd transaction on a 60 s lease,
  the local work, then both confirmed by revision, or the project taken back.
  A delete reads the index first (`requireDeletable`) and releases the record
  and name after (`releaseAfterDelete`); both are refused while the index is
  out of reach, and nothing on the path of a running project asks it.
  `index-view.ts` holds the rules as pure functions over one read of the
  index: who owns a name, conflicts, what reconcile and a repair would do.
  `index-loop.ts` `startFleetIndex` keeps `nodes/<id>/live` on a 15 s lease
  and reconciles at start and every minute, holding back a mass removal for
  `hobby fleet reconcile --apply`. The store carries the fleet stamp and the
  owners last confirmed (`packages/core/src/store.ts` `getFleetStamp`,
  `listFleetOwners`). `hobby fleet names repair` on the authority
  (`names-repair.ts`) shows its changes, asks, and publishes a signed
  settlement (`settlement.ts`) that ends the conflict on every node.
  `hobby projects`, `hobby connect` and `hobby new --on` name the node that
  has a project; nothing is forwarded. Checked on three Docker containers by
  `scripts/fleet-f0/90-index-in-docker.sh` (70 checks, passing on
  2026-12-23), with real daemons, mesh and etcd and, there being no Docker
  inside, projects that hold a queue and no Postgres.

- **After the review** (2026-12-24): an independent review of F1 to F4, each
  finding reproduced by a failing test first
  (`packages/cli/test/fleet-review.test.ts`). The pre-auth key goes to
  `tailscale up` as `--auth-key=file:<path>` and no error carries it
  (`tailnet.ts` `runTailscaleUp`, `redactSecrets`). The fleet listener knows
  its caller by a random token it writes into each request itself, not by a
  loopback port (`listener.ts` `rewriteRequestHead`). A damaged fleet file
  leaves the daemon running with the fleet part off and the fault in
  `hobby fleet status` and `/v1/health` (`ca-store.ts` `readFleetJson`,
  `status.ts` `fleetFault`), and `writeFileAtomic` syncs the file and its
  directory. The minute sweep writes the fleet document to etcd again when
  etcd is behind (`authority.ts` `convergeFleetDocument`). Init puts the
  recovery key in use only once the CLI has written or shown it, and
  `hobby fleet authority recovery-key` makes a new one
  (`replaceRecoveryRecipient`). etcd auto-compacts by revision, an existing
  `etcd.env` is moved over at daemon start, and the authority compacts,
  defragments and disarms a full index (`index-space.ts` `tendIndexSpace`).
  A join is undone only by an answer the authority marked as an invite
  refusal (`invites.ts` `INVITE_REFUSED`). Still open, by decision: a voter
  can put a project's name under a new project id on itself with no
  conflict shown (the skipped test in
  `packages/cli/test/fleet-index-view.test.ts`), waiting on whether the
  authority countersigns project records.

- **F6** (2026-12-24): leaving and removing. `hobby fleet leave` on a data
  node (`leave.ts` `leaveFleet`) records itself in `fleet/leave.json`, after
  which the node registers nothing, deletes its prefix and names from the
  index, asks the authority to take it out over the fleet listener (`POST
  /v1/fleet/leave`, `removal.ts` `leaveMember`), then stops and wipes its
  etcd, logs out of the mesh, clears its fleet stamp and remembered owners,
  and removes `fleet/`. `--force` does the local part alone and prints the
  `hobby fleet remove` command when it holds no proof the authority knows.
  `hobby fleet remove <node>` on the authority (`removeNode`) goes in the
  spec's order: Headscale delete, `member remove`, the etcd user deleted and
  a document without the node and with its certificates revoked, the peer
  list, the voters brought back to an odd count. Each step is kept in
  `fleet/authority/removals.json`, and the minute sweep finishes what a run
  left (`finishRemovals`). Without a majority it stops after the mesh step
  and names `hobby fleet recover`, which is F7 and not built. The fleet
  document lists removed nodes whose projects are still in the index
  (`document.ts` `RemovedNode`), shown as `ownerGone` by `hobby fleet
  status` and `hobby projects` (`index-view.ts` `goneProjects`) until
  `hobby fleet forget-projects <node>` deletes them. A removed node says
  "removed from the fleet" in `hobby fleet status` and keeps serving
  (`leave.ts` `removedFromFleet`). A data node asks each voter by itself
  for the fleet document every minute (`index-loop.ts`
  `refreshDocumentFromVoters`), and remembered owners of nodes that are no
  longer members are pruned (`index-node.ts` `readIndex`). The decisions
  are items 64 to 85 of the spec. Checked on three Docker containers by
  `scripts/fleet-f0/95-leave-in-docker.sh` (92 checks after the review,
  passing on 2026-12-24): a voter removed while online, the removed box and its
  return, `ownerGone` and `forget-projects`, `leave --force`, a voter leaving,
  and both boxes joining again. Not run for real: a voter leaving with a replacement ready
  (needs four boxes), `--drop-identity` (no identity node exists yet), and
  the no-majority stop.

- **After the F6 review** (2026-12-24): an independent review of F6, each
  finding reproduced by a failing test first
  (`packages/cli/test/fleet-f6-review.test.ts`). With no one to take its
  place, the second voter goes out of etcd back to back with the first, in
  the member step and not after the document (`removal.ts`
  `secondVoterOut`), and whether a node votes is read from etcd and the
  document at that step. A leave logs tailscaled out only of the login its
  join recorded (`join.ts` `tailnetLogin`, `meshNodeKey` in
  `fleet/join.json`). A leaving node keeps its place on the mesh until 30
  seconds after it was sent the answer: the Headscale step, its timer, the
  minute sweep and the mesh sweep all ask `removal-records.ts`
  `leaveMeshDue`, where the records now live. `ownerGone` needs the removed
  node's own ready record behind the name, and that record holds the name
  for a create and for a join with or without the name key (`index-view.ts`
  `goneRecord`). The invite of a node that left or was removed is marked
  `removed` and resumes nothing (`invites.ts` `retireInvite`). Once the
  document step has taken a node out its leave is always answered 200, with
  an unfinished later step as a note, and the listener's 403 for a revoked
  or unlisted certificate says which in `error.certificate`. "No majority"
  is decided by asking each voter for its status and counting who answers
  with a leader (`removal.ts` `memberFailure`), not by the words of the
  failure. Before it releases anything a node asks `POST
  /v1/fleet/leave/check` on the authority's listener whether its leave
  would be taken (`leaveCheck`). The authority's etcd connections leave out
  a voter that an unfinished removal has taken off the mesh
  (`authority.ts` `authorityVoterIps`): a deleted mesh address drops
  connections, and a call that dialled it first spent its whole deadline
  there. The decisions are items 86 to 97 of the spec; item 96 lists what
  was left.

Not built: restore and `fetch-export`, the hourly export and its push to
data nodes, renewal for any node but the authority (`POST
/v1/fleet/certificates/renew`), a data node's fleet listener beyond F3's
routes (F5), replacing a voter relayed for ten
minutes, the hourly root snapshot, a node fetching the peer list before its
etcd starts, F7's self-stop on losing the majority and `hobby fleet
recover`, a box with an Organization joining as the identity
node (needs ADR 0026 Phase E), acting on
another node (F5's assertions and forwarding, which need Phase E),
and everything after F6. Headscale's ACME is written into its config but has not
been run against a public name (F0 item 7).

What building F1 found for the spec (etcd's CRL flag, the node id name on
the etcd server certificate, Tailscale's tarball, etcd as root, the
Tailscale version policy, the DNS check and more) is recorded in the spec's
"Amendment, 2026-12-15", and what building F2 found (the CA in the token,
Bun's TLS client, the invite bound to the box, the `joined` state and more)
in its "Building F2" items, and what building F3 found (`etcd.env` adopted
and checked, the catch-up rule, the node routes, the pushed document, the
voter verbs, AuthStatus on a learner, the measured window and more) in its
"Building F3" items, and what building F4 found (the settlement, the paths that
create, stamping an older node, what a conflict holds back and more) in its
"Building F4" items, and what the review of 2026-12-24 changed, left and
corrected (items 53 to 63) in "After the F1 to F4 review", and what building
F6 found (items 64 to 85) in "Building F6", and what its review changed and
left (items 86 to 97) in "After the F6 review".

ADR 0024
(`docs/decisions/0024-a-fleet-of-whole-boxes-joined-by-a-mesh-and-a-shared-index.md`)
argues for the folder and was accepted for `staging` on 2026-12-15. The design is
`specs/2026-11-23-mesh-and-membership-design.md`, and the evidence it rests on
is `research/2026-11-23-mesh-and-membership-prior-art.md`.

| File | What |
|---|---|
| `specs/2026-11-23-mesh-and-membership-design.md` | The design, including the F0 gate |
| `research/2026-11-23-mesh-and-membership-prior-art.md` | Prior art and the evidence behind the choices, and the tools chosen on 2026-12-15 |
| `research/2026-12-09-f0-local-results.md` | F0 checks run locally in Docker, per claim, with what the spec must change. Scripts in `scripts/fleet-f0/` |
| `research/2026-12-14-f0-footprint-real-box.md` | F0 item 1 on a real 1 GB VPS: resident memory, CPU and disk writes of etcd, Tailscale and Headscale over an hour |
| `research/2026-12-15-x509-in-bun.md` | The F1a certificate code (`@peculiar/x509`) in a compiled Bun binary, checked with openssl and real etcd. Script `scripts/fleet-f0/60-x509-in-bun.sh`. F1c's libraries (jose, age-encryption, bun:sqlite, the listener's TLS) are checked the same way by `scripts/fleet-f0/65-f1c-in-bun.sh` |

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
