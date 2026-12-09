#!/usr/bin/env bash
#
# F0 item 6 (ports, direct or relayed), for a real box on the mesh. Pings
# every peer first to warm the path (spec F3: an idle path can show as
# relayed), then prints each peer as DIRECT (CurAddr set) or RELAYED
# (CurAddr empty, Relay names the DERP region). Then lists the sockets this
# box listens on, so the ports the authority and a data node really need can
# be written down.
#
#   ./scripts/fleet-f0/vps/paths-and-ports.sh
#
# The rule the local run (50-headscale.sh) confirmed: in `tailscale status
# --json`, a peer's CurAddr is "ip:port" when the path is direct and "" when
# it goes through a relay; Relay is the home DERP region either way.

set -euo pipefail
command -v tailscale >/dev/null || { echo "needs tailscale"; exit 2; }
command -v python3 >/dev/null || { echo "needs python3"; exit 2; }

echo "# paths $(date -u +%Y-%m-%dT%H:%M:%SZ) from $(hostname), tailscale $(tailscale version | head -1)"
for ip in $(tailscale status --json | python3 -c '
import json, sys
for p in json.load(sys.stdin).get("Peer", {}).values():
    if p.get("Online") and p.get("TailscaleIPs"): print(p["TailscaleIPs"][0])'); do
  tailscale ping -c 5 --timeout 3s "$ip" 2>&1 | tail -1 | sed "s/^/  ping $ip: /" || true
done
tailscale status --json | python3 -c '
import json, sys
for p in json.load(sys.stdin).get("Peer", {}).values():
    print("  %-20s %-16s %-8s CurAddr=%-24r Relay=%r" % (p.get("HostName"), (p.get("TailscaleIPs") or ["?"])[0],
          "DIRECT" if p.get("CurAddr") else "RELAYED", p.get("CurAddr"), p.get("Relay")))'

echo
echo "# listening sockets"
if command -v ss >/dev/null; then ss -lntup 2>/dev/null | awk 'NR==1 || /tailscaled|headscale|etcd|hobby|caddy/'
else lsof -nP -iTCP -sTCP:LISTEN -iUDP 2>/dev/null | awk 'NR==1 || /tailscal|headscal|etcd|hobby|caddy/'; fi
