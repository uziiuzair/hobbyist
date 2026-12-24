#!/usr/bin/env bash
#
# F2 "Invites and joins" on two real Ubuntu 24.04 containers on one Docker
# network: an authority made as 70-authority-in-docker.sh makes it, and a
# data node installed by `fleet_install node` (install.sh --fleet), with the
# real Headscale, tailscaled and etcd.
#
#   1. both installed by scripts/fleet-install.sh's fleet_install
#   2. the authority: initFleet (authority/drive-init.mjs), then the daemon
#      from the hobby.service install.sh wrote, in authority mode, with the
#      fleet listener on its mesh IP
#   3. `hobby fleet invite --out` through the authority daemon's socket
#   4. the node: joinFleet (packages/cli/src/daemon/fleet/join.ts) under bun,
#      driven by drive-init.mjs as init is, since a data node's daemon needs
#      Docker for its data plane and this container has none
#   5. checks: the node on the mesh at the IP its certificates name, the
#      certificates chained to the fleet CA with the node id, the node in
#      the fleet document at epoch 2 in etcd and on both boxes, the invite
#      joined and its key spent, the node's etcd user limited to its own
#      prefix, the node calling the authority's fleet listener with its
#      client certificate, and the invite's secret refused a second time
#
# Needs what 70-authority-in-docker.sh needs: Docker with /dev/net/tun,
# network access for apt, the pinned downloads and bun, and a built tree.
#
#   ./scripts/fleet-f0/75-join-in-docker.sh

F0_SUITE=join
. "$(dirname "$0")/lib.sh"
KEY_ALG=ec
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
UBUNTU_IMAGE="${UBUNTU_IMAGE:-ubuntu:24.04}"
BUN_VERSION="${BUN_VERSION:-1.3.14}"
FLEET_HOST="auth.fleet.test"
[ -f "$REPO/packages/cli/dist/src/daemon/fleet/join.js" ] || { echo "build the tree first: npx tsc --build"; exit 2; }
command -v python3 >/dev/null || { echo "needs python3 for JSON"; exit 2; }
setup
# KEEP_CONTAINERS=1 leaves both containers running at the end, to look
# around in them; remove them with `docker rm -f` by the hobby-f0-join- prefix.
if [ "${KEEP_CONTAINERS:-0}" = 1 ]; then KEEP_TMP=1; cleanup_docker() { echo "kept the containers $(cname authority) and $(cname node)"; }; fi

hdr "setup: two $UBUNTU_IMAGE containers with a TUN device, Headscale's certificate from a throwaway CA"
mkca hs-ca hobby-test-hs-ca
mkcert hs-ca hs "$FLEET_HOST" server "$FLEET_HOST"
chmod 644 "$WORK/pki/hs.key"
mkdir -p "$WORK/logs-authority" "$WORK/logs-node"
A="$(cname authority)"
N="$(cname node)"
for pair in "$A:authority" "$N:box-b"; do
  c="${pair%%:*}"; h="${pair##*:}"
  docker run -d --name "$c" --hostname "$h" --network "$NET" \
    --cap-add NET_ADMIN --device /dev/net/tun \
    --sysctl net.ipv4.ip_unprivileged_port_start=0 \
    -e SERVICE_LOGS="/work/logs-$([ "$h" = authority ] && echo authority || echo node)" \
    -v "$REPO:/repo:ro" -v "$WORK:/work" \
    "$UBUNTU_IMAGE" sleep infinity >/dev/null
done
in_a() { docker exec -e SERVICE_LOGS=/work/logs-authority "$A" bash -c "$1"; }
in_n() { docker exec -e SERVICE_LOGS=/work/logs-node "$N" bash -c "$1"; }
A_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$A")"

prepare() {
  local run="$1"
  $run 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq curl ca-certificates unzip iptables openssl python3 >/dev/null' || return 1
  $run "cp /work/pki/hs-ca.crt /usr/local/share/ca-certificates/hobby-test-hs-ca.crt && update-ca-certificates >/dev/null 2>&1"
  if docker image inspect "oven/bun:$BUN_VERSION" >/dev/null 2>&1; then
    [ -f "$WORK/bun" ] || docker run --rm --entrypoint cat "oven/bun:$BUN_VERSION" /usr/local/bin/bun > "$WORK/bun"
    $run "install -m 0755 /work/bun /usr/local/bin/bun"
  fi
  $run "command -v bun >/dev/null" || $run "set -e; a=\$(uname -m); case \$a in x86_64) b=x64;; aarch64) b=aarch64;; esac
    curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-\$b.zip
    unzip -q -o /tmp/bun.zip -d /tmp && install -m 0755 /tmp/bun-linux-\$b/bun /usr/local/bin/bun"
  $run "printf '#!/bin/sh\nexec bun /repo/packages/cli/bin/hobby.js \"\$@\"\n' > /usr/local/bin/hobby && chmod 755 /usr/local/bin/hobby"
}
prepare in_a || { fail "preparing the authority container"; summary; exit 1; }
prepare in_n || { fail "preparing the node container"; summary; exit 1; }
in_a "echo '127.0.0.1 $FLEET_HOST' >> /etc/hosts"
in_n "echo '$A_IP $FLEET_HOST' >> /etc/hosts"
log "authority $A_IP, bun $(in_n 'bun --version')"

INSTALL_ENV='set -euo pipefail; REPO_DIR=/repo; export HOBBY_HOME=/root/.hobby
  step() { printf "==> %s\n" "$1"; }; note() { printf "    %s\n" "$1"; }; ok() { printf "    %s\n" "$1"; }
  die() { printf "error: %s\n%s\n" "$1" "${2:-}" >&2; exit 1; }; have() { command -v "$1" >/dev/null 2>&1; }
  . /repo/scripts/fleet-install.sh'

hdr "install.sh's fleet half on both boxes"
expect_ok "fleet_install authority" in_a "$INSTALL_ENV; fleet_install authority >/dev/null"
expect_ok "fleet_install node (install.sh --fleet)" in_n "$INSTALL_ENV; fleet_install node >/dev/null"
expect_refused "the node has no Headscale" in_n "command -v headscale"
expect_ok "the node has hobby-etcd.service, not started" in_n "[ -f /etc/systemd/system/hobby-etcd.service ] && ! pgrep -x etcd"

hdr "the authority: fleet init, then its daemon in authority mode"
DRIVE="cd /work && bun /repo/scripts/fleet-f0/authority/drive-init.mjs"
init="$(in_a "$DRIVE init acme $FLEET_HOST /work/pki/hs.crt /work/pki/hs.key" 2>"$WORK/init.err" || true)"
printf '%s\n' "$init" > "$WORK/init.json"
if python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); assert r["etcd"]["authEnabled"]' "$WORK/init.json" 2>/dev/null; then
  pass "fleet init"
else
  fail "fleet init :: $init $(tail -n 5 "$WORK/init.err")"; summary; exit 1
fi
A_MESH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["mesh"]["ip"])' "$WORK/init.json")"
in_a "$DRIVE start hobby"
if in_a "for i in \$(seq 1 40); do grep -q 'the fleet listener answers at https://$A_MESH:7438' /work/logs-authority/hobby.log && exit 0; sleep 0.5; done; exit 1"; then
  pass "the authority daemon serves the fleet listener at https://$A_MESH:7438"
else
  fail "the authority daemon :: $(in_a 'tail -n 15 /work/logs-authority/hobby.log' 2>&1 | tr '\n' ' ')"; summary; exit 1
fi

hdr "hobby fleet invite, through the authority daemon's socket"
expect_ok "hobby fleet invite --out writes a 0600 token file" in_a "HOBBY_HOME=/root/.hobby hobby fleet invite --out /work/invite.token && [ \$(stat -c %a /work/invite.token) = 600 ] && grep -q '^hobby-join-1\.' /work/invite.token"
expect_ok "invites.json holds the invite as open, without the secret" in_a "grep -q '\"state\": \"open\"' /root/.hobby/fleet/authority/invites.json && [ \$(stat -c %a /root/.hobby/fleet/authority/invites.json) = 600 ] && ! grep -qF -- \"\$(bun -e 'const t=require(\"fs\").readFileSync(\"/work/invite.token\",\"utf8\").trim().slice(13);console.log(JSON.parse(Buffer.from(t,\"base64url\")).secret)')\" /root/.hobby/fleet/authority/invites.json"
expect_ok "Headscale has an unused single-use key for it" in_a "headscale preauthkeys list -o json | python3 -c 'import json,sys; ks=json.load(sys.stdin); assert sum(1 for k in ks if not k.get(\"used\") and not k.get(\"reusable\"))==1, ks'"

hdr "hobby fleet join on the node"
join="$(in_n "$DRIVE join /work/invite.token box-b" 2>"$WORK/join.err" || true)"
printf '%s\n' "$join" > "$WORK/join.json"
if python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); assert r["node"]["label"]=="box-b" and r["fleetDocument"]["epoch"]==2, r' "$WORK/join.json" 2>/dev/null; then
  pass "joinFleet :: $(cut -c1-220 "$WORK/join.json")"
else
  fail "joinFleet :: $join $(tail -n 5 "$WORK/join.err")"
  for s in tailscaled; do echo "--- node $s"; tail -n 15 "$WORK/logs-node/$s.log" 2>/dev/null; done
  echo "--- authority hobby"; tail -n 20 "$WORK/logs-authority/hobby.log"
  echo "--- authority invites.json"; in_a "cat /root/.hobby/fleet/authority/invites.json" | grep -v secret
  echo "--- authority headscale nodes"; in_a "timeout 20 headscale nodes list -o json" | head -60
  summary; exit 1
fi
NODE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["node"]["id"])' "$WORK/join.json")"
N_MESH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["node"]["meshIp"])' "$WORK/join.json")"
log "node $NODE_ID at $N_MESH"

hdr "the node on the mesh"
expect_ok "tailscaled on the node is Running at $N_MESH" in_n "tailscale status --json | grep -q '\"BackendState\": \"Running\"' && tailscale ip -4 | grep -qx $N_MESH"
expect_ok "Headscale lists box-b at $N_MESH, joined with the invite's key" in_a "headscale nodes list -o json | python3 -c 'import json,sys; ns=json.load(sys.stdin); n=[n for n in ns if \"$N_MESH\" in n[\"ip_addresses\"]][0]; assert n[\"given_name\"]==\"box-b\" and n[\"pre_auth_key\"][\"id\"], n'"
expect_ok "every pre-auth key is spent" in_a "headscale preauthkeys list -o json | python3 -c 'import json,sys; ks=json.load(sys.stdin); assert all(k.get(\"used\") for k in ks), ks'"
expect_ok "the node reaches the authority over the mesh" in_n "tailscale ping -c 1 --timeout 5s $A_MESH"

hdr "the node's certificates"
NC=/root/.hobby/fleet/certs
expect_ok "the client certificate chains to the fleet CA the token carried" in_n "openssl verify -CAfile /root/.hobby/fleet/fleet-ca.crt $NC/node-client.crt"
in_a "cp /root/.hobby/fleet/authority/ca/fleet-ca.crt /work/fleet-ca.crt"
expect_ok "the node pinned the authority's fleet CA" in_n "cmp /root/.hobby/fleet/fleet-ca.crt /work/fleet-ca.crt"
expect_ok "the client certificate names $NODE_ID, clientAuth only" in_n "openssl x509 -in $NC/node-client.crt -noout -subject | grep -q 'CN *= *$NODE_ID' && openssl x509 -in $NC/node-client.crt -noout -ext extendedKeyUsage | grep -q 'TLS Web Client Authentication' && ! openssl x509 -in $NC/node-client.crt -noout -ext extendedKeyUsage | grep -q 'Server'"
expect_ok "the listener certificate chains, names $NODE_ID and $N_MESH" in_n "openssl verify -CAfile /root/.hobby/fleet/fleet-ca.crt $NC/listener.crt && openssl x509 -in $NC/listener.crt -noout -subject | grep -q 'CN *= *$NODE_ID' && openssl x509 -in $NC/listener.crt -noout -ext subjectAltName | grep -q 'IP Address:$N_MESH'"
expect_ok "each certificate is for the key beside it, and the keys are 0600" in_n "for c in node-client listener; do [ \"\$(openssl x509 -in $NC/\$c.crt -noout -pubkey)\" = \"\$(openssl pkey -in $NC/\$c.key -pubout)\" ] && [ \$(stat -c %a $NC/\$c.key) = 600 ] || exit 1; done"

hdr "the fleet document at epoch 2"
doc="$(in_a "$DRIVE document" 2>&1 || true)"
printf '%s\n' "$doc" > "$WORK/document.json"
if python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["accepted"] and d["sameAsLocal"] and d["epoch"]==2 and d["members"]==["authority:authority:"+sys.argv[2], sys.argv[3]+":nonvoter:"+sys.argv[4]], d' "$WORK/document.json" "$A_MESH" "$NODE_ID" "$N_MESH" 2>/dev/null; then
  pass "/hobby/v1/fleet in etcd verifies: epoch 2, the node a non-voter at $N_MESH, the same as the authority's document.json"
else
  fail "the fleet document :: $doc"
fi
in_a "cp /root/.hobby/fleet/document.json /work/auth-doc.json"
expect_ok "the node's document.json is the authority's" in_n "[ \"\$(python3 -c 'import json; print(json.load(open(\"/root/.hobby/fleet/document.json\"))[\"jwt\"])')\" = \"\$(python3 -c 'import json; print(json.load(open(\"/work/auth-doc.json\"))[\"jwt\"])')\" ]"
expect_ok "it lists the node's client certificate fingerprint" in_n "python3 -c 'import json,sys; d=json.load(open(\"/root/.hobby/fleet/document.json\"))[\"document\"]; m=[m for m in d[\"members\"] if m[\"id\"]==\"$NODE_ID\"][0]; print(m[\"certFingerprints\"][0])' | grep -qx \"\$(openssl x509 -in $NC/node-client.crt -outform der | sha256sum | cut -d' ' -f1)\""
expect_ok "the authority marked the invite joined, for $NODE_ID" in_a "python3 -c 'import json; i=json.load(open(\"/root/.hobby/fleet/authority/invites.json\"))[\"invites\"][0]; assert i[\"state\"]==\"joined\" and i[\"claim\"][\"nodeId\"]==\"$NODE_ID\", i'"
expect_ok "the node's join.json is finished and holds no secret" in_n "python3 -c 'import json; j=json.load(open(\"/root/.hobby/fleet/join.json\")); assert j[\"done\"]==[\"keys\",\"mesh\",\"claim\",\"confirm\"] and \"token\" not in j, j'"

hdr "the node's etcd user (F3 table), from the node over the mesh"
NECTL="etcdctl --endpoints https://$A_MESH:2379 --cacert /root/.hobby/fleet/fleet-ca.crt --cert $NC/node-client.crt --key $NC/node-client.key --dial-timeout 5s --command-timeout 5s"
expect_ok "the authority made user $NODE_ID" in_a "etcdctl --endpoints https://$A_MESH:2379 --cacert /root/.hobby/fleet/authority/ca/fleet-ca.crt --cert /root/.hobby/fleet/certs/root.crt --key /root/.hobby/fleet/certs/root.key user list | grep -qx $NODE_ID"
expect_ok "the node reads the fleet document as itself" in_n "$NECTL get /hobby/v1/fleet --print-value-only | grep -q '^ey'"
expect_ok "and writes its own prefix" in_n "$NECTL put /hobby/v1/nodes/$NODE_ID/probe ok"
expect_ok "and names" in_n "$NECTL put /hobby/v1/names/probe x && $NECTL del /hobby/v1/names/probe"
expect_refused "but not the fleet document" in_n "$NECTL put /hobby/v1/fleet forged"
expect_refused "nor another node's prefix" in_n "$NECTL put /hobby/v1/nodes/node-00000000-0000-4000-8000-000000000000/x y"

hdr "the node calls the authority's fleet listener with its client certificate"
FL="https://$A_MESH:7438"
NCURL="curl -sS --max-time 5 --cacert /root/.hobby/fleet/fleet-ca.crt -o /tmp/fl.json -w %{http_code}"
expect_ok "GET /v1/fleet/health as $NODE_ID" in_n "c=\$($NCURL --cert $NC/node-client.crt --key $NC/node-client.key $FL/v1/fleet/health); cat /tmp/fl.json; [ \$c = 200 ] && grep -q '\"caller\":\"$NODE_ID\"' /tmp/fl.json && grep -q '\"epoch\":2' /tmp/fl.json"
expect_ok "GET /v1/fleet/members lists box-b" in_n "[ \$($NCURL --cert $NC/node-client.crt --key $NC/node-client.key $FL/v1/fleet/members) = 200 ] && grep -q '\"label\":\"box-b\"' /tmp/fl.json"
expect_ok "the listener certificate is refused as a client (403)" in_n "[ \$($NCURL --cert $NC/listener.crt --key $NC/listener.key $FL/v1/fleet/health) = 403 ]"
expect_ok "no certificate: 401" in_n "[ \$($NCURL $FL/v1/fleet/health) = 401 ]"

hdr "the invite works once"
again="$(in_n "$DRIVE reuse /work/invite.token" 2>&1 || true)"
if printf '%s' "$again" | grep -q '"status":409' && printf '%s' "$again" | grep -q 'this invite has been used already'; then
  pass "the same secret with new keys, from the node, is refused :: $(printf '%s' "$again" | cut -c1-160)"
else
  fail "a second use :: $again"
fi
second="$(in_n "export HOBBY_HOME=/root/.hobby-second; $DRIVE join /work/invite.token box-c" 2>&1 || true)"
if printf '%s' "$second" | grep -q 'logged in to a tailnet'; then
  pass "a second join from the same box is refused at step 1 (its tailscaled is on the fleet's mesh)"
else
  fail "a second join :: $second"
fi
expect_ok "a join on the joined box is refused" in_n "$DRIVE join /work/invite.token box-b | grep -q 'already a member of the fleet acme'"
expect_ok "the document is still at epoch 2" in_a "$DRIVE document | grep -q '\"epoch\":2'"

hdr "the minute sweep leaves the member alone"
expect_ok "box-b is still in Headscale" in_a "headscale nodes list -o json | grep -q '\"$N_MESH\"'"

log "authority daemon log:"; in_a "tail -n 12 /work/logs-authority/hobby.log" | sed "s/^/    /"
in_a "$DRIVE stop hobby"
in_a 'kill $(cat /run/hobby-test/*.pid) 2>/dev/null || true'
in_n 'kill $(cat /run/hobby-test/*.pid) 2>/dev/null || true'
summary
