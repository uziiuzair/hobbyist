#!/usr/bin/env bash
#
# F1 "Creating a fleet" on a real Ubuntu 24.04, in one container: the
# authority as install.sh --fleet-authority installs it and `hobby fleet init`
# makes it (packages/cli/src/daemon/fleet/init.ts initFleet), with the real
# Headscale, tailscaled and etcd binaries.
#
#   1. scripts/fleet-install.sh's fleet_install authority, the function
#      install.sh calls: pinned downloads checked against releases.ts, the
#      Headscale .deb, Tailscale's static build and its tailscaled.service,
#      etcd, and hobby-etcd.service and hobby.service from service-files.ts
#   2. initFleet, driven by authority/drive-init.mjs under bun, with
#      Headscale's certificate from files (a throwaway CA the container
#      trusts), since ACME needs a public name
#   3. checks: a healthy single-member etcd reached with the issued root
#      certificate, authentication on, the authority user limited to
#      /hobby/v1/, the authority's node in Headscale with the mesh IP etcd
#      listens on, a second init refused, and a failure part way carried on
#      by a second run
#   4. F1c: the fleet document in etcd, verified and a forged one refused;
#      the recovery key kept off the box; `hobby fleet authority export`
#      opened by the `age` command with that key, holding an etcd snapshot
#      that restores into a working etcd and a Headscale database copy with
#      the authority in it; then the daemon started from the hobby.service
#      install.sh wrote, in authority mode on a box with no Docker: no proxy
#      or API ports, `hobby new` refused, and the fleet listener on the mesh
#      IP answering the authority's client certificate and refusing others
#
# systemd does not run in a plain container, so drive-init.mjs stands in for
# it: it reads the unit files install.sh and the packages put on disk and
# runs their ExecStart= as their User=. The configs and units are the ones a
# real box would use.
#
# Needs Docker with /dev/net/tun (Docker Desktop has it), network access for
# apt, the pinned downloads and bun, and a built tree (`npm run build` or
# `npx tsc --build`): the container runs the compiled daemon code and the
# host's node_modules, mounted read-only.
#
#   ./scripts/fleet-f0/70-authority-in-docker.sh

F0_SUITE=auth
. "$(dirname "$0")/lib.sh"
KEY_ALG=ec
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
UBUNTU_IMAGE="${UBUNTU_IMAGE:-ubuntu:24.04}"
BUN_VERSION="${BUN_VERSION:-1.3.14}"
FLEET_HOST="auth.fleet.test"
[ -f "$REPO/packages/cli/dist/src/daemon/fleet/init.js" ] || { echo "build the tree first: npx tsc --build"; exit 2; }
command -v python3 >/dev/null || { echo "needs python3 for JSON"; exit 2; }
setup

hdr "setup: $UBUNTU_IMAGE with a TUN device, the repo read-only, Headscale's certificate from a throwaway CA"
mkca hs-ca hobby-test-hs-ca
mkcert hs-ca hs "$FLEET_HOST" server "$FLEET_HOST"
chmod 644 "$WORK/pki/hs.key"   # read by root in the container; the test checks the copy is 0640
mkdir -p "$WORK/logs"
C="$(cname authority)"
docker run -d --name "$C" --hostname authority --network "$NET" \
  --cap-add NET_ADMIN --device /dev/net/tun \
  --sysctl net.ipv4.ip_unprivileged_port_start=0 \
  -v "$REPO:/repo:ro" -v "$WORK:/work" \
  "$UBUNTU_IMAGE" sleep infinity >/dev/null
in_c() { docker exec "$C" bash -c "$1"; }

in_c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq curl ca-certificates unzip iptables age sqlite3 >/dev/null' \
  || { fail "apt-get in the container"; summary; exit 1; }
in_c "cp /work/pki/hs-ca.crt /usr/local/share/ca-certificates/hobby-test-hs-ca.crt && update-ca-certificates >/dev/null 2>&1 && echo '127.0.0.1 $FLEET_HOST' >> /etc/hosts"
# Bun from the oven/bun image when it is here already, else from GitHub.
if docker image inspect "oven/bun:$BUN_VERSION" >/dev/null 2>&1; then
  docker run --rm --entrypoint cat "oven/bun:$BUN_VERSION" /usr/local/bin/bun > "$WORK/bun" && in_c "install -m 0755 /work/bun /usr/local/bin/bun && rm /work/bun"
fi
in_c "command -v bun >/dev/null" || in_c "set -e; a=\$(uname -m); case \$a in x86_64) b=x64;; aarch64) b=aarch64;; esac
  curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-\$b.zip
  unzip -q -o /tmp/bun.zip -d /tmp && install -m 0755 /tmp/bun-linux-\$b/bun /usr/local/bin/bun" \
  || { fail "installing bun $BUN_VERSION in the container"; summary; exit 1; }
log "$(in_c 'uname -m; bun --version' | tr '\n' ' ')"

hdr "install.sh's fleet half: fleet_install authority"
INSTALL_ENV='set -euo pipefail; REPO_DIR=/repo; export HOBBY_HOME=/root/.hobby
  step() { printf "==> %s\n" "$1"; }; note() { printf "    %s\n" "$1"; }; ok() { printf "    %s\n" "$1"; }
  die() { printf "error: %s\n%s\n" "$1" "${2:-}" >&2; exit 1; }; have() { command -v "$1" >/dev/null 2>&1; }
  . /repo/scripts/fleet-install.sh'
if out="$(in_c "$INSTALL_ENV; fleet_install authority" 2>&1)"; then
  pass "fleet_install authority"
  printf '%s\n' "$out" | grep -E 'sha256|installed|wrote' | sed 's/^ */      /'
else
  fail "fleet_install authority :: $(printf '%s' "$out" | tail -n 4 | tr '\n' ' ')"; summary; exit 1
fi
expect_ok "a second run is a no-op (every tool already at its pin)" in_c "$INSTALL_ENV; fleet_install authority | grep -c 'already installed' | grep -qx 3"
expect_ok "etcd v3.6.17 on PATH"            in_c "etcd --version | grep -q 'etcd Version: 3.6.17'"
expect_ok "headscale 0.29.7 from the .deb"   in_c "dpkg-query -W -f '\${Version}' headscale | grep -qx 0.29.7"
expect_ok "tailscale 1.104.7"                in_c "tailscale version | head -1 | grep -qx 1.104.7"
expect_ok "the vendor tailscaled.service"    in_c "grep -q '^ExecStart=/usr/sbin/tailscaled' /etc/systemd/system/tailscaled.service"
expect_ok "hobby-etcd.service reads etcd.env" in_c "grep -qx 'EnvironmentFile=/root/.hobby/fleet/etcd/etcd.env' /etc/systemd/system/hobby-etcd.service && grep -qx 'ExecStart=/usr/local/bin/etcd' /etc/systemd/system/hobby-etcd.service"
expect_refused "hobby.service does not require docker" in_c "grep -v '^#' /etc/systemd/system/hobby.service | grep -qi docker"
expect_ok "a corrupted download is refused" in_c "$INSTALL_ENV; FLEET_DL=\$(mktemp -d); have() { command -v \"\$1\" >/dev/null 2>&1; }
  ! (fleet_fetch https://pkgs.tailscale.com/stable/tailscale_1.104.7_arm64.tgz.sha256 x.tgz 0000000000000000000000000000000000000000000000000000000000000000) 2>/dev/null && [ ! -e \$FLEET_DL/x.tgz ]"

hdr "initFleet, a failure part way, then a second run carries on"
# Break etcd's unit for the first run: the etcd step fails after Headscale,
# the mesh and the certificates are done.
in_c "cp /etc/systemd/system/hobby-etcd.service /tmp/hobby-etcd.service && sed -i 's#^ExecStart=.*#ExecStart=/bin/false#' /etc/systemd/system/hobby-etcd.service"
DRIVE="cd /work && bun /repo/scripts/fleet-f0/authority/drive-init.mjs"
first="$(in_c "$DRIVE init acme $FLEET_HOST /work/pki/hs.crt /work/pki/hs.key" 2>"$WORK/drive1.err" || true)"
if printf '%s' "$first" | grep -q 'fleet init stopped at etcd'; then
  pass "the first run stops at etcd :: $(printf '%s' "$first" | python3 -c 'import json,sys; print(json.load(sys.stdin)["error"]["message"][:120])')"
else
  fail "the first run did not stop at etcd :: $first $(tail -n 3 "$WORK/drive1.err")"
fi
expect_ok "fleet.json records ca, headscale, mesh, certificates" in_c "grep -q '\"certificates\"' /root/.hobby/fleet/authority/fleet.json && ! grep -q '\"etcd\"' /root/.hobby/fleet/authority/fleet.json"
in_c "cp /tmp/hobby-etcd.service /etc/systemd/system/hobby-etcd.service"
result="$(in_c "$DRIVE init acme $FLEET_HOST /work/pki/hs.crt /work/pki/hs.key" 2>"$WORK/drive2.err" || true)"
printf '%s\n' "$result" > "$WORK/result.json"
if python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); assert r["resumed"] is True and r["etcd"]["authEnabled"] is True' "$WORK/result.json" 2>/dev/null; then
  pass "the second run carries on and finishes"
  python3 - "$WORK/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
print(f"      headscale {r['headscale']['serverUrl']} ({r['headscale']['tls']}), mesh {r['mesh']['ip']} node {r['mesh']['headscaleNodeId']}")
print(f"      etcd {r['etcd']['version']} at {r['etcd']['endpoint']}, made: {', '.join(r['etcd']['made'])}")
print(f"      not built: {', '.join(r['notBuilt'])}")
PY
else
  fail "the second run :: $result $(tail -n 5 "$WORK/drive2.err")"
  for s in headscale tailscaled etcd; do echo "--- $s"; tail -n 15 "$WORK/logs/$s.log" 2>/dev/null; done
  summary; exit 1
fi
MESH_IP="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["mesh"]["ip"])' "$WORK/result.json")"

hdr "what is running is what the daemon wrote"
expect_ok "etcd was started from the unit, with etcd.env and no config file" in_c "grep -qx '/usr/local/bin/etcd' /work/logs/etcd.cmd && ! [ -e /root/.hobby/fleet/etcd/etcd.conf.yml ]"
expect_ok "Headscale runs as its own user" in_c "grep -q '^runuser -u headscale -- /usr/bin/headscale serve' /work/logs/headscale.cmd"
expect_ok "Headscale's config names https://$FLEET_HOST" in_c "grep -qx 'server_url: \"https://$FLEET_HOST\"' /etc/headscale/config.yaml"
expect_ok "the TLS key is 0640 root:headscale" in_c "stat -c '%a %U %G' /etc/headscale/tls/server.key | grep -qx '640 root headscale'"
expect_ok "etcd listens on the mesh address only" in_c "grep -qx \"ETCD_LISTEN_CLIENT_URLS='https://$MESH_IP:2379'\" /root/.hobby/fleet/etcd/etcd.env"
expect_ok "etcd.env and every key are 0600" in_c "[ \$(stat -c %a /root/.hobby/fleet/etcd/etcd.env) = 600 ] && for k in /root/.hobby/fleet/certs/*.key; do [ \$(stat -c %a \$k) = 600 ] || exit 1; done"

hdr "etcd, from outside the daemon, with etcdctl and the issued certificates"
CERTS=/root/.hobby/fleet/certs
ECTL="etcdctl --endpoints https://$MESH_IP:2379 --cacert /root/.hobby/fleet/authority/ca/fleet-ca.crt --dial-timeout 3s --command-timeout 5s"
as() { local who="$1"; shift; in_c "$ECTL --cert $CERTS/$who.crt --key $CERTS/$who.key $*"; }
# has <pattern> <who> args...: the command works and its output matches.
has() { local pattern="$1"; shift; as "$@" | tr '\n' ' ' | grep -q -- "$pattern"; }
expect_ok "endpoint health as root"                 as root endpoint health
expect_ok "one member, named authority"             has '^[0-9a-f]*, started, authority, https://' root member list
expect_ok "authentication is on"                    has 'Authentication Status: true' root auth status
expect_ok "users root and authority"                has 'authority root' root user list
expect_ok "the authority writes under /hobby/v1/"    as node-client put /hobby/v1/probe ok
expect_refused "the authority cannot write outside it" as node-client put /elsewhere x
expect_refused "the authority cannot add a user"      as node-client user add mallory --no-password
expect_refused "the listener certificate is no etcd user" as listener get /hobby/v1/probe
expect_ok "the daemon's client reads as authority (the probe and the fleet document)"  in_c "$DRIVE check node-client | grep -q '\"keys\":2'"
expect_ok "the peer port takes only the peer CA"    in_c "! curl -s --http1.1 --max-time 3 --cacert /root/.hobby/fleet/authority/ca/peer-ca.crt --cert $CERTS/root.crt --key $CERTS/root.key https://$MESH_IP:2380/members"
expect_ok "and answers the voter certificate"       in_c "curl -sS --http1.1 --max-time 3 --cacert /root/.hobby/fleet/authority/ca/peer-ca.crt --cert $CERTS/etcd-peer.crt --key $CERTS/etcd-peer.key https://$MESH_IP:2380/members 2>&1 | tee /work/members.txt | grep -q authority || { cat /work/members.txt; exit 1; }"

hdr "the mesh"
expect_ok "tailscaled is Running with the mesh IP" in_c "tailscale status --json | grep -q '\"BackendState\": \"Running\"' && tailscale ip -4 | grep -qx $MESH_IP"
expect_ok "Headscale lists the authority at that IP, under the fleet user" in_c "headscale nodes list -o json | grep -q '\"given_name\": \"authority\"' && headscale nodes list -o json | grep -q '\"$MESH_IP\"' && headscale users list -o json | grep -q '\"name\": \"fleet\"'"
expect_ok "its pre-auth key was single-use and is spent" in_c "headscale preauthkeys list -o json | grep -q '\"used\": true'"

hdr "a second init on a finished authority"
again="$(in_c "$DRIVE init acme $FLEET_HOST /work/pki/hs.crt /work/pki/hs.key" 2>/dev/null || true)"
if printf '%s' "$again" | grep -q 'every step of making it is done'; then pass "refused, nothing changed"; else fail "not refused: $again"; fi

hdr "the fleet document"
doc="$(in_c "$DRIVE document" 2>&1 || true)"
printf '%s\n' "$doc" > "$WORK/document.json"
if python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["accepted"] and d["sameAsLocal"] and d["epoch"]==1 and d["members"]==["authority:authority:"+sys.argv[2]] and d["forged"]=="signature", d' "$WORK/document.json" "$MESH_IP" 2>/dev/null; then
  pass "/hobby/v1/fleet verifies against the fleet CA: epoch 1, the authority its only member, the same as document.json, and a forged one refused :: $(cat "$WORK/document.json")"
else
  fail "the fleet document :: $doc"
fi
CLUSTER_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["etcdClusterId"])' "$WORK/document.json" 2>/dev/null || echo none)"
expect_ok "the document's etcdClusterId is etcd's cluster id ($CLUSTER_ID)" in_c "$ECTL --cert $CERTS/root.crt --key $CERTS/root.key endpoint status -w json | grep -q '\"cluster_id\":$CLUSTER_ID[,}]'"

hdr "etcd's space (the review of 2026-12-24, S7)"
expect_ok "etcd.env turns on auto-compaction by revision, keeping 1000" in_c "grep -qx \"ETCD_AUTO_COMPACTION_MODE='revision'\" /root/.hobby/fleet/etcd/etcd.env && grep -qx \"ETCD_AUTO_COMPACTION_RETENTION='1000'\" /root/.hobby/fleet/etcd/etcd.env"
expect_ok "and the running etcd read it" in_c "grep -q 'auto-compaction-mode\\\":\\\"revision' /work/logs/etcd.log"
space="$(in_c "$DRIVE space" 2>&1 || true)"
printf '%s\n' "$space" > "$WORK/space.json"
if python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["quiet"]["compacted"] is False and d["quiet"]["alarms"]==[], d; assert [a["alarm"] for a in d["raised"]]==["NOSPACE"], d; assert d["putWhileRaised"].startswith("refused") and "space" in d["putWhileRaised"], d; t=d["tended"]; assert t["alarms"]==["NOSPACE on authority"] and t["compacted"] and t["defragmented"]==[sys.argv[2]] and t["disarmed"]==["NOSPACE on authority"] and t["held"] is None, d; assert d["after"]==[] and d["putAfter"]=="taken", d' "$WORK/space.json" "$MESH_IP" 2>/dev/null; then
  pass "with NOSPACE raised a put is refused; tendIndexSpace compacts, defragments and disarms, and a put is taken again :: $(cut -c1-400 "$WORK/space.json")"
else
  fail "the authority clearing NOSPACE :: $space"
fi

hdr "the recovery key and the export"
expect_ok "the recovery key file is 0600 and holds one age identity" in_c "[ \$(stat -c %a /work/recovery.key) = 600 ] && grep -c '^AGE-SECRET-KEY-1' /work/recovery.key | grep -qx 1"
expect_refused "no AGE-SECRET-KEY anywhere on the authority's state" in_c "grep -rl AGE-SECRET-KEY /root/.hobby /etc/headscale /var/lib/headscale"
expect_ok "fleet.json keeps only the public half" in_c "grep -q '\"recoveryRecipient\": \"age1' /root/.hobby/fleet/authority/fleet.json"
exp="$(in_c "$DRIVE export /work/acme.tar.age" 2>&1 || true)"
if printf '%s' "$exp" | grep -q '"out":"/work/acme.tar.age"'; then pass "hobby fleet authority export :: $(printf '%s' "$exp" | cut -c1-160)"; else fail "export :: $exp"; fi
expect_ok "the export is 0600 and an age file" in_c "[ \$(stat -c %a /work/acme.tar.age) = 600 ] && head -c 21 /work/acme.tar.age | grep -q 'age-encryption.org/v1'"
expect_refused "nothing in it is readable without the key" in_c "grep -a -q 'PRIVATE KEY' /work/acme.tar.age"
expect_ok "the age command opens it with the recovery key" in_c "rm -rf /tmp/restore && mkdir /tmp/restore && age -d -i /work/recovery.key /work/acme.tar.age | tar -x -C /tmp/restore"
expect_ok "it holds both CA keys, the certificates, the document and the manifest" in_c "cd /tmp/restore && for f in manifest.json authority/ca/fleet-ca.key authority/ca/peer-ca.key authority/ca/peer-ca.crl authority/fleet.json certs/root.key document.json headscale/noise_private.key headscale/config.yaml tailscale/tailscaled.state etcd/snapshot.db; do [ -s \$f ] || { echo missing \$f; exit 1; }; done && cmp authority/ca/fleet-ca.key /root/.hobby/fleet/authority/ca/fleet-ca.key"
expect_ok "every file matches the manifest's sha256" in_c "cd /tmp/restore && bun -e 'const m=JSON.parse(require(\"fs\").readFileSync(\"manifest.json\",\"utf8\"));for(const f of m.files){const h=new Bun.CryptoHasher(\"sha256\").update(require(\"fs\").readFileSync(f.path)).digest(\"hex\");if(h!==f.sha256){console.log(\"bad\",f.path);process.exit(1)}}'"
expect_ok "the Headscale copy lists the authority's node" in_c "sqlite3 /tmp/restore/headscale/db.sqlite 'select given_name from nodes' | grep -qx authority"
expect_ok "the etcd snapshot passes etcdutl's check" in_c "etcdutl snapshot status /tmp/restore/etcd/snapshot.db -w table"
RESTORE_PORT=23799
expect_ok "the snapshot restores into an etcd that serves the fleet document" in_c "set -e; rm -rf /tmp/etcd-restored
  etcdutl snapshot restore /tmp/restore/etcd/snapshot.db --data-dir /tmp/etcd-restored --name restored --initial-cluster restored=http://127.0.0.1:23800 --initial-advertise-peer-urls http://127.0.0.1:23800 >/dev/null 2>&1
  cd /tmp/restore; nohup etcd --name restored --data-dir /tmp/etcd-restored --listen-client-urls https://$MESH_IP:$RESTORE_PORT --advertise-client-urls https://$MESH_IP:$RESTORE_PORT --listen-peer-urls http://127.0.0.1:23800 --initial-advertise-peer-urls http://127.0.0.1:23800 --initial-cluster restored=http://127.0.0.1:23800 --cert-file certs/etcd-server.crt --key-file certs/etcd-server.key --trusted-ca-file authority/ca/fleet-ca.crt --client-cert-auth > /work/logs/etcd-restored.log 2>&1 &
  echo \$! > /run/hobby-test/etcd-restored.pid
  for i in \$(seq 1 30); do etcdctl --endpoints https://$MESH_IP:$RESTORE_PORT --cacert authority/ca/fleet-ca.crt --cert certs/root.crt --key certs/root.key get /hobby/v1/fleet --print-value-only 2>/dev/null > /tmp/restored.jwt && [ -s /tmp/restored.jwt ] && break; sleep 1; done
  [ \"\$(tr -d '\n' < /tmp/restored.jwt)\" = \"\$(bun -e 'console.log(JSON.parse(require(\"fs\").readFileSync(\"/root/.hobby/fleet/document.json\",\"utf8\")).jwt)')\" ]
  kill \$(cat /run/hobby-test/etcd-restored.pid)"
expect_ok "an export over an existing file is refused" in_c "$DRIVE export /work/acme.tar.age | grep -q 'already exists'"

hdr "authority mode: the daemon from hobby.service, on a box with no Docker"
expect_refused "there is no docker on this box" in_c "command -v docker"
expect_ok "hobby.service sets HOBBY_FLEET_ROLE=authority" in_c "grep -qx 'Environment=HOBBY_FLEET_ROLE=authority' /etc/systemd/system/hobby.service"
in_c "printf '#!/bin/sh\nexec bun /repo/packages/cli/bin/hobby.js \"\$@\"\n' > /usr/local/bin/hobby && chmod 755 /usr/local/bin/hobby"
in_c "$DRIVE start hobby"
if in_c "for i in \$(seq 1 40); do grep -q 'authority mode, the fleet listener answers at https://$MESH_IP:7438' /work/logs/hobby.log && exit 0; sleep 0.5; done; exit 1"; then
  pass "the daemon started in authority mode with the fleet listener at https://$MESH_IP:7438"
else
  fail "the daemon in authority mode :: $(in_c 'tail -n 15 /work/logs/hobby.log' 2>&1 | tr '\n' ' ')"
fi
expect_ok "the control socket answers" in_c "curl -sf --unix-socket /root/.hobby/hobby.sock http://hobby/v1/health"
expect_ok "hobby new is refused: an authority holds no projects" in_c "HOBBY_HOME=/root/.hobby hobby new shop 2>&1 | grep -q 'an authority holds no projects'"
for port in 5432 7432 7433 7434; do
  expect_refused "nothing listens on $port (no proxy, API, router or queue endpoint)" in_c "exec 3<>/dev/tcp/127.0.0.1/$port"
done
FL="https://$MESH_IP:7438/v1/fleet/health"
CURL="curl -sS --max-time 5 --cacert /root/.hobby/fleet/authority/ca/fleet-ca.crt -o /tmp/fl.json -w %{http_code}"
expect_ok "the listener answers the authority's client certificate" in_c "c=\$($CURL --cert $CERTS/node-client.crt --key $CERTS/node-client.key $FL); echo \$c \$(cat /tmp/fl.json); [ \$c = 200 ] && grep -q '\"caller\":\"authority\"' /tmp/fl.json"
expect_ok "and refuses the root certificate (not a member's) with 403" in_c "[ \$($CURL --cert $CERTS/root.crt --key $CERTS/root.key $FL) = 403 ]"
expect_ok "and the listener certificate (serverAuth only) with 403" in_c "[ \$($CURL --cert $CERTS/listener.crt --key $CERTS/listener.key $FL) = 403 ]"
expect_ok "and the etcd server certificate (clientAuth, but not listed) with 403" in_c "[ \$($CURL --cert $CERTS/etcd-server.crt --key $CERTS/etcd-server.key $FL) = 403 ]"
expect_ok "and a certificate from another CA with 403" in_c "[ \$($CURL --cert /work/pki/hs.crt --key /work/pki/hs.key $FL) = 403 ]"
expect_ok "and no certificate with 401" in_c "[ \$($CURL $FL) = 401 ]"
expect_refused "the listener is on the mesh address only" in_c "exec 3<>/dev/tcp/127.0.0.1/7438"
log "the daemon's log:"; in_c "tail -n 25 /work/logs/hobby.log" | sed "s/^/    /"
in_c "$DRIVE stop hobby"

in_c 'kill $(cat /run/hobby-test/*.pid) 2>/dev/null || true'
summary
