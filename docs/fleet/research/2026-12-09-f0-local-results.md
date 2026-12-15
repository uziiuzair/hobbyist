Status: NOTES

# F0 checks run locally: results

Run 2026-12-09 against `docs/fleet/specs/2026-11-23-mesh-and-membership-design.md`
as it stands on PR #230 (commit `4b5faf3`). The spec's F0 section asks for
measurements and behaviour checks before any code. This file covers the
checks that need no real VPS: etcd permissions, the etcd client from Bun,
etcd peer trust, voter changes, leases and the create flow, and Headscale's
key and node handling. What needs real boxes is listed at the end, with the
scripts to run there.

Every check is a script in `scripts/fleet-f0/` (see its `README.md`) and can
be rerun with `./scripts/fleet-f0/run-local.sh`.

## Setup

| | |
|---|---|
| Host | Apple M2 Pro, 12 cores, macOS 27.2.1, Docker Desktop (Engine 28.4.0, LinuxKit 6.10.14, 8 GB to the VM) |
| etcd | `gcr.io/etcd-development/etcd:v3.6.17` (default) and `:v3.7.4`. Every etcd suite was run on both, with the same results |
| Bun and client | `oven/bun:1.3.5`, `etcd3` 1.1.2, `@grpc/grpc-js` 1.14.7 |
| Headscale | `headscale/headscale:v0.29.7` |
| Tailscale | `tailscale/tailscale:v1.104.7` (current stable), `v1.80.0`, `v1.78.1`, userspace networking |
| Certificates | openssl 3.5.10 (`alpine/openssl`). Fleet CA and peer CA in Ed25519, as F1 step 3 says, unless stated |

The spec pins no etcd version. The prior-art note names the v3.6 and v3.7
lines, so v3.6.17 is the scripts' default.

## Summary

| Claim (spec section) | Verdict |
|---|---|
| F0 item 3: per-node RBAC holds (F3 permission table) | PASS, with three findings |
| F0 item 3: voters snapshot hourly with `etcdctl snapshot save` (F3) | FAIL |
| F0 item 3: the HTTP/JSON gateway carries the certificate's common name | FAIL (anticipated by the spec: use gRPC) |
| F0 item 4: `etcd3` under Bun 1.3.5 over mutual TLS | PARTIAL: works with ECDSA server certificates, fails with Ed25519 ones |
| F0 item 5: peer port refuses client certs, other common names, revoked certs | PASS |
| F0 item 5: how the revocation list is reloaded | PASS (reread per connection), with two traps |
| F3 and F7: the revocation list cuts off a former voter | FAIL: membership does that, not the list |
| F3: peer certificates go to voters with one common name | PARTIAL: they must also name each voter's mesh address |
| F4: create flow under a lease, commit on revision, lost lease, crash after step 1 | PASS |
| F4: a `creating` reservation expires after 60 s | PARTIAL: leases are renewed on every leader change |
| F3: 1 to 3 voters through learners, in sequence | PASS |
| F3: the two-voter window, one down, stuck until `recover` | PASS (confirmed) |
| F3: the second promotion fails, so remove the first | PASS, needs a retry |
| F3: the two-voter window, timed, with default etcd and with `--max-learners 2` | PASS: 5.6 to 33 s by default, 1.5 to 1.7 s with both learners caught up first (added later the same day) |
| F7: losing the majority, healing, recovering from a snapshot with users and roles | PASS |
| F0 item 7: key expiry can be disabled for one node | PASS |
| F0 item 7: which Tailscale clients v0.29.7 supports | PASS: 1.80.0 and 1.104.7 join, 1.78.1 is refused |
| F2: single-use, expiring pre-auth keys | PASS |
| F2 step 2: the exit code of `tailscale up` says whether the join worked | PARTIAL: once in four runs it reported a stale error after a successful join |
| F2 and F6: deleting a Headscale node takes it off the mesh | PASS |
| F0 item 6: telling direct from relayed in `tailscale status --json` | PASS (the field is `CurAddr`) |
| F0 item 6: which ports to open | NOT TESTABLE LOCALLY |
| F0 item 7: Headscale's built-in ACME | NOT TESTABLE LOCALLY |
| F0 items 1, 2, 8: footprint, stability, Mac Mini | NOT TESTABLE LOCALLY |

## etcd permissions (F0 item 3)

Script: `scripts/fleet-f0/10-etcd-rbac.sh`. One member with
`--client-cert-auth`, auth enabled, users and roles exactly as the table in
F3 "Permissions for clients". Two node ids, `node-a` and `node-ab`, so the
prefix boundary is tested too.

**PASS.** With etcdctl, as `node-a`: reads all of `/hobby/v1/`; writes its
own `nodes/node-a/` keys and `names/`; grants a lease, attaches it to its
own key, keeps it alive and revokes it; runs the F4 create transaction
(`create(names/blog) = 0`, then put `names/blog` and its own project key);
watches `names/`. Refused with `etcdserver: permission denied`: writing or
deleting `fleet`, writing `nodes/node-ab/...`, writing `nodes/node-a` without
the trailing slash, writing outside `/hobby/v1/`, a transaction with one op
in another node's prefix (refused whole, nothing written), adding a user,
granting itself a role, adding a member, defragmenting. A fleet-CA
certificate whose common name has no etcd user is refused, and after `user
delete node-ab` (F6 remove step 1) that node's certificate is refused at once.
The `authority` user cannot write outside `/hobby/v1/`. Same result through
the gRPC client under Bun (below).

Findings:

1. **Snapshots need root. FAIL against F3.** F3 says "Each voter snapshots
   hourly with `etcdctl snapshot save`". Snapshot is an admin call: a
   `node-<id>` user gets `PermissionDenied`, `root` succeeds. Membership
   changes and user management need root too. *Spec change:* say that only
   the authority snapshots (it is always a voter, and holds the root
   credential), or that voters get a root certificate, which F3 should then
   weigh, since root can rewrite every role. The first is simpler.
2. **A node can blank every name at once.** `del --prefix /hobby/v1/names/`
   as `node-a` succeeded and removed names held by other nodes. Security says
   a compromised non-voter "can squat or redirect a name". It can also delete
   all of them in one call. Reconcile recreates each owner's names within a
   minute, so this is a nuisance rather than a takeover. *Spec change:*
   mention it in Security; no design change needed.
3. **A node can list every lease and every member's URLs.** `lease list` and
   `member list` work for a node user. It cannot keep alive or revoke another
   node's lease (both refused), so the list is information only.
4. **The etcd server certificate needs the clientAuth usage too.** etcd's
   built-in gateway dials its own gRPC port with the server certificate as a
   client certificate. With serverAuth only, etcd logs `certificate specifies
   an incompatible key usage` every few seconds. *Spec change:* F1 should say
   the server certificate carries both usages (node client certificates keep
   clientAuth only, as F2 step 6 says).

## The client from Bun (F0 item 4, and item 3 through the client)

Script: `scripts/fleet-f0/20-etcd-client-bun.sh` with
`scripts/fleet-f0/bun/client-check.ts`. Runs once with Ed25519 certificates
and once with ECDSA P-256.

**Ed25519: FAIL.** Bun 1.3.5's TLS client cannot complete a handshake when
the server presents an Ed25519 certificate. `tls.connect` throws `Cannot
destructure property 'subject' from null or undefined value`, and `etcd3`
reports `14 UNAVAILABLE: No connection established. Last error: h2 is not
supported`. Isolated against `openssl s_server`: an Ed25519 server leaf under
an ECDSA CA fails; an ECDSA leaf under an Ed25519 CA works; an Ed25519
*client* certificate works. So it is the server's leaf certificate that
matters.

**ECDSA P-256: PASS.** Through `etcd3` over mutual TLS: range, put, the
permission refusals (`7 PERMISSION_DENIED`), watch, lease grant with
keepalive (7 keepalives in 11 s on a 5 s lease, key held), revoke, and the
whole F4 create flow (below).

**HTTP/JSON gateway with `fetch`: FAIL, as the spec anticipated.** Every
request made with a client certificate gets `400 CommonName of client sending
a request against gateway will be ignored and not used as expected`, so the
gateway cannot be used with certificate-based users at all. F0 item 3 already
names the fallback: the gRPC client. It works, so per-node passwords are not
needed.

*Spec change:* F1 step 3 says "two Ed25519 CAs". The CAs can stay Ed25519,
but every certificate a Bun process verifies as a server (etcd's client port,
every node's fleet listener in F5) must be ECDSA P-256, at least until Bun
fixes this. The simplest rule is ECDSA P-256 for every leaf. Open question 3
can be closed: the gRPC client (`etcd3`), not the gateway.

## The create flow and leases (F4)

Scripts: `20-etcd-client-bun.sh` (through `etcd3`), `40-etcd-voters.sh`
(leader change).

**PASS.** Step 1, a transaction guarded by `create(names/<name>) = 0`
putting both keys under a 60 s lease; step 3, a transaction guarded by
`mod(nodes/O/projects/<id>) = <revision from step 1>` putting both keys
without the lease, then revoking it: both keys stay, `state: ready`. A
second reservation of the same name fails its guard. With keepalive stopped,
both keys vanished 60.4 s after the reserve, and the step 3 commit then fails
its comparison, which is the step 4 path. A Bun process that reserved and
exited without revoking: both keys gone within 61 s.

**Leases are renewed on a leader change: PARTIAL.** A 10 s lease with no
keepalive, whose leader was restarted 5 s in, lasted 17 to 21 s instead of
10. etcd's new leader restarts every lease's clock. So a `creating`
reservation from a dead daemon lives 60 s plus up to 60 s per election in
that window. That is harmless for correctness (step 3 compares the
revision, and reconcile ignores `creating`), but it is not "60 s". *Spec
change:* F4 should say the reservation disappears "60 s after the last
keepalive, longer if the etcd leader changes", and the liveness key's 15 s
likewise.

## Peer trust (F0 item 5)

Script: `scripts/fleet-f0/30-etcd-peer-trust.sh`. Three voters, each with
`--peer-trusted-ca-file` (the peer CA only), `--peer-client-cert-auth`,
`--peer-cert-allowed-cn hobby-voter` and `--peer-crl-file`. Checked two
ways: an HTTPS request to the peer port (`GET /members`), and a rogue etcd
member that `member add --learner` has already announced trying to join.

**Refusals: PASS.** A valid peer certificate is answered. Refused: a fleet-CA
client certificate (`unknown ca`), a peer-CA certificate with common name
`not-a-voter` (`bad certificate`), a revoked `hobby-voter` certificate
(`certificate serial ... revoked`), no certificate. A rogue member with each
of the three bad certificates never joins; with a valid one it joins in 1 s.

**Peer certificates must name the address they connect from. PARTIAL against
F3.** etcd also checks that a connecting peer's certificate has a SAN
matching the remote address, by IP or by resolving its DNS names. A valid
`hobby-voter` certificate whose SAN does not match was refused with `tls:
"172.19.0.3" does not match any of DNSNames`. On the mesh the remote address
is the voter's mesh IP, and nodes run with `--accept-dns=false` (F2 step 2),
so names will not resolve. *Spec change:* F3 should say the authority puts
the voter's mesh IP in its peer certificate's SANs, reissues it if the mesh IP
changes, and that the peer certificate carries both serverAuth and
clientAuth.

**Reloading the list: PASS, with two traps.** etcd rereads the list file on
every new peer connection: rewriting it revoked a certificate with no
restart. But:

- **The list must be DER.** Given a PEM list (what `openssl ca -gencrl`
  writes), etcd v3.6 and v3.7 log `x509: malformed crl` and refuse every peer
  connection, valid voters included. An empty file does the same. A bad
  list fails closed for the whole member, which in a three-voter fleet means
  one bad write by the authority to two voters' files loses the majority.
  *Spec change:* F3 should say the authority writes the list as DER, to a
  temporary file renamed into place, and checks a member accepts it before
  pushing it to the next.
- **etcd ignores the list's age.** A list past its `nextUpdate` is still
  used, so an authority that is down for days does not cut raft. That suits
  F7. No change.

**Revoking a running voter does not cut it off: FAIL against F3 and F7.**
After `node-b`'s peer certificate was added to the list, `node-b` kept
writing through raft, and still did after a restart. The list is checked
only by the member accepting a connection. `node-b` is refused when it dials
the others, but the others still dial `node-b`, `node-b` accepts their
(unrevoked) certificates, and raft flows over those connections. What did
cut `node-b` off was `member remove`: its writes failed at once and the other
two kept the majority. F3 says the list means "a former voter's peer
certificate cannot speak raft", and F7 "Losing the majority" relies on adding
the lost voters' certificates to the list. In the F7 case the restored
cluster has a new cluster id, so the old voters are refused for that reason
anyway; the list is not what protects it. *Spec change:* state that a voter
is removed by `member remove` (F6 remove step 3, already there), that the
list only stops a removed voter's certificate from being used to join again,
and drop the claim that the list alone cuts off a voter.

## Voter changes (F3, F7)

Script: `scripts/fleet-f0/40-etcd-voters.sh`. Real members, the authority
starting as the only voter.

**PASS.**

- `member add --learner`, start, `member promote`: node-a was promoted in 1
  to 3 s on the first try. A second learner cannot be added while one exists
  (etcd's default `--max-learners 1`), so the two promotions in one step must
  be strictly sequential, as F3 already writes them.
- Two voters, both up: writes work. One down: writes and linearizable reads
  are refused, and `member remove` of the dead one fails (no majority), so
  `hobby fleet recover` really is the only way out. F3's reasoning holds.
  When the dead voter returns, writes work again.
- "If the second fails while the first and the authority are up, the first is
  removed": works, but **`member remove` and `member add` are refused with
  `etcdserver: unhealthy cluster` for a few seconds after a member starts or
  a promotion**, until every member has been connected for a short while. It
  succeeded on the second or third try in every run. *Spec change:* F3
  should say membership changes retry for up to a minute before declaring the
  step failed.
- Three voters: one down, writes work; two down, writes and linearizable
  reads are refused; both back, it heals on its own. With the majority lost,
  a serializable read (`--consistency=s`) still answers from the surviving
  member. *Possible spec change:* the Failure modes table says listing across
  nodes stops with the index; the daemon could serve `hobby projects` from a
  serializable read, marked stale, instead.
- 3 to 1 by removing two members: works.
- Recover (F7): `etcdctl snapshot save` as root, `etcdutl snapshot restore`,
  a new one-member cluster: data, roles and `auth enable` all survive.

### The two-voter window, timed (added later on 2026-12-09)

Script: `scripts/fleet-f0/45-etcd-voter-window.sh`, written after the review
on PR #230 asked how long the fleet sits at two voters. It times the commit
of node-a's promotion to the commit of node-b's, 20 keys in the index. Every
`etcdctl` call is a fresh container, so these are upper bounds that include
about a second of Docker overhead per call.

| Sequence | v3.6.17 | v3.7.4 |
|---|---|---|
| Default (`--max-learners 1`): promote node-a, then add, start and promote node-b | 5.6 s and 33.0 s in two runs | 6.6 s |
| `--max-learners 2` on every member: both learners added and started first, then promoted back to back | 1.6 s and 1.7 s in two runs | 1.5 s |

**PASS.** With `--max-learners 2` set on every member, a second learner is
accepted, and both promote cleanly. The first promotion was refused as not
yet in sync for a few tries (7 and 11) while the learners caught up, which
is before the window opens. The second promotion went through on its first
try. *Spec change:* F3 runs every member with `--max-learners 2` and
promotes two caught-up learners back to back. F0 item 9 times it on real
boxes.

## Headscale (F0 items 6 and 7, F2, F6)

Script: `scripts/fleet-f0/50-headscale.sh`. Headscale over TLS from a
throwaway CA (trusted by the clients through `SSL_CERT_FILE`), embedded DERP
on, no public DERP (`derp.urls: []`). Clients joined with exactly the F2 step
2 command. Two clients share a Docker network; a third is on another network
and can reach the others only through Headscale's relay.

**PASS.**

- Pre-auth keys are single-use by default: a second use fails with
  `backend error: authkey already used`, an expired key with `authkey
  expired`.
- Once in four runs, on a client whose previous `tailscale up` had been
  refused (expired key), `tailscale up` with a fresh valid key exited
  non-zero with the old error (`authkey expired`) while the join in fact
  succeeded: Headscale listed the node and its state was `Running`. The
  script now judges a join by `BackendState`. *Spec change:* F2 step 2 and
  `--resume` should decide whether the mesh step finished from `tailscale
  status --json` (`BackendState: Running`), not from the exit code.
- Client versions: 1.104.7 and 1.80.0 join; 1.78.1 is refused. That matches
  the research's "min client v1.80.0" for v0.29.7.
- Key expiry: nodes joined with a pre-auth key have no expiry (`expiry:
  None`) by default. `headscale nodes expire -i <id> --disable` exists and
  succeeds. Expiring a node logs it out (`NeedsLogin`) and it cannot reach
  its peers.
- `headscale nodes delete`: the node vanishes from the others' status and can
  no longer reach them. So F2 step 4 and F6 remove step 2 do what they say.
- Direct or relayed: in `tailscale status --json`, each peer's `CurAddr` is
  `ip:port` for a direct path and empty for a relayed one. `Relay` names the
  home DERP region in both cases, so it is not the field to read.
  `tailscale ping` says `via <ip:port>` or `direct connection not
  established`. F3's check should read `CurAddr`.
- No ACL policy is set and none is needed by the spec: every node can reach
  every port of every other node. The spec relies on mutual TLS on etcd and
  the fleet listener, which the checks above support. Worth one line in
  Security.

## Not testable locally

| F0 item | Why | Script for real boxes |
|---|---|---|
| 1. Footprint on a 1 GB and a 512 MB VPS | Docker Desktop on a Mac is neither the hardware nor the kernel | `scripts/fleet-f0/vps/footprint.sh` |
| 2. Elections per hour across three providers | Needs real WAN latency and real VPS disks | `scripts/fleet-f0/vps/elections.sh` |
| 6. Ports the authority and data nodes must open, and paths through real NAT | Docker networks have no NAT or firewalls to discover. The field to read is settled above | `scripts/fleet-f0/vps/paths-and-ports.sh` |
| 7. Headscale's built-in ACME | Needs a public DNS name and port 443 reachable from Let's Encrypt | By hand; steps in `scripts/fleet-f0/README.md` |
| 8. A Mac Mini as a voter | Needs a Mac that is on the mesh and set never to sleep | `scripts/fleet-f0/vps/mac-mini.sh` |
| Live run in Testing: two providers plus home NAT | Same as 2 and 6 | The above, together |

## What the spec should change, in one list

1. F1 step 3: keep Ed25519 for the CAs if wanted, but every leaf certificate a
   Bun process verifies as a server must be ECDSA P-256. Simplest: P-256 for
   every leaf. The etcd server certificate carries serverAuth and clientAuth.
2. F3 peer certificates: include the voter's mesh IP as a SAN, carry both
   usages, reissue on a mesh IP change.
3. F3 revocation list: DER, written atomically, checked before being pushed;
   it stops a removed voter from rejoining, it does not cut off a running
   one. Removal is `member remove`. Reword F3 "Who can vote" and F7 "Losing
   the majority" accordingly.
4. F3 snapshots: the authority takes them, or voters need root.
5. F3 membership changes: retry on `unhealthy cluster` for up to a minute.
   F3 promotion: `--max-learners 2` on every member, both learners caught
   up before either is promoted (added later the same day).
6. F4 leases: TTLs are "after the last keepalive, longer across a leader
   change".
7. F3 permissions table and Security: a node can delete every name at once,
   and list all leases and members.
8. Open question 3: answered, the gRPC client.
9. F3 path check: read `CurAddr` from `tailscale status --json`.
10. F2 step 2 and `--resume`: judge the mesh join by `BackendState`, not by
    the exit code of `tailscale up`.
