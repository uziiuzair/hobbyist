#!/usr/bin/env bash
#
# Spec F3 "Voter count" and F7 "Losing the majority", checked against real
# etcd members (the integration list in spec "Testing" asks for the same).
#
#   1 -> 3 voters in one step: learner, catch up, promote, then the second.
#   The failure paths of that step: second fails (remove the first, back to
#   1), first dies in the window (stuck at 2 with 1 down).
#   3 voters: one down, two down; serializable reads while the majority is lost.
#   Lease TTLs across a leader change (the create reservation of F4).
#   3 -> 1 by removing members.
#   `hobby fleet recover`: a one-voter etcd from a snapshot (etcdutl snapshot
#   restore), with users and roles intact.
#
#   ./scripts/fleet-f0/40-etcd-voters.sh

F0_SUITE=voters
. "$(dirname "$0")/lib.sh"
export ETCD_BIND_DATA=1
setup

hdr "setup: certificates ($KEY_ALG), the authority as the only voter (etcd $ETCD_VERSION)"
etcd_pki auth node-a node-b
start_etcd auth "auth=https://auth:2380" new
wait_healthy auth
etcd_auth auth
ectl root auth put /hobby/v1/fleet '{"epoch":1}' >/dev/null

member_id() { ectl root auth member list | awk -F', ' -v u="https://$1:2380" '$4==u{print $1}'; }
voters()    { ectl root auth member list | awk -F', ' '$NF=="false"' | wc -l | tr -d ' '; }
can_write() { ectl root "${2:-auth}" put /hobby/v1/probe "$1" >/dev/null 2>&1; }

# add_learner <host> <initial-cluster>
add_learner() {
  local i out
  for i in $(seq 1 60); do
    out="$(ectl root auth member add "$1" --learner --peer-urls="https://$1:2380" 2>&1)" && break
    [ "$i" = 1 ] && log "member add $1, first try: $(printf '%s' "$out" | grep -oE 'etcdserver: [a-z ]*' | head -1)"
    [ "$i" = 60 ] && { fail "member add $1 never succeeded"; return 1; }
    sleep 1
  done
  [ "$i" -gt 1 ] && log "member add $1 succeeded after $i tries"
  rm -rf "$WORK/data/$1"
  start_etcd "$1" "$2" existing
}

# promote <host>: retries until etcd agrees the learner has caught up.
promote() {
  local id t0 i out; id="$(member_id "$1")"; t0=$(date +%s)
  for i in $(seq 1 60); do
    if out="$(ectl root auth member promote "$id" 2>&1)"; then
      echo "promoted $1 after $(( $(date +%s) - t0 )) s, $i tries"; return 0
    fi
    [ "$i" = 1 ] && echo "first try: $(printf '%s' "$out" | grep -oE 'etcdserver: [^"]*' | head -1)"
    sleep 1
  done
  return 1
}

# remove_member <host>: retries, since etcd refuses to remove a voter
# ("unhealthy cluster") until the remaining members have been connected for a
# few seconds.
remove_member() {
  local id t0 i out; id="$(member_id "$1")"; t0=$(date +%s)
  for i in $(seq 1 60); do
    if out="$(ectl root auth member remove "$id" 2>&1)"; then
      echo "removed $1 after $(( $(date +%s) - t0 )) s, $i tries"; return 0
    fi
    [ "$i" = 1 ] && echo "first try: $(printf '%s' "$out" | grep -oE 'etcdserver: [a-z ]*' | head -1)"
    sleep 1
  done
  return 1
}

hdr "1 -> 3, first half: node-a as a learner, then promoted"
add_learner node-a "auth=https://auth:2380,node-a=https://node-a:2380"
expect_ok "node-a promoted once caught up" promote node-a
[ "$(voters)" = 2 ] || { fail "promotion did not happen; the rest of this suite depends on it"; summary; exit 1; }
log "voters now: $(voters)"

hdr "the window with two voters"
can_write w1 && pass "two voters, both up: writes work" || fail "two voters, both up: writes fail"
docker stop -t 1 "$(cname node-a)" >/dev/null
sleep 3
if can_write w2; then fail "two voters, one down: writes still work (spec says stuck)"; else pass "two voters, one down: writes refused, the index is stuck as F3 says"; fi
if ectl root auth member remove "$(member_id node-a)" >/dev/null 2>&1; then
  fail "removing the dead voter worked without a majority"
else
  pass "the dead voter cannot be removed without a majority: only recover (F7) gets out"
fi
docker start "$(cname node-a)" >/dev/null; wait_healthy node-a
can_write w3 && pass "node-a back: writes work again" || fail "node-a back, writes still fail"

hdr "the second fails while the first and the authority are up: remove the first"
expect_ok "member remove node-a with both voters up" remove_member node-a
docker rm -f "$(cname node-a)" >/dev/null
[ "$(voters)" = 1 ] && pass "back to one voter" || fail "voter count is $(voters)"
can_write w4 && pass "one voter: writes work" || fail "one voter: writes fail"

hdr "1 -> 3 in one step"
CL3="auth=https://auth:2380,node-a=https://node-a:2380,node-b=https://node-b:2380"
add_learner node-a "auth=https://auth:2380,node-a=https://node-a:2380"
if ectl root auth member add node-b --learner --peer-urls=https://node-b:2380 >/dev/null 2>&1; then
  note "a second learner could be added while the first was still a learner"
  ectl root auth member remove "$(member_id node-b)" >/dev/null
else
  note "etcd refuses a second learner while one exists (default --max-learners 1): the pairwise promotion must stay strictly sequential, as F3 writes it"
fi
expect_ok "promote node-a" promote node-a
add_learner node-b "$CL3"
expect_ok "promote node-b" promote node-b
[ "$(voters)" = 3 ] && pass "three voters" || fail "voter count is $(voters)"

hdr "three voters: one down, then two down"
docker stop -t 1 "$(cname node-b)" >/dev/null; sleep 3
can_write w5 && pass "one of three down: writes work" || fail "one of three down: writes fail"
docker stop -t 1 "$(cname node-a)" >/dev/null; sleep 3
can_write w6 && fail "two of three down: writes still work" || pass "two of three down: writes refused"
if ectl root auth get /hobby/v1/fleet >/dev/null 2>&1; then
  fail "linearizable read worked without a majority"
else
  pass "linearizable read refused without a majority"
fi
if ectl root auth get /hobby/v1/fleet --consistency=s | grep -q epoch; then
  note "a serializable read (--consistency=s) still answers from the surviving member: the daemon could keep 'hobby projects' working, marked stale, while the majority is lost"
fi
docker start "$(cname node-a)" "$(cname node-b)" >/dev/null
wait_healthy node-a; wait_healthy node-b
can_write w7 && pass "majority back: heals on its own" || fail "majority back: still refused"

hdr "a lease across a leader change"
LEADER=""
for h in auth node-a node-b; do
  js="$(ectl root "$h" endpoint status -w json 2>/dev/null)"
  m="$(printf '%s' "$js" | sed -n 's/.*"member_id":\([0-9]*\).*/\1/p')"
  l="$(printf '%s' "$js" | sed -n 's/.*"leader":\([0-9]*\).*/\1/p')"
  [ -n "$m" ] && [ "$m" = "$l" ] && LEADER="$h"
done
log "leader is $LEADER"
LID="$(ectl root auth lease grant 10 | awk '{print $2}')"
ectl root auth put --lease="$LID" /hobby/v1/nodes/x/projects/lease-test creating >/dev/null
sleep 5
OTHER=auth; [ "$LEADER" = auth ] && OTHER=node-a
docker restart -t 1 "$(cname "$LEADER")" >/dev/null
t0=$(date +%s)
while ectl root "$OTHER" get /hobby/v1/nodes/x/projects/lease-test 2>/dev/null | grep -q creating; do
  [ $(( $(date +%s) - t0 )) -gt 40 ] && break; sleep 1
done
total=$(( $(date +%s) - t0 + 5 ))
note "a 10 s lease, leader restarted 5 s in, expired about ${total} s after it was granted: etcd renews every lease on a leader change, so a reservation's life is TTL plus up to TTL again per election, not a fixed 60 s"
wait_healthy "$LEADER"

hdr "3 -> 1 by removing two members"
expect_ok "remove node-b" remove_member node-b
expect_ok "remove node-a" remove_member node-a
docker rm -f "$(cname node-a)" "$(cname node-b)" >/dev/null
[ "$(voters)" = 1 ] && pass "one voter left" || fail "voter count is $(voters)"
can_write w8 && pass "the remaining voter writes" || fail "the remaining voter cannot write"

hdr "recover: a one-voter etcd from a snapshot (F7)"
ectl root auth put /hobby/v1/names/shop '{"projectId":"p1","node":"node-a"}' >/dev/null
docker run --rm --name "$(cname snap)" --network "$NET" -v "$WORK/pki:/pki:ro" -v "$WORK/snap:/snap" \
  --entrypoint etcdctl "$ETCD_IMAGE" --endpoints https://auth:2379 --cacert /pki/fleet-ca.crt \
  --cert /pki/root.crt --key /pki/root.key snapshot save /snap/s.db >/dev/null 2>&1 \
  && pass "snapshot saved (root)" || fail "snapshot save failed"
docker rm -f "$(cname auth)" >/dev/null
rm -rf "$WORK/data/auth"
docker run --rm --name "$(cname restore)" -v "$WORK/snap:/snap" -v "$WORK/data:/data" --entrypoint etcdutl "$ETCD_IMAGE" \
  snapshot restore /snap/s.db --name auth --data-dir /data/auth \
  --initial-cluster auth=https://auth:2380 --initial-advertise-peer-urls https://auth:2380 >/dev/null 2>&1 \
  && pass "etcdutl snapshot restore" || fail "etcdutl snapshot restore failed"
start_etcd auth "auth=https://auth:2380" new
wait_healthy auth
ectl root auth get /hobby/v1/names/shop | grep -q p1 && pass "restored data present" || fail "restored data missing"
ectl root auth role list | grep -q authority && pass "roles survive the snapshot" || fail "roles lost"
ectl root auth auth status 2>/dev/null | grep -qi 'status: true' && pass "auth still enabled after restore" || fail "auth not enabled after restore"
[ "$(voters)" = 1 ] && pass "restored cluster has one voter" || fail "restored cluster has $(voters) voters"

summary
