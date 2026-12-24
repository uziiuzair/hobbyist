#!/usr/bin/env bash
#
# F3 "etcd: voters and permissions" on three real Ubuntu 24.04 containers on
# one Docker network: an authority made as 70-authority-in-docker.sh makes
# it, and two data nodes joined as 75-join-in-docker.sh joins one, each with
# the real Headscale, tailscaled and etcd that scripts/fleet-install.sh's
# fleet_install puts on a box.
#
#   1. the pinned releases, downloaded once on the host into a cache that
#      every container mounts (FLEET_CACHE), checked against the same
#      checksums from releases.ts by fleet_fetch, so a flaky network fails
#      no run once the cache is full
#   2. init, the authority daemon from its hobby.service, two invites, two
#      joins, and each node's fleet listener (drive-init.mjs node-listener)
#   3. `hobby fleet voters promote` on the authority: both nodes learners,
#      caught up, promoted back to back (voters.ts)
#   4. checks: three started voters with mutual TLS on both ports; etcd
#      started from etcd.env with the peer list as ETCD_PEER_CRL_FILE; a
#      node writes its own prefix and names, and cannot write another's,
#      the fleet document, or take a snapshot; a node's status through every
#      voter with the shared name hobby-etcd; a client certificate refused
#      on the peer port
#   5. the two-voter window: demote both data voters, allow, promote again,
#      ten times, and the worst case of all the windows the authority timed
#   6. a voter demoted (`member remove`, then its peer certificate revoked
#      and the list rolled out): its old peer certificate, which the
#      authority's peer port took before, is refused after
#
# A `systemctl` stand-in on PATH runs each unit's ExecStart through
# drive-init.mjs, since a plain container has no systemd, so a daemon that
# asks the service manager to restart etcd gets the unit's real command with
# its EnvironmentFile.
#
# Needs Docker with /dev/net/tun, network access the first time (the base
# image's packages and the releases; both are cached after), and a built
# tree (npx tsc --build).
#
#   ./scripts/fleet-f0/80-voters-in-docker.sh
#   RUNS=10 FLEET_RELEASE_CACHE=~/.cache/hobby-fleet-releases ./scripts/fleet-f0/80-voters-in-docker.sh

F0_SUITE=voters3
. "$(dirname "$0")/lib.sh"
RUNS="${RUNS:-10}"
. "$(dirname "$0")/three-boxes.sh"

hdr "two joins, and each node's fleet listener"
join_box() {
  local run="$1" label="$2" token="$3" out
  out="$($run "$DRIVE join $token $label" 2>"$WORK/join-$label.err" || true)"
  printf '%s\n' "$out" > "$WORK/join-$label.json"
  python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); assert r["node"]["label"]==sys.argv[2], r' "$WORK/join-$label.json" "$label" 2>/dev/null \
    && pass "box $label joined :: $(cut -c1-120 "$WORK/join-$label.json")" || { fail "join $label :: $out"; summary; exit 1; }
  $run "cd /work && setsid nohup bun /repo/scripts/fleet-f0/authority/drive-init.mjs node-listener > /work/logs-$label/node-listener.log 2>&1 &"
}
join_box in_na box-a /work/invite-a.token
join_box in_nb box-b /work/invite-b.token
ID_A="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["node"]["id"])' "$WORK/join-box-a.json")"
ID_B="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["node"]["id"])' "$WORK/join-box-b.json")"
M_A="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["node"]["meshIp"])' "$WORK/join-box-a.json")"
M_B="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["node"]["meshIp"])' "$WORK/join-box-b.json")"
for n in box-a box-b; do
  expect_ok "$n's fleet listener answers" bash -c "for i in \$(seq 1 40); do grep -q '\"running\":true' '$WORK/logs-$n/node-listener.log' && exit 0; sleep 0.5; done; cat '$WORK/logs-$n/node-listener.log'; exit 1"
done
log "authority $A_MESH, box-a $ID_A at $M_A, box-b $ID_B at $M_B"

ROOT="etcdctl --endpoints https://$A_MESH:2379 --cacert /root/.hobby/fleet/authority/ca/fleet-ca.crt --cert /root/.hobby/fleet/certs/root.crt --key /root/.hobby/fleet/certs/root.key --dial-timeout 5s --command-timeout 10s"
ALL="https://$A_MESH:2379,https://$M_A:2379,https://$M_B:2379"
NC=/root/.hobby/fleet/certs
NODE_ECTL="etcdctl --endpoints $ALL --cacert /root/.hobby/fleet/fleet-ca.crt --cert $NC/node-client.crt --key $NC/node-client.key --dial-timeout 5s --command-timeout 10s"
voters() { in_a "$ROOT member list -w json" | python3 -c 'import json,sys; ms=json.load(sys.stdin)["members"]; print(sum(1 for m in ms if not m.get("isLearner")), sum(1 for m in ms if m.get("isLearner")), sum(1 for m in ms if m.get("name")))'; }
promote() { in_a "HOBBY_HOME=/root/.hobby hobby fleet voters promote --json"; }

hdr "hobby fleet voters promote: both nodes, 1 voter to 3"
out="$(promote 2>&1 || true)"
printf '%s\n' "$out" > "$WORK/promote-1.json"
# The authority's minute pass may have got there first; either way both vote.
if [ "$(voters)" = "3 0 3" ]; then pass "three started voters, no learner :: $(cut -c1-160 "$WORK/promote-1.json")"; else fail "voters $(voters) :: $out"; in_a "tail -n 20 /work/logs-authority/hobby.log"; summary; exit 1; fi
expect_ok "the fleet document lists both as voters" in_a "python3 -c 'import json; d=json.load(open(\"/root/.hobby/fleet/document.json\"))[\"document\"]; assert sorted(m[\"role\"] for m in d[\"members\"])==[\"authority\",\"voter\",\"voter\"], d'"
expect_ok "box-a holds the same document, pushed to it" bash -c "[ \"\$(docker exec $A python3 -c 'import json; print(json.load(open(\"/root/.hobby/fleet/document.json\"))[\"jwt\"])')\" = \"\$(docker exec $NA python3 -c 'import json; print(json.load(open(\"/root/.hobby/fleet/document.json\"))[\"jwt\"])')\" ]"
expect_ok "box-a's etcd server certificate names its id, its mesh IP and hobby-etcd" in_na "openssl x509 -in $NC/etcd-server.crt -noout -ext subjectAltName | grep -q 'IP Address:$M_A, DNS:$ID_A, DNS:hobby-etcd' && openssl verify -CAfile /root/.hobby/fleet/fleet-ca.crt $NC/etcd-server.crt"
expect_ok "box-a's etcd was started from etcd.env as a learner of the existing cluster, with the peer list" in_na "grep -qx \"ETCD_INITIAL_CLUSTER_STATE='existing'\" /root/.hobby/fleet/etcd/etcd.env && grep -q 'crl-file = /root/.hobby/fleet/etcd/peer.crl' /work/logs-box-a/etcd.log"
expect_ok "every voter is healthy over mutual TLS" in_a "etcdctl --endpoints $ALL --cacert /root/.hobby/fleet/authority/ca/fleet-ca.crt --cert $NC/root.crt --key $NC/root.key endpoint health"
expect_refused "a client with no certificate is refused" in_na "etcdctl --endpoints https://$M_B:2379 --cacert /root/.hobby/fleet/fleet-ca.crt --dial-timeout 3s --command-timeout 5s get /hobby/v1/fleet"

hdr "the permissions table, as box-a, through all three voters"
expect_ok "box-a writes its own prefix" in_na "$NODE_ECTL put /hobby/v1/nodes/$ID_A/probe ok"
expect_ok "and names" in_na "$NODE_ECTL put /hobby/v1/names/probe-a x"
expect_ok "and reads the index" in_na "$NODE_ECTL get /hobby/v1/fleet --print-value-only | grep -q '^ey'"
expect_refused "but not box-b's prefix" in_na "$NODE_ECTL put /hobby/v1/nodes/$ID_B/x y"
expect_refused "nor the fleet document" in_na "$NODE_ECTL put /hobby/v1/fleet forged"
expect_refused "nor a snapshot (root only)" in_na "etcdctl --endpoints https://$M_A:2379 --cacert /root/.hobby/fleet/fleet-ca.crt --cert $NC/node-client.crt --key $NC/node-client.key --command-timeout 10s snapshot save /tmp/s.db"
expect_refused "nor membership" in_na "$NODE_ECTL member remove 1"
expect_ok "root takes a snapshot on the authority" in_a "$ROOT snapshot save /tmp/s.db >/dev/null"
st="$(in_nb "$DRIVE status" 2>&1 || true)"
printf '%s\n' "$st" > "$WORK/status-b.json"
python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); assert s["role"]=="voter" and s["etcd"]["voters"]==3 and all(m["health"]["ok"] for m in s["members"]), s' "$WORK/status-b.json" 2>/dev/null \
  && pass "box-b's status, through every voter with the one name hobby-etcd (etcd3 over gRPC): three healthy voters" || fail "box-b's status :: $st"
expect_ok "hobby fleet status on the authority" in_a "HOBBY_HOME=/root/.hobby hobby fleet status | grep -q 'etcd has 3 voting members'"

hdr "the peer port"
PEERCURL="curl -sS --http1.1 --max-time 5 --cacert /root/.hobby/fleet/etcd/peer-ca.crt -o /dev/null -w %{http_code}"
expect_refused "box-a's client certificate is refused on the authority's peer port" in_na "c=\$($PEERCURL --cert $NC/node-client.crt --key $NC/node-client.key https://$A_MESH:2380/members) && [ \$c = 200 ]"
expect_ok "box-b's peer certificate is taken there" in_nb "[ \$($PEERCURL --cert $NC/etcd-peer.crt --key $NC/etcd-peer.key https://$A_MESH:2380/members) = 200 ]"

hdr "the two-voter window: demote both, allow, promote, $RUNS times"
for i in $(seq 1 "$RUNS"); do
  d="$(in_a "HOBBY_HOME=/root/.hobby hobby fleet voters demote box-a --json" 2>&1 || true)"
  [ "$(voters)" = "1 0 1" ] || { fail "run $i: after demotion, voters $(voters) :: $d"; break; }
  in_a "HOBBY_HOME=/root/.hobby hobby fleet voters allow box-a >/dev/null"
  p="$(promote 2>&1 || true)"
  [ "$(voters)" = "3 0 3" ] || { sleep 5; [ "$(voters)" = "3 0 3" ] || { fail "run $i: voters $(voters) :: $p"; break; }; }
  log "run $i: $(printf '%s' "$p" | python3 -c 'import json,sys; r=json.load(sys.stdin); print("window", r["windowMs"], "ms")' 2>/dev/null || echo 'promoted by the minute pass')"
done
in_a "cat /root/.hobby/fleet/authority/voters.json" > "$WORK/voters.json"
python3 - "$WORK/voters.json" "$RUNS" <<'PY' && pass "the two-voter windows" || fail "the two-voter windows"
import json, sys
w = [x["ms"] for x in json.load(open(sys.argv[1]))["windows"]]
print(f"  NOTE  {len(w)} windows (ms): {w}")
print(f"  NOTE  worst {max(w)} ms, best {min(w)} ms, median {sorted(w)[len(w)//2]} ms")
assert len(w) >= int(sys.argv[2]) + 1, len(w)
assert max(w) < 10_000
PY

hdr "a voter demoted: member remove, then its peer certificate revoked"
# Kept aside: demotion removes the voter's keys and its copy of the peer CA.
in_nb "cp $NC/etcd-peer.crt /work/old-peer.crt && cp $NC/etcd-peer.key /work/old-peer.key && cp /root/.hobby/fleet/etcd/peer-ca.crt /work/old-peer-ca.crt"
OLDCURL="curl -sS --http1.1 --max-time 5 --cacert /work/old-peer-ca.crt -o /dev/null -w %{http_code} --cert /work/old-peer.crt --key /work/old-peer.key https://$A_MESH:2380/members"
expect_ok "box-b's current peer certificate is taken by the authority's peer port" in_nb "[ \$($OLDCURL) = 200 ]"
SERIAL="$(in_nb "openssl x509 -in /work/old-peer.crt -noout -serial | cut -d= -f2" | tr 'A-F' 'a-f' | sed 's/^0*//')"
d="$(in_a "HOBBY_HOME=/root/.hobby hobby fleet voters demote box-b --json" 2>&1 || true)"
printf '%s\n' "$d" > "$WORK/demote.json"
[ "$(voters)" = "1 0 1" ] && pass "one voter left :: $(cut -c1-160 "$WORK/demote.json")" || fail "voters $(voters) :: $d"
expect_ok "box-b's etcd is stopped, its data, etcd.env and peer key gone" in_nb "! ps -eo stat=,comm= | awk '\$2==\"etcd\" && \$1 !~ /^Z/' | grep -q . && ! [ -e /root/.hobby/fleet/etcd/etcd.env ] && ! [ -e /root/.hobby/fleet/etcd/data ] && ! [ -e $NC/etcd-peer.key ]"
expect_ok "the authority's list, DER, names box-b's peer serial $SERIAL" in_a "openssl crl -inform DER -in /root/.hobby/fleet/etcd/peer.crl -noout -text > /tmp/crl.txt; tr 'A-Z' 'a-z' < /tmp/crl.txt | sed -n 's/^[[:space:]]*serial number:[[:space:]]*0*//p' | grep -qx '$SERIAL' || { grep -i 'serial number' /tmp/crl.txt | tail -n 4; exit 1; }"
out="$(in_nb "$OLDCURL" 2>&1 || true)"
# etcd checks the list after the handshake and drops the connection (curl
# sees an empty reply), logging the serial it refused.
revoked="$(in_a "grep -o 'certificate serial [0-9a-f]* revoked' /work/logs-authority/etcd.log | grep -c '$SERIAL'" || true)"
if [ "$out" != 200 ] && [ "${revoked:-0}" -gt 0 ]; then
  pass "box-b's old peer certificate is refused now, and etcd logged serial $SERIAL revoked :: $(printf '%s' "$out" | head -n 1 | cut -c1-100)"
else
  fail "the revoked peer certificate :: curl $out, etcd log lines naming it: ${revoked:-0}"
fi
log "authority daemon log:"; in_a "grep fleet: /work/logs-authority/hobby.log | tail -n 8" | sed "s/^/    /"
in_a "$DRIVE stop hobby" || true
for c in in_a in_na in_nb; do $c 'pkill -f drive-init.mjs; kill $(cat /run/hobby-test/*.pid) 2>/dev/null || true' || true; done
summary
