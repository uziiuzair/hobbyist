#!/usr/bin/env bash
#
# F6, leaving and removing, on the three containers of three-boxes.sh: an
# authority and two data nodes, each data node running the real `hobby
# daemon` from this tree against the real Headscale, Tailscale and etcd,
# driven by the real `hobby` command.
#
#   1. both nodes join with a project each and are made voters
#   2. `hobby fleet remove box-b` with box-b online and voting: off the mesh
#      first, out of etcd, out of the document, its etcd user deleted, its
#      certificate refused, and box-a stops voting too (three voters with no
#      one to take the place become one)
#   3. box-b, removed: what tailscaled says, `hobby fleet status` says
#      "removed from the fleet", its project still serves, a new one is
#      refused, and a minute later nothing of it is back in Headscale or
#      etcd
#   4. box-b's project is ownerGone on box-a and on the authority, and its
#      name is still taken
#   5. `hobby fleet leave` on box-b says to use --force; `--force` prints
#      the remove command, and the box is a single box with its project
#   6. `hobby fleet forget-projects box-b`: nothing without the word, then
#      the records and the name gone
#   7. box-b joins again with a new invite, as a new node, and registers
#   8. both are voters again, and `hobby fleet leave` on box-a, a voter:
#      its names released, the authority takes it out, box-b stops voting,
#      box-a is off Headscale, its etcd stopped and wiped, and its project
#      still serves on a box that is in no fleet
#
# What is not real here, besides what 90-index-in-docker.sh says of itself
# (no Docker inside the containers, the systemd stand-in). There are three
# boxes, so a voter leaving WITH a replacement ready (four voters before
# three) is not run here: it is in packages/cli/test/fleet-leave.test.ts
# on fakes only. No box is the identity node, so --drop-identity is not run
# either.
#
# Needs what 80-voters-in-docker.sh needs. Takes about six minutes.
#
#   ./scripts/fleet-f0/95-leave-in-docker.sh

F0_SUITE=leave
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/three-boxes.sh"

export_env='export HOBBY_HOME=/root/.hobby;'
ha()  { in_a "$export_env hobby $1"; }
hna() { in_na "$export_env hobby $1"; }
hnb() { in_nb "$export_env hobby $1"; }

start_daemon() { # start_daemon <in_x> <label>
  $1 "$export_env export HOBBY_PROXY_MODE=in-process HOBBY_CADDY_ENABLED=false; cd / && setsid nohup hobby daemon >> /work/logs-$2/daemon.log 2>&1 &"
  $1 "for i in \$(seq 1 60); do $export_env hobby ls >/dev/null 2>&1 && exit 0; sleep 0.5; done; tail -n 20 /work/logs-$2/daemon.log; exit 1"
}
until_ok() {
  local end=$((SECONDS + $1)); shift
  while [ $SECONDS -lt $end ]; do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  "$@"
}
field() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

for run in in_na in_nb; do
  $run "printf '#!/bin/sh\n[ \"\$1 \$2\" = \"network rm\" ] || { echo \"no docker in this test\" >&2; exit 1; }\n' > /usr/local/bin/docker && chmod 755 /usr/local/bin/docker"
done

hdr "both nodes join, each with a project that serves a queue, and are made voters"
expect_ok "box-a's daemon" start_daemon in_na box-a
expect_ok "box-b's daemon" start_daemon in_nb box-b
expect_ok "hobby fleet join on box-a" hna "fleet join --token-file /work/invite-a.token --name box-a"
expect_ok "hobby fleet join on box-b" hnb "fleet join --token-file /work/invite-b.token --name box-b"
expect_ok "shop on box-a" hna "new shop --empty"
expect_ok "blog on box-b" hnb "new blog --empty"
hna "queue create jobs --project shop" >/dev/null
hnb "queue create jobs --project blog" >/dev/null
ID_A="$(in_na "cat /root/.hobby/fleet/join.json" | field 'd["nodeId"]')"
ID_B="$(in_nb "cat /root/.hobby/fleet/join.json" | field 'd["nodeId"]')"
M_A="$(in_na "cat /root/.hobby/fleet/join.json" | field 'd["meshIp"]')"
M_B="$(in_nb "cat /root/.hobby/fleet/join.json" | field 'd["meshIp"]')"
log "box-a $ID_A at $M_A, box-b $ID_B at $M_B"

CERTS=/root/.hobby/fleet/certs
ROOT="etcdctl --endpoints https://$A_MESH:2379 --cacert /root/.hobby/fleet/authority/ca/fleet-ca.crt --cert $CERTS/root.crt --key $CERTS/root.key --dial-timeout 5s --command-timeout 10s"
keys() { in_a "$ROOT get --prefix --keys-only '$1' | grep . || true"; }
has() { [ -n "$(keys "$1")" ]; }
hasnt() { [ -z "$(keys "$1")" ]; }
voters() { in_a "$ROOT member list -w json" | field 'sum(1 for m in d["members"] if not m.get("isLearner"))'; }
voters_are() { [ "$(voters)" = "$1" ]; }
hs_has() { in_a "headscale nodes list -o json" | grep -q "\"$1\""; }
hs_hasnt() { ! hs_has "$1"; }
members() { in_a "$export_env hobby fleet status --json" | field '",".join(sorted(m["label"]+":"+m["role"] for m in d["members"]))'; }
etcd_runs() { $1 "ps -eo stat=,comm= | awk '\$2==\"etcd\" && \$1 !~ /^Z/' | grep -q ."; }
etcd_gone() { ! etcd_runs "$1"; }

ha "fleet voters promote >/dev/null" || true
expect_ok "three voters" until_ok 150 voters_are 3
# Kept aside: what box-b could present after it is removed.
in_nb "mkdir -p /work/old-b && cp $CERTS/node-client.crt $CERTS/node-client.key /root/.hobby/fleet/fleet-ca.crt /work/old-b/ && cp $CERTS/etcd-peer.crt /work/old-b/peer.crt"
OLD_B="etcdctl --endpoints https://$A_MESH:2379 --cacert /work/old-b/fleet-ca.crt --cert /work/old-b/node-client.crt --key /work/old-b/node-client.key --dial-timeout 5s --command-timeout 10s"
LISTEN_B="curl -sk --max-time 8 -o /dev/null -w %{http_code} --cert /work/old-b/node-client.crt --key /work/old-b/node-client.key https://$A_MESH:7438/v1/fleet/health"
expect_ok "before: box-b's certificate reads the index, from box-a's side of the mesh" in_na "$OLD_B get --prefix --keys-only /hobby/v1/names/ | grep -q names/blog"
expect_ok "before: and the authority's fleet listener answers it" in_na "[ \$($LISTEN_B) = 200 ]"
PEER_SERIAL="$(in_nb "openssl x509 -in /work/old-b/peer.crt -noout -serial | cut -d= -f2" | tr 'A-F' 'a-f' | sed 's/^0*//')"

hdr "hobby fleet remove box-b, online and voting"
expect_ok "without the node's name typed back, nothing is removed" in_a "$export_env echo no | hobby fleet remove box-b > /tmp/r 2>&1; [ \$? = 1 ] && grep -q 'I removed nothing' /tmp/r"
expect_ok "box-b is still a voter" bash -c "[ '$(members)' = 'authority:authority,box-a:voter,box-b:voter' ]"
T0=$SECONDS
in_a "$export_env hobby fleet remove box-b --yes --json" > "$WORK/remove.json" 2> "$WORK/remove.err" && pass "hobby fleet remove box-b ($((SECONDS - T0)) s)" || fail "hobby fleet remove box-b :: $(tail -n 3 "$WORK/remove.err" | tr '\n' ' ')"
expect_ok "every step done in the spec's order, box-a demoted with it, blog left as ownerGone" python3 - "$WORK/remove.json" "$ID_A" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
assert r["done"] == ["mesh", "member", "index", "document", "crl", "rebalance"], r["done"]
assert r["finished"] and r["wasVoter"] and r["replacedBy"] is None, r
assert r["alsoDemoted"] == [sys.argv[2]], r
assert r["ownerGone"] == ["blog"], r
print(r["notes"])
PY
expect_ok "Headscale no longer has box-b" hs_hasnt "$M_B"
expect_ok "one etcd voter is left" voters_are 1
expect_ok "the document: box-b out, box-a a non-voter" bash -c "[ '$(members)' = 'authority:authority,box-a:nonvoter' ]"
expect_ok "etcd has no user or role for box-b" in_a "! $ROOT user list | grep -qx '$ID_B' && ! $ROOT role list | grep -qx '$ID_B' && $ROOT user list | grep -qx '$ID_A'"
expect_refused "box-b's certificate, presented from inside the mesh, reads nothing from etcd" in_na "$OLD_B get --prefix --keys-only /hobby/v1/names/"
expect_ok "the authority's fleet listener refuses it" in_na "c=\$($LISTEN_B); echo \$c; [ \$c = 403 ]"
expect_ok "the authority's peer list names box-b's peer serial" in_a "openssl crl -inform DER -in /root/.hobby/fleet/etcd/peer.crl -noout -text | tr 'A-Z' 'a-z' | sed -n 's/^[[:space:]]*serial number:[[:space:]]*0*//p' | grep -qx '$PEER_SERIAL'"
expect_ok "box-a's etcd was stopped by the authority" until_ok 20 etcd_gone in_na
expect_ok "box-b's records and name are still in the index, its live key is not" bash -c "[ -n \"\$1\" ] && [ -n \"\$2\" ] && [ -z \"\$3\" ]" _ "$(keys "/hobby/v1/nodes/$ID_B/projects/")" "$(keys /hobby/v1/names/blog)" "$(keys "/hobby/v1/nodes/$ID_B/live")"
expect_ok "the removal is recorded finished, and status lists none waiting" in_a "$export_env hobby fleet status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d[\"removals\"]==[], d[\"removals\"]'"
expect_ok "removing it again changes nothing" in_a "$export_env hobby fleet remove box-b --yes | grep -q 'was removed from the fleet already'"

hdr "box-b, removed and still running"
note "tailscaled on box-b after Headscale deleted it: $(in_nb "tailscale status --json 2>/dev/null | grep -o '\"BackendState\": *\"[A-Za-z]*\"'" || echo 'no answer')"
expect_refused "box-b reaches nothing on the mesh" in_nb "tailscale ping -c 1 --timeout 5s $A_MESH"
removed_said() { in_nb "$export_env hobby fleet status 2>&1 | grep -q 'This box was removed from the fleet acme'"; }
expect_ok "hobby fleet status on box-b says it was removed, within a minute" until_ok 75 removed_said
in_nb "$export_env hobby fleet status 2>&1 | grep -A1 'was removed' | cut -c1-200" | sed 's/^/    /'
expect_ok "and in JSON" in_nb "$export_env hobby fleet status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d[\"removed\"], d'"
expect_ok "its project still serves: a message goes in" hnb "queue send blog/jobs '{\"n\":1}'"
expect_ok "and is read back" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $NB hobby queue peek blog/jobs --json | grep -q '\"n\"'"
expect_ok "hobby ls on box-b lists blog" in_nb "$export_env hobby ls --json | grep -q '\"blog\"'"
expect_refused "a new project on box-b is refused" hnb "new more --empty"
in_nb "$export_env hobby new more --empty 2>&1 | tail -n 2 | cut -c1-220" | sed 's/^/    /' || true
BEFORE="$(keys /hobby/v1/ | sort)"
log "waiting 70 s: a minute's sweep on the authority and a pass on box-b"
sleep 70
expect_ok "nothing of box-b came back to Headscale" hs_hasnt "$M_B"
expect_ok "and the index did not change" bash -c "[ \"\$1\" = \"\$2\" ]" _ "$BEFORE" "$(keys /hobby/v1/ | sort)"
expect_ok "still one voter" voters_are 1

hdr "ownerGone, on box-a and on the authority"
expect_ok "hobby projects on box-a marks blog ownerGone" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $NA hobby projects | tee /dev/stderr | grep -Eq '^blog +box-b +\(ownerGone'"
expect_ok "hobby fleet status on the authority too, with what to run" bash -c "docker exec -e HOBBY_HOME=/root/.hobby $A hobby fleet status > '$WORK/status-a.txt' 2>&1; grep -Eq 'blog +box-b +ownerGone' '$WORK/status-a.txt' && grep -q 'hobby fleet forget-projects box-b' '$WORK/status-a.txt'"
expect_ok "no conflict is reported for it" in_a "$export_env hobby fleet status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d[\"index\"][\"conflicts\"]==[] and [p[\"name\"] for p in d[\"index\"][\"ownerGone\"]]==[\"blog\"], d[\"index\"]'"
expect_ok "the name blog is still taken, and box-a is told how to free it" in_na "$export_env hobby new blog --empty > /tmp/n 2>&1; [ \$? != 0 ] && grep -q 'still held for box-b' /tmp/n && grep -q 'forget-projects box-b' /tmp/n"

hdr "box-b: hobby fleet leave, then --force"
expect_ok "a plain leave cannot finish and says to use --force" in_nb "$export_env hobby fleet leave > /tmp/l 2>&1; [ \$? != 0 ] && grep -q 'leave --force' /tmp/l || { cat /tmp/l; exit 1; }"
expect_ok "hobby fleet leave --force prints the remove command" in_nb "$export_env hobby fleet leave --force > /tmp/l 2>&1 && grep -q 'hobby fleet remove box-b' /tmp/l && grep -q 'single box again' /tmp/l || { cat /tmp/l; exit 1; }"
in_nb "grep 'tailscale logout said' /tmp/l | cut -c1-240" | sed 's/^/    /' || true
note "tailscaled on box-b after leave --force: $(in_nb "tailscale status --json 2>/dev/null | grep -o '\"BackendState\": *\"[A-Za-z]*\"'" || echo 'no answer')"
expect_ok "no fleet folder is left on box-b" in_nb "! [ -e /root/.hobby/fleet ]"
# Headscale deleted this node, so tailscaled cannot log out of it: it is left
# Stopped with the old login, and the leave writes down which one that was.
expect_ok "tailscaled on box-b is off the mesh, and the leave noted the login it could not give back" in_nb "tailscale status --json | grep -Eq '\"BackendState\": \"(NeedsLogin|Stopped)\"' && { tailscale status --json | grep -q '\"BackendState\": \"NeedsLogin\"' || [ -s /root/.hobby/fleet-tailnet-left.json ]; }"
expect_ok "hobby fleet status says it is in no fleet" in_nb "$export_env hobby fleet status --json | python3 -c 'import json,sys; assert json.load(sys.stdin)[\"member\"] is False'"
expect_ok "blog still serves" hnb "queue send blog/jobs '{\"n\":2}'"
expect_ok "and a new project is made, with no fleet asked" hnb "new solo --empty"
expect_ok "the command it printed, run on the authority, says it is done" in_a "$export_env hobby fleet remove box-b --yes | grep -q 'already'"

hdr "hobby fleet forget-projects box-b"
expect_ok "without the word it lists them and deletes nothing" in_a "$export_env echo no | hobby fleet forget-projects box-b > /tmp/f 2>&1; [ \$? = 1 ] && grep -q 'project records: blog' /tmp/f && grep -q 'I deleted nothing' /tmp/f"
expect_ok "blog is still there" has /hobby/v1/names/blog
expect_ok "confirmed" in_a "$export_env echo forget | hobby fleet forget-projects box-b"
expect_ok "no name" hasnt /hobby/v1/names/blog
expect_ok "no key under box-b's old prefix" hasnt "/hobby/v1/nodes/$ID_B/"
expect_ok "nothing is ownerGone any more, on box-a" bash -c "! docker exec -e HOBBY_HOME=/root/.hobby $NA hobby projects | grep -q ownerGone"
expect_ok "shop is untouched" has /hobby/v1/names/shop

hdr "box-b joins again, as a new node"
expect_ok "a new invite" in_a "$export_env hobby fleet invite --out /work/invite-c.token"
expect_ok "hobby fleet join on box-b" hnb "fleet join --token-file /work/invite-c.token --name box-b"
ID_B2="$(in_nb "cat /root/.hobby/fleet/join.json" | field 'd["nodeId"]')"
M_B2="$(in_nb "cat /root/.hobby/fleet/join.json" | field 'd["meshIp"]')"
[ "$ID_B2" != "$ID_B" ] && pass "it is a new node, $ID_B2 at $M_B2" || fail "it kept its old node id"
expect_ok "blog and solo are registered under it" until_ok 75 bash -c "[ \"\$(docker exec $A $ROOT get --prefix --keys-only /hobby/v1/nodes/$ID_B2/projects/ | grep -c .)\" = 2 ]"
expect_ok "its live key is there" until_ok 30 has "/hobby/v1/nodes/$ID_B2/live"
expect_ok "status on box-b says nothing of removal" in_nb "$export_env hobby fleet status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d[\"member\"] and d[\"removed\"] is None and d[\"leaving\"] is None, d'"
expect_refused "the certificate of its first life is still refused by etcd" in_na "$OLD_B get --prefix --keys-only /hobby/v1/names/"

hdr "hobby fleet leave on box-a, a voter"
in_a "$export_env hobby fleet voters allow box-a >/dev/null 2>&1" || true
ha "fleet voters promote >/dev/null" || true
expect_ok "three voters again" until_ok 200 voters_are 3
expect_ok "box-a's etcd runs" etcd_runs in_na
expect_ok "the authority cannot leave" in_a "$export_env hobby fleet leave > /tmp/l 2>&1; [ \$? != 0 ] && grep -q 'authority cannot leave' /tmp/l"
T0=$SECONDS
in_na "$export_env hobby fleet leave --json" > "$WORK/leave.json" 2> "$WORK/leave.err" && pass "hobby fleet leave on box-a ($((SECONDS - T0)) s)" || fail "hobby fleet leave :: $(tail -n 3 "$WORK/leave.err" | tr '\n' ' ')"
expect_ok "it released shop, the authority took it out, and box-b stopped voting with it" python3 - "$WORK/leave.json" "$ID_B2" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
assert r["left"] and not r["forced"] and r["authorityKnows"] and r["removeCommand"] is None, r
assert r["released"] == ["shop"], r
assert r["replacedBy"] is None and r["alsoDemoted"] == [sys.argv[2]], r
assert r["projects"] == 1, r
# The box logged out by itself, cleanly, before the authority deleted it
# from Headscale (the F6 review, S4): no note of a logout that failed.
assert not any("tailscale logout said" in x for x in r["notes"]), r["notes"]
print(r["notes"])
PY
expect_ok "Headscale still lists box-a just after the answer: the authority waits out its grace" hs_has "$M_A"
expect_ok "one voter" voters_are 1
expect_ok "the document: box-a out, box-b a non-voter" bash -c "[ '$(members)' = 'authority:authority,box-b:nonvoter' ]"
expect_ok "nothing of box-a is in the index" bash -c "[ -z \"\$1\" ] && [ -z \"\$2\" ]" _ "$(keys "/hobby/v1/nodes/$ID_A/")" "$(keys /hobby/v1/names/shop)"
expect_ok "etcd has no user for box-a" in_a "! $ROOT user list | grep -qx '$ID_A'"
expect_ok "Headscale drops box-a once the grace after the answer is over (30 s)" until_ok 75 hs_hasnt "$M_A"
expect_ok "the leave is recorded finished" until_ok 20 in_a "$export_env hobby fleet status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d[\"removals\"]==[], d[\"removals\"]'"
expect_ok "box-a: no fleet folder, etcd stopped" in_na "! [ -e /root/.hobby/fleet ] && ! ps -eo stat=,comm= | awk '\$2==\"etcd\" && \$1 !~ /^Z/' | grep -q ."
note "tailscaled on box-a after its leave: $(in_na "tailscale status --json 2>/dev/null | grep -o '\"BackendState\": *\"[A-Za-z]*\"'" || echo 'no answer') :: $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["notes"])' "$WORK/leave.json")"
expect_ok "box-a: tailscaled is off the mesh" in_na "! tailscale status --json | grep -q '\"BackendState\": \"Running\"'"
expect_ok "box-a: shop is still here and serves" in_na "$export_env hobby ls --json | grep -q '\"shop\"' && hobby queue send shop/jobs '{\"n\":3}'"
expect_ok "box-a: a new project needs no fleet" hna "new alone --empty"
expect_ok "box-a: leaving again says there is nothing to leave" in_na "$export_env hobby fleet leave 2>&1 | grep -q 'not in a fleet'"
expect_ok "box-b's projects are untouched" bash -c "[ \"\$(docker exec $A $ROOT get --prefix --keys-only /hobby/v1/nodes/$ID_B2/projects/ | grep -c .)\" = 2 ]"

hdr "box-a joins again after leaving"
expect_ok "a new invite" in_a "$export_env hobby fleet invite --out /work/invite-d.token"
expect_ok "hobby fleet join on box-a" hna "fleet join --token-file /work/invite-d.token --name box-a"
ID_A2="$(in_na "cat /root/.hobby/fleet/join.json" | field 'd["nodeId"]')"
[ "$ID_A2" != "$ID_A" ] && pass "it is a new node, $ID_A2" || fail "it kept its old node id"
expect_ok "shop and alone are registered under it" until_ok 75 bash -c "[ \"\$(docker exec $A $ROOT get --prefix --keys-only /hobby/v1/nodes/$ID_A2/projects/ | grep -c .)\" = 2 ]"
expect_ok "the members are the authority, box-a and box-b" bash -c "m=\$(docker exec -e HOBBY_HOME=/root/.hobby $A hobby fleet status --json | python3 -c 'import json,sys; print(\",\".join(sorted(m[\"label\"] for m in json.load(sys.stdin)[\"members\"])))'); echo \$m; [ \$m = authority,box-a,box-b ]"

log "authority daemon log:"; in_a "grep fleet: /work/logs-authority/hobby.log | tail -n 12 | cut -c1-220" | sed "s/^/    /"
for c in in_a in_na in_nb; do $c 'pkill -f hobby.js; kill $(cat /run/hobby-test/*.pid) 2>/dev/null || true' || true; done
summary
