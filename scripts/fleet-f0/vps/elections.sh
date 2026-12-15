#!/usr/bin/env bash
#
# F0 item 2 (stability), for real boxes. Counts etcd leader changes and raft
# term increases over DURATION seconds by polling every member's status.
# Run it from any box that can reach every voter's client port, with a
# certificate that etcd accepts (root, or a node user; status needs no key
# permissions).
#
#   ENDPOINTS=https://100.64.0.1:2379,https://100.64.0.2:2379,https://100.64.0.3:2379 \
#   CACERT=/path/fleet-ca.crt CERT=/path/node.crt KEY=/path/node.key \
#   DURATION=3600 ./scripts/fleet-f0/vps/elections.sh
#
# Run once with etcd's default timeouts and once with every member started
# with --heartbeat-interval 500 --election-timeout 5000 (spec F0 item 2).
# Exit target: no more than one election per hour at the raised timeouts.
#
# Uses etcdctl from PATH, or ETCDCTL="docker run --rm --network host -v /path:/path gcr.io/etcd-development/etcd:v3.6.17 etcdctl".

set -euo pipefail
: "${ENDPOINTS:?comma separated client URLs}" "${CACERT:?}" "${CERT:?}" "${KEY:?}"
DURATION="${DURATION:-3600}"
INTERVAL="${INTERVAL:-5}"
ETCDCTL="${ETCDCTL:-etcdctl}"
command -v python3 >/dev/null || { echo "needs python3"; exit 2; }

status() {
  $ETCDCTL --endpoints "$ENDPOINTS" --cacert "$CACERT" --cert "$CERT" --key "$KEY" \
    --dial-timeout 3s --command-timeout 5s endpoint status -w json 2>/dev/null || echo '[]'
}

echo "# elections $(date -u +%Y-%m-%dT%H:%M:%SZ), ${DURATION}s, every ${INTERVAL}s"
t0="$(date +%s)"; last_leader=""; last_term=""; changes=0; unreachable=0; samples=0
while [ $(( $(date +%s) - t0 )) -lt "$DURATION" ]; do
  read -r leader term up < <(status | python3 -c '
import json, sys
s = json.load(sys.stdin)
leaders = {x["Status"]["leader"] for x in s if "Status" in x}
terms = [x["Status"]["raft_term"] for x in s if "Status" in x]
print(min(leaders) if leaders else 0, max(terms) if terms else 0, len(s))')
  samples=$((samples + 1))
  [ "$up" -lt "$(echo "$ENDPOINTS" | tr ',' '\n' | wc -l)" ] && unreachable=$((unreachable + 1))
  if [ -n "$last_leader" ] && { [ "$leader" != "$last_leader" ] || [ "$term" != "$last_term" ]; }; then
    changes=$((changes + 1)); echo "$(date -u +%H:%M:%S) leader $last_leader -> $leader, term $last_term -> $term"
  fi
  last_leader="$leader"; last_term="$term"
  sleep "$INTERVAL"
done
el=$(( $(date +%s) - t0 ))
awk -v c="$changes" -v el="$el" -v u="$unreachable" -v s="$samples" \
  'BEGIN{printf "\nleader or term changes: %d in %d s (%.2f per hour); samples with a member unreachable: %d of %d\n", c, el, c*3600/el, u, s}'
