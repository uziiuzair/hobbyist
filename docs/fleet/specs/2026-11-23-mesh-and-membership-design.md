# Mesh and membership: design

Status: PROPOSED (ADR 0024, pending approval)
Date:   2026-11-23, revised 2026-12-09 after review on PR #230

Nothing in this document is built. Every command, key and endpoint below is a
proposal. Evidence for the choices is in
`docs/fleet/research/2026-11-23-mesh-and-membership-prior-art.md`. It depends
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
| Supervised child process | `packages/cli/src/daemon/proxy-supervisor.ts` `superviseProxy` | The same pattern supervises Headscale and etcd. |
| Connection strings carry the password | `connectionRoute`, built from `resource.config.password` (`packages/pg/src/connstring.ts`) | Unchanged on the owner. Across nodes, see F5. |
| Eject | `packages/cli/src/daemon/routes.ts` `ejectRoute`, `renderCompose` | Unchanged. Per node. |

## F0. Measure and verify before building

Footprint and stability numbers in the research are recalled, not measured,
and several behaviours below are assumed. Before F1, on real boxes, with
hardware, disk type and versions stated:

1. **Footprint.** On a 1 vCPU, 1 GB VPS: `tailscaled` plus one etcd member.
   On a 1 vCPU, 512 MB VPS: the authority (Headscale, one etcd member, the
   daemon in authority mode). Resident memory, idle CPU, disk writes per
   minute.
2. **Stability.** Three etcd voters on three providers with direct mesh
   paths. Leader elections per hour at default timeouts and at heartbeat
   500 ms, election 5000 ms.
3. **etcd permissions, as the daemon will call etcd.** With client
   certificate authentication, a user whose role has read-write on
   `/hobby/v1/nodes/<id>/` and `/hobby/v1/names/` and read on `/hobby/v1/`
   can grant and keep alive leases, attach them to its own keys, and run the
   transactions in F4, and is refused a write anywhere else. This must be
   tested through the client the daemon will use (item 4). If the HTTP/JSON
   gateway does not carry the certificate's common name through to the
   permission check, the daemon uses the gRPC client, or per-node etcd
   passwords if that fails too.
4. **From Bun.** The `etcd3` npm client (`@grpc/grpc-js`) under Bun 1.3.5, and
   etcd's HTTP/JSON gateway with `fetch`, over mutual TLS: range, put, txn,
   lease grant, keepalive, watch.
5. **etcd peer trust.** That a member started with a separate peer CA,
   `--peer-cert-allowed-cn hobby-voter` and a peer revocation list refuses
   raft traffic from a client certificate, from a peer certificate with
   another common name, and from a revoked peer certificate, and how the list
   is reloaded.
6. **Ports.** Which ports the authority and a data node must open (expected:
   TCP 443 and UDP 3478 on the authority, UDP 41641 on data nodes,
   optional). How to tell from `tailscale status --json` whether a path
   between two nodes is direct or relayed.
7. **Headscale.** Whether its built-in ACME (Let's Encrypt) works on the
   authority with nothing in front of it, whether key expiry can be disabled
   for one node, and which Tailscale client versions the pinned Headscale
   supports.
8. **A Mac Mini.** Whether it can run `tailscaled`, etcd as a binary and the
   daemon as a voter, and whether a data node there can bind the mesh
   address.

**Exit:** the data node additions use under 200 MB resident on the 1 GB box,
the authority fits in 512 MB, the three-voter etcd has no more than one
election per hour at the raised timeouts, and items 3 and 5 hold. If any
fails, stop and reopen ADR 0024 (rqlite is the named fallback for etcd).

Results go in `docs/fleet/research/`, dated.

## F1. The authority

### Installing

`install.sh --fleet-authority` on a small box with a public address. It
installs the Hobbyist daemon, the distribution's `tailscale` package, and
pinned Headscale and etcd binaries. Their versions and SHA-256 checksums are
pinned in `packages/cli/src/daemon/fleet/releases.ts`, and the install
refuses a binary whose checksum does not match. The daemon never downloads
anything itself. Docker is not needed on the authority.

`install.sh --fleet` on a data node installs `tailscale` (refusing a version
outside the range the pinned Headscale supports) and the pinned etcd binary.
etcd runs as a supervised binary, not a container, so it can bind the mesh
address on Linux and macOS alike.

### Creating a fleet

`hobby fleet init --name <fleet> --host <dns name>` on the authority:

1. Refuses unless `<dns name>` resolves to this box's public address. The
   DNS name is what lets a replacement authority take over (F7).
2. Starts Headscale, supervised, with its state under
   `$HOBBY_HOME/fleet/authority/headscale/` (mode 0700), on TCP 443 with a
   certificate from its built-in ACME, or from operator-provided files
   (`--tls-cert`, `--tls-key`) if F0 item 7 fails. The authority runs no
   Caddy, so 443 is free. Headscale's own relay is enabled. Tailscale's
   public relays are off by default (`fleet.publicDerp: false`), and F3 makes
   sure the index does not depend on any relay.
3. Creates two Ed25519 CAs under `$HOBBY_HOME/fleet/authority/ca/`, mode
   0600: the **fleet CA**, which signs node client certificates and the fleet
   document, and the **peer CA**, which signs etcd peer certificates for
   voters only.
4. Brings the authority onto the mesh with a pre-auth key from its own
   Headscale.
5. Starts etcd as the only voter, enables etcd authentication, creates the
   `authority` user (read-write on `/hobby/v1/`) and the `root` user etcd
   requires, and writes the first fleet document (F4, epoch 1).
6. Creates the **recovery key**, an X25519 key pair in the `age` format. The
   authority keeps only the public half, and encrypts every export to it
   (F7). The private half is written to `--recovery-key-out <file>`, mode
   0600, or printed once, and is never stored on the authority. The docs tell
   the operator to keep it with their other recovery codes, off every box in
   the fleet.

The authority runs the daemon in authority mode
(`HOBBY_FLEET_ROLE=authority`): the fleet listener, Headscale, etcd, and
nothing else. It starts no proxy, no Caddy and no containers, and refuses
`hobby new`.

## F2. Invites and joins

### Inviting

`hobby fleet invite [--expires 1h] [--no-vote] [--out <file>]` runs on the
authority's unix socket, by its box owner. Once ADR 0026's Phase E ships, an
org admin can also run it from any node: it is forwarded with an assertion
for the `fleet.invite` action (F5), which the identity node grants to admins
only. A node certificate alone can never create an invite. It:

1. Creates a single-use Headscale pre-auth key that expires with the invite.
2. Creates a one-time secret, and records its SHA-256 as `{state: open,
   expiresAt, noVote}` in `$HOBBY_HOME/fleet/authority/invites.json` (mode
   0600) on the authority's own disk. Invites are never kept in etcd, because
   a voter can write anything there.
3. Prints a join token once: the authority's DNS name, the fleet CA
   fingerprint, the pre-auth key and the secret. With `--out` it writes it to
   a file, mode 0600, and prints nothing. The token is never logged. The docs
   say to move it by file, never by chat.

### Joining

`hobby fleet join --token-file <path> [--name <label>]` on a data node. The
join is resumable: every step records its progress in
`$HOBBY_HOME/fleet/join.json`, and `hobby fleet join --resume` continues from
the last finished step.

1. Refuses if the box is already in a fleet.
2. Runs `tailscale up --login-server https://<dns name> --authkey <key>
   --hostname <label> --accept-dns=false --accept-routes=false`.
3. Calls the authority's join endpoint over the mesh (F5), verifying the
   authority's TLS certificate against the token's fleet CA fingerprint. It
   sends the secret, a certificate signing request, its project names, and
   whether it has an org (ADR 0026).
4. The authority checks, in its own invite file, that the invite is `open`
   and unexpired, then that no project name is taken and that the box does
   not bring an org into a fleet that has one. If any check fails it refuses,
   listing the reasons, deletes the box's Headscale node, and marks the invite
   `refused`. The pre-auth key was spent at step 2, so the operator makes a
   new invite after fixing the cause.
5. Under the invite file's lock, only if the invite is still `open`, the
   authority marks it `claimed` with a new node id and the public key from the
   box's signing request. A second use of the token fails here.
6. The authority assigns the node id `node-<uuid>`, never reused, and signs a
   client certificate whose common name is that id, with the client-auth
   extended key usage only. The CSR's subject is ignored. `--name` is a
   label shown to people, never an identity, and the labels `authority` and
   `root` are refused. It creates an etcd user for that id with the data node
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
   org` is refused on a fleet node, so the identity node can only change by a
   box with an org joining an org-less fleet, which the authority's invite
   already allowed.
9. Voter promotion (F3) runs.

If the join stops between steps 5 and 7, `--resume` finishes it. If it is
abandoned, `hobby fleet remove <label>` on the authority cleans up.

## F3. etcd: voters and permissions

### Who can vote

A voter takes part in raft, the protocol etcd uses to agree. Raft trusts
every voter: a voter can become leader and put anything in the log,
whatever its etcd role says. So etcd's permissions (below) limit non-voters
only, and:

- **Peer certificates go to voters only,** from the peer CA, all with one
  common name, `hobby-voter`. Every member trusts only the peer CA, accepts
  only that common name (`--peer-cert-allowed-cn`), and loads a peer
  revocation list the authority keeps current. So a non-voter's client
  certificate, or a former voter's peer certificate, cannot speak raft (F0
  item 5).
- **A voter is trusted with the index's contents,** and can corrupt or freeze
  it. It is not trusted with access: everything that grants access is in
  the signed fleet document (F4), which a voter cannot forge.

### Voter count

The count is always 1, 3 or 5.

- A fleet starts with one voter, the authority. With one voter, the index is
  available exactly while the authority is up and reachable.
- A data node is promoted only if `tailscale status` shows a direct path, not
  a relayed one, between it and every other voter, and it was not joined
  with `--no-vote`. Otherwise it stays a non-voter, and `hobby fleet status`
  says why. So the majority never depends on the authority's relay.
- When two data nodes can be promoted and there is one voter, the authority
  promotes both in one step: add the first as a learner, wait for it to catch
  up, promote it, then the same for the second. If the second fails while
  the first and the authority are up, the first is removed as a member and
  the fleet stays at one voter. If the first goes down in that window, the
  fleet is stuck at two voters with one down, and the way out is `hobby fleet
  recover` (F7). The window is seconds long.
- Later nodes stay non-voters until two can be promoted together, up to five
  voters.
- When a voter leaves or is removed, the authority promotes a non-voter in
  its place if one qualifies. Otherwise it removes one more data voter as an
  etcd member to reach the next odd count: 3 becomes 1, 5 becomes 3.
- Every minute the authority checks each voter's paths, after a ping to
  warm them, since an idle path can show as relayed. A voter relayed for over
  10 minutes is reported, and swapped for a qualifying non-voter if one
  exists.
- Laptops and any box that sleeps should be joined with `--no-vote`.

Timeouts come from F0's measurements and are written in the as-built
section, not guessed here.

### Permissions for clients

etcd authentication is on, with the user taken from the client
certificate's common name (or as F0 item 3 decides).

| Role | Read | Read-write |
|---|---|---|
| `authority` | everything under `/hobby/v1/` | everything under `/hobby/v1/` |
| `node-<id>` | everything under `/hobby/v1/` | `/hobby/v1/nodes/<id>/` and `/hobby/v1/names/` |

A non-voting data node can write only its own records and names.

etcd listens on the mesh address only, with mutual TLS for both client and
peer traffic. Nodes find the voters' addresses in the fleet document, never
from a list fixed at join, so the list follows promotions and replacements.
Each voter snapshots hourly with `etcdctl snapshot save`, keeping 24, under
`$HOBBY_HOME/fleet/etcd-snapshots/`.

One module, `packages/cli/src/daemon/fleet/index-client.ts`, is the only code
that speaks to etcd.

## F4. The index

All keys sit under `/hobby/v1/`. Values are JSON.

### The fleet document

One key, `fleet`, holds `{document, signature}`. The document is:

```
{ epoch, fleetId, name, authorityHost, protocol,
  members:  [{ id, label, meshAddress, role: authority|voter|nonvoter,
               certFingerprint, joinedAt }],
  revoked:  [certFingerprint],
  identity: { node, assertionKey } | null }
```

The authority signs it with the fleet CA key and writes it with a new, higher
epoch on every change: a join, a promotion, a removal, a leave, a new identity
node. Every node:

- verifies the signature against the fleet CA it pinned at join
- keeps the highest valid epoch it has seen in `$HOBBY_HOME/fleet/document.json`
- ignores a lower epoch, an invalid signature, or the key's deletion

So a voter that rewrites or deletes the key changes nothing anyone trusts.
Membership, revocation, voter addresses and the identity node's assertion
key are always read from this document.

### The other keys

| Key | Value | Written by |
|---|---|---|
| `nodes/<nodeId>/live` | `{version, protocols, meshAddress}`, with a lease (TTL 15 s, kept alive every 5 s) | that node |
| `nodes/<nodeId>/projects/<projectId>` | `{name, term, state: creating\|ready, createdAt}` | that node |
| `names/<projectName>` | `{projectId, node}` | any data node |

`projectId` is the existing id from `store.ts` (`randomUUID`), so it is
already unique across boxes.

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

### Creating a project

On the owner O, with the index reachable:

1. Grant a 60 s lease and keep it alive until step 3. In one transaction,
   only if `names/<name>` does not exist, put `names/<name>` and
   `nodes/O/projects/<id>` with `state: creating` and `term: 1`, both
   attached to that lease. If the name exists, stop, create nothing, and say
   which node holds it.
2. Write the local store row and create the resources, as today.
3. In one transaction, only if `nodes/O/projects/<id>` still has the revision
   written in step 1, put both keys again without the lease and with `state:
   ready`. Then revoke the lease.
4. If step 3's comparison fails (the lease was lost, for example to a long
   partition), undo step 2 as a failed create is undone today, and report
   that the name could not be kept.

If the daemon dies after step 1, the keepalive stops, the lease expires and
both keys disappear on their own. If it dies after step 2, the same happens,
the local row exists, and reconcile registers it again at the next start. A
reservation that is `creating` is never touched by reconcile.

### Deleting a project

Delete the local project first, as today. Then, in one transaction, delete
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
  absent.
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
node.

## F5. Acting on another node

### The fleet listener

A new listener, `fleetPort` (default 7438, `HOBBY_FLEET_PORT`), on the mesh
address only, with TLS from the fleet CA. Fleet nodes only. `apiPort` stays
on `127.0.0.1`, exactly as `server.ts` binds it today.

- **The join endpoint** (authority only) is the one endpoint that takes no
  client certificate. It is authenticated by the invite secret (F2).
- **Every other request** must present a client certificate signed by the
  fleet CA, whose fingerprint is a member in the current fleet document and
  not in its revoked list. A certificate alone allows only health and the
  member list.
- **Anything that changes a project, reads a project's secrets, or invites
  or removes a node** also needs an assertion.

### Assertions (needs ADR 0026 Phase E)

The person's credential is the personal token of ADR 0026's Phase E
(`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`,
section 12). The device flow that issues it is approved on the identity
node's address, where the person's account lives. The token then works on
any node, because every node checks it with the identity node.

A person sends their token to whichever node R they chose to talk to. For a
request about a project, or a fleet action, R:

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
   returns an assertion signed with its assertion key: `{id, person, action,
   projectId, audience: O, method, path, bodyDigest, issuedAt, expiresAt:
   issuedAt + 30 s}`.
   If not, it returns the refusal, which R passes back unchanged.
4. R forwards the request and the assertion to O's fleet listener. If R is
   O, it skips the hop.
5. O, when the request's headers arrive and before reading the body, checks
   the signature against the identity node's key in the fleet document, that
   the audience is itself, that it has not expired, that it was issued after
   O's daemon started, and that its id is not in O's used list. Ids stay in
   the used list until `expiresAt` plus the clock bound has passed. O also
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
`hobby projects` and `hobby connect` without the password work from any node.
Every change is made on the owner, by its box owner. `hobby new <name> --on
<node>` is refused with the message above unless `<node>` is this node.

### Surface

| Verb | CLI | API | MCP |
|---|---|---|---|
| Create a fleet | `hobby fleet init` | `POST /v1/fleet/init` (socket only) | not exposed: once, on the authority, by hand |
| Invite | `hobby fleet invite` | `POST /v1/fleet/invites` (authority socket, or an admin after Phase E) | not exposed: it produces a secret |
| Join | `hobby fleet join --token-file [--resume\|--rejoin]` | `POST /v1/fleet/join` (socket only) | not exposed |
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
| Recover the index | `hobby fleet recover --snapshot <file>` | none: run with the daemon stopped | not exposed |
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
3. Asks the authority to rebalance voters (F3), delete its etcd user, add its
   certificate to the revoked list and remove it from the members in a new
   fleet document, and delete it from Headscale.
4. Stops its etcd, runs `tailscale down`, and removes its fleet stamp and
   fleet configuration.

Every local project keeps running, and the box is a single box again.

`hobby fleet leave --force` does only step 4, for a box that cannot reach the
fleet. If the box was a member the authority does not know has left, it
prints the `hobby fleet remove` command to run on the authority, since a
voter that disappears this way leaves an etcd member behind.

The authority cannot leave. A fleet is ended by every data node leaving and
the authority box being switched off.

### `hobby fleet remove <node>`

On the authority, for a node that is gone or must be cut off. In this order:

1. Writes a new fleet document with the node's certificate revoked and the
   node out of the members, and deletes its etcd user. From this point no
   fleet listener accepts it and it can neither read nor write the index.
2. Deletes it from Headscale, which takes it off the mesh.
3. Removes its etcd member if it was a voter, and rebalances (F3).
4. If it was the identity node, clears the identity node in a further fleet
   document, so a restored identity node can join (F7).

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
both CAs, and an etcd snapshot. `hobby fleet authority export` writes it as
one archive encrypted to the recovery key (F1).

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

1. Install a new small box with `install.sh --fleet-authority`.
2. Point the fleet's DNS name at it.
3. On any data node, `hobby fleet authority fetch-export --out <file>`
   copies the newest export it holds to a file. The operator moves that file
   to the new box, the same way they move any secret file. The export is
   encrypted, so the file alone is not enough to restore it.
4. `hobby fleet authority restore --from <file> --recovery-key-file <file>`
   on the new box decrypts and restores Headscale, both CAs and the
   authority's Tailscale state, and starts them. The data nodes reconnect to
   the mesh through the same DNS name. The new authority then asks every
   reachable node for the fleet document it holds and keeps the highest valid
   epoch, so joins and removals made after the export are recovered too. If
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
6. If other voters exist, it removes the old authority's etcd member and
   joins as a new one. If the authority was the only voter, it restores etcd
   from the export's snapshot, and reconcile registers projects created since.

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

If they will not return soon, `hobby fleet recover --snapshot <file>` on the
authority starts a one-voter etcd from the newest snapshot (`etcdutl snapshot
restore`). It then writes a new fleet document listing only the authority as
a voter, and adds the lost voters' peer certificates to the peer revocation
list every member loads. Nodes only talk to voters in the newest document,
so if the "lost" voters were only cut off and still form a majority of the
old cluster, nobody writes to it any more, and what they wrote while cut off
is dropped. etcd's users and roles are in the snapshot. Client certificates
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
  projects. A voter that does not support the fleet's protocol is removed as
  an etcd member by the authority and promoted again once updated.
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

## Security

- **Join tokens** are single use (the invite is claimed in one transaction),
  expire in an hour by default, are printed once or written to a 0600 file,
  and are never logged. A refused join leaves no mesh node behind.
- **Node identities** are assigned by the authority (`node-<uuid>`), never
  chosen by the node and never reused. Client certificates carry client-auth
  only. Peer certificates come from a separate CA and go to voters only.
- **The CA keys** live on the authority only, mode 0600, and in exports
  encrypted to a recovery key that lives on no box in the fleet.
- **Everything that grants access is signed:** members, revocations, voter
  addresses and the identity node's key are in the fleet document, which
  nodes verify against the CA they pinned at join. etcd's permissions and the
  per-node prefixes limit what a non-voter can write.
- **A compromised non-voting data node** can write its own records and names.
  It can squat or redirect a name, which makes that project show as in
  conflict and refuses changes to it until the node is removed and `hobby
  fleet names repair` has run. It
  cannot claim another node's project, change membership, or gain a
  credential.
- **A compromised voter** can additionally corrupt or freeze the index: any
  project record, any name. That is a denial, not access. It cannot forge the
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
- **Removal** revokes the certificate and deletes the etcd user before
  anything else (F6).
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
  - The fleet document: a lower epoch, a bad signature, a deleted key.
  - Assertions: wrong audience, wrong digest, the query string changed,
    expired, replayed, issued before start, bad signature, clock skew.
  - Names repair.
- **Integration (CI, Linux):** an authority and three data nodes in four
  containers on one Docker network standing in for the mesh, with real etcd
  binaries, covering:
  - init, invite, a refused join (the invite is marked refused, no mesh node
    is left), a join killed
    after the claim and resumed, a token used twice
  - promotion from one voter to three, and its failure path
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

## Open questions

1. **Headscale's certificate.** Its built-in ACME, or operator-provided files?
   F0 item 7 decides.
2. **A Mac as a voter.** F0 item 8 decides. The design assumes yes for a Mac
   Mini that never sleeps.
3. **The etcd client.** gRPC, the HTTP/JSON gateway, or per-node passwords.
   F0 items 3 and 4 decide.
4. **Moving the authority** to another box without losing it first. The
   state is one folder and the DNS name decides where nodes look, so it is
   possible. It is not designed here.
