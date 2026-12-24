#!/usr/bin/env bash
#
# F0 items 6 and 7 and the mesh half of F2/F6, against a real Headscale and
# real Tailscale clients in containers:
#
#   - single-use pre-auth keys: one join, a second use refused, an expired
#     key refused (F2 invite step 1, Security "Join tokens")
#   - which Tailscale client versions the pinned Headscale accepts (item 7)
#   - telling a direct path from a relayed one in `tailscale status --json`
#     (item 6, F3 "direct path" rule): two clients share a Docker network and
#     can go direct; a third is on another network and can only meet the
#     others through Headscale's embedded relay (DERP)
#   - key expiry: the default for a pre-auth node, disabling it for one node
#     (item 7), and what expiring a node does
#   - deleting a node (F2 step 4 "deletes the box's Headscale node", F6
#     remove step 2): does it take the node off the mesh
#   - the ACL policy the spec assumes (none: allow all)
#
# Not here: Headscale's built-in ACME (needs a public DNS name and port 443
# reachable from Let's Encrypt). Headscale here uses a throwaway CA, which the
# clients trust through SSL_CERT_FILE.
#
#   ./scripts/fleet-f0/50-headscale.sh

F0_SUITE=hs
. "$(dirname "$0")/lib.sh"
KEY_ALG=ec   # this suite tests Headscale, not the fleet CA's algorithm
NETB="${PREFIX}-net-hs-b"
EXTRA_NETS="$NETB"
TS_OLD_OK="${TS_OLD_OK:-tailscale/tailscale:v1.80.0}"
TS_TOO_OLD="${TS_TOO_OLD:-tailscale/tailscale:v1.78.1}"
command -v python3 >/dev/null || { echo "needs python3 for JSON"; exit 2; }
setup
docker network create "$NETB" >/dev/null

hdr "setup: $HEADSCALE_IMAGE with TLS from a throwaway CA, embedded DERP, no public DERP"
mkca hs-ca hobby-hs-ca
mkcert hs-ca hs hs server "hs,$(cname hs)"
mkdir -p "$WORK/hs/lib" "$WORK/hs/etc"
cat > "$WORK/hs/etc/config.yaml" <<YAML
server_url: https://hs:443
listen_addr: 0.0.0.0:443
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: 127.0.0.1:50443
tls_cert_path: /pki/hs.crt
tls_key_path: /pki/hs.key
noise:
  private_key_path: /var/lib/headscale/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
derp:
  server:
    enabled: true
    region_id: 999
    region_code: hobby
    region_name: Hobby relay
    stun_listen_addr: 0.0.0.0:3478
    private_key_path: /var/lib/headscale/derp_server_private.key
    automatically_add_embedded_derp_region: true
  urls: []
  paths: []
  auto_update_enabled: false
database:
  type: sqlite
  sqlite:
    path: /var/lib/headscale/db.sqlite
dns:
  magic_dns: false
  override_local_dns: false
log:
  level: info
unix_socket: /var/run/headscale/headscale.sock
unix_socket_permission: "0770"
YAML
docker run -d --name "$(cname hs)" --network "$NET" --network-alias hs \
  -v "$WORK/pki:/pki:ro" -v "$WORK/hs/etc:/etc/headscale:ro" -v "$WORK/hs/lib:/var/lib/headscale" \
  "$HEADSCALE_IMAGE" serve >/dev/null
docker network connect --alias hs "$NETB" "$(cname hs)"
hsc() { docker exec "$(cname hs)" headscale "$@"; }
for i in $(seq 1 30); do hsc users list >/dev/null 2>&1 && break; sleep 1; done
hsc users list >/dev/null 2>&1 || { docker logs --tail 20 "$(cname hs)"; fail "headscale did not start"; summary; exit 1; }
log "$(hsc version 2>/dev/null | head -1)"
hsc users create fleet >/dev/null
USER_ID="$(hsc users list -o json | python3 -c 'import json,sys; print([u["id"] for u in json.load(sys.stdin) if u["name"]=="fleet"][0])')"

newkey() { # newkey <expiry>  (single use, as F2 invite step 1)
  hsc preauthkeys create -u "$USER_ID" -e "$1" -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["key"])'
}
# tsnode <name> <network> [image]: a tailscaled in userspace mode.
tsnode() {
  docker run -d --name "$(cname "$1")" --hostname "$1" --network "$2" \
    -v "$WORK/pki:/pki:ro" -e SSL_CERT_FILE=/pki/hs-ca.crt \
    --entrypoint tailscaled "${3:-$TAILSCALE_IMAGE}" --tun=userspace-networking --state=mem: >/dev/null
  sleep 2
}
# join <name> <key>: the exact command of F2 join step 2.
join() {
  docker exec "$(cname "$1")" tailscale up --login-server https://hs --authkey "$2" \
    --hostname "$1" --accept-dns=false --accept-routes=false --timeout 30s
}
ts() { local n="$1"; shift; docker exec "$(cname "$n")" tailscale "$@"; }
node_id() { hsc nodes list -o json | python3 -c "import json,sys; print([n['id'] for n in json.load(sys.stdin) if n['given_name']=='$1' or n['name']=='$1'][0])"; }
ip_of() { ts "$1" ip -4; }

hdr "pre-auth keys (single use)"
tsnode c1 "$NET"; tsnode c2 "$NETB"; tsnode c3 "$NET"
K1="$(newkey 1h)"
expect_ok      "c1 joins with a fresh single-use key"   join c1 "$K1"
expect_refused "c2 cannot reuse the same key"           join c2 "$K1"
KX="$(newkey 1s)"; sleep 3
expect_refused "c2 cannot join with an expired key"     join c2 "$KX"
# After a refused key, `tailscale up` with a good key has been seen to exit
# non-zero with the previous error ("authkey expired") while the join in fact
# succeeds. So success is judged by the backend state, not the exit code.
state_of() { ts "$1" status --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["BackendState"])' 2>/dev/null || echo unknown; }
if out="$(join c2 "$(newkey 1h)" 2>&1)"; then rc=0; else rc=1; fi
sleep 3
st="$(state_of c2)"
if [ "$st" = Running ] && [ $rc = 0 ]; then pass "c2 (other network) joins with its own key"
elif [ "$st" = Running ]; then
  pass "c2 (other network) joins with its own key (state Running)"
  note "but 'tailscale up' exited non-zero with a stale error from the refused attempt ($(printf '%s' "$out" | tail -1 | cut -c1-80)): the join flow must read the backend state, not trust the exit code"
else fail "c2 (other network) did not join: state $st, $(printf '%s' "$out" | tail -1 | cut -c1-80)"; fi
expect_ok      "c3 (same network as c1) joins"          join c3 "$(newkey 1h)"
log "headscale nodes: $(hsc nodes list -o json | python3 -c 'import json,sys; print(", ".join(n["given_name"] for n in json.load(sys.stdin)))')"

hdr "client versions"
tsnode old "$NET" "$TS_OLD_OK"
expect_ok "$TS_OLD_OK joins (the minimum named in the research)" join old "$(newkey 1h)"
tsnode tooold "$NET" "$TS_TOO_OLD"
if join tooold "$(newkey 1h)" >/dev/null 2>&1; then
  note "$TS_TOO_OLD also joins: Headscale v0.29.7 does not refuse it, so install.sh must enforce the range itself (F8)"
else
  pass "$TS_TOO_OLD is refused by Headscale v0.29.7"
fi
docker rm -f "$(cname old)" "$(cname tooold)" >/dev/null

hdr "direct or relayed (F0 item 6)"
C2IP="$(ip_of c2)"; C3IP="$(ip_of c3)"
log "c1 -> c3 (shared network): $(ts c1 ping -c 5 --timeout 3s "$C3IP" 2>&1 | tail -1)"
log "c1 -> c2 (no shared network): $(ts c1 ping -c 5 --timeout 3s "$C2IP" 2>&1 | tail -1)"
ts c1 status --json > "$WORK/st.json"
python3 - "$WORK/st.json" "$C2IP" "$C3IP" <<'PY' | tee "$WORK/paths.txt"
import json, sys
st = json.load(open(sys.argv[1]))
for p in st.get("Peer", {}).values():
    ip = (p.get("TailscaleIPs") or [""])[0]
    if ip not in sys.argv[2:]: continue
    print(f"  {p.get('HostName')}: CurAddr={p.get('CurAddr')!r} Relay={p.get('Relay')!r} PeerRelay={p.get('PeerRelay', '')!r} Online={p.get('Online')} -> {'DIRECT' if p.get('CurAddr') else 'RELAYED'}")
PY
grep -q 'c3: .*DIRECT' "$WORK/paths.txt" && pass "c3 shows a direct path (CurAddr set)" || fail "c3 does not show a direct path"
grep -q 'c2: .*RELAYED' "$WORK/paths.txt" && pass "c2 shows a relayed path (CurAddr empty, Relay set)" || fail "c2 does not show as relayed"

hdr "key expiry (F0 item 7)"
hsc nodes list -o json | python3 -c '
import json,sys
for n in json.load(sys.stdin):
    print("  %s: expiry=%r" % (n["given_name"], n.get("expiry")))'
C1ID="$(node_id c1)"; C3ID="$(node_id c3)"; C2ID="$(node_id c2)"
expect_ok "nodes expire --disable on c1 (never expires)" hsc nodes expire -i "$C1ID" --disable
log "c1 after --disable: expiry=$(hsc nodes list -o json | python3 -c "import json,sys; print([n.get('expiry') for n in json.load(sys.stdin) if n['id']==$C1ID][0])")"
expect_ok "nodes expire c3 (now)" hsc nodes expire -i "$C3ID"
sleep 5
log "c3 backend state: $(ts c3 status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["BackendState"])')"
if ts c3 ping -c 2 --timeout 3s "$(ip_of c1)" >/dev/null 2>&1; then
  note "an expired node can still ping a peer"
else
  pass "an expired node can no longer reach its peers"
fi

hdr "deleting a node (F2 refused join, F6 remove)"
expect_ok "nodes delete c2" hsc nodes delete -i "$C2ID" --force
sleep 5
if ts c1 status --json | grep -q "\"$C2IP\""; then fail "c1 still lists c2 after delete"; else pass "c1 no longer lists c2"; fi
if ts c2 ping -c 2 --timeout 3s "$(ip_of c1)" >/dev/null 2>&1; then
  fail "c2 still reaches c1 after being deleted"
else
  pass "c2 cannot reach c1 after being deleted"
fi
log "c2 backend state after delete: $(ts c2 status --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["BackendState"])' 2>/dev/null || echo unknown)"

hdr "ACL policy"
if out="$(hsc policy get 2>&1)"; then
  note "a policy is set: $(printf '%s' "$out" | head -c 120)"
else
  note "no ACL policy (policy get: $(printf '%s' "$out" | tail -1 | cut -c1-100)): every node reaches every port of every other node; the spec relies on mTLS on etcd and the fleet listener, not on ACLs"
fi

summary
