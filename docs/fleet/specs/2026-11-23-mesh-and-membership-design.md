# Mesh and membership: design

Status: ACCEPTED (ADR 0024, accepted 2026-12-15 for `staging`)
Date:   2026-11-23, revised 2026-12-09 after review on PR #230 and the local
        F0 run, and 2026-12-15 to name the open-source tools it uses.
        Amended 2026-12-15 with what building F1 found (see "Amendment,
        2026-12-15" at the end), which takes precedence over the text above
        where they differ.

Nothing in this document is built. Every command, key and endpoint below is a
proposal. Evidence for the choices is in
`docs/fleet/research/2026-11-23-mesh-and-membership-prior-art.md` and, for
what F0 has already checked, `docs/fleet/research/2026-12-09-f0-local-results.md`.
It depends
on ADR 0026 (accounts and one org), on PR #231, and parts of F5 depend on
that ADR's Phase E, which is not built. Those parts are marked.

## Goal

Several Hobbyist boxes join into one fleet. They reach each other over a
private network, agree on which node owns each project, and let a person act
on any project from any node. Nothing here moves data between nodes, and
nothing here makes a project survive the loss of its node. That is the next
design, multi-node Postgres, which builds on this one.

What an operator gets:

- `hobby fleet status` on any node shows every node, its role, its version
  and its health, and any conflict in the index.
- `hobby projects` on any node lists every project in the fleet and the node
  it lives on.
- `hobby connect shop` on any node says which node `shop` is on and its
  address. The password is printed only on the owner, or after Phase E for a
  signed-in person allowed to read it (F5).
- Project names are unique across the fleet.
- Once ADR 0026's Phase E ships: `hobby new shop --on node-b`, and every other
  change to a project, works from any node for a signed-in person.
- A box that never joins a fleet behaves exactly as it does today, with no
  new process.

## Terms

- **Node.** One box running a Hobbyist daemon that has joined a fleet.
- **Authority.** The node that holds no projects and runs Headscale, the
  fleet's signing keys and the first etcd voter. `hobby fleet init` runs on it.
- **Data node.** Any other node. It holds projects.
- **Voter.** A node running an etcd member that takes part in the majority.
  The count of voters is always 1, 3 or 5.
- **Identity node.** The data node whose `identity.db` (ADR 0026) holds the
  fleet's org and accounts.
- **Owner.** The one data node a project lives on.
- **Fleet document.** The one record, signed by the authority, that says who
  is in the fleet (F4).
- **Index.** The keys in etcd described in F4. It holds pointers, never data.
- **Assertion.** The signed, one-use pass the identity node issues for one
  forwarded request (F5). The review on PR #230 calls it "the pass".
- **Learner.** An etcd member that receives the log but does not vote. Every
  voter starts as one (F3).

The running example: **auth** is the authority, **node-a** and **node-b**
are data nodes, and node-a is the identity node.

## What already exists, and what each piece changes

| Today | File and symbol | Changes |
|---|---|---|
| One SQLite store, one writer | `packages/core/src/store.ts` `openStore`, called only from `packages/cli/src/daemon/context.ts` | Gains a fleet stamp (F4). Otherwise unchanged: it stays the record of the node's own resources. |
| One daemon per machine | `packages/cli/src/daemon/single-instance.ts` `DAEMON_LOCK_PATH` | Unchanged. One node is one daemon. |
| Tailnet noticed, never managed | `packages/cli/src/daemon/tailnet.ts` `parseTailscaleStatus` | The daemon runs `tailscale up` once on fleet nodes (F2). |
| Proxy routes to loopback | `packages/cli/src/daemon/proxy-resolve.ts` `targetFor`, `ProxyTarget.host` in `packages/proxy/src/proxy.ts` | Unchanged. Routing traffic to another node is the front door design. |
| API on `127.0.0.1:apiPort` only | `packages/cli/src/daemon/server.ts` (`listen(tcpServer, { port: opts.apiPort, host: '127.0.0.1' })`) | Unchanged. A separate fleet listener is added on the mesh address (F5). |
| Supervised child process | `packages/cli/src/daemon/proxy-supervisor.ts` `superviseProxy` | Unchanged, and not reused. Headscale, etcd and `tailscaled` run as system services the installer writes (F1, "Installing"). The daemon only writes their configuration and asks the service manager to restart them. |
| A systemd unit for the daemon | `scripts/hobby.service`, `Requires=docker.service` | The authority's unit must not require Docker, which it does not run (F1, "Installing"). |
| Connection strings carry the password | `connectionRoute` in `packages/cli/src/daemon/routes.ts`, built from `resource.config.password` | Unchanged on the owner. Across nodes, see F5. |
| Eject | `packages/cli/src/daemon/routes.ts` `ejectRoute`, `renderCompose` | Unchanged. Per node. |

## F0. Measure and verify before building

Footprint and stability numbers in the research are recalled, not measured,
and several behaviours below were assumed. F0 checks them before F1, with
hardware, disk type and versions stated. Results go in
`docs/fleet/research/`, dated, and every check is a script in
`scripts/fleet-f0/` (its `README.md` says how to run each).

The checks that need no real VPS ran in Docker on 2026-12-09:
`docs/fleet/research/2026-12-09-f0-local-results.md`, against etcd v3.6.17
and v3.7.4, Bun 1.3.5 with `etcd3` 1.1.2, Headscale v0.29.7 and Tailscale
1.78.1, 1.80.0 and 1.104.7. This spec already reflects what they found.

**Settled by the local run:**

3. **etcd permissions.** PASS through the gRPC client: the F3 table holds,
   with three findings now written into F3 and Security (only `root` can
   snapshot, a node can delete every name, the etcd server certificate needs
   clientAuth too). The HTTP/JSON gateway cannot carry a certificate's common
   name, so it is rejected (F3).
4. **From Bun.** `etcd3` under Bun 1.3.5 over mutual TLS does range, put,
   txn, lease grant, keepalive, watch and the F4 create flow, with ECDSA
   P-256 server certificates. It cannot handshake with an Ed25519 server
   certificate, so every leaf is P-256 (F1).
5. **etcd peer trust.** Client certificates, other common names and revoked
   peer certificates are refused on the peer port. The list is reread on
   every new connection, must be DER, and fails closed when malformed. It
   does not cut off a running voter; `member remove` does (F3).
6. **Ports, in part.** A path is direct when a peer's `CurAddr` is
   non-empty (F3). The ports themselves need real NAT.
7. **Headscale, in part.** Key expiry is off for pre-auth-key nodes and can
   be disabled per node. v0.29.7 accepts Tailscale 1.80.0 and 1.104.7 and
   refuses 1.78.1. Pre-auth keys are single-use and expire. Deleting a node
   takes it off the mesh.

The voter changes of F3 and F7 (learners, promotion, the two-voter window
freezing with one down, `member remove` needing a retry, three voters
losing one and two, recovering from a snapshot with users and roles intact,
and two learners caught up and promoted back to back under `--max-learners
2`) and the F4 create flow under a lease also ran and hold, with the
findings written into F3 and F4.

**Run on a real box on 2026-12-14** (DigitalOcean 1 vCPU, 1 GB, Ubuntu
24.04, one hour idle; `docs/fleet/research/2026-12-14-f0-footprint-real-box.md`):

1. **Footprint, in part.** Data node additions: PASS, `tailscaled` plus one
   etcd member peaked at 67.8 MB. Authority helpers (Headscale, etcd,
   `tailscaled`) peaked at 120.4 MB, inside 512 MB, but the daemon in
   authority mode is not built and was not counted, and the box was 1 GB,
   not 512 MB. Still to run: the authority with the daemon, on a 512 MB
   box. `scripts/fleet-f0/vps/footprint.sh`.

**Still to run on real boxes:**

2. **Stability.** Three etcd voters on three providers with direct mesh
   paths. Leader elections per hour at default timeouts and at heartbeat
   500 ms, election 5000 ms. `scripts/fleet-f0/vps/elections.sh`.
6. **Ports and paths through real NAT.** Which ports the authority and a
   data node must open (expected: TCP 443 and UDP 3478 on the authority, UDP
   41641 on data nodes, optional), and which pairs get a direct path.
   `scripts/fleet-f0/vps/paths-and-ports.sh`.
7. **Headscale's built-in ACME** on the authority with nothing in front of
   it. Needs a public DNS name; by hand, steps in `scripts/fleet-f0/README.md`.
8. **A Mac Mini.** Whether it can run `tailscaled`, etcd as a binary and the
   daemon as a voter, and whether a data node there can bind the mesh
   address. `scripts/fleet-f0/vps/mac-mini.sh`.
9. **The two-voter window,** on the same three boxes as item 2: the time
   from the commit of node-a's promotion to the commit of node-b's, with the
   sequence F3 uses (both learners caught up first, under `--max-learners
   2`), over at least ten runs, worst case reported.

**Still to run locally:**

10. **Certificate renewal without a restart.** That etcd picks up renewed
    server and peer certificate files for new connections when they are
    renamed into place, and that a Bun listener can swap its certificate
    for new connections, as F1 "Certificates" relies on.
11. **A snapshot from a member without a majority.** That `etcdctl snapshot
    save` as `root` against a surviving member of a cluster that has lost
    its majority returns that member's data, as `hobby fleet recover`
    tries first (F7).
12. **The libraries inside the compiled binary.** That `@peculiar/x509` and
    `jose` work inside the compiled Bun binary: making a CA, signing a
    request, building a DER CRL, and signing and verifying a JWT with the CA
    key type F1 settles on. `@peculiar/x509` v3 declares Node `^20.19` and
    needs a `Reflect` metadata polyfill, so this is checked, not assumed.

**Exit:** the data node additions use under 200 MB resident on the 1 GB box,
the authority fits in 512 MB, the three-voter etcd has no more than one
election per hour at the raised timeouts, and the two-voter window is under
ten seconds at its worst. If footprint or stability fails, stop and reopen
ADR 0024 (rqlite is the named fallback for etcd). If only the window fails,
reopen F3's promotion sequence.

## F1. The authority

### Installing

`install.sh --fleet-authority` on a small box with a public address. It
installs the Hobbyist daemon, the distribution's `tailscale` package, and
pinned Headscale and etcd binaries. Their versions and SHA-256 checksums are
pinned in `packages/cli/src/daemon/fleet/releases.ts`, and the install
refuses a binary whose checksum does not match. The daemon never downloads
anything itself. Docker is not needed on the authority, so the authority's
systemd unit for the daemon must not carry `Requires=docker.service`, as
`scripts/hobby.service` does today.

`install.sh --fleet` on a data node installs `tailscale` (refusing a version
outside the range the pinned Headscale supports) and the pinned etcd binary.
etcd runs as a binary on the host, not a container, so it can bind the mesh
address on Linux and macOS alike.

**Headscale, etcd and `tailscaled` are system services, not children of the
daemon.** The installer writes them, and the service manager keeps them
running, so a daemon restart or crash never takes them down:

- **Linux, systemd.** Headscale is installed from its pinned, checksum-verified
  `.deb`, which ships its own `headscale.service`. The distribution's
  `tailscale` package ships `tailscaled.service`. The installer writes
  `hobby-etcd.service` for etcd.
- **macOS, launchd.** `tailscaled install-system-daemon` writes
  `/Library/LaunchDaemons/com.tailscale.tailscaled.plist`. The installer
  writes `/Library/LaunchDaemons/sh.hobbyist.etcd.plist` for etcd. Headscale
  runs on the authority only, which is a Linux box.

etcd reads everything from one config file,
`$HOBBY_HOME/fleet/etcd/etcd.conf.yml` (`--config-file`), which both the unit
and the plist point at, since launchd has no `EnvironmentFile`. On a node
that is not a voter the etcd service is installed but not started. Wherever this
spec says the daemon starts, restarts or stops etcd (a learner starting in
F3, a demotion, a leave, a restore), the daemon writes that file and asks the
service manager to act: `systemctl restart hobby-etcd`, or `launchctl
kickstart -k system/sh.hobbyist.etcd` on macOS, and the matching stop. It does
the same for Headscale's config. The daemon needs root for this, which it
already has under `scripts/hobby.service` on Linux. Whether it may on macOS is
open question 6.

### Creating a fleet

`hobby fleet init --name <fleet> --host <dns name>` on the authority:

1. Refuses unless `<dns name>` resolves to this box's public address, and
   refuses a box that has any project or an org, since the authority holds
   neither (ADR 0024 decision 2). The DNS name is what lets a replacement
   authority take over (F7).
2. Writes Headscale's config, `/etc/headscale/config.yaml`, and starts its
   service (`systemctl restart headscale`), with its state where its package
   puts it, `/var/lib/headscale/` (mode 0700), on TCP 443 with a
   certificate from its built-in ACME, or from operator-provided files
   (`--tls-cert`, `--tls-key`) if F0 item 7 fails. The authority runs no
   Caddy, so 443 is free. Headscale's own relay is enabled. Tailscale's
   public relays are off by default (`fleet.publicDerp: false`), and F3 makes
   sure the index does not depend on any relay.
3. Creates two CAs under `$HOBBY_HOME/fleet/authority/ca/`, mode 0600, valid
   for ten years: the **fleet CA**, which signs node certificates and the
   fleet document, and the **peer CA**, which signs etcd peer certificates for
   voters only. The CA keys may be Ed25519. Every leaf certificate is ECDSA
   P-256, because Bun 1.3.5 cannot complete a TLS handshake with a server
   that presents an Ed25519 certificate (F0 local results, "The client from
   Bun"), and a daemon verifies etcd's client port and every fleet listener
   as a server. The leaf certificates, their usages and their lifetimes are
   in "Certificates" below. It also writes an empty peer revocation list,
   in DER and signed by the peer CA, since etcd refuses every peer while the
   list file is missing, empty or malformed (F3).
4. Brings the authority onto the mesh with a pre-auth key from its own
   Headscale.
5. Writes etcd's config file and starts its service as the only voter,
   enables etcd authentication, creates the
   `authority` user (read-write on `/hobby/v1/`) and the `root` user etcd
   requires, and writes the first fleet document (F4, epoch 1). The `root`
   client certificate stays on the authority. Only `root` can take snapshots,
   change membership and manage users (F0 local results, "etcd permissions"),
   so those are the authority's jobs alone.
6. Creates the **recovery key**, an X25519 key pair in the `age` format,
   generated with `age-encryption` (typage, the TypeScript implementation of
   age, BSD-3). The
   authority keeps only the public half, and encrypts every export to it
   (F7). The private half is written to `--recovery-key-out <file>`, mode
   0600, or printed once, and is never stored on the authority. The docs tell
   the operator to keep it with their other recovery codes, off every box in
   the fleet.

The authority runs the daemon in authority mode
(`HOBBY_FLEET_ROLE=authority`): the fleet listener, and the configuration of
the Headscale and etcd services beside it, and nothing else. It starts no proxy, no Caddy and no containers, and refuses
`hobby new`.

### Certificates

The authority signs every certificate. No other box holds a CA key.
Certificates, signing requests and revocation lists are made in the daemon
with `@peculiar/x509` (MIT), on WebCrypto keys, not by a separate CA server.
step-ca was considered and rejected: it is a second daemon to run and back
up, its CRL support is marked experimental, and the rules for what to sign
(below) would still be ours, written as its webhooks. Vault was rejected for
its licence, BUSL since 1.15.

| Certificate | CA | Held by | Common name | SAN | Usages |
|---|---|---|---|---|---|
| Node client | fleet | every node, the authority included | the node id (`authority` for the authority) | none | clientAuth |
| Listener | fleet | every node | the node id | the node's mesh IP | serverAuth |
| etcd server | fleet | every voter | the node id | the node's mesh IP, and the node id as a DNS name | serverAuth and clientAuth |
| etcd peer | peer | every voter | `hobby-voter` | the node's mesh IP | serverAuth and clientAuth |
| `root` | fleet | the authority only | `root` | none | clientAuth |

All are ECDSA P-256. The etcd server certificate carries clientAuth as well,
because etcd's built-in gateway dials its own client port with it and logs
`incompatible key usage` otherwise. The peer certificate names the voter's
mesh IP because etcd checks that a connecting peer's certificate matches the
address it connects from, and with `--accept-dns=false` no name would
resolve (F0 local results, "Peer trust"). A client of a fleet listener
checks that the certificate chains to the fleet CA, names the mesh IP it
dialled, and has as its common name the member the fleet document lists at
that address.

**Lifetime.** Every leaf certificate is valid for 365 days, with `notBefore`
set five minutes in the past for clock drift. A node is cut off by removal
(F6), never by waiting for expiry. A leaked node key is a compromised node,
and is handled by removing it: until then its holder can renew as that node,
as it could act as that node.

**Renewal.** Each node's daemon renews its own certificates once 60 days or
fewer remain, checking at start and every hour:

1. It makes a new key per certificate and calls `POST
   /v1/fleet/certificates/renew` on the authority's fleet listener with its
   current client certificate and one signing request per certificate it
   holds.
2. The authority signs only if the caller's client certificate fingerprint is
   listed for a member in the current fleet document and is not revoked. It
   ignores the request's subject and SAN: the common name is the caller's
   node id, the SAN is the mesh IP the fleet document lists for it, and voter
   certificates are issued only to voters. On this one endpoint an expired
   client certificate is accepted if it meets those conditions and expired
   less than 180 days ago, so a node
   whose certificates lapsed while the authority was down can renew once it
   returns. The fleet listener asks for a client certificate in the TLS
   handshake but checks it itself after the handshake, chain, expiry and
   fleet document, which is what lets this one endpoint skip the expiry
   check. The listener, etcd server and peer certificates are signed and
   returned at once. A new client certificate is returned only after the
   authority has written a fleet document listing its fingerprint beside the
   old one, since no listener would accept it before. If the index is
   unavailable, the client certificate is refused for now and the node
   retries. The other three never wait for the index, so voters whose peer
   certificates lapsed can renew them and bring the index back.
3. The node writes each new certificate and key to a temporary file and
   renames it into place, so etcd and the listener never read half a file.
   etcd rereads its certificate files on new connections, and the daemon's
   listener loads the new certificate for new connections (F0 item 10 is to
   confirm both). Existing connections finish on the old one.
4. The node confirms. The authority writes a further fleet document without
   the old fingerprint, retrying until the index takes it, and the node
   deletes the old keys. Until the old
   certificate expires it still chains to the fleet CA, so etcd would accept
   it, but its key no longer exists on any box.

The authority renews its own certificates the same way, locally, by the
same rules: its peer and server certificates never wait for the index.

**If the authority is down when renewal is due,** nothing changes for 60
days: the node retries every hour on its current certificates. `hobby fleet
status` warns from 60 days before expiry and reports an error from 14. If a
certificate expires anyway, that node loses the index, the fleet listeners
and, on a voter, raft, exactly as if its mesh were down: it keeps serving its
projects and refuses index changes. If every voter's peer certificate
expires, the index stops until the authority is back and the voters renew.
Step 2's acceptance of an expired certificate is what makes that return
automatic.

**Revocation and renewal.** A removed node is not a member, so its renewal is
refused. Removal revokes every fingerprint listed for the node (F6), and the
fleet document keeps each revoked fingerprint with its expiry until that date
passes, so the list stays short.

**A changed mesh IP.** Headscale keeps a node's address for as long as the
node exists, so this is rare. If it happens, the authority, which checks
Headscale every minute, writes a fleet document with the new address and,
for a voter, updates the etcd member's peer address. The node, which sees its
own address change in `tailscale status --json`, renews at once, and the new
certificates carry the new SAN.

## F2. Invites and joins

### Inviting

`hobby fleet invite [--expires 1h] [--no-vote] [--identity] [--out <file>]` runs on the
authority's unix socket, by its box owner. Once ADR 0026's Phase E ships, an
org admin can also run it from any node: it is forwarded with an assertion
for the `fleet.invite` action (F5), which the identity node grants to admins
only. A node certificate alone can never create an invite. It:

1. Creates a single-use Headscale pre-auth key that expires with the invite.
2. Creates a one-time secret, and records its SHA-256 as `{state: open,
   expiresAt, noVote, identity}` in `$HOBBY_HOME/fleet/authority/invites.json` (mode
   0600) on the authority's own disk. Invites are never kept in etcd, because
   a voter can write anything there.
3. Prints a join token once: the authority's DNS name, its mesh IP, the
   fleet CA fingerprint, the pre-auth key and the secret. With `--out` it writes it to
   a file, mode 0600, and prints nothing. The token is never logged. The docs
   say to move it by file, never by chat.

### Joining

`hobby fleet join --token-file <path> [--name <label>]` on a data node. The
join is resumable: every step records its progress in
`$HOBBY_HOME/fleet/join.json`, and `hobby fleet join --resume` continues from
the last finished step.

1. Refuses if the box is already in a fleet, and refuses if `tailscaled` is
   logged in to any other control server (a personal tailnet that
   `tailnet.ts` noticed, or a fleet the box left with `--force`), since
   `tailscale up --login-server` would move the box off it and could cut the
   operator's own remote access. `--replace-tailnet` runs `tailscale logout`
   first and goes on.
2. Runs `tailscale up --login-server https://<dns name>
   --auth-key=file:<path> --hostname <label> --accept-dns=false
   --accept-routes=false`, the key in a 0600 file that is removed when the
   command ends, never an argument (item 53). Whether
   the step worked is decided by `tailscale status --json` reporting
   `BackendState: Running`, polled for up to 30 seconds, never by the exit
   code of `tailscale up`: in the local F0 run it once exited non-zero with a
   stale error after a join that had succeeded. `--resume` makes the same
   check before deciding whether to run this step again.
3. Calls the authority's join endpoint at the mesh IP in the token (F5),
   verifying that the authority's listener certificate chains to the CA
   whose fingerprint the token holds, names that mesh IP, and has the common
   name `authority`. It sends the secret, signing requests for its client
   and listener certificates (F1, "Certificates"), its project names,
   whether it has an org (ADR 0026), and if so the org's assertion public
   key.
4. The authority checks, in its own invite file, that the invite is `open`
   and unexpired, then that no project name is taken, that the label is not
   already used by a member, and that the box brings an org only if the
   invite was made with `--identity` and the fleet has none. An invite
   without `--identity` refuses a box with an org, so no box becomes the
   identity node, which controls the fleet's access, by accident. If any check fails it refuses,
   listing the reasons, deletes the box's Headscale node, and marks the invite
   `refused`. The pre-auth key was spent at step 2, so the operator makes a
   new invite after fixing the cause.
5. Under the invite file's lock, only if the invite is still `open`, the
   authority marks it `claimed` with a new node id and the public key from the
   box's signing request. A second use of the token fails here.
6. The authority assigns the node id `node-<uuid>`, never reused, and signs
   the node's client and listener certificates as F1 "Certificates" lays
   out: common name that id, the listener's SAN the mesh IP Headscale gave
   the node at step 2, the client certificate with clientAuth only. The
   signing requests' subjects and SANs are ignored. `--name` is a label
   shown to people, never an identity. Labels are unique in the fleet, and
   `authority` and `root` are refused, so every command that takes `<node>`
   accepts the node id or the label. It creates an etcd user for that id with the data node
   role (F3), adds the node to the fleet document as a non-voter (F4, a new
   epoch), and returns the certificate and the fleet document. The invite
   stays `claimed` until the node confirms at the end of step 7, so a lost
   response can be fetched again by `--resume`, which proves itself with the
   claimed secret and the key in the signing request.
7. The node verifies the fleet document against the pinned fleet CA, writes
   the fleet stamp into its store (F4), starts its liveness key, and
   registers each of its projects with the create flow (F4).
8. If the box brought an org, the authority records it as the identity node
   in the fleet document, with the node's assertion public key. `hobby create
   org` is refused on a fleet node (identity Phase G, G4), so the identity
   node can only change by a box with an org joining an org-less fleet with
   an `--identity` invite. Uzair accepted the consequence as
   a limitation on 2026-12-09: a fleet that starts without an org gets one
   only when a box that already has an org joins it.
9. Voter promotion (F3) runs.

Step 2 puts the box on the mesh before the invite is checked. Every minute
the authority deletes any Headscale node that is not a member in the fleet
document and whose invite is no longer `open` or has expired, so a join that
was abandoned, or a stolen token used without the secret, does not leave a
box on the mesh. Pre-auth-key nodes never expire on their own (F0 local
results, "Headscale").

If the join stops between steps 5 and 7, `--resume` finishes it. If it is
abandoned, `hobby fleet remove <label>` on the authority cleans up.

## F3. etcd: voters and permissions

### Who can vote

A voter takes part in raft, the protocol etcd uses to agree. Raft trusts
every voter: a voter can become leader and put anything in the log,
whatever its etcd role says. So etcd's permissions (below) limit non-voters
only, and:

- **Peer certificates go to voters only,** from the peer CA, all with one
  common name, `hobby-voter`, and each naming its voter's mesh IP (F1,
  "Certificates"). Every member trusts only the peer CA and accepts only
  that common name (`--peer-cert-allowed-cn`). So a non-voter's client
  certificate cannot speak raft (F0 local results, "Peer trust").
- **A voter is removed by `etcdctl member remove`, nothing else.** The local
  F0 run revoked a running voter's peer certificate and it kept writing
  through raft, even after a restart: the revocation list is checked only by
  the member accepting a connection, and the other members still dial the
  revoked voter with their own valid certificates. `member remove` cut it off
  at once. So every flow that takes a voter out (F6, F7) runs `member remove`
  first.
- **The peer revocation list stops a removed voter rejoining.** Every member
  loads it with `--peer-crl-file` and rereads it on each new peer
  connection, so a removed voter's peer certificate cannot be used to join
  again. etcd refuses every peer connection, valid voters included, while the
  file is PEM, empty or malformed. So the authority builds it with
  `@peculiar/x509`'s CRL generator, writes it in DER only,
  and changes it one voter at a time: it sends the new list to that voter's
  daemon over the fleet listener, the daemon checks it parses and is signed
  by the peer CA, writes it to a temporary file and renames it into place,
  and the authority then opens a new TLS connection to that member's peer
  port with its own peer certificate (`GET /members`, as the F0 check did),
  which makes etcd read the new list, before sending it to the next voter.
  For the authority's own member, the daemon on the authority makes the same
  check with the authority's peer certificate against its own peer port. If
  the check fails, the authority tells that voter's daemon to put the
  previous file back, and stops the rollout. A voter that is down is skipped:
  its daemon fetches the current list from the authority before starting
  etcd, and the authority sends it again once the voter is back. A list past its
  `nextUpdate` is still used, so an authority that is down for a long time
  does not cut raft.
- **A voter is trusted with the index's contents,** and can corrupt or freeze
  it. It is not trusted with access: everything that grants access is in
  the signed fleet document (F4), which a voter cannot forge.

### Voter count

The count is always 1, 3 or 5.

- A fleet starts with one voter, the authority. With one voter, the index is
  available exactly while the authority is up and reachable.
- A data node is promoted only if there is a direct path, not a relayed
  one, between it and every other voter, and between it and the other node
  promoted with it, and it was not joined with `--no-vote`. Each node reports
  its own view: its daemon reads `tailscale status --json` and returns, over
  the fleet listener, which peers have a direct path. A peer's path is
  direct when its `CurAddr` is a non-empty `ip:port`. `Relay` names the home relay region whether or not the
  path is relayed, so it is not read (F0 local results, "Headscale").
  Otherwise the node stays a non-voter, and `hobby fleet status` says why.
  So the majority never depends on the authority's relay.
- Later nodes stay non-voters until two can be promoted together, up to five
  voters.
- Every minute the authority checks each voter's paths, after a ping to
  warm them, since an idle path can show as relayed. A voter relayed for over
  10 minutes is reported, and swapped for a qualifying non-voter if one
  exists.
- Laptops and any box that sleeps should be joined with `--no-vote`.
- A voter should have a stable public address. Peers learn a changed address
  through Headscale and its relay, both on the authority, so a voter behind
  home NAT whose mapping changes while the authority is down loses its direct
  paths until the authority returns. A box behind home NAT is a voter only if
  the operator accepts that.

### Going from one voter to three

etcd changes membership one member at a time, so one voter cannot become
three in a single change: the fleet passes through two voters. With two
voters the majority is two, so losing either one, the authority or the newly
promoted node, freezes the index until it returns. Learners never count
toward the majority, so a fleet with one voter and any number of learners
still needs only the authority. The window that matters runs from the commit
of node-a's promotion to the commit of node-b's.

etcd's default `--max-learners 1` refuses a second learner while one exists
(F0 local results, "Voter changes"), so with defaults node-b cannot be
prepared before node-a is promoted, and the window would include adding
node-b, starting its etcd and its catch-up. Every member therefore runs with
`--max-learners 2`, the same value on every member since each member checks
the limit when it applies the change, and the authority, holding `root`:

1. Asks node-a's daemon, over its fleet listener with the `authority`
   certificate, for signing requests for an etcd server and a peer
   certificate, signs them (F1, "Certificates"), and sends them back with the
   current peer revocation list and the member list.
2. Adds node-a as a learner (`member add --learner` with
   `https://<node-a mesh IP>:2380` as its peer URL), and node-a's daemon
   writes its etcd config file with `initial-cluster-state: existing` and
   asks the service manager to start it (F1, "Installing").
3. Does steps 1 and 2 for node-b.
4. Waits until both have caught up, which etcd reports by no longer refusing
   `member promote` with "can only promote a learner member which is in sync
   with leader". Learners do not vote, so nothing is at risk yet.
5. Promotes node-a, then node-b at once. This step is the two-voter window.
6. Writes a new fleet document listing both as voters, so every node adds
   them to the endpoints it dials.

Every membership call in these steps, and in F6 and F7, is retried every
second for up to a minute when etcd answers `etcdserver: unhealthy cluster`,
which it does for a few seconds after a member starts or is promoted (F0
local results, "Voter changes"). Only after a minute of refusals is the step
declared failed.

When the step fails:

- **Before step 5,** a learner did not start or catch up: the authority
  removes both learners and the fleet stays at one voter. Nothing was at
  risk.
- **At step 5, node-b's promotion fails** while the authority and node-a are
  up: the authority removes node-b's learner, then removes node-a as a
  member, and the fleet is back at one voter.
- **At step 5, node-a or the authority goes down:** the index is frozen until
  it returns, then heals on its own, and the authority finishes the step. If
  node-a never returns, the way out is `hobby fleet recover` (F7).

How long the window is on real boxes is not known yet. In the local F0 run
in Docker (`scripts/fleet-f0/45-etcd-voter-window.sh`) it was 1.5 to 1.7 s
with this sequence, Docker overhead included, against 5.6 to 33 s with
default etcd, where node-b is added and started only after node-a's
promotion. F0 item 9 times it on the same boxes as the stability test. If it is more than ten seconds there, it is reported in the
F0 results and this section is reopened before F3 is built.

Three to five voters passes through four, whose majority is three. Four
voters survive one loss, as three do, so the larger step has no fragile
window of its own.

### When a voter leaves or is removed

`member remove` is what takes a voter out (above), retried as above.

- **A planned change** (a voter leaving with `hobby fleet leave`, a relayed
  voter swapped, a voter demoted for its protocol in F8): if a non-voter
  qualifies, the authority adds it as a learner, waits for it to catch up and
  promotes it first, then removes the outgoing voter. Three voters become
  four, whose majority is three and which survive one loss as three do, then
  three again, so no two-voter window opens.
- **`hobby fleet remove`:** the node is cut off first (F6), then a
  replacement is staged and promoted as above.
- **No qualifying non-voter:** the authority demotes one more data voter to
  reach the next odd count: 3 becomes 1, 5 becomes 3. Going from three to
  one passes through two voters for as long as one more `member remove`
  takes.

**Demoting a voter** that stays in the fleet: the authority runs `member
remove` for it, the node's daemon stops its etcd member and deletes its etcd
data directory and its etcd server and peer keys, the authority adds its
peer certificate to the peer revocation list, and writes a fleet document
listing it as a non-voter. A later promotion starts it from an empty data
directory with new certificates, as any learner.

Timeouts come from F0's measurements and are written in the as-built
section, not guessed here.

### Permissions for clients

etcd authentication is on, with the user taken from the client
certificate's common name. The daemon speaks etcd's gRPC API through the
`etcd3` client. etcd's HTTP/JSON gateway is rejected: it answers every request
made with a client certificate with `400 CommonName of client sending a
request against gateway will be ignored`, so it cannot carry a per-node user
at all (F0 local results, "The client from Bun"). The gRPC client carries
the common name through to every permission check, so per-node passwords are
not needed. The `etcd3` npm client's last release was 1.1.2, in October
2023, so it is a dependency to watch. Keeping every etcd call in one module
(below) is what keeps a replacement small.

| Role | Read | Read-write |
|---|---|---|
| `root` | everything | everything, plus membership, users, roles and snapshots |
| `authority` | everything under `/hobby/v1/` | everything under `/hobby/v1/` |
| `node-<id>` | everything under `/hobby/v1/` | `/hobby/v1/nodes/<id>/` and `/hobby/v1/names/` |

The local F0 run confirmed the `node-<id>` row through the gRPC client:
refused outside its own prefix (including `nodes/node-ab/` for `node-a`),
on `fleet`, for a transaction with one operation in another node's prefix
(refused whole), and for user, role and member changes.

A non-voting data node can write only its own records and names. Within
that, it can delete every name in one call (`del --prefix
/hobby/v1/names/`), including names other nodes hold, and it can list every
lease and every member's URLs, though it cannot keep alive or revoke another
node's lease. Security covers what that allows.

etcd listens on the mesh address only, with mutual TLS for both client and
peer traffic. Nodes find the voters' addresses in the fleet document, never
from a list fixed at join, so the list follows promotions and replacements.

Only the authority takes snapshots, since `etcdctl snapshot save` needs
`root` and `root` never leaves the authority. It snapshots hourly, keeping 24,
under `$HOBBY_HOME/fleet/etcd-snapshots/` on the authority, and the newest
goes into every export (F7). A data voter holds no snapshots.

One module, `packages/cli/src/daemon/fleet/index-client.ts`, is the only code
that speaks to etcd.

## F4. The index

All keys sit under `/hobby/v1/`. Values are JSON.

### The fleet document

One key, `fleet`, holds the document as a JWT in compact form, signed and
verified with `jose` (MIT). No signing format is built by hand: no canonical
JSON, no detached signature. The JWT carries the standard claims `aud` (the
`fleetId`), `iat` and `jti`, and no `exp`, since a document stays valid
until a higher epoch replaces it. The rest of the payload is the document:

```
{ epoch, authorityGeneration, fleetId, name, authorityHost, protocol,
  etcdClusterId,
  members:  [{ id, label, meshAddress, role: authority|voter|nonvoter,
               certFingerprints, joinedAt }],
  revoked:  [{ fingerprint, notAfter }],
  identity: { node, assertionKey } | null }
```

The authority signs it with the fleet CA key and writes it with a new, higher
epoch on every change: a join, a promotion, a removal, a leave, a new identity
node, a certificate renewal, a changed mesh address. `certFingerprints` lists
the node's current client certificate, and during a renewal also the one it
replaces (F1, "Certificates"). `revoked` holds every peer and client
certificate taken from a removed node, until its `notAfter` passes. Every
node:

- verifies the signature against the fleet CA it pinned at join, and that
  `aud` is the fleet it joined (`jose`'s `jwtVerify`)
- keeps the highest valid epoch it has seen in `$HOBBY_HOME/fleet/document.json`
- ignores a lower epoch, a lower `authorityGeneration` (F7), an invalid
  signature, or the key's deletion
- refuses an etcd member whose responses carry a cluster id other than
  `etcdClusterId` (F7, "Losing the majority")

So a voter that rewrites or deletes the key changes nothing anyone trusts.
Membership, revocation, voter addresses and the identity node's assertion
key are always read from this document.

### The other keys

| Key | Value | Written by |
|---|---|---|
| `nodes/<nodeId>/live` | `{version, protocols, meshAddress}`, with a 15 s lease kept alive every 5 s | that node |
| `nodes/<nodeId>/projects/<projectId>` | `{name, term, state: creating\|ready, createdAt}` | that node |
| `names/<projectName>` | `{projectId, node}` | any data node |

`projectId` is the existing id from `store.ts` (`randomUUID`), so it is
already unique across boxes.

Every lease duration in this design counts from the last keepalive the
etcd leader saw, and a new leader restarts every lease's clock. In the local
F0 run a 10 s lease with no keepalive, whose leader was restarted 5 s in,
lasted 17 to 21 s. So a `live` key disappears 15 s after its node's last
keepalive, or later if the leader changes in that time, and nothing in the
design relies on a key vanishing by a fixed deadline.

### The fleet stamp

At join the node writes `{fleetId, nodeId}` into a one-row table in its own
store. On every start, a node configured as a fleet member compares the stamp
with its configuration. If the stamp is missing or names another fleet or
node, the node is pointed at the wrong data folder: it serves what it has
locally, writes nothing to the index, and reports the mismatch in `hobby
fleet status` and `/v1/health`.

### Finding a project's owner

`names/<name>` gives `{projectId, node}`. The owner is confirmed only if
`node` is a member in the fleet document, `nodes/<node>/projects/<projectId>`
exists with `state: ready`, and no other member's prefix holds the same
`projectId` or a `ready` record with the same name. Prefixes of nodes that
are not members in the fleet document are ignored, so removing a node
settles any conflict it caused. Otherwise the project is
reported as in conflict, and changes to it are refused with: `ownership of
shop is in conflict, see "hobby fleet status"`. A name alone never decides
where a request goes.

Each node also remembers, in its own store, the owner it last confirmed for
every `projectId`. Projects never move between nodes in this design, so if
a project's owner in the index changes while the previous owner is still a
member in the fleet document, the project is reported as in conflict, as
above, until `hobby fleet names repair` or `hobby fleet forget-projects` on
the authority settles it. This stops a compromised voter from deleting
node-b's record, writing its own, and receiving the requests meant for
node-b. Once the previous owner is no longer a member (removed, or forgotten
and rejoined under a new id, as F7 does for the identity node), the new
owner is accepted.

Uzair accepted this as a limitation on 2026-12-09: a
project lives on one node, so two records for one name is a fault to repair
(below), not a state to work around, and changes to that project wait until
it is repaired. Its owner keeps serving it throughout.

### Creating a project

On the owner O, with the index reachable:

1. Grant a 60 s lease and keep it alive until step 3. In one transaction,
   only if `names/<name>` does not exist, put `names/<name>` and
   `nodes/O/projects/<id>` with `state: creating` and `term: 1`, both
   attached to that lease. If the name exists, stop, create nothing, and say
   which node holds it.
2. Write the local store row and create the resources, as today.
3. In one transaction, only if `nodes/O/projects/<id>` and `names/<name>`
   both still have the revisions written in step 1, put both keys again without the lease and with `state:
   ready`. Then revoke the lease.
4. If step 3's comparison fails (the lease was lost, for example to a long
   partition), undo step 2 as a failed create is undone today, and report
   that the name could not be kept.

If the daemon dies after step 1, the keepalive stops, and both keys disappear
on their own 60 s after the last keepalive, later if the etcd leader changes
meanwhile. That delay is harmless: step 3 compares the revision, and
reconcile ignores `creating`. If it dies after step 2, the same happens,
the local row exists, and reconcile registers it again at the next start. A
reservation that is `creating` is never touched by reconcile.

### Deleting a project

With the index unreachable a delete is refused, as ADR 0024 decision 10
says, so a name is never left pointing at a project that is gone. Otherwise,
delete the local project first, as today. Then, in one transaction, delete
`nodes/O/projects/<id>`, and `names/<name>` only if it still holds
`{projectId: <id>, node: O}`. If the daemon dies between the two, reconcile
finishes it.

### Reconcile

At start and every minute, each data node compares its own store with its
own prefix. It does nothing while the index is unreachable, while the fleet
stamp is wrong, or while a leave is running.

- **A local project with no `ready` record:** register it with the create
  flow. If the name is now held by another project, report the conflict and
  keep serving.
- **A `creating` record:** ignore it. Its lease cleans it up.
- **A `ready` record whose name key is missing:** create it again, only if
  absent, and list it in `hobby fleet status` as a recreated name with the
  time, since a missing name is either an interrupted delete or another
  node deleting names (Security).
- **A `ready` record whose name key points elsewhere:** report the conflict
  and keep serving. `hobby fleet names repair` (below) settles it.
- **A `ready` record with no local project:** a candidate for removal.
  Candidates are removed, with their names as in the delete flow, unless
  there is more than one and either the local store has no projects or they
  are more than half of the node's records. In those cases nothing is
  removed, the candidates are listed in `hobby fleet status`, and `hobby
  fleet reconcile --apply` removes them once the operator has looked.

### Repairing names

`hobby fleet names repair` on the authority rebuilds every `names/` key from
the project records: for each name, the `ready` record with the lowest etcd
create revision, on a node in the fleet document, wins. It prints every
change before making it and asks for confirmation. This is the way out of
any name conflict, including a name squatted or redirected by a compromised
node. It is not a way out of a redirect that shows no conflict (item 55).

## F5. Acting on another node

### The fleet listener

A new listener, `fleetPort` (default 7438, `HOBBY_FLEET_PORT`), on the mesh
address only, with TLS from the fleet CA. Fleet nodes only. `apiPort` stays
on `127.0.0.1`, exactly as `server.ts` binds it today.

Mutual TLS between daemons stays, even though the mesh already knows which
machine a packet came from. A Tailscale identity names a machine, not a
process: any container on a node shares its mesh IP, so only a certificate
says the caller is that node's daemon.

- **The join endpoint** (authority only) is the one endpoint that takes no
  client certificate. It is authenticated by the invite secret (F2).
- **Every other request** must present a client certificate signed by the
  fleet CA, whose fingerprint is listed for a member in the current fleet
  document and not in its revoked list. A certificate alone allows health,
  the member list, the authority's certificate renewal endpoint (F1), the
  identity node's authorize endpoint (below, whose request carries the
  person's token) and its clock check, and the calls the fleet itself
  makes: exports and fleet documents pushed to every node (F7), the path
  report each node gives the authority, and the voter certificates and
  peer revocation lists sent to voters (F3), all of which the receiving
  daemon accepts only from the `authority` certificate.
- **Every forwarded request about a project needs an assertion, reads
  included:** its logs, its status, browsing its tables, its connection
  string, and every change. ADR 0026 limits which projects a person may see,
  so a read gets the same check a change does. So do the fleet actions,
  inviting and removing a node.

### Assertions (needs ADR 0026 Phase E)

The person's credential is the personal token of ADR 0026's Phase E
(`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`,
section 12). The device flow that issues it is approved on the identity
node's address, where the person's account lives. The token then works on
any node, because every node checks it with the identity node.

A person sends their token to whichever node R they chose to talk to. For
any request about a project owned by another node, read or change, or a
fleet action, R:

1. Finds the owner O (F4). For a fleet action, O is the authority.
2. Calls the identity node's fleet listener, `POST
   /v1/fleet/identity/authorize`, with the token, the request's method and
   path with its query string, the SHA-256 of its body, and O as the
   audience. R does not name the action. The identity node derives the action
   and project from the method and path, using the same route classification
   it uses for a local request (sections 10.2 to 10.4), so an assertion can
   never be asked for one action and used for another. For `hobby new --on
   <node>` there is no project yet: the action is project creation and the
   audience is that node.
3. The identity node resolves the token to a person exactly as it would for a
   local request (section 9.6 of the same design), and reads the person's
   role and project permissions live (sections 10.2 and 10.4). If allowed, it
   returns an assertion, a JWT signed with its assertion key through `jose`
   (MIT), using the standard claims where one exists: `{jti, person, action,
   projectId, aud: O, method, path, bodyDigest, iat, exp: iat + 30 s}`.
   If not, it returns the refusal, which R passes back unchanged.
4. R forwards the request and the assertion to O's fleet listener. If R is
   O, it skips the hop.
5. O, when the request's headers arrive and before reading the body, checks
   the signature against the identity node's key in the fleet document, that
   `aud` is itself and that it has not expired (both by `jose`'s
   `jwtVerify`), that `iat` is after O's daemon started, and that its `jti`
   is not in O's used list. Ids stay in
   the used list until `exp` plus the clock bound has passed. O also
   checks that the method and path are the ones in the assertion, and
   classifies them itself into an action and project, which must match. Once
   the body is read, O checks its digest. Then it runs the request through the
   same route handlers as a local request.

Every node checks its clock against the identity node's once a minute, and
refuses to issue, forward or accept assertions while the difference is over
5 seconds, reporting it in `hobby fleet status`.

What this gives:

- The token goes only to R and the identity node. O never sees it. A node
  that falsely claims a project receives an assertion that works only at
  itself, for that one request, for 30 seconds.
- Removing a person takes effect on their next request on any node, because
  every request is checked live. Nothing is cached.

A request about a project R owns itself is checked by R exactly as ADR 0026
checks a local request, by asking the identity node with the same call, but
nothing is forwarded.

### Listing for a signed-in person

`hobby projects` and `hobby fleet status` read names and owners from the
index, which every node can read. For the box owner that is the whole list,
as before. For a signed-in person, R shows only the projects ADR 0026 lets
that person see: it sends the identity node the person's token and the
project ids it is about to show, in the same authorize call with the list
action, and shows only the ids that come back. No assertion is issued for a
listing, since nothing is forwarded. Filtering a list is not one of G1 to G3
as the identity plan words them (below), so it is the one part of the seam
still to agree with the identity work. Until it is agreed, a signed-in
person's fleet-wide listing is refused and only the box owner lists across
the fleet.

### Who builds what

The identity work (ADR 0026, its plan's Phase G) and the fleet split at the
pass:

- **Identity owns the decision and the signature.** G1 answers "may this
  person make this request?" with the action, the project and yes or no,
  without running the request. G2 lets a node without the accounts have a
  personal token checked by the identity node. G3 is `POST
  /v1/fleet/identity/authorize` and the signed 30 second assertion with the
  fields above; it can only be finished once the fleet listener exists. G4
  refuses `hobby create org` on a box in a fleet, keyed on the fleet stamp
  (F4). G5 is the docs and the People screen saying that an org admin acts on
  every box in a fleet.
- **The fleet owns everything around it:** the fleet listener, the
  certificate check on every connection, R finding the owner and forwarding,
  and what O does with an assertion when it arrives (step 5: signature,
  audience, expiry, start time, used list, method, path, classification,
  digest).
- **The seam** is the authorize call's request and response, and the
  assertion's fields. Neither side changes them without the other.

### Reading a connection string

The owner builds a connection string from the resource's password
(`connectionRoute`). Across nodes:

- **Before Phase E:** `hobby connect shop` on another node prints the owner
  and the address only, and says to run it on the owner for the password.
  No password crosses the fleet listener.
- **After Phase E:** it is a forwarded request that reads a secret, with an
  assertion for that action, exactly as ADR 0026 would allow or refuse it
  locally.

### The box owner

ADR 0026 treats a caller on the unix socket, with the operator password, or
with a legacy `hob_` token as the box owner of that box. The box owner acts
on that box's own projects without an assertion, as today, and is never
forwarded. Those acts still go through the index exactly as described in F4:
`hobby new` reserves its name, and a delete releases it. A request on the
socket for a project owned elsewhere is refused with: `shop is on node-b. Run
this on node-b, or sign in as a person to act on other nodes.`

### Before Phase E

No personal token exists yet, so nothing is forwarded. `hobby fleet status`,
`hobby projects` and `hobby connect` without the password work from any node,
since they read only the index. Every other request about a project, a read
such as its logs or status included, is made on the owner, by its box owner,
and is refused elsewhere with the message above. `hobby new <name> --on
<node>` is refused with the message above unless `<node>` is this node.

### Surface

| Verb | CLI | API | MCP |
|---|---|---|---|
| Create a fleet | `hobby fleet init` | `POST /v1/fleet/init` (socket only) | not exposed: once, on the authority, by hand |
| Invite | `hobby fleet invite` | `POST /v1/fleet/invites` (authority socket, or an admin after Phase E) | not exposed: it produces a secret |
| Join | `hobby fleet join --token-file [--resume\|--rejoin] [--replace-tailnet]` | `POST /v1/fleet/join` (socket only) | not exposed |
| Reinvite after a restore | `hobby fleet reinvite <node>` | authority socket | not exposed |
| Status | `hobby fleet status` | `GET /v1/fleet` | a new fleet status tool |
| List projects | `hobby projects` | `GET /v1/projects` (fleet-wide on a fleet node) | the existing list tool, which gains the node |
| Connect | `hobby connect <name>` | the existing route, which gains the node | the existing tool, which gains the node |
| Place a new project | `hobby new <name> --on <node>` | `POST /v1/projects` `{on}` | the project-creation tool, `{on}` |
| Reconcile | `hobby fleet reconcile [--apply]` | `POST /v1/fleet/reconcile` | not exposed |
| Repair names | `hobby fleet names repair` | `POST /v1/fleet/names/repair` (authority socket) | not exposed |
| Leave | `hobby fleet leave [--force]` | `POST /v1/fleet/leave` (socket only) | not exposed |
| Remove a node | `hobby fleet remove <node>` | `DELETE /v1/fleet/members/:node` (authority socket, or an admin after Phase E) | not exposed |
| Forget a node's projects | `hobby fleet forget-projects <node>` | authority socket | not exposed |
| Export the authority | `hobby fleet authority export` | authority socket | not exposed |
| Fetch an export | `hobby fleet authority fetch-export` | socket only, on a data node | not exposed |
| Restore the authority | `hobby fleet authority restore` | none: run with the daemon stopped | not exposed |
| Recover the index | `hobby fleet recover [--snapshot <file>] [--force]` | none: run with the daemon stopped | not exposed |
| Rejoin etcd | `hobby fleet rejoin-etcd` | socket only | not exposed |

Verbs that hand out secrets or can break the fleet are left out of MCP on
purpose, and the MCP docs say so.

## F6. Leaving and removing

### `hobby fleet leave`

On a node, with the index and the authority reachable. The identity node is
refused unless `--drop-identity` is given, which also clears the identity
node in the new fleet document, so its assertion key stops being trusted.

1. Stops reconcile on this node, so nothing is registered again mid-leave.
2. Deletes its prefix and releases its names, through the delete flow.
3. Asks the authority to take it out. If it is a voter, the authority
   promotes a replacement first if one qualifies, then runs `member remove`
   for it, as a planned change (F3, "When a voter leaves or is removed"). Then it deletes its
   etcd user, writes a new fleet document without it and with its
   certificates revoked, adds its peer certificate to the peer revocation
   list, and deletes it from Headscale.
4. Stops its etcd and deletes its etcd data, runs `tailscale logout`, and
   removes its fleet stamp and fleet configuration.

Every local project keeps running, and the box is a single box again.

`hobby fleet leave --force` does only step 4, for a box that cannot reach the
fleet. If the box was a member the authority does not know has left, it
prints the `hobby fleet remove` command to run on the authority, since a
voter that disappears this way leaves an etcd member behind.

The authority cannot leave. A fleet is ended by every data node leaving and
the authority box being switched off.

### `hobby fleet remove <node>`

On the authority, for a node that is gone or must be cut off. In this order:

1. Deletes it from Headscale, which takes it off the mesh at once. This comes
   first because a compromised voter that is the etcd leader could otherwise
   drop its own `member remove` and keep heartbeating so that no one else is
   elected. Off the mesh, it stops heartbeating, and the others elect a new
   leader.
2. If it is a voter, runs `member remove` for it, retried as F3 says. This is
   what takes it out of raft; revoking its peer certificate alone would not
   (F3, "Who can vote"). This needs the remaining voters to hold a majority.
   If they do not, no step that writes the index can run: the removal stops
   here, the node is already off the mesh, and the way on is `hobby fleet
   recover` (F7), which starts a new cluster without it, followed by `hobby
   fleet remove` again.
3. Writes a new fleet document with the node out of the members, every
   certificate listed for it revoked, and, if it was the identity node, the
   identity node cleared, so its assertion key stops being trusted in the
   same step. It deletes its etcd user. From this point no fleet listener
   accepts it and it can neither read nor write the index.
4. Adds its peer certificate to the peer revocation list (F3), so it cannot
   join raft again.
5. Rebalances voters (F3).

Its project records and their names stay, and `hobby fleet status` marks
them `ownerGone`, because the data is on that box's disk. `hobby fleet
forget-projects <node>` deletes the records and frees the names, and asks for
confirmation first. This design cannot bring the projects back on another
node. Multi-node Postgres can.

A removed node that comes back finds the index and the mesh closed to it. Its
daemon reports "removed from fleet" in `hobby fleet status` and keeps serving
its projects as a single box would. To bring it back into the fleet, the
operator runs `hobby fleet forget-projects <node>` on the authority, then
`hobby fleet leave --force` and a fresh `hobby fleet join` on the box, which
registers its projects again.

## F7. Recovery

Each case is a written runbook in the site's guides, and each is tested in CI
(Testing, below).

### Losing the authority

The authority's state is one folder: Headscale's database and noise key, the
authority's own Tailscale state (so it keeps its mesh address and identity),
both CAs, the authority's own certificates and keys (client, listener,
etcd server, peer and `root`), the peer revocation list, the invite file,
the newest fleet document, and the newest etcd snapshot the authority took
(F3). Because the authority's client certificate is in the export, a
restored authority is still the member every node's listener knows. `hobby
fleet authority export` writes it as one tar archive encrypted to the
recovery key's public half with `age-encryption` (typage, BSD-3, F1). Two
pieces are copied with their own tools rather than as files, because copying
a live database's files is unsafe: Headscale's SQLite database with SQLite's
`VACUUM INTO` (its WAL file may hold writes the main file does not), and etcd
with `etcdctl snapshot save` as `root` (F3). restic was considered for
exports and rejected: it has no public-key encryption (restic issue 187), so
a data node holding an export could not be kept from reading it.

The authority writes an export after every change to the fleet document and
every hour, and sends it over the fleet listener to every data node, which
keeps the newest 24 under `$HOBBY_HOME/fleet/authority-exports/`. A data
node cannot read an export: it holds no recovery key. `hobby fleet status`
shows the age of the newest export each node holds.

While the authority is down: every project keeps working. Data nodes with a
direct path to each other keep talking. Pairs that only had a relayed path
lose each other until it returns, which is why voters need direct paths (F3).
The index keeps working if three or more voters exist, and is unavailable if
the authority was the only voter. Joins, invites, removals and mesh changes
wait. An operator who prefers relayed pairs to survive this sets
`fleet.publicDerp: true`, which adds Tailscale's public relays. Traffic stays
encrypted end to end, but Tailscale then sees which nodes talk to which.

To replace it:

0. Make sure the old authority cannot come back: switch it off and wipe its
   disk, or have the provider destroy it. A restored copy shares its CA keys
   and Tailscale node key, so two live authorities would fight over the mesh
   and both could sign fleet documents.
1. Install a new small box with `install.sh --fleet-authority`.
2. Point the fleet's DNS name at it.
3. On any data node, `hobby fleet authority fetch-export --out <file>`
   copies the newest export it holds to a file. The operator moves that file
   to the new box, the same way they move any secret file. The export is
   encrypted, so the file alone is not enough to restore it.
4. `hobby fleet authority restore --from <file> --recovery-key-file <file>`
   on the new box decrypts and restores Headscale, both CAs, the
   authority's certificates and Tailscale state, and starts them. Every
   invite still `open` in the restored invite file is marked `void`, since an
   older export can hold invites that were claimed after it was taken. The data nodes reconnect to
   the mesh through the same DNS name. The new authority then asks every
   reachable node for the fleet document it holds and keeps the highest valid
   epoch, so joins and removals made after the export are recovered too.
   It then writes a fleet document with a new epoch and the
   `authorityGeneration` raised by one, and pushes it to every node. Nodes
   refuse any document with a lower `authorityGeneration`, whatever its
   epoch, so an old authority that comes back despite step 0 is ignored. If
   not every member of that document answered, it shows what it found and
   asks the operator to confirm before going on, since a newer document may
   exist on a node that is down.
5. Before serving anything, it makes Headscale's nodes, etcd's users and
   etcd's members match that document: anything revoked or absent is
   deleted, and members missing from Headscale or etcd are listed. For each,
   `hobby fleet reinvite <node>` gives a token, and `hobby fleet join
   --token-file <file> --rejoin` on that node brings it back onto the mesh
   with its existing id and certificate, without registering its projects
   again.
6. If other voters exist, it removes the old authority's etcd member with
   `member remove` and joins as a learner, then is promoted, as F3 does for a
   replacement voter. Between the two the fleet has one voter fewer, an even
   count for as long as that takes. If the remaining voters do not hold a
   majority without the old authority's member (for example only node-a was
   a voter beside it), the member cannot be removed, and the restore runs
   `hobby fleet recover` (below) instead. If the authority was the only
   voter, it restores etcd from the export's snapshot, and reconcile
   registers projects created since.

If the recovery key is lost, or every copy of the export is, the fleet cannot
be kept: there is no signing key and no mesh coordinator. The runbook is to
run `hobby fleet leave --force` on every data node, create a new fleet, and
join again. No project data is affected, only the index.

### Losing the identity node

Every node keeps serving. No person can sign in or act over the network on
any node until it returns. Every box owner keeps working on their own box.
The identity node is a data node with its own projects, so it is recovered as
any data node is, from its backups. ADR 0026's restore of `identity.db` brings
the accounts back. Then:

1. `hobby fleet remove <old node>` on the authority, which also clears the
   identity node (F6).
2. `hobby fleet forget-projects <old node>`.
3. On the restored box, `hobby fleet leave --force`, since it carries the old
   node's fleet stamp.
4. It joins with a new invite. It brings the org, so it becomes the identity
   node, and registers its projects again.

### Losing the majority

With three voters, losing two makes the index unavailable to writes, and to
reads through any member that cannot reach a majority. Every node keeps
serving. Once enough voters return, it heals on its own.

If they will not return soon, `hobby fleet recover` on the authority starts
a one-voter etcd from a snapshot (`etcdutl snapshot restore`). It refuses,
unless given `--force`, while a majority of the old voters still answer on
the mesh: then they were only cut off from the authority, the old cluster is
still taking writes, and recovering would split the index in two. For the
snapshot it first tries `etcdctl snapshot save` as `root` against any old
voter that answers, which holds newer data than the authority's own (F0
item 11 checks that this works without a majority). Otherwise it uses the
newest the authority took itself (F3), or the one in the newest export if
the authority was restored first. `--snapshot <file>` names one by hand. Restoring
gives the new cluster a new cluster id, so members of the old one cannot
join it: that, not the revocation list, is what keeps the lost voters out
(F0 local results, "Peer trust"). It then writes a new fleet document listing
only the authority as a voter, and adds the lost voters' peer certificates to
the peer revocation list, so those certificates cannot be used to join
later. The new document also carries the new cluster's id
(`etcdClusterId`), and the authority pushes it to every node over the fleet
listener instead of waiting for nodes to read it from etcd, which they could
only do from the new cluster. Every node checks the cluster id in each etcd
response header against the document and refuses a member of any other
cluster. A voter whose newest document no longer lists it as a voter stops
its own etcd member. So if the "lost" voters were only cut off and still
form a majority of the old cluster, nobody writes to it once the document
reaches them, and what they wrote while cut off is dropped. etcd's users and
roles are in the snapshot, which can be up to an hour old, so `recover`
then makes etcd's users match the fleet document, as a restore does (step 5
above): a node that joined after the snapshot gets its user back. Client certificates
are not stored in etcd and stay valid as long as the fleet document lists
them. The lost voters stay fleet members. When one comes back, `hobby fleet
rejoin-etcd` on it wipes its etcd data and adds it as a learner with a new
peer certificate, and promotion (F3) runs again. Its projects were never
touched, and reconcile registers anything missing.

If the authority is lost as well, `recover` cannot run, because nothing else
can sign a fleet document. The authority is restored first, then `recover`
runs on it. Until then the index stays unavailable and every node keeps
serving.

## F8. Versions

The fleet document holds `protocol`, an integer for the fleet's own wire
format and index layout. Each node publishes the protocols it supports in its
`live` key.

- A node that does not support the fleet's protocol is refused at join, and
  at start reports itself unable to take part, while still serving its
  projects. A voter that does not support the fleet's protocol is demoted by
  the authority as a planned change (F3, "When a voter leaves or is
  removed"), so the count stays odd, and can be promoted again once
  updated.
- Nodes on different Hobbyist versions work together as long as each supports
  the fleet's protocol.
- Update order: the authority first, then data nodes one at a time,
  non-voters before voters.
- `hobby fleet protocol bump` on the authority moves the fleet to a newer
  protocol, and is refused until every member in the fleet document supports
  it. A member that is down blocks it until it is updated or removed.
- etcd is updated one minor version at a time, as etcd requires. A Hobbyist
  release never moves the pinned etcd more than one minor version, and an
  update that would move a node's etcd by more than one is refused with the
  release to install first.
- The pinned Headscale and the Tailscale client range move together, and
  `install.sh` refuses a `tailscale` package outside that range.
- `hobby fleet status` shows each node's version, protocols and etcd version.

## Failure modes

| What fails | What keeps working | What stops | Who notices |
|---|---|---|---|
| One voter of three | Everything | Nothing | `fleet status` |
| Two voters of three | Every node serves its projects, box owners act locally | Every index write, join | `fleet status`: index unavailable |
| The authority, with three voters | Projects, the index, direct paths | Join, invite, remove, mesh changes, relayed paths | `fleet status`: authority down |
| The authority, as the only voter | Every node serves its projects, box owners act locally | The index, so also listing across nodes | `fleet status`: index unavailable |
| The identity node | Every node serves, box owners act locally | Every person's sign-in and action | `fleet status`: identity down |
| The node that owns `shop` | Every other project | `shop` | `fleet status`: owner not live |
| The mesh on one node | That node serves local and public traffic | Its index access and forwarding | Its `fleet status`, and the others see its lease expire |
| A node started on the wrong data folder | It serves what it has | Its index writes | `fleet status` and `/v1/health`: stamp mismatch |
| A node's clock off by over 5 s | Everything local | Assertions to and from it | `fleet status`: clock skew |
| One voter of two, during promotion (F3) | Every node serves its projects, box owners act locally | Every index write, until it returns or `recover` runs | `fleet status`: index unavailable |
| The authority when a certificate is due for renewal | Everything, for 60 days | Renewal, retried hourly | `fleet status`: certificate expiring |
| A node's certificate expired | That node serves its projects | Its index access and the fleet listeners, as for a lost mesh | `fleet status`: certificate expired |

## Security

- **Join tokens** are single use (the invite is claimed in one transaction),
  expire in an hour by default, are printed once or written to a 0600 file,
  and are never logged. A refused join leaves no mesh node behind, and the
  authority deletes within a minute any mesh node left by an abandoned or
  stolen join (F2).
- **Node identities** are assigned by the authority (`node-<uuid>`), never
  chosen by the node and never reused. Client certificates carry client-auth
  only. Peer certificates come from a separate CA, go to voters only, and
  name the voter's mesh IP. Every leaf lasts 365 days and is renewed by its
  node through the authority (F1, "Certificates").
- **The CA keys** live on the authority only, mode 0600, and in exports
  encrypted to a recovery key that lives on no box in the fleet.
- **Everything that grants access is signed:** members, revocations, voter
  addresses and the identity node's key are in the fleet document, which
  nodes verify against the CA they pinned at join. etcd's permissions and the
  per-node prefixes limit what a non-voter can write.
- **A compromised non-voting data node** can write its own records and names.
  It can squat or redirect a name, which makes that project show as in
  conflict and refuses changes to it until the node is removed and `hobby
  fleet names repair` has run. It can also delete every name in the fleet in
  one call, which the local F0 run confirmed. Every owner's reconcile
  recreates its own names within a minute (F4, "Reconcile"), and reports
  each name it had to recreate in `hobby fleet status`, so a sweep shows as
  many names recreated at once on every node. etcd does not record which
  user deleted a key, so the index cannot say which node did it. A node that
  keeps doing it makes names flicker, which can make a create elsewhere take
  a name in the gap; that is a conflict, settled by `hobby fleet names
  repair`. It can list every lease and every voter's URLs, which tells it
  nothing it could not learn from the fleet document. It cannot claim
  another node's project, change membership, or gain a credential.
- **A compromised voter** can additionally corrupt or freeze the index: any
  project record, any name. That is a denial, not access, with one
  exception that is open (item 55, corrected on 2026-12-24). Owners are
  remembered per node by project id (F4, "Finding a project's owner"), so
  a voter cannot take over a project under the id a node has seen: that
  shows as a conflict. It can remove the owner's record and put the
  project's name under a new id on itself, and then every node, the ones
  that saw the real owner included, reads the name as the voter's, with no
  conflict reported and nothing for `hobby fleet names repair` to change.
  Today that misleads `hobby projects` and `hobby connect`, which name the
  node; once F5 forwards requests it would send the voter a person's
  request, body included. It cannot forge the
  fleet document, so it cannot add or un-revoke a node, mint certificates or
  impersonate the identity node.
- **A compromised identity node controls the fleet.** It decides every
  person's access and signs assertions every node obeys. This is the same as
  ADR 0026 on one box, extended to the fleet.
- **A person's token** goes only to the node they chose to talk to and to the
  identity node. Assertions are bound to one owner, one request and 30
  seconds (F5). A token is accepted fleet-wide, so a node a person signs in to
  sees a credential that works on every node, as it would on any box they
  trust with it.
- **Org admins act on every node.** ADR 0026 gives an admin everything that
  is not socket-only. In a fleet that holds on every node, including boxes
  that were solo before they joined. The join docs say so.
- **Removal** takes the node off the mesh first, then a voter out of raft
  with `member remove`, then revokes the node's certificates and deletes its
  etcd user, before anything else (F6). The peer revocation list only stops a removed voter's
  certificate joining again (F3).
- **The mesh has no access policy.** Headscale runs with no ACL, so every
  node can reach every port of every other node on the mesh. Nothing relies
  on the mesh for access: etcd and the fleet listener both require mutual
  TLS, and anything else a node exposes on its mesh address is as reachable
  as on any network it shares. Whether to ship an ACL policy is open
  question 8.
- **No identity data and no project secrets are stored in etcd or cross the
  fleet listener without an assertion.**
- **Public ports, to be confirmed by F0 item 6.** On the authority: TCP 443
  (Headscale and its relay) and UDP 3478 (its STUN server). On a data node:
  UDP 41641 for `tailscaled`, optional, which allows direct paths. The fleet
  listener and etcd are on the mesh address only.

## Eject

Unchanged. `hobby eject` on a node renders that node's projects
(`ejectRoute`, `renderCompose`), with no mesh address in the output. The
output holds passwords, so from another node it is a forwarded secret read
(after Phase E) that renders on the owner, and the CLI says which box holds
the data directories. Leaving the fleet first is never required.

## Testing

- **Unit:**
  - The index client, against an in-memory fake with the same
    compare-and-set and lease semantics.
  - The create flow with a daemon killed after each step, and with the lease
    lost during step 2.
  - Reconcile against every case in F4, including a running create, a
    missing or redirected name, and the mass-removal guard.
  - Finding the owner with a duplicate `projectId` or name.
  - The fleet document: a lower epoch, a bad signature, another fleet's
    `aud`, a deleted key.
  - Assertions: wrong audience, wrong digest, the query string changed,
    expired, replayed, issued before start, bad signature, clock skew, and a
    forwarded read (logs, status) refused without one.
  - Certificate renewal: the 60-day trigger, an expired but listed
    certificate accepted, a removed node refused, the fleet document listing
    both fingerprints then one.
  - Names repair.
- **Integration (CI, Linux):** an authority and three data nodes in four
  containers on one Docker network standing in for the mesh, with real etcd
  binaries, covering:
  - init, invite, a refused join (the invite is marked refused, no mesh node
    is left), a join killed
    after the claim and resumed, a token used twice
  - promotion from one voter to three under `--max-learners 2`, each failure
    path of F3, and membership calls retried through `unhealthy cluster`
  - removing a voter: `member remove` first, then revocation, and the peer
    revocation list written as DER, swapped atomically, and a malformed one
    rolled back
  - renewing every certificate of a voter with no restart
  - a non-voter's certificate refused on the peer port
  - a node writing another node's prefix (refused by etcd)
  - a forged fleet document (ignored by every node)
  - remove and come back (refused everywhere), leave
  - killing one voter, then two, and recovering from a snapshot with
    `rejoin-etcd`
  - export, losing the authority, and restoring from a data node's export
    with the recovery key
  - removing the identity node and joining its restored box
- **Live (by hand, filed with hardware):** an authority and two data nodes on
  two providers plus one behind home NAT, through a real Headscale.

## Amendment, 2026-12-15

Building F1 (PR #236) found the following. Each item says what changes in
the design above; nothing else in the accepted decisions moves.

1. **The etcd server certificate names the node id too.** The `etcd3`
   client (gRPC) sends the host it dials as the TLS server name, and Bun
   refuses an IP address there. So the client dials the mesh IP with
   `grpc.ssl_target_name_override` set to the node id, and the etcd server
   certificate carries the node id as a DNS name beside the mesh IP
   (`packages/cli/src/daemon/fleet/ca.ts` `PROFILES`, `nodeIdName`;
   `index-client.ts` `openIndexAdmin`). The name resolves nowhere. The table
   in F1 "Certificates" now says so.

   **The consequence for F3:** the override is one name per client, so a
   client of three voters cannot check each voter's certificate against
   that voter's own id. F3 has to pick one of: a client per voter, with
   failover between them written by us; or one shared name, `hobby-etcd`,
   on every voter's server certificate beside its node id, with one client
   dialling every voter. The proposal is the shared name: every voter is
   equally trusted by etcd already, the mesh IP still pins where the
   connection goes, and failover stays the client's own.

2. **etcd cannot take the peer revocation list from its config file.** In
   etcd v3.6.17 `--peer-crl-file` is a flag only (`securityConfig` in etcd's
   `server/embed/config.go` has no CRL key), and once `--config-file` is
   given etcd ignores every other flag and every `ETCD_*` variable. F1
   "Installing" put everything in `etcd.conf.yml` because launchd has no
   `EnvironmentFile`. A single voter has no peers to refuse, so the
   authority alone is unaffected (`etcd-config.ts` says so), but F3 must
   choose before the second voter. Short-lived peer certificates instead of
   a list were considered and rejected: they would make removal wait for
   expiry, which F6 refuses.

   **The proposal:** drop `--config-file`. The daemon writes one file,
   `$HOBBY_HOME/fleet/etcd/etcd.env`, with every setting as etcd's own
   environment variable (`ETCD_NAME=...`, `ETCD_PEER_CRL_FILE=...`; etcd
   reads every flag from `ETCD_<FLAG>` when no config file is given).
   `hobby-etcd.service` reads it with `EnvironmentFile=`, and the
   `sh.hobbyist.etcd` plist runs `/bin/sh -c 'set -a; . <file>; exec etcd'`.
   It stays one file the daemon writes for both service managers, and the
   restart rules of F1 "Installing" are unchanged.

3. **Tailscale on Linux comes from Tailscale's static tarball**, pinned and
   checksum-verified in `releases.ts` `TAILSCALE`, with the
   `tailscaled.service` and `tailscaled.defaults` that ship inside it, not
   from the distribution's package as F1 "Installing" says. A distribution's
   package may be any version, and Tailscale's own apt repository is a
   second source to trust. A `tailscale` already on the box is kept, under
   item 5 (`scripts/fleet-install.sh` `fleet_install_tailscale`).

4. **etcd runs as root** (`service-files.ts`, `User=root` in
   `hobby-etcd.service`). Its data and keys sit under `$HOBBY_HOME`, which is
   root's on the authority and on every Linux node, and a separate user
   would need its own copies of the keys or group access to the daemon's.

5. **The Tailscale version policy.** F1 "Installing" and F8 had `install.sh`
   refuse a `tailscale` outside a range. Now it refuses only below the
   tested minimum, 1.80.0 (the oldest client the pinned Headscale v0.29.7
   took in F0), and above the newest tested version, 1.104.7, it keeps the
   client and warns. A newer client is untested, not known to fail, and
   Tailscale's packages update themselves past any pin, so a refusal would
   break working boxes after an unattended update (`releases.ts`
   `checkTailscaleVersion`, `TAILSCALE_RANGE`; `fleet-install.sh`
   `fleet_tailscale_verdict`).

6. **Step 1's DNS check warns and never refuses.** Whether `--host`
   resolves to "this box's public address" cannot be decided from the box:
   on most providers the public address is NATed and on no interface, and a
   connection to it coming back depends on the provider's firewall and
   hairpin NAT. `hobby fleet init` resolves the name and says it points here
   when an address it resolves to is bound on this box, or when a short
   connection to it reaches a one-off listener the box opened with a random
   token; otherwise it warns that it could not confirm it, or that the name
   does not resolve, and carries on (`dns-check.ts` `checkDns`).

7. **The recovery key's private half never reaches the daemon.** The CLI
   makes the key pair (`recovery.ts` `generateRecoveryKey`) and sends the
   daemon only the public half; the daemon keeps it as `recoveryRecipient`
   in `fleet/authority/fleet.json`. The private half is printed once, or
   written to a new file given by `--recovery-key-out` (created 0600 before
   anything else runs, in age-keygen's format, so the `age` command opens an
   export with it). `--json` never carries it, and needs
   `--recovery-key-out`.

8. **Authority mode, as built.** `HOBBY_FLEET_ROLE=authority` (set by the
   `hobby.service` `install.sh --fleet-authority` writes) starts the daemon
   with its unix socket and the fleet listener only: no Postgres proxy, HTTP
   router, Caddy, hibernator, queue endpoint, alarm or cron loop, no
   reconcile, and no loopback API listener for Studio, since Studio is
   reached through Caddy (`server.ts` `startDaemon`, `startDataPlane`). No
   Docker is needed. Every change to a project, resource, snapshot or import
   is refused in `routes.ts` `dispatch`.

9. **The fleet listener's plumbing.** Bun's `node:https` server drops the
   client certificate and its `setSecureContext()` does nothing, so the
   listener reuses the Postgres proxy's TLS terminator
   (`packages/proxy/src/tls.ts` `startTlsTerminator`, now able to ask for a
   client certificate): a TCP listener on the mesh IP, an inner TLS server
   rebuilt when the certificate files change, and an internal HTTP server
   (`listener.ts`). That rebuild is how a renewed listener certificate is
   served with no restart. Routes are a table matched by `route-table.ts`
   `matchRoute`.

10. **Exports, as built.** Beyond the list in F7 the archive holds
    Headscale's relay key (`derp_server_private.key`), Headscale's config and
    a `manifest.json` with each file's SHA-256, and since F2 the invite
    file, `authority/invites.json`. Building an export by hand is built (`hobby
    fleet authority export --out <file>`, `export.ts`); the hourly export,
    the push to data nodes, `fetch-export` and `restore` are not, since they
    need data nodes.

### Building F2, 2026-12-15

Building F2 (invites and joins, PR #236) found the following. As above,
each item says what changes; the accepted decisions stay.

11. **The join token carries the fleet CA certificate**, beside its
    fingerprint. With the fingerprint alone the node cannot have OpenSSL
    check the listener's chain before it sends the secret; with the
    certificate it can, and the fingerprint still catches an edited CA
    (`packages/cli/src/daemon/fleet/token.ts` `decodeJoinToken`). It also
    carries the listener's port. Its form is `hobby-join-1.` and the
    base64url of one JSON object, not a JWT: the only key that could sign
    it is the fleet CA's, which the node cannot check before it trusts the
    CA the token names, so a signature would add no check. The invite is
    not in the token as an id: the authority finds it by the secret's hash.

12. **How the node checks the authority before sending the secret.** Probed
    under Bun 1.3.5 on 2026-12-15: Bun's `https.request` honours `ca` but
    never calls `checkServerIdentity`; Bun's `fetch` calls it only after the
    body is sent, and accepted a server that did not chain to its `tls.ca`;
    Bun's `node:http` ignores `createConnection`. So the fleet client opens
    a `tls.connect` socket against the pinned CA, checks OpenSSL's verdict,
    the common name and the IP SAN itself, and only then writes one
    HTTP/1.1 request with `Connection: close` (`fleet-client.ts`
    `fleetRequest`, `checkServerCertificate`). Bun answers
    `getPeerCertificate(false)` with an empty object, so the client asks
    with `true`, as the listener does; the first Docker run caught it.
    And Bun's HTTP server, behind the listener, kept the connection open
    after a 2.9 KB answer to a request with `Connection: close`, so the
    client finishes once `Content-Length` bytes are in rather than at the
    end of the connection; the second Docker run caught that. The fleet listener now
    always answers with a `Content-Length` (`listener.ts` `send`), the only
    framing that client reads. Checked under Bun 1.3.14 by
    `scripts/fleet-f0/75-join-in-docker.sh`.

13. **What binds an invite to a box.** Step 4 says the authority checks the
    invite; F5 says the join endpoint is authenticated by the secret. As
    built it is both the secret and the box: the request's source address
    on the mesh is looked up in Headscale, and the node there must have
    joined with this invite's own pre-auth key (Headscale's
    `pre_auth_key.id`, kept with the invite as `preAuthKeyId`). That is the
    binding open question 7 describes; the secret is kept beside it, as the
    question's default says (`invites.ts` `claimJoin`). A request from a
    member's address is refused, and a refusal deletes only Headscale nodes
    that are not members. A wrong secret changes nothing.

14. **A fourth invite state, `joined`.** Step 6 keeps the invite `claimed`
    "until the node confirms at the end of step 7"; the confirmation is
    `POST /v1/fleet/join/confirm` on the authority's listener with the
    node's new client certificate, and moves the invite to `joined`
    (`invites.ts` `confirmJoin`). A resumed claim (same address, same keys,
    same secret) gets the same node id and certificates back, and the
    document is not changed twice.

15. **The minute sweep spares `claimed` invites.** Between step 5 and step
    6's new document the node is not yet a member, and its invite is not
    `open`, so the sweep as written would take it off the mesh mid-join. A
    `claimed` invite's node is left; an abandoned one is `hobby fleet
    remove`'s, as the end of "Joining" says (`invites.ts` `sweepMeshNodes`,
    run by the authority's listener manager).

16. **"Under the invite file's lock" is the daemon's lock.** One daemon per
    box (`single-instance.ts`) is the only writer of `invites.json`, and
    every change to it is serialized in the daemon (`invites.ts`
    `withInviteLock`), as is every change to the fleet document
    (`authority.ts` `updateFleetDocument`, which renewal now uses too). No
    second process writes either file.

17. **What a refused join leaves.** The node treats any 4xx from the join
    endpoint as a refusal: it logs tailscaled out, removes
    `$HOBBY_HOME/fleet/`, and says to ask for a new invite. Anything else
    (unreachable, the authority's etcd down, a lost answer) keeps
    `join.json` and is carried on by `--resume` (`join.ts`).

18. **A box with an Organization is refused for now.** It may join only as
    the identity node, with its assertion key, and that key is ADR 0026
    Phase E, not built. The node refuses before `tailscale up`, so the
    invite is not spent; the authority makes every step 4 check anyway.
    `hobby create org` is refused on a joined box (`routes.ts` `POST
    v1/org`, `join.ts` `isFleetMember`), the guard the identity Phase G
    item G4 asks for.

19. **Labels, expiry.** A label follows the project-name rule and may not
    be `authority`, `root` or start with `node-`; it defaults to the box's
    host name (`invites.ts` `labelProblem`, `join.ts` `defaultLabel`).
    `--expires` takes minutes, hours or days, from 5 minutes to 7 days,
    and the pre-auth key gets the same lifetime in minutes.

20. **Step 7's index work waits for F4.** The fleet stamp, the liveness key
    and registering the box's projects are not built. Step 4's check of
    project names reads `names/<name>` in the index, which nothing writes
    until F4, so it passes today. Voter promotion (step 9) waits for F3,
    and renewing a data node's certificates and its own fleet listener
    wait for F1's renewal endpoint and F5.

### Building F3, 2026-12-17

Building F3 (voters and permissions, PR #236) found the following. As above,
each item says what changes; the accepted decisions stay.

21. **Item 2 is adopted as proposed.** etcd runs from `etcd.env`
    (`etcd-config.ts` `renderEtcdEnv`), read by `EnvironmentFile=` and, on
    launchd, by `/bin/sh -c 'set -a; . "$0"; exec "$1"' <etcd.env> <etcd>`
    (`service-files.ts`). Values are single-quoted, which systemd and `sh`
    read alike, and a value with a quote, backslash or newline is refused.
    etcd 3.6.17 does honour `ETCD_PEER_CRL_FILE`: its log prints the peer TLS
    info with `crl-file = <path>`, and a revoked peer certificate is refused
    on the peer port: etcd completes the handshake, then drops the
    connection and logs `certificate serial <serial> revoked`
    (`scripts/fleet-f0/80-voters-in-docker.sh`). An
    authority from F1 is moved over by the daemon at start and before any
    voter change (`etcd-member.ts` `migrateAuthorityEtcd`): it refuses while
    `systemctl cat` (or the plist) still shows `--config-file`, since only
    rerunning `install.sh` rewrites the unit, then reissues the etcd server
    certificate with `hobby-etcd`, writes `etcd.env`, removes
    `etcd.conf.yml` and restarts etcd. Each voter keeps its own copy of the
    list at `fleet/etcd/peer.crl`, with the one before it beside it.

22. **Amendment item 1's shared name is `hobby-etcd`** (`ca.ts`
    `ETCD_SERVER_NAME`), on every etcd server certificate beside the node id.
    Every `etcd3` client (`authority.ts` `authorityIndexConnection`,
    `status.ts`) dials all voters in the fleet document with that one name.

23. **"Caught up" is etcd's own rule, read from the learner.** Step 4 says
    to wait for the learner to catch up and does not say how. The authority
    polls the learner's own `status` until its applied index is at least 90
    percent of the leader's raft index, the threshold etcd's
    `isLearnerReady` uses to refuse a promotion, then promotes; a
    promotion refused as "not in sync" is retried like any other
    retryable error (`voters.ts` `CATCH_UP_RATIO`, `retryMembership`).
    Membership calls are retried for up to 60 seconds on etcd's transient
    errors (unhealthy cluster, leader changed, not in sync, connection), as
    the F0 run needed after `member remove`. Catching up is given two
    minutes (`FleetTiming.catchUpMs`).

24. **The authority drives each node through the node's fleet listener.**
    Starting a learner needs work on the node (its keys, certificates,
    `etcd.env`, a restart), so a joined node now serves the fleet listener
    on its mesh IP (`listener.ts` `startNodeListenerManager`), with the
    routes F3 needs only, all limited to the authority's client
    certificate: `voter/prepare` (new keys, two signing requests),
    `voter/start` (checks both certificates chain to the pinned fleet CA and
    the peer CA sent beside them, name this node and its mesh IP, and match
    the keys it made), `voter/stop` (stops etcd and removes its data,
    `etcd.env`, the list and the voter keys), `voter/peer-crl` and its
    `rollback`, and `mesh/paths`. The rest of F5's listener (renewal, the
    data plane) is not built. Each route is in `nodeRoutes`.

25. **The fleet document is pushed, on an open route.** `POST
    v1/fleet/document` on a node takes a document only if it verifies
    against the pinned fleet CA and fleet id and has a newer epoch
    (`voter-node.ts` `acceptPushedDocument`), so it needs no client
    certificate. It is open because a node checks callers against its own
    copy of the document, and a copy older than the authority's renewed
    client certificate would refuse the very push that fixes it. Pushes are
    best effort; a node that misses one reads the index.

26. **Direct paths, measured by each node.** A node qualifies only if it
    has a direct path to every current voter and the other new voter
    (`voter-node.ts` `meshPaths`: `tailscale ping -c 1`, then
    `tailscale status --json` `Peer[].CurAddr` non-empty). The node reports
    its own view through `mesh/paths`; the authority's view alone cannot say
    whether two data nodes reach each other directly.

27. **Promotion is automatic, with verbs beside it.** The Surface table has
    no verb for voters. The authority runs a promotion pass in its minute
    sweep (`voters.ts` `promoteVoters`), and three socket-only verbs are
    added: `hobby fleet voters promote` (the pass, now), `demote <node>`
    and `allow <node>`, with routes `POST v1/fleet/voters/promote`,
    `POST v1/fleet/voters/:node/demote` and `.../allow`. A demoted node is
    held out of voting until allowed, or the next pass would promote it
    straight back. Demotion keeps the count odd: a qualifying node is
    promoted first (3 to 4, then 3), and with none a second voter is
    demoted too (3 to 1). The authority is never demoted.

28. **What a failed change leaves.** Before both learners are promoted, a
    failure removes both and revokes the peer certificates just issued;
    if the second promotion fails, the second then the first are removed,
    the same. The change is recorded in `fleet/authority/voters.json`
    (stage `learners` or `promoting`), and the next pass finishes or undoes
    it from etcd's member list.

29. **Rolling out the peer list.** After `member remove` and the node's
    etcd stopped, the serial is revoked (`ca-store.ts`) and the list is
    installed one voter at a time, the authority first. After each, the
    authority opens that voter's peer port with its own peer certificate; a
    voter that refuses it gets its previous list back and the rollout stops
    with an error, since F0 saw a malformed list fail closed. A voter that
    cannot be reached is recorded in `crlBehind` and sent the list on the
    next pass.

30. **`hobby fleet status` is socket-only, on the box itself**, from
    `GET v1/fleet` (`status.ts` `fleetStatus`). The MCP tool the Surface
    table lists is not built.

31. **Not built in F3:** replacing a voter that is relayed for ten minutes,
    the hourly root snapshot, a node fetching the list before its etcd
    starts after being down, and the self-stop of F7 "Losing the majority".
    Promotion runs on the minute sweep rather than at the moment a join is
    confirmed.

32. **A learner, and any user but root, cannot answer AuthStatus.** etcd
    refuses it on a learner ("rpc not supported for learner") and to a
    node's own user ("permission denied"), so catching up is read from the
    learner's `Status` alone and `IndexStatus.authEnabled` is `null` when
    the caller cannot say (`index-client.ts` `status`). Found by
    `80-voters-in-docker.sh`; the fakes now model it.

33. **The two-voter window, measured.** The authority times it from the
    return of the first `member promote` to the return of the second, over
    one held gRPC connection, and keeps the last 50 in `voters.json`
    (`windows`). In `80-voters-in-docker.sh` (three Ubuntu containers on one
    Docker network, Apple silicon, etcd 3.6.17) the passing run's eleven
    promotions took 5 to 11 ms, median 6 ms; across four runs, 44
    promotions, the worst was 24 ms. F0's 1.5 to 1.7 s timed the same two
    commits, but through a new `etcdctl` container per call, about a second
    of overhead each. Real boxes over the mesh add their round trip; F0 item
    9 still times it there.

### Building F4, 2026-12-23

Building F4 (the index, and the part of F5 before Phase E, PR #236) found the
following. As above, each item says what changes; the accepted decisions
stay.

34. **Which paths create.** `hobby new`, a branch, `snapshot restore --as` and
    an import into a new project all run the one create flow
    (`packages/cli/src/daemon/fleet/index-node.ts` `createInFleet`). An
    in-place restore, a reset, an adopt and an eject make no project and do
    not touch the index. The product has no rename.
35. **When a name is confirmed.** Step 3 runs once the project's row and what
    its path makes with it exist. For `hobby new` that is before its Postgres
    is created, a later request: if that fails, the CLI deletes the project
    as it always has, and with the index gone in between that delete is
    refused and the empty project stays, to be deleted later. An import
    confirms before it copies data, so no lease is held for the length of a
    copy, and a failed import takes its project back even with the index out
    of reach (`routes.ts` `undoCreate`); reconcile removes the record.
36. **A transaction that did not apply may be our own.** `etcd3` retries a
    call whose answer was lost, so the second try finds the first one's
    keys. The create flow reads back before it reports a name as taken or
    lost.
37. **A repair has to be told to the nodes.** Rebuilding `names/` does not end
    a conflict on a node that remembers another owner, nor one where two
    nodes hold a `ready` record, since only a node may delete its own. So
    `hobby fleet names repair` also writes `/hobby/v1/settled`, a JWT signed
    by the fleet CA (`settlement.ts`), naming each project's owner and the
    records passed over. Nodes accept those owners and ignore those records. A
    voter can delete it or put an older one back, which can bring a conflict
    back and can never name an owner the authority did not.
38. **What a repair does and does not do.** It applies only the changes it
    printed, each by revision compare, and settles nothing if any of them
    changed meanwhile. It warns when the winner is not the owner the
    authority last confirmed, because a compromised voter can rewrite the
    records the rule goes by. It removes a name no `ready` record stands
    behind, leaves live reservations, and a record passed over once does not
    win the name back from a newer project.
39. **A project that lost its name.** It is listed as running without a name
    in the fleet, keeps serving, and can be changed and deleted on its own
    node, which is the way out: there is no rename. Its record is ignored.
40. **Which changes wait in a conflict.** A change is checked against the
    last minute's pass (`routes.ts` `refuseChangeInConflict`), so it never
    waits on etcd and can be a minute behind; a delete reads the index
    itself. Starting, stopping, queries, queue messages,
    snapshots and eject are not held back: the owner keeps serving, and
    leaving is always possible.
41. **A `ready` record holds its name even with the name key missing.** A
    create checks both, so a deleted name key cannot be taken in the minute
    before its owner puts it back. This is a check before the transaction,
    not part of it.
42. **The stamp on a node from F2 or F3.** The table is new, so such a node has
    none. It is written once, at the first start after the upgrade, only when
    `fleet/join.json` has no `stampedAt` (`join.ts` `adoptStamp`), which every
    join writes from now on. After that a missing stamp is a mismatch. What
    this cannot see is a folder that was already the wrong one before the
    upgrade.
43. **A wrong stamp also refuses creates and deletes**, not only reconcile, as
    each writes the index. The node drops its `live` key. `/v1/health` says
    `fleet: "stamp-mismatch"` and `degraded`, with no detail, since it is
    unauthenticated.
44. **A node reads the fleet document from the index too.** F3 pushes it; a
    node that missed the push now takes a newer valid one from `fleet` when it
    reads the index, and connects to the voters it lists.
45. **The authority has a `live` key** as well, so status can say whether it
    answers. It holds no projects and has no records.
46. **`hobby projects` is a new verb, and `hobby ls` stays local.** The verb
    did not exist, and `hobby ls` shows resources and sleep states only the
    owner has. The API route is fleet-wide only with `?fleet=true`, so no
    existing client waits on etcd. A signed-in person asking for it is refused
    with 403.
47. **Refusals.** One for a project elsewhere has the code `conflict`, exit
    `4`. `hobby connect` for one prints the node and address and exits `1`,
    since it opened nothing.
48. **An expired branch** is not deleted while the index is out of reach; the
    expiry sweep tries again.
49. **Reconcile and names repair are socket-only**, like the other fleet verbs.
50. **A refusal that asks the index first reads the request out.** Under Bun
    1.3.14 a request answered after a wait, with its body unread, was never
    counted as done, and the daemon's shutdown waited for it forever.
    `routes.ts` drains the body before it looks for the project's node. F5's
    forwarding has to do the same on any path that refuses late.
51. **Seen in Docker.** In `90-index-in-docker.sh` ten races for one name gave
    exactly one winner each, and a killed daemon's reservation was gone 60 s
    after the kill. No project there has a Postgres, so a branch or restore that is slow
    because of one has only been tested with fakes.
52. **F3: one learner at a time, until it has caught up.** Both learners were
    added back to back, and `80-voters-in-docker.sh` failed on it twice while
    F4 was built: an etcd still starting reads the member list from the
    cluster, and exits with `member count is unequal` when the second learner
    was added since the list it was given. It would restart on the same list
    and exit again until the promotion was undone after 120 s. The authority
    now waits for the first to catch up before it adds the second
    (`voters.ts` `caughtUp`). They are still promoted back to back, so the
    two-voter window is the same.

### After the F1 to F4 review, 2026-12-24

An independent review of F1 to F4 (PR #236) found the following, and each
was reproduced with a failing test before it was changed
(`packages/cli/test/fleet-review.test.ts` unless another file is named). As
above, each item says what changes; the accepted decisions stay.

53. **The pre-auth key is never an argument or in an error.** F1 step 4 and
    F2 step 2 ran `tailscale up --authkey <key>`, which put the key in the
    process list and, when the command failed, in the error the CLI
    printed. `tailnet.ts` `runTailscaleUp` now writes the key to a 0600
    file in a new 0700 directory, passes `--auth-key=file:<path>` (the
    pinned 1.104.7 reads it, checked with `tailscale up --help`), and
    removes the directory when the command ends. A failed tailscale command
    is described from its stderr and exit code, never from the command
    line (`commandFailure`), and every error out of `join.ts` `joinFleet`
    and the mesh step of `init.ts` `initFleet` goes through `redactSecrets`
    with the key and the invite secret. Once a joining box is on the mesh
    the spent key is blanked in `fleet/join.json`; the secret stays until
    the confirmation, as F2 step 6 needs.
54. **Who is calling the fleet listener is tied to the connection, not to a
    port number.** The listener's inner HTTP server sits behind the proxy's
    TLS terminator on loopback, and knew a caller by the remote port of
    the plaintext hop. On Linux every 127.x.y.z is local, so a local
    process that connected from another loopback address with a live
    caller's port number was taken for that caller. `listener.ts`
    `startFleetListener` now makes 32 random bytes for each verified
    connection and writes them into the request's head itself
    (`rewriteRequestHead`, which drops any such header the client sent and
    sets `connection: close`, so one connection carries one request); a
    request without a live token is nobody. `packages/proxy/src/tls.ts`
    `startTlsTerminator` keys its contexts by address and port
    (`endKey`), which leaves the Postgres path as strict as it was and
    closes the same gap there. `packages/proxy/src/serverless.ts` keeps a
    port-only lookup for its own relay and was not in this review.
55. **Security overclaimed what a compromised voter cannot do.** The text
    said a voter "cannot redirect a project to itself on a node that has
    seen the real owner". The memory is keyed by project id
    (`index-view.ts` `memoryOf`, `ownerOf`), so a name moved to a new
    project id on the voter is compared with nothing. Security and
    "Repairing names" now say so. The behaviour is not changed: the
    proposal, that the authority countersigns project records, is with the
    owner. `packages/cli/test/fleet-index-view.test.ts` holds the test
    that must pass once it is decided, skipped with that reason.
56. **A damaged fleet file never stops the daemon.** An empty or
    half-written `fleet.json` or `join.json` made `server.ts`
    `startDaemon` throw, so a box could not serve its own projects.
    `ca-store.ts` `readFleetJson` now turns unreadable JSON, or JSON of
    the wrong shape, into a `FleetStateFault`; the daemon starts, the
    fleet part stays off, `hobby fleet status` says which file and exits
    1 (`status.ts` `fleetFault`, a `fault` field in `--json`), and
    `GET /v1/health` answers `degraded` with `fleet: "fault"`. Making and
    deleting projects on that box are refused with the same reason until
    the file is put back, since the index cannot be asked.
    `writeFileAtomic` now syncs the file before the rename and the
    directory after, so a power cut leaves the old file or the new one.
57. **The fleet document always reaches etcd.** A document the authority
    signed and saved, whose write to `/hobby/v1/fleet` failed, was never
    sent again: a resumed join or the next promotion found "nothing to
    change". `authority.ts` `convergeFleetDocument` writes the local
    document when etcd's is missing or older and is run by the minute
    sweep (`listener.ts`), and `updateFleetDocument` does the same when a
    change turns out to be made already. etcd holding a newer one than the
    authority is logged and left alone.
58. **The recovery key is in use only once it was written or shown.** Init
    marked its recovery-key step done before the CLI had printed the key,
    so an interrupted `hobby fleet init` left an authority whose exports
    nothing could open, with no way to make another key. With
    `--recovery-key-out` the CLI writes and syncs the file before it asks
    the daemon (`commands.ts` `cmdFleetInit`, `writeSynced`). Without it,
    the first call leaves the key pending (`pendingRecoveryRecipient` in
    `fleet.json`), the CLI prints it, and a second call with
    `recoveryKeyShown: true` puts it in use; a run that stopped in
    between makes a new pair the next time. `POST /v1/fleet/init` takes
    `recoveryKeyShown`, and a caller that leaves it out gets the pending
    answer.
59. **`hobby fleet authority recovery-key [--out <file>] [--json]`**, new,
    since the spec had no way to replace a recovery key that was lost or
    seen by someone else. It makes a new pair in the CLI, and
    `POST /v1/fleet/authority/recovery-key`, socket-only
    (`authority.ts` `replaceRecoveryRecipient`), changes
    `recoveryRecipient`. Exports made from then on open with the new key
    only; older exports still open with the old key, so they are to be
    made again and the old copies destroyed if the old key leaked. With
    `--out` the file is written before the daemon is asked. Without it the
    key is printed after, and a run cut short there is repaired by running
    the command again. No MCP tool, like the other verbs that hand out a
    secret.
60. **etcd compacts itself, and the authority clears a full index.** etcd
    ran with a 256 MiB quota and no compaction, so history only grew, and
    one member rewriting one key could fill the backend, after which etcd
    raises NOSPACE and the whole cluster refuses writes until someone
    disarms it by hand (`scripts/fleet-f0/47-etcd-nospace.sh`, against
    v3.6.17: about 150 writes of 100 kB to one key filled a 16 MiB quota).
    `etcd-config.ts` `renderEtcdEnv` now sets
    `ETCD_AUTO_COMPACTION_MODE=revision` and
    `ETCD_AUTO_COMPACTION_RETENTION=1000`. By revision and not by time
    because nothing in the fleet reads an old revision, and a count bounds
    what is kept whatever the write rate, where an hour of history is as
    large as the hour was busy; etcd runs it every five minutes. An
    existing fleet's `etcd.env` gets the two lines and one restart of etcd
    at daemon start, on the authority (`etcd-member.ts`
    `migrateAuthorityEtcd`) and on each data voter (`migrateVoterEtcd`).
    Every minute the authority reads the alarms and each member's backend
    size (`index-space.ts` `tendIndexSpace`), and when NOSPACE is raised or
    a file is past half the quota it compacts to the current revision,
    defragments each member in turn with the leader last, and disarms
    NOSPACE if every member is then under 80% of the quota. It holds back
    during a voter change, while a learner is joining, and unless every
    member answers; a CORRUPT alarm is reported and never disarmed.
    `hobby fleet status` prints the alarms (`etcd.alarms` in `--json`).
    This bounds the denial to a minute or so at a time. It does not remove
    the member that causes it: that is F6.
61. **Only a marked refusal undoes a join.** Any 4xx from the authority
    made the joining box log out of the mesh and delete `fleet/`, so a
    malformed request, a listener that did not know the caller or an
    authority with a damaged file cost the operator a spent invite. The
    authority now marks the answers that mean "this invite will never
    work" with `error.refused: "invite"` (`invites.ts` `refusal`: no such
    invite, used already, refused before, refused now), and `join.ts`
    `isInviteRefusal` undoes the join on that mark alone. Everything else
    stops at the claim step with the state kept for `--resume`. A box
    running this code against an authority from before it keeps its state
    after a real refusal too, and says so; `hobby fleet join` with a new
    invite then needs `fleet/` removed by hand.
62. **Smaller changes from the same review.**
    `document.ts` `keepFleetDocument` keeps one document at a time for a
    file, so the older of two that arrive together is never written last.
    The listeners key their copy of the document by inode, size and
    modification time (`ca-store.ts` `fileStamp`). The listener drops a
    connection idle for 120 s and holds at most 256 (`listener.ts`
    `IDLE_MS`, `MAX_CONNECTIONS`). An etcd member name that could not
    stand in `ETCD_INITIAL_CLUSTER` is refused by `renderEtcdEnv`, and
    `voters.ts` `clusterFrom` lists such a member under its node id; that
    substitution rests on etcd matching the list by peer URL and has been
    run against fakes only. `voter-node.ts` `nodeMeshPaths` pings IP
    addresses only, at most 64. `etcd-member.ts` `installPeerCrl` refuses a
    list with a lower CRL number than the one held. `index-node.ts`
    `confirm` keeps a project whose work outlived its reservation when
    reconcile registered it meanwhile. `index-view.ts` `buildView` does
    not read a name or id with a control character in it, so none reaches
    a terminal. `invites.ts` `requestKey` refuses a signing request whose
    key is not P-256 before the invite is claimed.
63. **Left as they are, from the same review.** A demoted voter's etcd
    server certificate is not revoked: clients check the fleet CA and the
    shared name and read no revocation list, so this needs F6's
    revocation, and the certificate is of no use without also receiving
    traffic for a voter's mesh address. `fleet_owners` grows with every
    owner a member invents; it is pruned with removal, F6. etcd and the
    authority's daemon run as root with no sandboxing in their units
    (`service-files.ts`): hardening the units needs a run on a real
    systemd, which Docker does not give.

### Building F6, 2026-12-24

F6 as built (`packages/cli/src/daemon/fleet/removal.ts` on the authority,
`leave.ts` on a node; `packages/cli/test/fleet-leave.test.ts`;
`scripts/fleet-f0/95-leave-in-docker.sh`). Each flow was walked step by
step first, asking what is left behind if the process dies after each
step, and these are the decisions the text above did not settle. As above,
each item says what changes; the accepted decisions stay.

64. **The fleet document lists removed nodes.** `removed: [{id, label,
    removedAt}]` (`document.ts` `RemovedNode`), signed with the rest, absent
    in an older document and read as empty. F6 says a removed node's
    records stay and are marked `ownerGone`, and F4 says a prefix of a node
    the document does not list is nobody's claim (`index-view.ts`
    `buildView`). Without the list a node could not tell a removed member's
    records from keys anyone with a certificate invented. A node is listed
    only when `hobby fleet remove` found records or names of it left, and
    `hobby fleet forget-projects` takes it off. A leave lists nobody: its
    keys are deleted.
65. **What `ownerGone` means to the rules.** A removed node's ready record
    holds its name (`index-view.ts` `ownerOf`, kind `gone`): a create of
    that name is refused with the node named and `forget-projects` as the
    way out, `planRepair` and reconcile leave the name alone, and
    `conflictsIn` does not report it. A member's ready record for the same
    name wins over the removed node's, as a conflict that `hobby fleet
    names repair` settles to the member. `hobby fleet status`, `hobby
    projects` and `hobby_list` list them apart (`FleetListing.ownerGone`).
    A removed node's `live` key is deleted at removal and never read.
66. **Removals are recorded step by step.** `fleet/authority/removals.json`
    (`removal.ts` `RemovalRecord`) holds, from before the first step, what
    the document will no longer say: the node's address, its Headscale node
    ids and its certificate fingerprints, and then each step done. Every
    step looks before it acts and can run again. `hobby fleet remove
    <node>` run again carries on, the authority's minute sweep does the
    same (`finishRemovals`, from `listener.ts`), and `hobby fleet status`
    on the authority lists what is unfinished and why. The last fifty
    finished ones are kept, which is what lets a second `remove` say
    "removed already" instead of "no such member".
67. **`remove`, exactly:** Headscale delete; `member remove`; the etcd user
    and role deleted (`index-client.ts` `removeNodeUser`) and its `live` key
    deleted; the fleet document; the peer list; the voters. The user goes
    before the document, not after as F6 step 3 words it, so that nothing
    writes as the node while its leftovers are counted for item 64; both
    are done before the command returns. The Headscale step deletes only
    the nodes that were at the member's address when the removal began,
    and none whose address a member holds now, since Headscale may hand the
    address on.
68. **`leave`, exactly.** On the node (`leave.ts` `leaveFleet`):
    `fleet/leave.json` is written only after the index and the authority
    have both answered, so a leave that cannot finish does not begin. While
    that file is there the index loop keeps no `live` key and runs no pass,
    and making or deleting a project is refused with "this box is leaving
    its fleet" (`index-node.ts` `writingSelf`); the file survives a daemon
    restart, which is what "stops reconcile" has to mean. Step 2 deletes
    the node's whole prefix and every name that points at it in
    transactions that fail if a key changed since it was read, rather than
    project by project through the delete flow: no project is deleted, so
    there is nothing for that flow to do but the index part. Step 3 is
    `POST /v1/fleet/leave` on the authority's fleet listener, under the
    node's client certificate, which is the only say in who leaves.
69. **A leave's mesh step comes after the answer.** The authority does every
    step but the Headscale delete, answers with the new fleet document,
    and deletes the node from Headscale a moment later (`removal.ts`
    `scheduleFinish`), with the minute sweep behind it and `invites.ts`
    `sweepMeshNodes` behind that. Deleting it first would cut the
    connection the answer travels on. The node keeps the document as proof
    it is out.
70. **A lost answer.** If the node never hears the answer, its next `hobby
    fleet leave` asks again. While it is still on the mesh, the authority's
    listener refuses its revoked certificate with 403, and the node takes
    that, from a listener it verified against the pinned CA, as "already
    out" and finishes locally. Once it is off the mesh it reaches nothing,
    and the error says to finish with `hobby fleet leave --force`.
71. **What `--force` knows.** It prints `hobby fleet remove <label>` unless
    the box holds proof the authority took it out: `leave.json` with step 3
    done, or a fleet document that does not list it. A box cut off by
    `hobby fleet remove` usually holds neither, so it prints the command,
    and the authority answers that the node was removed already. A join
    that never finished prints nothing, since the authority sweeps such a
    box off the mesh itself. Local cleanup carries on past a step that
    fails (etcd not stopping, `tailscale logout` refusing) and says which,
    because a box that is leaving must end up out; `fleet/` is removed
    last, since it holds the record of how far the leave got.
72. **The identity node.** Both sides refuse without `--drop-identity`: the
    node from the document it holds, and the authority from its own, so a
    node cannot leave as the identity node by not saying so. No join makes
    an identity node yet (ADR 0026 Phase E), so `identity` is always null
    in a real fleet today, and this is exercised only by a test that
    writes one into the document.
73. **No majority.** If the member list cannot be read, or `member remove`
    fails for want of a quorum, the removal stops with the node already
    off the mesh, says so, and names `hobby fleet recover` (F7), which is
    not built. The document, the etcd users and the peer list are
    untouched, as F6 says. Running `remove` again once a majority is back
    carries on from the member step. The test for "want of a quorum" is a
    pattern over etcd's and gRPC's error text (`removal.ts` `NO_MAJORITY`)
    and is wider than it should be: the authority's own etcd being down
    reads the same.
74. **A node that is part of a promotion.** `remove` takes the node out of
    an unfinished promotion (`voters.json` `change`) before its member
    step, then finishes or undoes what is left of that change, and carries
    on if that fails, since the node being removed may be why it cannot
    finish.
75. **Rebalancing after a removal or a leave.** With an even count left, one
    qualifying non-voter is promoted, else the last data voter in the
    document stops voting (`voters.ts` `takeOut`), and it is not held back
    from the next promotion. A leave tries the replacement first, as F3
    says; if the promotion fails the leave goes on and the count is settled
    at the end.
76. **Revoked fingerprints carry the real expiry.** The document's `revoked`
    entry takes `notAfter` from the client certificate the invite kept
    (`invites.json` `claim.certificates.client`), or a year and a day from
    now when the authority holds no copy. Entries past their expiry are
    dropped whenever a removal writes the document, as F1 "Revocation and
    renewal" asks.
77. **`hobby fleet remove` asks first.** It prints what removal means and
    asks for the node's name typed back, or `--yes`; `--json` needs
    `--yes`. F6 asks for confirmation only for `forget-projects`. Removal
    cannot be undone, so it has one too.
78. **`hobby fleet forget-projects <node>`** shows the records and names it
    would delete and deletes nothing until the same list is sent back
    (`removal.ts` `forgetProjects`, the shape of `names repair`); if the
    index changed in between it refuses. It then takes the node off the
    document's removed list. It refuses a member.
79. **"Removed from fleet".** A data node decides it by either of two signs
    (`leave.ts` `removedFromFleet`): the newest fleet document it holds
    does not list it, or its tailscaled reports `NeedsLogin`, which is
    what the pinned Tailscale 1.104.7 reports once Headscale 0.29.7 has
    deleted the node (seen in `95-leave-in-docker.sh`). The second is the
    usual one, because a removed node is cut off before the new document
    exists and nothing can push it one. `hobby fleet status` then says so
    first, dials nothing, and the node's own projects keep serving. A node
    whose document says it is out writes nothing to the index and refuses
    creates with that reason; one that knows only by the mesh refuses them
    as "index out of reach", which is also true. A box that was logged out
    of the mesh for another reason reads as removed too; `hobby fleet
    status` gives the reason it went by.
80. **Coming back.** As F6 says: `forget-projects` on the authority, `leave
    --force` and a new `join` on the box. The join gives it a new node id,
    and its projects register under that. If `forget-projects` is skipped,
    the join is refused by the name check of F2, since the old names are
    still held for the removed node.
81. **Item 63's demoted voter (the review's M7).** Its etcd server
    certificate is still not revoked, and cannot usefully be: no etcd
    client reads a revocation list (`etcd3` builds its channel with
    `grpc.credentials.createSsl` and no verify hook, and etcdctl has no
    such flag), and a revocation carried in the fleet document reaches
    only clients that have the new document, which no longer dial that
    address anyway. The exposure is a client holding an old document. It
    is closed from three sides instead. A removed node is off the mesh
    before anything else, so its address receives nothing. Clients dial
    only the voters of the newest document they hold. And a data node now
    asks each listed voter by itself for the fleet document before every
    minute pass (`index-loop.ts` `refreshDocumentFromVoters`), keeping the
    newest properly signed one: with one connection to all voters the
    client picks a member per call, so a demoted voter that stayed in the
    fleet could go on answering a stale node by chance, and asked one at a
    time any voter that is still one corrects it. What stays open: a
    demoted voter that is still a member and still on the mesh can serve
    stale reads to a node whose every other listed voter is unreachable,
    for as long as that lasts. It cannot forge a fleet document, and a
    write through it reaches nothing.
82. **`fleet_owners` is pruned (the review's M9).** Every read of the index
    drops remembered owners whose node is no longer a member
    (`index-node.ts` `readIndex`, `packages/core/src/store.ts`
    `pruneFleetOwners`). Rows are not pruned for projects that are merely
    absent from the index, since remembering an owner whose record
    vanished is the protection F4 built. A node that leaves clears the
    table and its fleet stamp (`clearFleetStamp`).
83. **Routes and surface.** On the daemon, socket-only: `POST
    /v1/fleet/leave`, `DELETE /v1/fleet/members/:node`, `POST
    /v1/fleet/members/:node/forget-projects`. On the authority's fleet
    listener: `POST /v1/fleet/leave`, for a member's own certificate. No
    MCP tool, as the Surface table says; `hobby_fleet_status` and
    `hobby_list` carry the new read-only fields. A fleet listener can now
    be stopped and started again in one daemon (`authority.ts`
    `FleetListenerControl.stop`), which a box that leaves and joins again
    needs.
84. **Not run for real.** A voter leaving with a replacement ready needs
    four boxes and is tested on fakes only. `--drop-identity` has no real
    identity node to drop. The no-majority stop is tested on fakes only.
    A removal's Headscale step was run against a node that was online;
    what Headscale does with a node deleted while its key is expired or
    its machine key reused was not looked at.
85. **A node Headscale has deleted cannot log out (seen in Docker).** With
    Tailscale 1.104.7 and Headscale 0.29.7, `tailscale logout` on such a
    node fails with "500 Internal Server Error: authkey already used":
    tailscaled tries to register again first, with its spent pre-auth key,
    which is also why a removed node cannot put itself back. tailscaled is
    left `Stopped` with the old login still selected, and F2's check
    (`join.ts`, "tailscaled must not be on another tailnet") then refused
    the fresh join F6 promises. So a leave whose logout fails writes down
    the node key tailscaled is holding (`join.ts` `noteStuckTailnet`,
    `fleet-tailnet-left.json` beside `fleet/`), and a later join treats a
    tailscaled that is not running and still holds exactly that key as the
    fleet's own leftover, and replaces it. Any other login is asked about
    as before. A join the authority refused does the same when its logout
    fails. A leave now logs out before its other local steps, since the
    authority deletes the node from Headscale a moment after answering,
    and a logout that gets there first is a clean one (it was, in the
    Docker run). `--replace-tailnet` still fails if its logout fails; that
    is unchanged.

### After the F6 review, 2026-12-24

An independent review of F6 found nine things to fix and nine smaller
ones. Each was reproduced with a failing test before it was changed
(`packages/cli/test/fleet-f6-review.test.ts`, named S1 to S9 and M1 to M9
as the review named them, and D1 for what the Docker run then found). As above, each item says what changes, and
names the item of "Building F6" it changes; the accepted decisions stay.

86. **The second voter goes out with the first (changes item 75).** With
    no one to take its place, a leave or a removal took the node out of
    etcd, ran the index, document and peer list steps, and only then, in
    `rebalance`, took one more data voter out. Stopped at any of those
    steps the fleet sat at two voters, where either box going down stops
    every write, which is not F3's "for as long as one more `member
    remove` takes". The member step (`removal.ts` `STEPS.member`,
    `secondVoterOut`) now decides before its first `member remove` whether
    a second voter must go (an even number of voting members left, at
    least two, and no non-voter that qualifies in a fleet without the node
    that is going), writes that choice into the record, and removes both
    members back to back. The rest of the second voter's demotion (its
    etcd stopped and wiped, its peer certificate revoked, the document)
    follows in the same step through `voters.ts` `takeOut`, which does not
    send the peer list to the node being removed. `rebalance` stays, as
    the repair for a count that is even for any other reason. What is not
    changed: when a non-voter does qualify, a `remove` promotes it at
    `rebalance`, after the document and peer list steps, so the fleet has
    two voters for as long as those steps and the learner's catch-up take.
    F3 words that case as "cut off first, then a replacement is staged and
    promoted", and no order makes a learner catch up faster.
87. **Whether a node votes is read when its member is removed (changes
    items 74 and 75).** The record kept `wasVoter` from the document as it
    was before an unfinished promotion was settled, and `rebalance`
    returned on it. Removing a node whose promotion was committed in etcd
    and not yet in the document therefore ended with two voters for good,
    since promotion only ever adds pairs. The member step now reads etcd's
    member list and the document as they are then, `rebalance` goes by the
    document's count alone, and a leave's replacement step by the
    document's role alone.
88. **A leave logs out of the fleet's login only (changes items 71 and
    85).** `hobby fleet leave --force` ran `tailscale logout` whatever
    tailnet tailscaled was on. A box cut off by `hobby fleet remove` and
    then logged in to the operator's own tailnet to reach it was logged
    out of that, which is what F2 step 1 asks `--replace-tailnet` for. A
    join now writes tailscaled's node key into `fleet/join.json` once it
    is on the mesh (`join.ts` `onFleetMesh`, `meshNodeKey`), and a leave
    logs out only when tailscaled holds that key or the mesh address the
    join was given (`tailnetLogin`). Any other login is left and said in a
    note; a join made before this has no key recorded, so a tailscaled of
    its that is not running cannot be shown to be the fleet's and is left
    too, with the command to log it out by hand. `fleet-tailnet-left.json`
    is written only for a login shown to be the fleet's, is read only
    while tailscaled is `Stopped`, which is the state item 85 saw, and is
    deleted once a join is on the mesh.
89. **A leaving node keeps the mesh for a grace after its answer (changes
    item 69).** Item 69 said the Headscale delete comes "a moment later",
    behind a timer, the minute sweep and the mesh sweep. Two of those
    could run before the node had the answer: a minute sweep that queued
    on the voter lock behind the leave ran the mesh step the instant the
    lock was free, and `invites.ts` `sweepMeshNodes`, which takes no lock,
    deleted the node as soon as the document step had dropped it, while
    the authority was still on the peer list or a promotion. The record
    now carries when the document step took the node out and when the
    node was last sent its answer (`removal-records.ts` `outAt`,
    `answeredAt`). The mesh step, the timer behind it (`scheduleFinish`),
    `finishRemovals` and `sweepMeshNodes` all go by one rule
    (`leaveMeshDue`): not before `leaveGraceMs`, 30 seconds
    (`system.ts` `DEFAULT_TIMING`), after the answer, and for a leave that
    was never answered not before fifteen minutes after the document step,
    which is three times the node's own wait. The Headscale node therefore
    outlives the leave by half a minute; the node has logged itself out by
    then. The records moved to `removal-records.ts` so the mesh sweep can
    read them without a cycle. Every earlier test stubbed the timer; one
    now runs it.
90. **`ownerGone` needs the removed node's own record (changes item 65).**
    A name that pointed at a removed node was `ownerGone` with no record
    of that node behind it, and `planRepair` skipped it. Every node's etcd
    role writes every name, so any member could park names on a removed
    node, where only `forget-projects`, which also drops its real records,
    reached them. F4's rule is that a name alone never decides, and it now
    holds here too: `index-view.ts` `ownerOf` answers `gone` only when the
    removed node has a ready record of that name and project id
    (`goneRecord`). A name without one is a conflict, "removed from the
    fleet and left no record of it", which `hobby fleet names repair`
    clears.
91. **A removed node's record holds its name without the key (makes item
    65 true).** Item 65 said a create of a removed node's name is refused.
    It was, while the name key existed: `index-node.ts` `reserve` and the
    join's name check (`invites.ts` `takenProjectNames`) looked at name
    keys and members' records only, and any member can delete a name key.
    Both now also refuse a name that a removed node's ready record holds,
    with `forget-projects` named as the way out.
92. **A node taken out cannot resume its join (adds to items 67 and
    68).** The join route is the one route with no client certificate,
    and a removed node still holds its join secret and its keys. A request
    from its old mesh address was taken as `--resume`, which made its etcd
    user again and listed it in a new document; only the mesh stood in the
    way, and Security says nothing relies on the mesh for access. The
    index step now first marks the node's invite `removed`
    (`invites.ts` `retireInvite`, under the invite lock, so a claim in
    flight ends first), and `claimJoin` refuses that state. `finishClaim`
    also refuses any claim whose client certificate the document revokes,
    whatever the invite's state.
93. **Once out, a leave is always answered as out (changes item 70).** If
    the peer list or rebalance step failed after the document step, the
    authority answered 5xx, and a second request that had passed the
    certificate check and queued on the voter lock behind the first was
    answered 409. The node read both as "this box is still a member",
    with its certificate already revoked. `removal.ts` `leaveMember` now
    answers 200 with the document in both cases: a step that failed after
    the document step is a note in the answer and the sweep's to finish,
    and a request from a node that a record shows was taken out gets the
    same answer again. A document that was written is pushed to the nodes
    even when a later step throws. Item 70's lost-answer path rested on
    the words of the listener's 403; the listener now sets
    `error.certificate` to `revoked` or `unlisted` when that is why it
    refused (`listener.ts` `identifyCaller`), and the node reads that
    field.
94. **"No majority" is decided by who answers (changes item 73).** Item 73
    owned up to a pattern that was wider than it should be. It was also
    run over text that held the node's label, so a label such as
    `connection-1` made any failed `member remove` read as "no majority",
    and so did the timeout a leader gives while it drops its own removal,
    which is the case the mesh-first order exists for. Each ended in
    advice to run `hobby fleet recover`, which is not built and would
    rebuild the cluster. The member step now asks every voting member but
    the node it has cut off for its status by itself (`removal.ts`
    `memberFailure`) and counts those that answer with a leader. Fewer
    than a majority is the no-majority stop, and the message says how many
    answered and which did not. So is etcd's own refusal for want of a
    quorum ("unhealthy cluster", "not enough started members"), read from
    etcd's words before any label is put in front. This authority's own
    etcd not answering is said as that, with its journal as the next
    step. Any other failure is passed on as it is, and the sweep tries
    again.
95. **The smaller findings that were fixed.** `hobby fleet
    forget-projects` takes a node off the removed list even when the
    index holds nothing of it any more (the plan says `listed`, and the
    command asks). A join is refused the label of a node the document
    lists as removed, so `forget-projects <label>` can only mean that
    node. Before a node releases anything it asks the authority whether
    the leave would be taken, `POST /v1/fleet/leave/check` on the
    authority's fleet listener, which runs the same refusals from the
    authority's own document and changes nothing (`leaveCheck`); an
    authority that answers 404 is asked at step 3 as before, so item 83's
    list of routes gains one. "Removed from the fleet" by a logged-out
    tailscaled alone (item 79's second sign) is said as that or logged
    out some other way, with what to check before `leave --force`. The
    member step leaves an etcd member alone when another member of the
    document holds its address now, as the mesh step already did. A leave
    reads its Headscale node ids when its record is made, not a grace
    later, which is what item 67 says. A node asks its voters for the
    fleet document at the same time and keeps the answers one after
    another (`index-loop.ts` `refreshDocumentFromVoters`).
96. **Left as they are.** `fleet/` is still removed with one recursive
    delete. A process killed part way leaves a folder that `hobby fleet
    leave` reads as "not in a fleet" or as damaged, and `hobby fleet leave
    --force` clears it; renaming it aside first would be tidier, and was
    left because no test here can stop the process mid-delete to show the
    difference. A replacement for a leaving voter must still have a direct
    path to that voter: it is a raft peer of it for as long as there are
    four, and F3's rule is a direct path to every other voter. `takeOut` still does not send the peer
    list again if a rollout threw after the serials were cleared from
    `voters.json`; within a removal the peer list step that follows sends
    the whole list, and outside one this is F3's to fix.
97. **The authority does not dial a voter it has cut off.** Found by
    `95-leave-in-docker.sh` once item 86 was in. The authority's etcd
    connections dial every voter its document lists
    (`authority.ts` `authorityVoterIps`), and a `remove` deletes the node
    from Headscale first and takes it out of the document four steps
    later. An address Headscale has deleted does not refuse a connection,
    it drops it, and the etcd client picks its first endpoint at random
    and gives all of its tries one deadline: a call that picked the cut
    off voter first spent five seconds there and failed, whatever the
    other voters would have answered. Item 86 moved a document write into
    that window, and the removal stopped there with a healthy etcd.
    `authorityVoterIps` now leaves out a voter that an unfinished removal
    has taken off the mesh. What is not changed: a data node still dials
    every voter in its own copy of the document, so for the seconds until
    the new document reaches it, and for as long as any voter is down in
    a way that drops packets, a call of its that picks that voter first
    fails the same way. One deadline for each endpoint tried would cure
    both, and is a change to `index-client.ts` for every caller of the
    index, which this review did not make.

## Open questions

1. **Headscale's certificate.** Its built-in ACME, or operator-provided files?
   F0 item 7 decides.
2. **A Mac as a voter.** F0 item 8 decides. The design assumes yes for a Mac
   Mini that never sleeps.
3. **Moving the authority** to another box without losing it first. The
   state is one folder and the DNS name decides where nodes look, so it is
   possible. It is not designed here.
4. **Rotating a CA.** The CAs last ten years. Replacing one before then means
   every node pinning a new fingerprint, and is not designed here.
5. **Does a mature library count as "the tool"?** The owner's rule is to use
   a stable open-source tool wherever one exists rather than rebuild it. This
   spec reads it as covering libraries: certificates come from
   `@peculiar/x509`, signed documents from `jose` and encryption from
   `age-encryption`, all in the daemon, rather than from a separate CA server
   such as step-ca. The owner confirms that reading.
6. **System services as root on macOS.** On Linux the daemon already runs as
   root and asks systemd to restart etcd. On macOS the same means the daemon
   managing LaunchDaemons as root. Is that acceptable, or does a Mac voter
   need its etcd managed by hand?
7. **Dropping the invite secret.** Headscale records which pre-auth key each
   node joined with (`AuthKeyID`), and each key is single-use and tied to one
   invite. The join could be authenticated by that binding alone, with no
   second secret in the token. The design keeps the secret until the owner
   decides.
8. **A Headscale ACL policy.** Headscale runs with no ACL today (Security).
   A policy could limit the mesh to the fleet's own ports, 7438, 2379 and
   2380. ADR 0023's multi-node Postgres will need more ports later, so the
   policy would grow with it. Should the fleet ship one now?

The etcd client was an open question until the local F0 run: it is the gRPC
client (F3).
