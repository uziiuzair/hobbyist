Status: NOTES

# F0 item 1, footprint on a real box: results

Run 2026-12-14 against `docs/fleet/specs/2026-11-23-mesh-and-membership-design.md`,
F0 item 1 (footprint). One real VPS, measured for one hour with
`scripts/fleet-f0/vps/footprint.sh`. The box was deleted after the run.

## The box

| | |
|---|---|
| Provider | DigitalOcean, region `fra1` (Frankfurt) |
| Plan | `s-1vcpu-1gb`: 1 vCPU, 1 GB (961 MB usable), 25 GB disk |
| System | Ubuntu 24.04.5 LTS, kernel 6.8.0-149-generic, x86_64, systemd |
| Disk | ext4 on `/dev/vda1`, reported rotational |
| Swap | none |

## What ran

The processes the spec places on an authority, each as a plain binary under
systemd, at the versions the local run used:

- **etcd v3.6.17**, one member, mutual TLS on client and peer ports with ECDSA
  P-256 certificates (as F1 requires), `--heartbeat-interval 500
  --election-timeout 5000` (the raised timeouts from F3), `--quota-backend-bytes`
  256 MB. Listening on loopback only.
- **Tailscale 1.104.7** (`tailscaled`), joined to the Headscale below with a
  pre-auth key.
- **Headscale v0.29.7** from its release `.deb`, default config except
  `server_url` and `listen_addr` set to `127.0.0.1:8080`. No ACME (item 7 is
  separate and needs a public name).

Not running: the Hobbyist daemon. Its authority mode is not built, so the
authority total below leaves it out. No Docker, no projects.

## Results

Idle, sampled every 10 s for 3600 s (`PROCS="headscale etcd tailscaled"
DURATION=3600 INTERVAL=10`):

| process | RSS peak MB | RSS mean MB | CPU mean % of one core | disk writes KB/min |
|---|---|---|---|---|
| headscale | 52.6 | 52.5 | 0.11 | 1.2 |
| etcd | 30.3 | 30.2 | 0.41 | 0.0 |
| tailscaled | 37.5 | 36.4 | 0.04 | 0.0 |

A one-minute sample taken before the hour gave the same picture (51.4, 29.9
and 37.5 MB). Memory did not grow over the hour.

## Against the F0 exit

- **Data node additions, under 200 MB on a 1 GB box: PASS.** `tailscaled` plus
  one etcd member peaked at 67.8 MB together.
- **Authority in 512 MB: PASS for the helpers, daemon not measured.** Headscale,
  etcd and `tailscaled` peaked at 120.4 MB together. The daemon in authority
  mode adds to that once it exists. The box was 1 GB, not 512 MB, so the
  512 MB case is inferred from resident memory, not run.

## Worth knowing

- **The stock image already uses about a third of the box.** Before anything
  was installed, Ubuntu 24.04 on this plan showed about 330 MB used
  (`free -m`), with `multipathd`, `unattended-upgrades`, `packagekitd`,
  `udisksd` and `ModemManager` among the largest processes. On a 1 GB box,
  Docker, the daemon, apps and databases share roughly what is left after
  that and the 68 MB above. Trimming those services is outside F0 but worth a
  line in the install docs.
- **These are idle figures.** etcd's resident memory grows with its data and
  with write bursts (creates, moves, lease renewals at fleet scale). The
  index is small by design, so the margin to 200 MB is large, but a figure
  under load belongs with item 2's three-box run.
- **Disk writes are near zero at idle.** etcd wrote nothing measurable with no
  proposals; Headscale wrote about 1 KB a minute.

## Still to run on real boxes

Unchanged from the spec except item 1's data node half, now done: item 1's
authority with the daemon, items 2 and 9 (three voters on three providers),
6 (ports and paths through real NAT), 7 (Headscale's ACME, needs a public DNS
name) and 8 (a Mac Mini).
