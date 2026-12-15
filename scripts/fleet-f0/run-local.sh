#!/usr/bin/env bash
#
# Runs every local F0 suite in order and prints one summary line per suite.
# Each suite cleans up after itself. Logs go to $OUT (default: a temp dir).
#
#   ./scripts/fleet-f0/run-local.sh
#   ETCD_VERSION=v3.7.4 ./scripts/fleet-f0/run-local.sh

set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${OUT:-$(mktemp -d "${TMPDIR:-/tmp}/hobby-f0-logs.XXXXXX")}"
rc=0
for s in 10-etcd-rbac 20-etcd-client-bun 30-etcd-peer-trust 40-etcd-voters 45-etcd-voter-window 50-headscale 60-x509-in-bun; do
  if "$HERE/$s.sh" > "$OUT/$s.log" 2>&1; then r=ok; else r=FAILED; rc=1; fi
  printf '%-22s %-7s %s\n' "$s" "$r" "$(grep -E '^-- ' "$OUT/$s.log" | tail -1)"
done
echo "logs: $OUT"
exit $rc
