# F0 checks for the fleet design

Scripts for the F0 measurement gate in
`docs/fleet/specs/2026-11-23-mesh-and-membership-design.md` (ADR 0024).
Nothing here is product code. Results are filed in
`docs/fleet/research/2026-12-09-f0-local-results.md`.

## Local suites (Docker, macOS or Linux)

Each suite starts its own containers and network, all named `hobby-f0-*`,
and removes them on exit, whether it passes or fails. Throwaway CAs, keys and
certificates are made with openssl in a container, in a `mktemp -d` folder
that is deleted on exit (`KEEP_TMP=1` keeps it). Nothing is installed on the
host. `50-headscale.sh` and the `vps/` scripts need `python3` for JSON.

| Script | F0 item | What it checks |
|---|---|---|
| `10-etcd-rbac.sh` | 3 | The F3 permission table with etcdctl: a node user writes only its own prefix and `names/`, never `fleet` or another node's prefix; leases, the create transaction, watch; what else a node user can do |
| `20-etcd-client-bun.sh` | 3, 4 | The same through `etcd3` (gRPC) and the HTTP/JSON gateway with `fetch`, under Bun 1.3.5, with Ed25519 and with ECDSA certificates; the F4 create flow, a lost lease, a process killed after step 1 |
| `30-etcd-peer-trust.sh` | 5 | Peer port with a separate peer CA, `--peer-cert-allowed-cn hobby-voter`, `--peer-crl-file`: client cert, wrong CN, revoked cert, rogue members, reloading the list, revoking a running voter |
| `40-etcd-voters.sh` | (F3, F7) | 1 to 3 voters through learners, the two-voter window, removal, majority loss, leases across a leader change, 3 to 1, restore from a snapshot |
| `45-etcd-voter-window.sh` | (F3) | How long the fleet sits at two voters going from one to three, with default etcd and with `--max-learners 2` |
| `47-etcd-nospace.sh` | (review S7) | One client rewriting one key fills a quota with no auto-compaction, etcd raises NOSPACE and refuses every write, and compact, defragment and disarm clear it. Standalone, one etcd container |
| `50-headscale.sh` | 6, 7 | Single-use and expired pre-auth keys, client versions, direct versus relayed in `tailscale status --json`, key expiry, deleting a node, ACLs |
| `60-x509-in-bun.sh` | 4 (F1a) | The daemon's certificate code (`packages/cli/src/daemon/fleet/ca.ts`, `@peculiar/x509`) compiled with `bun build --compile` on the host and in `oven/bun:1.3.14`, its output checked with openssl, then etcd started on it: mutual TLS, the DER list, a revoked voter refused. Needs a built tree |
| `70-authority-in-docker.sh` | (F1b) | Not an F0 check: the authority as built. In one Ubuntu 24.04 container, `scripts/fleet-install.sh` installs the pinned Headscale, etcd and tailscale with their units, then `initFleet` runs end to end through `authority/drive-init.mjs` (unit files run directly, since systemd does not run in the container), a failure part way is carried on, and etcdctl checks the single-member etcd with the issued certificates. Needs a built tree and network access |
| `90-index-in-docker.sh` | (F4) | Not an F0 check: the project index as built, on an authority and two data nodes that run the real `hobby daemon` and `hobby` over a three-voter etcd. Races for one name, a daemon killed and one paused past its lease mid-create, the index out of reach, a deleted name key, a squatted name and `hobby fleet names repair`, a wrong data folder. No Docker inside, so its projects hold a queue and no Postgres; the script's header says what is a stand-in. `three-boxes.sh` is the setup it shares with `80-voters-in-docker.sh`. Needs what that one needs |
| `95-leave-in-docker.sh` | (F6) | Not an F0 check: leaving and removing as built, on the same three containers with real daemons. `hobby fleet remove` of a voter that is online (Headscale first, etcd member, etcd user, document, peer list, voters), the removed box saying so and still serving, `ownerGone` on the others, `hobby fleet leave --force`, `hobby fleet forget-projects`, the box joining again as a new node, and `hobby fleet leave` on a voter. Three boxes, so a voter leaving with a replacement ready is not run here. Needs what `80-voters-in-docker.sh` needs |
| `run-local.sh` | | All of the above, one summary line each |

```
./scripts/fleet-f0/run-local.sh
ETCD_VERSION=v3.7.4 ./scripts/fleet-f0/10-etcd-rbac.sh
TTL=10 ./scripts/fleet-f0/20-etcd-client-bun.sh     # shorter create lease
KEY_ALG=ec ./scripts/fleet-f0/30-etcd-peer-trust.sh  # ECDSA instead of Ed25519
```

Versions are pinned at the top of `lib.sh` and can be overridden by
environment: `ETCD_VERSION` (default v3.6.17), `HEADSCALE_IMAGE`
(v0.29.7), `TAILSCALE_IMAGE` (v1.104.7), `BUN_IMAGE` (1.3.5),
`ETCD3_NPM_VERSION` (1.1.2, pinned in `bun/package.json`).

A line reading `PASS` means the behaviour the spec relies on was seen. `FAIL`
means it was not. `NOTE` is something the spec does not say, found on the way.
Exit status is non-zero if any check failed.

## Real machines (`vps/`)

F0 items 1, 2, 6 (on real networks) and 8 need real boxes. These scripts are
scaffolding to run by hand, filed with the hardware they ran on.

| Script | F0 item | Run where |
|---|---|---|
| `vps/footprint.sh` | 1 | On the 1 GB data node and the 512 MB authority, with the fleet processes running. Prints RSS peak and mean, CPU, disk writes per minute |
| `vps/elections.sh` | 2 | Anywhere that reaches all three voters' client ports. Counts leader and term changes per hour; run at default timeouts and at 500 ms / 5000 ms |
| `vps/paths-and-ports.sh` | 6 | On each node. Warms every path, prints DIRECT or RELAYED per peer, and the listening sockets |
| `vps/mac-mini.sh` | 8 | On the Mac Mini. Mesh address, an etcd binary bound to it, sleep settings |

Not scripted: Headscale's built-in ACME (item 7) needs a public DNS name
pointing at the authority with port 443 reachable from Let's Encrypt. Set
`acme_url`, `acme_email`, `tls_letsencrypt_hostname` and
`tls_letsencrypt_challenge_type: TLS-ALPN-01` in its config, start it on a
fresh box, and record whether a certificate is issued and renewed.
