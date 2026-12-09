#!/usr/bin/env bash
#
# Spec F3 "Going from one voter to three": how long the fleet sits at two
# voters, from the commit of node-a's promotion to the commit of node-b's.
#
#   MAXL=1 (default etcd): node-b can only be added once node-a is promoted,
#          so the window includes adding node-b, starting it and its catch-up.
#   MAXL=2 (--max-learners 2 on every member, the sequence F3 uses): both
#          learners are added and caught up first, then promoted back to back.
#
# Each etcdctl call is a fresh container, so the times are upper bounds that
# include Docker overhead. Real boxes: F0 item 9.
#
#   ./scripts/fleet-f0/45-etcd-voter-window.sh            # both variants
#   MAXL=2 ./scripts/fleet-f0/45-etcd-voter-window.sh     # one variant

if [ -z "${MAXL:-}" ]; then
  rc=0
  MAXL=1 "$0" || rc=1
  MAXL=2 "$0" || rc=1
  exit $rc
fi

F0_SUITE="window$MAXL"
. "$(dirname "$0")/lib.sh"
export ETCD_BIND_DATA=1
setup

ms()        { python3 -c 'import time;print(int(time.time()*1000))'; }
member_id() { ectl root auth member list | awk -F', ' -v u="https://$1:2380" '$4==u{print $1}'; }
voters()    { ectl root auth member list | awk -F', ' '$NF=="false"' | wc -l | tr -d ' '; }
# retry <cmd...>: every 0.25 s for up to 120 tries; prints the try count.
retry() { local i; for i in $(seq 1 120); do "$@" >/dev/null 2>&1 && { echo "$i"; return 0; }; sleep 0.25; done; return 1; }

ML=()
[ "$MAXL" = 2 ] && ML=(--max-learners 2)
hdr "setup: the authority as the only voter (etcd $ETCD_VERSION, max learners $MAXL)"
etcd_pki auth node-a node-b
start_etcd auth "auth=https://auth:2380" new ${ML[@]+"${ML[@]}"}
wait_healthy auth
etcd_auth auth
for k in $(seq 1 20); do ectl root auth put "/hobby/v1/names/p$k" x >/dev/null; done

CL2="auth=https://auth:2380,node-a=https://node-a:2380"
CL3="auth=https://auth:2380,node-a=https://node-a:2380,node-b=https://node-b:2380"
if [ "$MAXL" = 2 ]; then
  hdr "both learners first, then promoted back to back"
  retry ectl root auth member add node-a --learner --peer-urls=https://node-a:2380 >/dev/null
  if t=$(retry ectl root auth member add node-b --learner --peer-urls=https://node-b:2380); then
    pass "a second learner is accepted with --max-learners 2 (tries=$t)"
  else
    fail "a second learner was refused with --max-learners 2"; summary; exit 1
  fi
  start_etcd node-a "$CL3" existing "${ML[@]}"
  start_etcd node-b "$CL3" existing "${ML[@]}"
  sleep 2
  t=$(retry ectl root auth member promote "$(member_id node-a)"); t1=$(ms); log "promote node-a: tries=$t"
  t=$(retry ectl root auth member promote "$(member_id node-b)"); t2=$(ms); log "promote node-b: tries=$t"
else
  hdr "default: node-b added only after node-a is promoted"
  retry ectl root auth member add node-a --learner --peer-urls=https://node-a:2380 >/dev/null
  start_etcd node-a "$CL2" existing
  t=$(retry ectl root auth member promote "$(member_id node-a)"); t1=$(ms); log "promote node-a: tries=$t"
  t=$(retry ectl root auth member add node-b --learner --peer-urls=https://node-b:2380); log "add node-b: tries=$t"
  start_etcd node-b "$CL3" existing
  t=$(retry ectl root auth member promote "$(member_id node-b)"); t2=$(ms); log "promote node-b: tries=$t"
fi
note "two-voter window (node-a promoted -> node-b promoted): $((t2 - t1)) ms"
[ "$(voters)" = 3 ] && pass "three voters" || fail "voter count is $(voters)"
summary
