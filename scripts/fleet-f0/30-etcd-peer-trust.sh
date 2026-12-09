#!/usr/bin/env bash
#
# F0 item 5 (etcd peer trust). Three voters started with a separate peer CA,
# --peer-client-cert-auth, --peer-cert-allowed-cn hobby-voter and
# --peer-crl-file, as spec F3 "Who can vote" describes. Checks that the peer
# port refuses:
#   - a client certificate from the fleet CA,
#   - a peer-CA certificate with another common name,
#   - a revoked peer certificate,
# both by a direct HTTPS probe of the peer port and by a rogue etcd member that
# the cluster has been told about (member add) trying to join with that
# certificate. Then how the revocation list is reloaded, and what revoking a
# voter that is already connected does.
#
#   ./scripts/fleet-f0/30-etcd-peer-trust.sh

F0_SUITE=peer
. "$(dirname "$0")/lib.sh"
CURL_IMAGE="${CURL_IMAGE:-curlimages/curl:8.11.1}"
setup

hdr "setup: certificates ($KEY_ALG), three etcd $ETCD_VERSION voters"
etcd_pki auth node-a node-b pemtest
mkcert fleet-ca client-x node-x client "$(cname rogue),rogue"
mkcert peer-ca wrongcn not-a-voter both "$(cname rogue),rogue"
mkcert peer-ca revoked hobby-voter both "$(cname rogue),rogue"
mkcert peer-ca goodrogue hobby-voter both "$(cname rogue),rogue"
mkcert peer-ca probe-ok hobby-voter both "$(cname rogue),rogue"
mkcert peer-ca nosan hobby-voter both "elsewhere"
revoke peer-ca revoked
CL="auth=https://auth:2380,node-a=https://node-a:2380,node-b=https://node-b:2380"
for h in auth node-a node-b; do start_etcd "$h" "$CL" new; done
for h in auth node-a node-b; do wait_healthy "$h"; done
etcd_auth auth
log "cluster: $(ectl root auth member list | wc -l | tr -d ' ') members"

# probe <certname> [host]: GET /members on a peer port presenting that cert.
# etcd also checks that a peer's certificate names the address it connects
# from, so the probe runs under the alias "rogue", which the test certs name.
probe() {
  docker run --rm --name "$(cname "curl-$RANDOM")" --network "$NET" --network-alias rogue -v "$WORK/pki:/pki:ro" "$CURL_IMAGE" \
    -sS --http1.1 --max-time 5 --cacert /pki/peer-ca.crt --cert "/pki/$1.crt" --key "/pki/$1.key" \
    "https://${2:-auth}:2380/members"
}

hdr "direct probe of the peer port (GET /members)"
expect_ok      "a valid peer certificate (CN hobby-voter) is accepted" probe probe-ok
expect_refused "a valid peer certificate that does not name the connecting address is refused" probe nosan
expect_ok      "a fresh, unrevoked peer certificate is accepted"         probe goodrogue
expect_refused "a fleet-CA client certificate is refused"                probe client-x
expect_refused "a peer-CA certificate with CN not-a-voter is refused"     probe wrongcn
expect_refused "a revoked peer certificate (CN hobby-voter) is refused"   probe revoked
expect_refused "no certificate at all is refused" \
  docker run --rm --name "$(cname curl-nocert)" --network "$NET" -v "$WORK/pki:/pki:ro" "$CURL_IMAGE" \
    -sS --http1.1 --max-time 5 --cacert /pki/peer-ca.crt https://auth:2380/members
log "auth's log on those refusals:"
docker logs "$(cname auth)" 2>&1 | grep -E 'rejected connection on peer endpoint' | sed -E 's/.*"error":"([^"]*)".*/    \1/' | sort | uniq -c | head -6

# rogue <certname>: authority adds a learner, the rogue starts with that cert.
# Joined means the member published its name, which needs the raft log.
rogue_id() { ectl root auth member list | awk -F', ' '$4=="https://rogue:2380"{print $1}'; }
rogue() {
  local cert="$1" id
  id="$(rogue_id)"; [ -n "$id" ] && ectl root auth member remove "$id" >/dev/null 2>&1 || true
  docker rm -f "$(cname rogue)" >/dev/null 2>&1 || true
  ectl root auth member add rogue --learner --peer-urls=https://rogue:2380 >/dev/null
  cp "$WORK/pki/$cert.crt" "$WORK/pki/peer-rogue.crt"; cp "$WORK/pki/$cert.key" "$WORK/pki/peer-rogue.key"
  cp "$WORK/pki/server-auth.crt" "$WORK/pki/server-rogue.crt"; cp "$WORK/pki/server-auth.key" "$WORK/pki/server-rogue.key"
  start_etcd rogue "$CL,rogue=https://rogue:2380" existing
  local i
  for i in $(seq 1 15); do
    ectl root auth member list | grep -q ', rogue, https://rogue:2380' && { echo "joined after ${i}s"; return 0; }
    sleep 1
  done
  echo "not joined after 15 s; rogue log: $(docker logs "$(cname rogue)" 2>&1 | grep -oE '"error":"[^"]*"' | sort | uniq -c | sort -rn | head -1)"
  return 1
}

hdr "a rogue member, already added by member add, tries to join"
expect_ok      "control: a valid peer cert joins as a learner"        rogue goodrogue
expect_refused "with a fleet-CA client certificate it cannot join"     rogue client-x
expect_refused "with a peer cert of another CN it cannot join"         rogue wrongcn
expect_refused "with a revoked peer cert it cannot join"               rogue revoked
id="$(rogue_id)"; [ -n "$id" ] && ectl root auth member remove "$id" >/dev/null
docker rm -f "$(cname rogue)" >/dev/null 2>&1 || true

hdr "reloading the revocation list"
expect_ok "goodrogue accepted before it is revoked" probe goodrogue
revoke peer-ca goodrogue
expect_refused "after rewriting the CRL file, with no restart, goodrogue is refused" probe goodrogue

hdr "the format and freshness of the list"
PEER_CRL_FILE=peer-ca.crl.pem start_etcd pemtest "pemtest=https://pemtest:2380" new
sleep 4
if probe probe-ok pemtest >/dev/null 2>&1; then
  pass "a member loading a PEM revocation list accepts a valid voter"
else
  fail "a member loading a PEM revocation list refuses every peer, valid voters included ($(docker logs "$(cname pemtest)" 2>&1 | grep -oE 'x509: [a-z ]*crl|malformed[a-z ]*' | head -1)): the list must be DER, and a bad list fails closed for the whole member"
fi
docker rm -f "$(cname pemtest)" >/dev/null
cp "$WORK/pki/peer-ca.crl" "$WORK/pki/peer-ca.crl.good"
CRL_SEC=1 mkcrl peer-ca
sleep 4
if probe probe-ok >/dev/null 2>&1; then
  note "a revocation list past its nextUpdate is still honoured: etcd does not check its age, so a stale list neither fails closed nor warns (the authority being down for days does not cut raft)"
else
  fail "a revocation list past its nextUpdate makes the member refuse every peer: an authority down longer than the list's life would cut raft"
fi
cp "$WORK/pki/peer-ca.crl.good" "$WORK/pki/peer-ca.crl"
: > "$WORK/pki/peer-ca.crl.empty"
cp "$WORK/pki/peer-ca.crl" "$WORK/pki/peer-ca.crl.good"
: > "$WORK/pki/peer-ca.crl"
sleep 1
if probe probe-ok >/dev/null 2>&1; then
  note "an empty revocation list file is treated as no revocations"
else
  note "an empty (or half-written) revocation list file makes the member refuse every new peer connection: the authority must replace the file atomically (write then rename)"
fi
cp "$WORK/pki/peer-ca.crl.good" "$WORK/pki/peer-ca.crl"
sleep 1
expect_ok "valid voter accepted again once the good list is back" probe probe-ok

hdr "revoking a voter that is already connected"
ectl root auth put /hobby/v1/probe before >/dev/null
revoke peer-ca peer-node-b
sleep 3
if ectl root node-b put /hobby/v1/probe after-revoke >/dev/null 2>&1 && \
   ectl root node-b get /hobby/v1/probe --consistency=l | grep -q after-revoke; then
  note "node-b, revoked while connected, still writes through raft: the CRL is only checked on new connections, so revocation does not cut off a running voter"
else
  pass "node-b lost raft as soon as it was revoked"
fi
if ectl root auth member list -w table | grep -q node-b; then :; fi
docker restart "$(cname node-b)" >/dev/null
sleep 8
if ectl root node-b put /hobby/v1/probe after-restart >/dev/null 2>&1; then
  note "node-b, revoked, still takes part in raft after a restart: the list is only checked by the member accepting a connection, and node-b accepts the others' connections and answers over them"
else
  pass "after node-b restarts with a revoked cert it cannot rejoin raft"
fi
expect_ok "member remove node-b (F6 remove step 3)" ectl root auth member remove "$(ectl root auth member list | awk -F', ' '$3=="node-b"{print $1}')"
sleep 3
if ectl root node-b put /hobby/v1/probe after-remove >/dev/null 2>&1; then
  fail "node-b still writes after member remove"
else
  pass "after member remove, node-b can no longer write: membership, not the list, is what cuts off a voter"
fi
if ectl root auth put /hobby/v1/probe still-majority >/dev/null 2>&1; then
  pass "auth and node-a keep a majority without node-b"
else
  fail "auth and node-a lost the majority"
fi

summary
