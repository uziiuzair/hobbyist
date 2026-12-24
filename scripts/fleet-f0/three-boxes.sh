#!/usr/bin/env bash
#
# Three real Ubuntu 24.04 containers on one Docker network, installed by
# scripts/fleet-install.sh, with the fleet made and the authority's daemon
# running: what 80-voters-in-docker.sh and 90-index-in-docker.sh both start
# from. Sourced after F0_SUITE and lib.sh; never run directly. The comments
# at the top of 80-voters-in-docker.sh say what each part is.
#
# (95-leave-in-docker.sh starts from it too.)
#
# Leaves: A, NA, NB (container names); in_a, in_na, in_nb (run in one);
# A_MESH; DRIVE; two unused invites at /work/invite-a.token and -b.token.

KEY_ALG=ec
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
BUN_VERSION="${BUN_VERSION:-1.3.14}"
FLEET_HOST="auth.fleet.test"
CACHE="${FLEET_RELEASE_CACHE:-$HOME/.cache/hobby-fleet-releases}"
BASE_IMAGE="hobby-f0-ubuntu-fleet:24.04"
[ -f "$REPO/packages/cli/dist/src/daemon/fleet/voters.js" ] || { echo "build the tree first: npx tsc --build"; exit 2; }
command -v python3 >/dev/null || { echo "needs python3 for JSON"; exit 2; }
command -v bun >/dev/null || { echo "needs bun on the host to read the pinned releases"; exit 2; }

hdr "the pinned releases, cached on the host in $CACHE"
case "$(docker info --format '{{.Architecture}}')" in
  aarch64|arm64) ARCH=aarch64 ;;
  x86_64|amd64) ARCH=x86_64 ;;
  *) echo "unknown Docker architecture"; exit 2 ;;
esac
eval "$(bun "$REPO/packages/cli/src/daemon/fleet/install-files.ts" pins Linux "$ARCH")"
mkdir -p "$CACHE"
for trio in "$HEADSCALE_URL|$HEADSCALE_FILE|$HEADSCALE_SHA256" "$ETCD_URL|$ETCD_FILE|$ETCD_SHA256" "$TAILSCALE_URL|$TAILSCALE_FILE|$TAILSCALE_SHA256"; do
  IFS='|' read -r url file sum <<<"$trio"
  if [ ! -f "$CACHE/$file" ] || [ "$(shasum -a 256 "$CACHE/$file" | cut -d' ' -f1)" != "$sum" ]; then
    curl -fsSL --retry 5 -o "$CACHE/$file.part" "$url" && mv "$CACHE/$file.part" "$CACHE/$file"
  fi
  if [ "$(shasum -a 256 "$CACHE/$file" | cut -d' ' -f1)" = "$sum" ]; then log "$file matches its pinned sha256"; else echo "  $file does not match its pinned sha256"; rm -f "$CACHE/$file"; exit 1; fi
done

hdr "a base image with the packages every box needs (built once, then cached by Docker)"
docker build -q -t "$BASE_IMAGE" - >/dev/null <<'EOF'
FROM ubuntu:24.04
RUN export DEBIAN_FRONTEND=noninteractive && apt-get update -qq && apt-get install -y -qq curl ca-certificates unzip iptables openssl python3 >/dev/null && rm -rf /var/lib/apt/lists/*
EOF
log "$BASE_IMAGE"
[ -f "$CACHE/bun-$BUN_VERSION-$ARCH" ] || docker run --rm --entrypoint cat "oven/bun:$BUN_VERSION" /usr/local/bin/bun > "$CACHE/bun-$BUN_VERSION-$ARCH"

setup
if [ "${KEEP_CONTAINERS:-0}" = 1 ]; then KEEP_TMP=1; cleanup_docker() { echo "kept the containers by the $(cname '') prefix"; }; fi

hdr "setup: three containers with a TUN device, Headscale's certificate from a throwaway CA"
mkca hs-ca hobby-test-hs-ca
mkcert hs-ca hs "$FLEET_HOST" server "$FLEET_HOST"
chmod 644 "$WORK/pki/hs.key"
A="$(cname authority)"; NA="$(cname node-a)"; NB="$(cname node-b)"
for pair in "$A:authority" "$NA:box-a" "$NB:box-b"; do
  c="${pair%%:*}"; h="${pair##*:}"
  mkdir -p "$WORK/logs-$h"
  # --init: services started by the systemctl stand-in outlive the bun that
  # started them, and a PID 1 that reaps leaves no defunct etcd behind.
  docker run -d --init --name "$c" --hostname "$h" --network "$NET" \
    --cap-add NET_ADMIN --device /dev/net/tun \
    --sysctl net.ipv4.ip_unprivileged_port_start=0 \
    -v "$REPO:/repo:ro" -v "$WORK:/work" -v "$CACHE:/cache:ro" \
    "$BASE_IMAGE" sleep infinity >/dev/null
done
in_a()  { docker exec -e SERVICE_LOGS=/work/logs-authority "$A" bash -c "$1"; }
in_na() { docker exec -e SERVICE_LOGS=/work/logs-box-a "$NA" bash -c "$1"; }
in_nb() { docker exec -e SERVICE_LOGS=/work/logs-box-b "$NB" bash -c "$1"; }
A_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$A")"
DRIVE="cd /work && bun /repo/scripts/fleet-f0/authority/drive-init.mjs"

prepare() {
  local run="$1" logs="$2"
  $run "cp /work/pki/hs-ca.crt /usr/local/share/ca-certificates/hobby-test-hs-ca.crt && update-ca-certificates >/dev/null 2>&1"
  $run "install -m 0755 /cache/bun-$BUN_VERSION-$ARCH /usr/local/bin/bun"
  $run "printf '#!/bin/sh\nexec bun /repo/packages/cli/bin/hobby.js \"\$@\"\n' > /usr/local/bin/hobby && chmod 755 /usr/local/bin/hobby"
  # systemctl, for a container with no systemd: each unit's ExecStart run by
  # drive-init.mjs, `cat` the unit as installed.
  $run "cat > /usr/local/bin/systemctl <<'SH'
#!/bin/sh
export SERVICE_LOGS=$logs
name() { case \"\$1\" in hobby-etcd.service) echo etcd ;; *) echo \"\${1%.service}\" ;; esac; }
drive() { cd /work && exec bun /repo/scripts/fleet-f0/authority/drive-init.mjs \"\$@\"; }
case \"\$1\" in
  cat) for d in /etc/systemd/system /usr/lib/systemd/system /lib/systemd/system; do [ -f \"\$d/\$2\" ] && exec cat \"\$d/\$2\"; done; exit 1 ;;
  enable) [ \"\$2\" = --now ] && drive start \"\$(name \"\$3\")\"; exit 0 ;;
  start|stop|restart) drive \"\$1\" \"\$(name \"\$2\")\" ;;
  *) exit 0 ;;
esac
SH
chmod 755 /usr/local/bin/systemctl"
}
prepare in_a /work/logs-authority
prepare in_na /work/logs-box-a
prepare in_nb /work/logs-box-b
in_a "echo '127.0.0.1 $FLEET_HOST' >> /etc/hosts"
in_na "echo '$A_IP $FLEET_HOST' >> /etc/hosts"
in_nb "echo '$A_IP $FLEET_HOST' >> /etc/hosts"

INSTALL_ENV='set -euo pipefail; REPO_DIR=/repo; export HOBBY_HOME=/root/.hobby FLEET_CACHE=/cache
  step() { printf "==> %s\n" "$1"; }; note() { printf "    %s\n" "$1"; }; ok() { printf "    %s\n" "$1"; }
  die() { printf "error: %s\n%s\n" "$1" "${2:-}" >&2; exit 1; }; have() { command -v "$1" >/dev/null 2>&1; }
  . /repo/scripts/fleet-install.sh'

hdr "install.sh's fleet half on all three, from the cache"
expect_ok "fleet_install authority, taking the releases from the cache" in_a "$INSTALL_ENV; fleet_install authority > /work/install-authority.log; grep -q 'taking etcd-v.* from /cache' /work/install-authority.log"
expect_ok "fleet_install node on box-a" in_na "$INSTALL_ENV; fleet_install node >/dev/null"
expect_ok "fleet_install node on box-b" in_nb "$INSTALL_ENV; fleet_install node >/dev/null"
expect_ok "hobby-etcd.service reads etcd.env, with no --config-file" in_na "grep -qx 'EnvironmentFile=/root/.hobby/fleet/etcd/etcd.env' /etc/systemd/system/hobby-etcd.service && ! grep -q -- --config-file /etc/systemd/system/hobby-etcd.service"

hdr "the authority: fleet init, then its daemon in authority mode"
init="$(in_a "$DRIVE init acme $FLEET_HOST /work/pki/hs.crt /work/pki/hs.key" 2>"$WORK/init.err" || true)"
printf '%s\n' "$init" > "$WORK/init.json"
python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["etcd"]["authEnabled"]' "$WORK/init.json" 2>/dev/null && pass "fleet init" || { fail "fleet init :: $init $(tail -n 5 "$WORK/init.err")"; summary; exit 1; }
A_MESH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["mesh"]["ip"])' "$WORK/init.json")"
in_a "$DRIVE start hobby"
in_a "for i in \$(seq 1 60); do grep -q 'the fleet listener answers at' /work/logs-authority/hobby.log && exit 0; sleep 0.5; done; exit 1" \
  && pass "the authority daemon serves the fleet listener" || { fail "the authority daemon :: $(in_a 'tail -n 15 /work/logs-authority/hobby.log' | tr '\n' ' ')"; summary; exit 1; }
expect_ok "the authority's etcd was started from etcd.env, with the peer list as ETCD_PEER_CRL_FILE" in_a "grep -qx \"ETCD_PEER_CRL_FILE='/root/.hobby/fleet/etcd/peer.crl'\" /root/.hobby/fleet/etcd/etcd.env && ! [ -e /root/.hobby/fleet/etcd/etcd.conf.yml ] && grep -q 'crl-file = /root/.hobby/fleet/etcd/peer.crl' /work/logs-authority/etcd.log"

hdr "two invites"
for n in a b; do
  expect_ok "hobby fleet invite for box-$n" in_a "HOBBY_HOME=/root/.hobby hobby fleet invite --out /work/invite-$n.token"
done
