# 0024. A fleet of whole boxes, joined by a mesh and a shared index

Status: ACCEPTED on 2026-12-15 by the owner (verbal go-ahead, relayed by Fahed), for the `staging` branch. Not on `main` yet
Date:   2026-11-23, revised 2026-12-09 after review on PR #230 and the local
        F0 run, and 2026-12-15 to name the open-source tools it uses

This ADR lands after PR #231. It depends on ADR 0025 (Hobbyist is the
infrastructure a business runs on, which supersedes ADR 0007) and ADR 0026
(accounts and one org, with Better Auth in the daemon), both accepted by
Uzair on 2026-12-02 and both on #231. ADR 0025 hands the question of running
on more than one node to this ADR.

## Context

The root `CLAUDE.md` keeps clustering out of scope, and on #231 it says
running on more than one node "is a separate question owned by Fahed, in ADR
0024 (PR #230)". This is that ADR, and it decides only the first step.

The demand is real daily use, which is the bar the out-of-scope list sets.
Hobbyist runs in production for a design partner whose projects cannot go
down. Phase A (#226, #227) removed downtime on one box: rolling deploys,
held restarts, a proxy that outlives the daemon. What one box cannot survive
is the box itself.

ADR 0023 (PROPOSED, #225) tried to answer that with a standby pair. The
review on 2026-11-18 found it could split brain under a partition, and
changed the target from a pair to a fleet. It set an order: mesh and
membership first, then multi-node Postgres on top of it, then the front door,
then products. This ADR is the first of those, and only the first.

Before a fleet can hold a standby, a read copy or a second front door, it
needs two things the code does not have:

- **A private network between boxes.** Today Hobbyist only *notices* a
  Tailscale network (`packages/cli/src/daemon/tailnet.ts`: "Hobbyist never
  manages tailscaled, it only notices one") and routes to `127.0.0.1` only
  (`targetFor`, `packages/cli/src/daemon/proxy-resolve.ts`). Boxes on
  different providers and home networks sit behind NAT.
- **One answer, shared by every box, to "which node owns project X".** State
  is one SQLite file per daemon with a single writer
  (`packages/core/src/store.ts`, "Safe today because the daemon is
  single-process"). Two boxes each holding their own file cannot agree on
  anything.

The prior art is filed at
`docs/fleet/research/2026-11-23-mesh-and-membership-prior-art.md`.

## Decision

**1. A fleet is a set of whole boxes. Every node is a complete Hobbyist, and
the fleet only adds a shared index.** Each node keeps its own daemon, its own
SQLite store as the single writer of its own resources, its own proxy, Caddy
and data directories. Nothing about a project's data leaves the node that
holds it because of this ADR. Take the fleet away and every node is a normal
single box again. One box stays the default, a fleet is opt-in, and a box
that never joins one runs no new process.

**2. Every fleet has an authority: a small box that holds no projects.** It
runs the mesh coordinator (Headscale), holds the fleet's signing keys, and is
the first etcd voter. It is the box `hobby fleet init` runs on, it must have a
public address and a DNS name the operator controls, and it runs the daemon in
authority mode: no proxy, no Caddy and no containers. Headscale runs on the
authority only, and etcd on the authority and on data nodes that vote, both
as pinned, checksum-verified binaries run as system services the installer
writes (systemd units on Linux, launchd daemons on macOS). The daemon
supervises neither: it writes their configuration and asks the service
manager to restart them. Putting these on a box with no projects means the box
whose loss stops joins and signing is never also a box whose projects are
down. Its state is one folder, exported after every membership change and
every hour, encrypted to a recovery key whose private half the operator keeps
on no box in the fleet, and copied to every data node. A new box under the same DNS name
restores it.

**3. The mesh is a Tailscale-protocol network, coordinated by Headscale on
the authority.** Headscale (BSD-3) with the official Tailscale client
(BSD-3) gives NAT traversal with relay fallback, pre-auth keys that map onto
a join token, and a mesh that keeps working while the coordinator is down.
`tailscaled` runs on the host in kernel mode, so Postgres, the proxy and the
daemon can bind to the mesh address. The operator installs it, through
`install.sh --fleet`, as a system service like Headscale and etcd. The
daemon runs `tailscale up` once and then only reads its status, and never
installs anything.

**4. Shared truth lives in etcd, the number of voters is always odd, and a
vote needs a direct path.** etcd (Apache-2.0) has the primitives needed: a
linearizable store, leases, watches, transactions that compare on revision,
and per-user permissions on key ranges. A fleet settles at one voter (the authority
alone), three or five, never two or four. A node joins as a non-voter. Two
data nodes are promoted together: both are added as learners (non-voting
members) and catch up first, then promoted one after the other, since etcd
changes membership one member at a time. Between the two promotions the
fleet has two voters and losing either freezes the index. That window is
one promotion long, not measured on real boxes yet, and timing it is part
of the first step. A voter that leaves is taken out of etcd's membership and
replaced, or the count drops to the next odd number. A data node is promoted
only with a direct mesh path, not a relayed one, to every other voter, so
the majority never depends on the authority's relay. Voters get peer
certificates from a separate CA, so nothing but a voter can speak etcd's
consensus protocol, and only removing a voter from etcd's membership stops
one that already does.

**5. The index holds pointers, never data, and nothing in it grants access
unless the authority signed it.** Who is in the fleet, which certificates are
revoked, where the voters are and which key the identity node signs with live
in one **fleet document**, a JWT signed with the fleet CA key, with an epoch that
only goes up. Every node verifies it against the CA it pinned at join, keeps
the highest epoch it has seen, and ignores anything lower, unsigned or
deleted. Beside it, etcd holds:

- under each node's own prefix: its liveness record (bound to a lease) and
  the projects it owns, with a term for each
- fleet-wide project names

Invites are kept on the authority's own disk, never in etcd.

A non-voting node's etcd user can write only its own prefix and the names.
A voter takes part in consensus and can write anything into etcd, so a voter
is trusted with the index's contents, and can corrupt or freeze it. It is not
trusted with access, because access comes only from the fleet document. The
term is a number per project that only goes up. Nothing reads it yet. It
exists now so that multi-node Postgres starts from a record that can already
fence an old owner.

**6. One project, one owner node, placed by the operator.** `hobby new shop
--on node-b` places it. Nothing moves on its own and there is no scheduler.
The operator places and Hobby obeys, confirmed on 2026-11-23. Moving a
project between nodes is not in this ADR. It needs the replication that the
multi-node Postgres ADR designs.

**7. A fleet serves one org, and people are ADR 0026 accounts.** ADR 0026
gives a box one org or none. A fleet extends that to one org or none per
fleet. The org's accounts stay in the `identity.db` of the box that had the
org, which becomes the fleet's identity node. A joining box that brings a
second org is refused, and `hobby create org` is refused on a fleet node. So
a fleet that starts without an org gets one only when a box that already has
one joins it, which Uzair accepted as a limitation on 2026-12-09. No
identity data is written to the index.

**8. A person acts on another node through a one-use assertion, never by
handing over their credential.** The same holds for fleet actions such as
inviting or removing a node, whose audience is the authority. The credential
is the personal token of ADR 0026's Phase E (the CLI signing in as a person).
Every forwarded request about a project needs an assertion, reads included
(its logs, its status, its tables), because ADR 0026 limits which projects a
person may see. A node certificate alone allows only health, the member list
and the fleet's own housekeeping. When a person asks node R to read or
change a project owned by node O:

- R sends the person's token to the identity node, with the request's
  method, path and body digest. The identity node derives the action and
  project itself, and checks the token, the person's role and their
  project permissions, live, exactly as ADR 0026 does for a local request.
- If allowed, the identity node returns a signed assertion naming the person,
  the action, the project, the owner node O as its only audience, a digest of
  the request, and an expiry of 30 seconds. It can be used once.
- R forwards the request and the assertion to O. O checks the signature, that
  it is the audience, the digest, the expiry and that the assertion is
  unused, then acts.

The person's token only ever goes to the box they chose to talk to and to the
identity node. A node that falsely claimed to own a project would receive an
assertion that works only at itself, for that one request. Removing a person
takes effect on the next request, since every forwarded request is checked
live. Nothing is cached.

The work splits at the assertion. The identity work, Phase G of ADR 0026's
plan, owns the decision and the signature: asking whether a person may make
a request without running it, checking a personal token for another node,
the authorize endpoint and the signed assertion, refusing `hobby create org`
in a fleet, and saying in the docs that an org admin acts on every box. The
fleet owns the listener, the certificate check, and what the owner node does
with an assertion when it arrives.

**9. Node identities are assigned by the authority, and removal revokes
them.** A joining box proves itself with a one-time invite secret. The
authority, and only the authority, issues invites and signs certificates. It
names the node `node-<uuid>`, never reused, and ignores any name the box asks
for. A node's certificate lets it write its own records and names and read
the rest, and nothing more: it can never change another node's project or
create an invite. Certificates last a year, and each node renews its own
through the authority from 60 days before expiry, so an authority that is
down for up to 60 days delays no renewal that matters. Removing a node deletes
it from Headscale, takes it out of etcd's membership if it is a voter, then
revokes its certificates in a new fleet document and deletes its etcd user,
before anything else. Leaving does the same once the node has
removed its own records. A removed node that comes back cannot reach the
index or the mesh.

**10. A partition never stops a node serving what it owns.** With one owner
per project, nothing else can take a project over without an operator act. A
node that loses the etcd majority keeps serving its projects, and refuses
only changes to the index: creating, placing or deleting a project. This
rule is deliberately weaker than what multi-node Postgres will need, where an
owner that loses its lease must stop. That ADR replaces this rule for the
projects it covers.

**11. Eject is per node.** `hobby eject` on a node gives that node's projects
exactly as today. The index holds no data, so leaving needs nothing from it.
`hobby fleet leave` returns a node to a single box with its projects intact.

**12. Where a stable open-source tool exists, the fleet uses it instead of
rebuilding it.** That is the owner's rule, and it settles the parts this ADR
would otherwise build by hand:

- **Keeping programs running:** systemd and launchd (decision 2), not a
  supervisor in the daemon.
- **Certificates and the peer revocation list:** `@peculiar/x509` (MIT), in
  the daemon on the authority.
- **The fleet document and the one-use assertions:** JWTs signed and checked
  with `jose` (MIT), using the standard claims `aud`, `exp`, `iat` and `jti`.
  Nothing is signed in a format of our own.
- **Exports:** a tar archive encrypted to the recovery key with
  `age-encryption` (typage, BSD-3). Headscale's SQLite database is copied
  with `VACUUM INTO` and etcd with `etcdctl snapshot save`, since copying a
  live database's files is unsafe.

What stays the fleet's own: mutual TLS between daemons, because a Tailscale
identity names a machine, not a process, and any container on a node shares
its mesh address; leases, names and reconcile, which are etcd's own
primitives or product logic; and the invite secret, for now (the spec's
open questions). Whether two libraries work inside the compiled Bun binary is
checked in the first step.

## What this does not decide

- **Standbys, read copies, failover.** The multi-node Postgres ADR, which is
  ADR 0023 reworked on top of this one.
- **Getting public traffic to a live node,** and reaching a project by a
  fleet-wide name. That is the front door ADR. Until then a project is reached
  at its own node's address, and `hobby connect` says which node that is.
- **Studio across nodes.** People sign in to Studio on the identity node. A
  Studio on another node keeps the box owner's password only.
- **Running the identity node on more than one box.** `identity.db` stays on
  one node, with a written restore.

## Alternatives rejected

- **Headscale and the signing key on the first data node.** That box would
  take mesh joins, signing and its own projects down together, which is what
  the review found on 2026-12-07.
- **Letting any node invite or sign.** A node without the signing key could
  not finish a join, and a compromised node could invite boxes of its own.
  Found in the review on 2026-12-07 and in a second review on 2026-12-09.
- **Trusting etcd's permissions alone.** A voter can write anything through
  consensus, so access has to come from something a voter cannot forge.
- **Forwarding the person's token to the owner node.** A node that lied about
  owning a project would collect real credentials. Found in the same review.
- **Signed identity tokens checked without asking anyone.** They stay valid
  until they expire, so removing a person would not be immediate, which ADR
  0026 requires.
- **etcd's HTTP/JSON gateway.** It ignores a client certificate's common
  name, so it cannot carry a per-node etcd user. The daemon uses etcd's gRPC
  API, which does (checked locally in F0 on 2026-12-09).
- **Raft embedded in the daemon.** No production-grade Raft exists in
  TypeScript. Owning a consensus implementation is a project of its own.
- **Postgres as the shared store.** Circular: the store that decides who owns
  Postgres would itself need Postgres failover.
- **rqlite.** MIT and easy from TypeScript, but no leases, no watches and no
  per-user key permissions. The fallback if etcd proves too heavy to operate.
- **Consul.** BSL 1.1 since August 2023, and far more surface than needed.
- **Gossip (SWIM, Serf).** Gives "who seems up", which can disagree under a
  partition. etcd leases already give liveness at two to ten nodes.
- **NetBird.** The runner-up. Its server parts are AGPLv3 since v0.53.0, with
  more components and an identity-provider-centred setup.
- **Plain WireGuard managed by the daemon.** No NAT traversal, so home boxes
  could only reach public ones.
- **ZeroTier, Netmaker.** Licence: ZeroTier's controller is source-available
  since 1.16, and Netmaker's `ee` module is still SSPL.
- **Kubernetes or k3s.** The thing the project exists to not require.
- **step-ca as the fleet's CA.** A second daemon on the authority to run and
  back up, with CRL support marked experimental, and the rules for what to
  sign would still be ours, as its webhooks.
- **Vault.** BUSL since 1.15.
- **restic for exports.** No public-key encryption (restic issue 187), so a
  data node holding an export could not be kept from reading it.
- **The daemon supervising Headscale and etcd as child processes.** systemd
  and launchd already do it, and keep them up when the daemon restarts.

## Consequences accepted

- **A fleet costs one more box,** the authority, from the first day. It is
  small (the target is 1 vCPU and 512 MB, to be measured) and must sit with
  a different provider or network from the data nodes to be worth anything.
- **Two new programs on every data node,** `tailscaled` and, on voters, an
  etcd member. Their footprint on a 1 GB box is not measured yet. Measuring
  it is the first step.
- **A node in a fleet cannot always create or delete a project.** A single
  box always can. A fleet node can only while the etcd majority is reachable.
  Serving is never affected, but this is a real step down and is stated in
  the docs.
- **Every person's request depends on the identity node.** Accounts live
  there, so while it is down no person can sign in or act over the network on
  any node. The box owner (the unix socket, the operator password and legacy
  tokens) keeps working on every node, for that node's own projects.
- **Reading or changing a project on another node needs Phase E of ADR
  0026.** Until the CLI can sign in as a person, a project's logs, status,
  tables and changes are reached on its own node. The fleet-wide list of
  projects and owners, and fleet status, work for the box owner from the
  start.
- **A name conflict blocks changes to that project until it is repaired.**
  A project lives on one node, so two records for one name is a fault to
  repair, not a state to work around. Its owner keeps serving it. Uzair
  accepted this on 2026-12-09.
- **Going from one voter to three passes through two,** for as long as one
  promotion takes, and losing either voter then freezes the index until it
  returns or `hobby fleet recover` runs. etcd allows no way round it, since it
  changes membership one member at a time.
- **etcd is sensitive to slow disks and slow links.** Timeouts need tuning,
  and the spec has to show it stays stable on the boxes this project targets.
- **Losing the authority** stops joins, signing and mesh changes until it is
  restored from an export onto a new box under the same DNS name. Every
  project keeps working, and so does the index once three voters exist.
  Certificate renewal waits too, which matters only after 60 days, when the
  first certificates start to expire.
- **A compromised node can squat, redirect or delete names,** all of them at
  once, and a compromised voter can corrupt or freeze the whole index.
  Either is a denial, visible in `hobby fleet status`, and undone by
  removing the node and repairing names from the project records. Neither
  can add a node, un-revoke one, or change a project on another node. A
  compromised node does see the token of every person who signs in on it,
  and that token works on every node, as it would on any box the person
  trusts with it. A compromised voter could also send itself requests meant
  for a project's owner, from nodes that never saw the real owner, until the
  conflict is reported.
- **A compromised identity node controls the fleet,** since it decides every
  person's access. That is ADR 0026 on one box, extended to every node.
- **Org admins act on every node,** including a box that was solo before it
  joined, and a person's token works on every node.
- **The authority's relay is not a dependency of the index,** but node pairs
  with only a relayed path lose each other while the authority is down,
  unless the operator turns on Tailscale's public relays (encrypted, but
  Tailscale then sees which nodes talk).
- **Losing the recovery key and every export ends the fleet.** Every node
  leaves and joins a new one. No project data is affected.
- **Hobbyist now runs `tailscale up` on fleet nodes,** which `tailnet.ts`
  deliberately did not. It never edits routes, DNS or firewall rules.
- **The daemon manages system services as root.** On Linux it already runs
  as root. On macOS that means LaunchDaemons, which the owner has still to
  accept. The authority's systemd unit does not require Docker, unlike
  `scripts/hobby.service` today.
- **The `etcd3` client is a dependency to watch.** Its last release was 1.1.2,
  in October 2023. One module speaks to etcd, so replacing it stays small.
- **A Mac is a voter only if measured to work,** and a laptop or any box that
  sleeps should never be one. etcd runs as a binary on the host, so it can
  bind the mesh address on macOS, but that is confirmed in the first step,
  not assumed.

## What would have to change to revisit

- **Retreat** to bring-your-own tailnet only, with no managed Headscale, if
  keeping Headscale current costs more than one fix a month in real use.
- **Replace etcd with rqlite** if etcd cannot stay stable on the cheapest
  boxes the design partner runs without timeouts so long that failover would
  be meaningless, or if etcd's per-user key permissions do not work as
  decision 5 needs.
- **Delete the fleet** if, sixty days after it ships, the design partner is
  not running a fleet daily. A capability nobody runs is the half-finished
  platform this project guards against.
- **Reopen decision 6** if operators repeatedly ask for placement to happen
  on its own. Automatic placement can sit on top of operator placement. The
  reverse is not true.
