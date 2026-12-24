#!/usr/bin/env bash
#
# F4, the project index, on the three containers of three-boxes.sh: an
# authority and two data nodes, each data node running the real `hobby
# daemon` from this tree against the real three-voter etcd, over the real
# mesh, driven by the real `hobby` command.
#
#   1. each node's join: the stamp, the live key on its lease, and a project
#      made before the join registered by it
#   2. both nodes make the same name at once, RACES times: exactly one wins
#   3. a branch of the same rules: a taken name refused, `hobby projects`,
#      `connect` and `new --on` across nodes
#   4. a daemon killed (SIGKILL) while it restores a snapshot to a new name:
#      the reservation runs out on etcd's clock and the name is free again
#   5. a lease lost: the daemon stopped (SIGSTOP) past the lease while it
#      restores, another node takes the name, and the first gives up on it
#   6. the live key: gone after the daemon is killed, back when it starts
#   7. the index out of reach of one node (its packets to port 2379
#      dropped): its queue still takes and hands out messages, a new project
#      and a delete are refused, and both work once it is back
#   8. a name key deleted: put back, and listed
#   9. box-b writing over box-a's records (refused by etcd), then, its daemon
#      held still, claiming a name of box-a's under its own prefix: a conflict, and `hobby fleet
#      names repair` on the authority settles it on every node
#  10. a data node whose state.db is not its own writes nothing
#
# What is not real here. There is no Docker inside the containers, so no
# project has a Postgres, and a stand-in `docker` answers yes to `network rm`
# (what a delete asks for) and fails everything else: projects are made with `--empty`, and the one that
# must keep serving serves a queue, which the daemon runs itself. The slow
# create in 4 and 5 is a snapshot restore with many small files added to the
# snapshot by hand, so that there is time to kill it. systemd is the stand-in
# 80-voters-in-docker.sh describes. Everything else is the shipped code.
#
# Needs what 80-voters-in-docker.sh needs. Takes about eight minutes, most of
# it waiting for real leases to run out.
#
#   ./scripts/fleet-f0/90-index-in-docker.sh

F0_SUITE=index
. "$(dirname "$0")/lib.sh"
RACES="${RACES:-10}"
FILES="${FILES:-60000}"
. "$(dirname "$0")/three-boxes.sh"

export_env='export HOBBY_HOME=/root/.hobby;'
ha()  { in_a "$export_env hobby $1"; }
hna() { in_na "$export_env hobby $1"; }
hnb() { in_nb "$export_env hobby $1"; }

start_daemon() { # start_daemon <in_x> <label>
  $1 "$export_env export HOBBY_PROXY_MODE=in-process HOBBY_CADDY_ENABLED=false; cd / && setsid nohup hobby daemon >> /work/logs-$2/daemon.log 2>&1 &"
  $1 "for i in \$(seq 1 60); do $export_env hobby ls >/dev/null 2>&1 && exit 0; sleep 0.5; done; tail -n 20 /work/logs-$2/daemon.log; exit 1"
}
daemon_pid() { $1 "pgrep -f 'hobby.js daemon' | head -n 1"; }
# until_ok <seconds> cmd...
until_ok() {
  local end=$((SECONDS + $1)); shift
  while [ $SECONDS -lt $end ]; do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  "$@"
}
field() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

# There is no Docker here. The one thing a project with no Postgres asks it
# for is the removal of its network when it is deleted, so that answers yes
# and everything else fails, as it would with no docker at all.
for run in in_na in_nb; do
  $run "printf '#!/bin/sh\n[ \"\$1 \$2\" = \"network rm\" ] || { echo \"no docker in this test\" >&2; exit 1; }\n' > /usr/local/bin/docker && chmod 755 /usr/local/bin/docker"
done

hdr "each data node's own daemon, and hobby fleet join through it"
expect_ok "box-a's daemon" start_daemon in_na box-a
expect_ok "box-b's daemon" start_daemon in_nb box-b
expect_ok "a project on box-a from before the join" hna "new early --empty"
expect_ok "hobby fleet join on box-a registers it" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $NA hobby fleet join --token-file /work/invite-a.token --name box-a | tee '$WORK/join-a.txt' | grep -q 'index: early'"
expect_ok "hobby fleet join on box-b" hnb "fleet join --token-file /work/invite-b.token --name box-b"
ID_A="$(in_na "cat /root/.hobby/fleet/join.json" | field 'd["nodeId"]')"
ID_B="$(in_nb "cat /root/.hobby/fleet/join.json" | field 'd["nodeId"]')"
M_B="$(in_nb "cat /root/.hobby/fleet/join.json" | field 'd["meshIp"]')"
log "box-a $ID_A, box-b $ID_B at $M_B"

CERTS=/root/.hobby/fleet/certs
ROOT="etcdctl --endpoints https://$A_MESH:2379 --cacert /root/.hobby/fleet/authority/ca/fleet-ca.crt --cert $CERTS/root.crt --key $CERTS/root.key --dial-timeout 5s --command-timeout 10s"
NODE="etcdctl --endpoints https://$A_MESH:2379 --cacert /root/.hobby/fleet/fleet-ca.crt --cert $CERTS/node-client.crt --key $CERTS/node-client.key --dial-timeout 5s --command-timeout 10s"
keys() { in_a "$ROOT get --prefix --keys-only '$1' | grep . || true"; }
value() { in_a "$ROOT get --print-value-only '$1'"; }
has() { [ -n "$(keys "$1")" ]; }
hasnt() { [ -z "$(keys "$1")" ]; }
owner() { value "/hobby/v1/names/$1" | field 'd["node"]' 2>/dev/null || echo none; }

three_voters() { [ "$(in_a "$ROOT member list -w json" | field 'sum(1 for m in d["members"] if not m.get("isLearner"))')" = 3 ]; }
ha "fleet voters promote >/dev/null" || true
expect_ok "the authority made both voters, so the index is three etcd members" until_ok 150 three_voters
expect_ok "a live key for each of the three" bash -c "[ \$(docker exec $A $ROOT get --prefix --keys-only /hobby/v1/nodes/ | grep -c '/live\$') = 3 ]"
# Read and asked in one go, and again if it misses: the node replaces a lease
# it could not renew (index-loop.ts keepLive), and a lease read a moment
# before that is gone by the time it is asked about.
lease15() { in_a "$ROOT lease timetolive \$($ROOT get -w json /hobby/v1/nodes/$ID_A/live | python3 -c 'import json,sys; print(\"%x\" % json.load(sys.stdin)[\"kvs\"][0][\"lease\"])') | grep -q 'granted with TTL(15s)'"; }
expect_ok "box-a's is on a lease of 15 seconds" until_ok 20 lease15

hdr "the same name on both nodes at once, $RACES times"
wins=0; bad=0
for i in $(seq 1 "$RACES"); do
  hna "new race-$i --empty" > "$WORK/race-a" 2>&1 & pa=$!
  hnb "new race-$i --empty" > "$WORK/race-b" 2>&1 & pb=$!
  ra=0; wait $pa || ra=$?; rb=0; wait $pb || rb=$?
  o="$(owner "race-$i")"
  if [ $ra = 0 ] && [ $rb = 4 ] && [ "$o" = "$ID_A" ] && grep -q 'it is on box-a' "$WORK/race-b"; then wins=$((wins + 1)); log "race $i: box-a"
  elif [ $rb = 0 ] && [ $ra = 4 ] && [ "$o" = "$ID_B" ] && grep -q 'it is on box-b' "$WORK/race-a"; then wins=$((wins + 1)); log "race $i: box-b"
  else bad=$((bad + 1)); log "race $i: box-a $ra, box-b $rb, owner $o :: $(cat "$WORK/race-a" "$WORK/race-b" | tr '\n' ' ')"; fi
done
[ $bad = 0 ] && pass "exactly one winner in each of $wins races, and the loser told where it is" || fail "$bad of $RACES races went wrong"

hdr "before Phase E: across nodes"
hna "new shop --empty" >/dev/null
expect_ok "hobby projects on box-b names box-a's" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $NB hobby projects | grep -Eq '^shop +box-a\$'"
expect_ok "and on the authority" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $A hobby projects | grep -Eq '^shop +box-a\$'"
expect_ok "hobby connect shop on box-b gives the owner and address, and no password" in_nb "$export_env hobby connect shop > /tmp/c 2>&1; [ \$? = 1 ] && grep -q '^shop is on box-a, at 100\.' /tmp/c && ! grep -q 'postgres://' /tmp/c"
expect_ok "a change on box-b is refused in the spec's words" in_nb "$export_env hobby pin shop 2>&1 | grep -q 'shop is on box-a. Run this on box-a, or sign in as a person to act on other nodes.'"
expect_ok "hobby new --on another node is refused the same way" in_nb "$export_env hobby new other --empty --on box-a 2>&1 | grep -q 'other is on box-a. Run this on box-a'"
expect_ok "hobby new --on this node works" hnb "new other --empty --on box-b"

hdr "a daemon killed in the middle of a create"
hna "queue create jobs --project shop" >/dev/null
hna "snapshot shop" >/dev/null
SNAP="$(hna "snapshot ls shop --json" | field '(d.get("snapshots") or d)[0].get("snapshotId") or (d.get("snapshots") or d)[0]["id"]')"
in_na "d=\$(find /root/.hobby -type d -name '$SNAP' | head -n 1)/data/ballast && mkdir -p \$d && cd \$d && python3 -c '
for i in range($FILES): open(str(i), \"w\").write(\"x\")'"
creating() { value "/hobby/v1/names/$1" | grep -q "$ID_A" && in_a "$ROOT get --prefix --print-value-only /hobby/v1/nodes/$ID_A/projects/" | grep "\"$1\"" | grep -q creating; }
in_na "$export_env hobby snapshot restore shop $SNAP --as killed > /work/killed.txt 2>&1 &"
if until_ok 20 creating killed; then
  in_na "kill -9 $(daemon_pid in_na)"; T0=$SECONDS
  pass "box-a's daemon killed with the name reserved and the project half made"
else fail "never saw the reservation :: $(cat "$WORK/killed.txt")"; T0=$SECONDS; fi
expect_refused "box-b cannot have the name while the reservation lasts" hnb "new killed --empty"
expect_ok "it runs out by itself" until_ok 130 hasnt /hobby/v1/names/killed
log "$((SECONDS - T0)) s after the kill"
expect_ok "and box-b can have it" hnb "new killed --empty"
expect_ok "box-a's live key is gone too" hasnt "/hobby/v1/nodes/$ID_A/live"
expect_ok "the authority's status says box-a is not answering" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $A hobby fleet status | grep -q 'Not heard from lately: .*box-a'"
expect_ok "box-a's daemon again" start_daemon in_na box-a
expect_ok "its live key is back" until_ok 20 has "/hobby/v1/nodes/$ID_A/live"
expect_ok "and it holds no project called killed" in_na "$export_env ! hobby ls --json | grep -q '\"killed\"'"

hdr "a lease lost in the middle of a create"
in_na "$export_env hobby snapshot restore shop $SNAP --as lost > /work/lost.txt 2>&1; echo \"exit \$?\" >> /work/lost.txt" &
restore=$!
if until_ok 20 creating lost; then
  P="$(daemon_pid in_na)"; in_na "kill -STOP $P"; T0=$SECONDS
  expect_ok "box-a's daemon stopped until etcd dropped its reservation" until_ok 130 hasnt /hobby/v1/names/lost
  log "$((SECONDS - T0)) s"
  expect_ok "box-b takes the name" hnb "new lost --empty"
  in_na "kill -CONT $P"
  wait $restore || true
  expect_ok "box-a says it could not keep it" bash -c "grep -q 'I could not keep the name lost' '$WORK/lost.txt' && grep -q 'exit 1' '$WORK/lost.txt' || { cat '$WORK/lost.txt'; exit 1; }"
  expect_ok "and took its copy down, files and all" in_na "$export_env ! hobby ls --json | grep -q '\"lost\"' && ! [ -e /root/.hobby/projects/lost ]"
  expect_ok "the name is still box-b's" bash -c "[ '$(owner lost)' = '$ID_B' ]"
  expect_ok "box-a granted itself a new live lease" until_ok 40 has "/hobby/v1/nodes/$ID_A/live"
else fail "never saw the reservation :: $(cat "$WORK/lost.txt")"; fi

hdr "the index out of box-a's reach"
in_na "iptables -I OUTPUT -p tcp --dport 2379 -j DROP"
expect_ok "its project still serves: a message goes in" hna "queue send shop/jobs '{\"n\":1}'"
expect_ok "and is read back" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $NA hobby queue peek shop/jobs --json | grep -q '\"n\"'"
expect_ok "a change to it works" hna "pin shop"
expect_ok "hobby ls works" hna "ls"
expect_ok "a new project is refused, saying why" in_na "$export_env hobby new nope --empty 2>&1 | grep -q 'I will not make nope while the fleet.s index is out of reach'"
expect_ok "a delete is refused, saying why" in_na "$export_env hobby rm shop --yes 2>&1 | grep -q 'I will not delete shop while'"
expect_ok "and shop is still there" in_na "$export_env hobby ls --json | grep -q '\"shop\"'"
in_na "iptables -D OUTPUT -p tcp --dport 2379 -j DROP"
expect_ok "with it back, both work" until_ok 60 hna "new nope --empty"
expect_ok "the delete frees the name" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $NA hobby rm nope --yes"
expect_ok "no key is left of it" hasnt /hobby/v1/names/nope

hdr "a name key deleted"
in_a "$ROOT del /hobby/v1/names/shop >/dev/null"
expect_ok "box-a puts it back within its minute" until_ok 75 has /hobby/v1/names/shop
expect_ok "and lists it with the time" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $NA hobby fleet status | grep -Eq '^  shop  20'"

hdr "what a node may write, and a name it squats on"
SHOP="$(value /hobby/v1/names/shop | field 'd["projectId"]')"
expect_refused "box-b's own certificate cannot change box-a's record" in_nb "$NODE put /hobby/v1/nodes/$ID_A/projects/$SHOP '{}'"
expect_refused "nor delete it" in_nb "$NODE del /hobby/v1/nodes/$ID_A/projects/$SHOP"
expect_refused "nor write a settlement" in_nb "$NODE put /hobby/v1/settled x"
# box-b's own daemon would take the record back at its next pass, since it has
# no such project. A compromised one would not, so it is held still.
in_nb "kill -STOP $(daemon_pid in_nb)"
in_nb "$NODE put /hobby/v1/nodes/$ID_B/projects/squat '{\"name\":\"shop\",\"term\":1,\"state\":\"ready\",\"createdAt\":\"\"}' >/dev/null && $NODE put /hobby/v1/names/shop '{\"projectId\":\"squat\",\"node\":\"$ID_B\"}' >/dev/null"
hna "fleet reconcile" > "$WORK/reconcile-a.txt" 2>&1 || true
expect_ok "box-a reports the conflict" grep -q 'shop is in conflict' "$WORK/reconcile-a.txt"
expect_ok "a change to it waits, in the spec's words" in_na "$export_env hobby unpin shop 2>&1 | grep -q 'ownership of shop is in conflict, see \"hobby fleet status\"'"
expect_ok "a delete too" in_na "$export_env hobby rm shop --yes 2>&1 | grep -q 'ownership of shop is in conflict'"
expect_ok "it still serves" hna "queue send shop/jobs '{\"n\":2}'"
expect_ok "names repair without the word changes nothing" in_a "$export_env echo no | hobby fleet names repair > /tmp/r 2>&1; [ \$? = 1 ] && grep -q 'shop: from box-b to box-a' /tmp/r"
expect_ok "the name still points at box-b" bash -c "[ '$(owner shop)' = '$ID_B' ]"
expect_ok "names repair, confirmed" in_a "$export_env echo repair | hobby fleet names repair"
expect_ok "the name points at box-a" bash -c "[ '$(owner shop)' = '$ID_A' ]"
hna "fleet reconcile" >/dev/null 2>&1 || true
expect_ok "and box-a may change it again" hna "unpin shop"
expect_ok "no conflict is left on the authority" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $A hobby fleet status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d[\"index\"][\"conflicts\"]==[], d[\"index\"]'"

hdr "a data folder that is not this node's"
P="$(daemon_pid in_nb)"
in_nb "kill -CONT $P; kill -TERM $P"
expect_ok "box-b's daemon stops when asked" until_ok 30 in_nb "! kill -0 $P 2>/dev/null"
in_nb "mkdir /root/aside && mv /root/.hobby/state.db* /root/aside/"
BEFORE="$(keys "/hobby/v1/nodes/$ID_B/projects/" | sort)"
expect_ok "box-b's daemon starts on an empty store" start_daemon in_nb box-b
expect_ok "status says the folder is not this node's" in_nb "$export_env hobby fleet status 2>&1 | grep -q 'does not belong to the fleet node'"
expect_ok "so does /v1/health" in_nb "curl -s --unix-socket /root/.hobby/hobby.sock http://x/v1/health | grep -q stamp-mismatch"
expect_refused "it will not reconcile" hnb "fleet reconcile --apply"
expect_ok "box-b's records are all still there" bash -c "[ -n \"\$1\" ] && [ \"\$1\" = \"\$2\" ]" _ "$BEFORE" "$(keys "/hobby/v1/nodes/$ID_B/projects/" | sort)"

for c in in_a in_na in_nb; do $c 'pkill -f hobby.js; kill $(cat /run/hobby-test/*.pid) 2>/dev/null || true' || true; done
summary
