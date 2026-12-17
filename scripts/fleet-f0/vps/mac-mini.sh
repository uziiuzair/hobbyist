#!/usr/bin/env bash
#
# F0 item 8 (a Mac Mini as a voter), for a real Mac already on the mesh.
# Checks that tailscaled is running and has a mesh address, that an etcd
# binary (ETCD_BIN, the pinned release unpacked by hand) starts and binds that
# address for client and peer traffic, and that the Mac is set not to sleep.
# It starts a throwaway single-member etcd in a temp dir on ports 23790 and
# 23800 and removes it.
#
#   ETCD_BIN=~/Downloads/etcd-v3.6.17-darwin-arm64/etcd ./scripts/fleet-f0/vps/mac-mini.sh

set -euo pipefail
[ "$(uname -s)" = Darwin ] || { echo "macOS only"; exit 2; }
: "${ETCD_BIN:?path to the etcd binary}"
TS="$(command -v tailscale || echo /Applications/Tailscale.app/Contents/MacOS/Tailscale)"

echo "# mac mini $(date -u +%Y-%m-%dT%H:%M:%SZ): $(sysctl -n hw.model), $(sw_vers -productVersion), $(sysctl -n hw.memsize | awk '{printf "%.0f GB", $1/1073741824}')"
echo "tailscale: $("$TS" version | head -1)"
MESH="$("$TS" ip -4 | head -1)"
[ -n "$MESH" ] && echo "PASS mesh address $MESH" || { echo "FAIL no mesh address"; exit 1; }
echo "etcd: $("$ETCD_BIN" --version | head -1)"

D="$(mktemp -d)"; trap 'kill "$PID" 2>/dev/null || true; rm -rf "$D"' EXIT
"$ETCD_BIN" --name mac --data-dir "$D/data" \
  --listen-client-urls "http://$MESH:23790" --advertise-client-urls "http://$MESH:23790" \
  --listen-peer-urls "http://$MESH:23800" --initial-advertise-peer-urls "http://$MESH:23800" \
  --initial-cluster "mac=http://$MESH:23800" > "$D/etcd.log" 2>&1 &
PID=$!
sleep 4
if curl -fsS "http://$MESH:23790/health" | grep -q true; then echo "PASS etcd bound $MESH:23790 and is healthy"
else echo "FAIL etcd did not bind the mesh address"; tail -5 "$D/etcd.log"; fi

echo "power settings (sleep should be 0, i.e. never):"
pmset -g | grep -E ' sleep|disksleep|standby|autorestart' || true
