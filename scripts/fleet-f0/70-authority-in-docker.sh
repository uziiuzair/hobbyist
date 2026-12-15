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

in_c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq curl ca-certificates unzip iptables >/dev/null' \
  || { fail "apt-get in the container"; summary; exit 1; }
in_c "cp /work/pki/hs-ca.crt /usr/local/share/ca-certificates/hobby-test-hs-ca.crt && update-ca-certificates >/dev/null 2>&1 && echo '127.0.0.1 $FLEET_HOST' >> /etc/hosts"
in_c "set -e; a=\$(uname -m); case \$a in x86_64) b=x64;; aarch64) b=aarch64;; esac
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
expect_ok "hobby-etcd.service reads the config file" in_c "grep -qx 'ExecStart=/usr/local/bin/etcd --config-file /root/.hobby/fleet/etcd/etcd.conf.yml' /etc/systemd/system/hobby-etcd.service"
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
expect_ok "etcd was started from the unit with the generated config" in_c "grep -qx '/usr/local/bin/etcd --config-file /root/.hobby/fleet/etcd/etcd.conf.yml' /work/logs/etcd.cmd"
expect_ok "Headscale runs as its own user" in_c "grep -q '^runuser -u headscale -- /usr/bin/headscale serve' /work/logs/headscale.cmd"
expect_ok "Headscale's config names https://$FLEET_HOST" in_c "grep -qx 'server_url: \"https://$FLEET_HOST\"' /etc/headscale/config.yaml"
expect_ok "the TLS key is 0640 root:headscale" in_c "stat -c '%a %U %G' /etc/headscale/tls/server.key | grep -qx '640 root headscale'"
expect_ok "etcd listens on the mesh address only" in_c "grep -qx 'listen-client-urls: \"https://$MESH_IP:2379\"' /root/.hobby/fleet/etcd/etcd.conf.yml"
expect_ok "the config file and every key are 0600" in_c "[ \$(stat -c %a /root/.hobby/fleet/etcd/etcd.conf.yml) = 600 ] && for k in /root/.hobby/fleet/certs/*.key; do [ \$(stat -c %a \$k) = 600 ] || exit 1; done"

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
expect_ok "the daemon's client reads as authority"  in_c "$DRIVE check node-client | grep -q '\"keys\":1'"
expect_ok "the peer port takes only the peer CA"    in_c "! curl -s --http1.1 --max-time 3 --cacert /root/.hobby/fleet/authority/ca/peer-ca.crt --cert $CERTS/root.crt --key $CERTS/root.key https://$MESH_IP:2380/members"
expect_ok "and answers the voter certificate"       in_c "curl -sS --http1.1 --max-time 3 --cacert /root/.hobby/fleet/authority/ca/peer-ca.crt --cert $CERTS/etcd-peer.crt --key $CERTS/etcd-peer.key https://$MESH_IP:2380/members 2>&1 | tee /work/members.txt | grep -q authority || { cat /work/members.txt; exit 1; }"

hdr "the mesh"
expect_ok "tailscaled is Running with the mesh IP" in_c "tailscale status --json | grep -q '\"BackendState\": \"Running\"' && tailscale ip -4 | grep -qx $MESH_IP"
expect_ok "Headscale lists the authority at that IP, under the fleet user" in_c "headscale nodes list -o json | grep -q '\"given_name\": \"authority\"' && headscale nodes list -o json | grep -q '\"$MESH_IP\"' && headscale users list -o json | grep -q '\"name\": \"fleet\"'"
expect_ok "its pre-auth key was single-use and is spent" in_c "headscale preauthkeys list -o json | grep -q '\"used\": true'"

hdr "a second init on a finished authority"
again="$(in_c "$DRIVE init acme $FLEET_HOST /work/pki/hs.crt /work/pki/hs.key" 2>/dev/null || true)"
if printf '%s' "$again" | grep -q 'every step of making it is done'; then pass "refused, nothing changed"; else fail "not refused: $again"; fi

in_c 'kill $(cat /run/hobby-test/*.pid) 2>/dev/null || true'
summary
