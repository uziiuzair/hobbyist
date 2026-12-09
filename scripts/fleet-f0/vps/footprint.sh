#!/usr/bin/env bash
#
# F0 item 1 (footprint), for a real box. Run it on the box being measured,
# with the fleet processes already running as they would in production
# (tailscaled and etcd on a data node; headscale, etcd, tailscaled and the
# daemon on the authority). Linux only: it reads /proc.
#
# Samples every process whose name is in PROCS, every INTERVAL seconds for
# DURATION seconds, and prints resident memory (peak and mean), CPU (mean
# percent of one core) and disk writes per minute, plus the box's hardware.
#
#   sudo ./scripts/fleet-f0/vps/footprint.sh
#   PROCS="headscale etcd tailscaled hobby" DURATION=3600 sudo ./scripts/fleet-f0/vps/footprint.sh
#
# Exit target (spec F0): data node additions under 200 MB resident on a
# 1 GB box; the whole authority under 512 MB.

set -euo pipefail
PROCS="${PROCS:-tailscaled etcd}"
DURATION="${DURATION:-600}"
INTERVAL="${INTERVAL:-5}"
[ -d /proc/self ] || { echo "Linux only (/proc)"; exit 2; }
HZ="$(getconf CLK_TCK)"

echo "# footprint $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "host: $(uname -srm), $(nproc) vCPU, $(awk '/MemTotal/{printf "%.0f MB", $2/1024}' /proc/meminfo) RAM"
echo "disk: $(df -T / | awk 'NR==2{print $2}') on $(findmnt -no SOURCE / 2>/dev/null || echo '?'), rotational=$(cat /sys/block/"$(lsblk -no pkname "$(findmnt -no SOURCE /)" 2>/dev/null | head -1)"/queue/rotational 2>/dev/null || echo '?')"
for p in $PROCS; do
  v="$("$p" --version 2>/dev/null | head -1 || "$p" version 2>/dev/null | head -1 || true)"
  echo "version $p: ${v:-unknown}"
done
echo "sampling every ${INTERVAL}s for ${DURATION}s"

declare -A pk sum n cpu0 io0
pids_of() { pgrep -x "$1" | tr '\n' ' '; }
rss_kb() { local t=0 p; for p in $1; do t=$((t + $(awk '/VmRSS/{print $2}' "/proc/$p/status" 2>/dev/null || echo 0))); done; echo $t; }
cpu_ticks() { local t=0 p; for p in $1; do t=$((t + $(awk '{print $14 + $15}' "/proc/$p/stat" 2>/dev/null || echo 0))); done; echo $t; }
wbytes() { local t=0 p; for p in $1; do t=$((t + $(awk '/^write_bytes/{print $2}' "/proc/$p/io" 2>/dev/null || echo 0))); done; echo $t; }

for p in $PROCS; do
  pids="$(pids_of "$p")"
  [ -n "$pids" ] || { echo "not running: $p"; exit 1; }
  pk[$p]=0; sum[$p]=0; n[$p]=0; cpu0[$p]="$(cpu_ticks "$pids")"; io0[$p]="$(wbytes "$pids")"
done
t0="$(date +%s)"
while [ $(( $(date +%s) - t0 )) -lt "$DURATION" ]; do
  for p in $PROCS; do
    r="$(rss_kb "$(pids_of "$p")")"
    [ "$r" -gt "${pk[$p]}" ] && pk[$p]=$r
    sum[$p]=$(( ${sum[$p]} + r )); n[$p]=$(( ${n[$p]} + 1 ))
  done
  sleep "$INTERVAL"
done
el=$(( $(date +%s) - t0 ))

printf '\n| process | RSS peak MB | RSS mean MB | CPU mean %% | disk writes KB/min |\n|---|---|---|---|---|\n'
tot=0
for p in $PROCS; do
  pids="$(pids_of "$p")"
  cpu=$(( $(cpu_ticks "$pids") - ${cpu0[$p]} ))
  io=$(( $(wbytes "$pids") - ${io0[$p]} ))
  tot=$(( tot + ${pk[$p]} ))
  awk -v p="$p" -v pk="${pk[$p]}" -v s="${sum[$p]}" -v n="${n[$p]}" -v c="$cpu" -v hz="$HZ" -v el="$el" -v io="$io" \
    'BEGIN{printf "| %s | %.1f | %.1f | %.2f | %.1f |\n", p, pk/1024, s/n/1024, 100*c/hz/el, io/1024/(el/60)}'
done
awk -v t="$tot" 'BEGIN{printf "\nsum of peaks: %.1f MB\n", t/1024}'
