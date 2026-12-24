#!/usr/bin/env bash
#
# Shared helpers for the F0 local checks (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
# section F0). Sourced by every test script in this folder; never run directly.
#
# Everything runs in Docker. Every container and network is named with the
# hobby-f0- prefix and is removed on exit. Throwaway certificates live in a
# temp dir that is deleted on exit (set KEEP_TMP=1 to keep it for debugging).

set -euo pipefail

# Pinned versions. The spec pins none for etcd; the prior-art note names the
# v3.6 and v3.7 lines, so the default is v3.6 and ETCD_VERSION can move it.
ETCD_VERSION="${ETCD_VERSION:-v3.6.17}"
ETCD_IMAGE="${ETCD_IMAGE:-gcr.io/etcd-development/etcd:${ETCD_VERSION}}"
HEADSCALE_IMAGE="${HEADSCALE_IMAGE:-headscale/headscale:v0.29.7}"
TAILSCALE_IMAGE="${TAILSCALE_IMAGE:-tailscale/tailscale:v1.104.7}"
BUN_IMAGE="${BUN_IMAGE:-oven/bun:1.3.5}"
OPENSSL_IMAGE="${OPENSSL_IMAGE:-alpine/openssl:latest}"
ETCD3_NPM_VERSION="${ETCD3_NPM_VERSION:-1.1.2}"

# Key algorithm for the throwaway CAs. The spec says Ed25519 (F1 step 3).
# KEY_ALG=ec switches to ECDSA P-256 to isolate algorithm problems.
KEY_ALG="${KEY_ALG:-ed25519}"

PREFIX="hobby-f0"
NET="${PREFIX}-net-${F0_SUITE:-x}"

PASS=0
FAIL=0
NOTE=0

log()  { printf '  %s\n' "$*"; }
hdr()  { printf '\n== %s\n' "$*"; }
pass() { PASS=$((PASS + 1)); printf '  PASS  %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
note() { NOTE=$((NOTE + 1)); printf '  NOTE  %s\n' "$*"; }

# expect_ok "label" cmd...   passes when cmd exits 0
expect_ok() {
  local label="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then pass "$label${out:+ :: $(printf '%s' "$out" | grep -v '"level"' | tail -n 1 | cut -c1-140)}"; else fail "$label :: $(printf '%s' "$out" | tail -n 2 | tr '\n' ' ')"; fi
}

# expect_refused "label" cmd...   passes when cmd exits non-zero
expect_refused() {
  local label="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then fail "$label (was allowed) :: $(printf '%s' "$out" | tail -n 1)"; else pass "$label :: $(printf '%s' "$out" | tail -n 1 | cut -c1-160)"; fi
}

summary() {
  printf '\n-- %s: %d passed, %d failed, %d notes (etcd %s, key %s)\n' \
    "${F0_SUITE:-suite}" "$PASS" "$FAIL" "$NOTE" "$ETCD_VERSION" "$KEY_ALG"
  [ "$FAIL" -eq 0 ]
}

# ---------------------------------------------------------------------------
# Lifecycle

cleanup_docker() {
  local ids
  ids="$(docker ps -aq --filter "name=^${PREFIX}-${F0_SUITE:-x}-" 2>/dev/null || true)"
  [ -n "$ids" ] && docker rm -f $ids >/dev/null 2>&1 || true
  ids="$(docker ps -aq --filter "network=$NET" 2>/dev/null || true)"
  [ -n "$ids" ] && docker rm -f $ids >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  local n
  for n in ${EXTRA_NETS:-}; do docker network rm "$n" >/dev/null 2>&1 || true; done
}

setup() {
  cleanup_docker
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/hobby-f0.XXXXXX")"; export WORK
  chmod 700 "$WORK"
  trap teardown EXIT
  docker network create "$NET" >/dev/null
}

teardown() {
  local rc=$?
  cleanup_docker
  if [ "${KEEP_TMP:-0}" = 1 ]; then echo "kept $WORK"; else rm -rf "$WORK"; fi
  exit $rc
}

cname() { printf '%s-%s-%s' "$PREFIX" "${F0_SUITE:-x}" "$1"; }

# ---------------------------------------------------------------------------
# Certificates (openssl in a container, written to $WORK/pki)

ossl() { docker run --rm -u "$(id -u):$(id -g)" -v "$WORK/pki:/pki" -w /pki "$OPENSSL_IMAGE" "$@"; }

genkey() { # genkey <file>
  if [ "$KEY_ALG" = ed25519 ]; then ossl genpkey -algorithm ed25519 -out "$1" 2>/dev/null
  else ossl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; fi
}

mkca() { # mkca <name> <cn>
  mkdir -p "$WORK/pki"
  genkey "$1.key"
  ossl req -x509 -new -key "$1.key" -subj "/CN=$2" -days 2 -out "$1.crt" \
    -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign >/dev/null 2>&1
  # A minimal openssl ca database, for revocation lists.
  mkdir -p "$WORK/pki/$1.db"; : > "$WORK/pki/$1.db/index.txt"; echo 1000 > "$WORK/pki/$1.db/crlnumber"
  cat > "$WORK/pki/$1.cnf" <<EOF
[ ca ]
default_ca = d
[ d ]
database = /pki/$1.db/index.txt
crlnumber = /pki/$1.db/crlnumber
default_md = default
default_crl_days = 1
EOF
}

# mkcert <ca> <name> <cn> <eku> [san-hosts comma separated]
# eku: client | server | both
mkcert() {
  local ca="$1" name="$2" cn="$3" eku="$4" sans="${5:-}"
  local ext="$WORK/pki/$name.ext" ekus
  case "$eku" in client) ekus=clientAuth;; server) ekus=serverAuth;; both) ekus=serverAuth,clientAuth;; esac
  {
    echo "basicConstraints=critical,CA:FALSE"
    echo "keyUsage=critical,digitalSignature"
    echo "extendedKeyUsage=$ekus"
    if [ -n "$sans" ]; then
      local s list="" i=0
      IFS=, read -ra arr <<< "$sans"
      for s in "${arr[@]}"; do
        i=$((i + 1))
        if [[ "$s" =~ ^[0-9.]+$ ]]; then list="${list:+$list,}IP:$s"; else list="${list:+$list,}DNS:$s"; fi
      done
      echo "subjectAltName=$list"
    fi
  } > "$ext"
  genkey "$name.key"
  ossl req -new -key "$name.key" -subj "/CN=$cn" -out "$name.csr" >/dev/null 2>&1
  ossl x509 -req -in "$name.csr" -CA "$ca.crt" -CAkey "$ca.key" -CAcreateserial \
    -days 1 -extfile "$name.ext" -out "$name.crt" >/dev/null 2>&1
  chmod 600 "$WORK/pki/$name.key"
}

# revoke <ca> <name>, then regenerate <ca>.crl.pem
revoke() {
  ossl ca -config "$1.cnf" -revoke "$2.crt" -keyfile "$1.key" -cert "$1.crt" >/dev/null 2>&1
  mkcrl "$1"
}
# etcd v3.6 parses the list with x509.ParseRevocationList, which takes DER
# only: a PEM file is "malformed crl" and every peer connection is refused.
# So the list etcd loads is <ca>.crl (DER); <ca>.crl.pem is kept beside it.
# CRL_HOURS sets nextUpdate (default 24 h).
mkcrl() {
  ossl ca -config "$1.cnf" -gencrl -keyfile "$1.key" -cert "$1.crt" $( [ -n "${CRL_SEC:-}" ] && echo "-crlsec $CRL_SEC" || echo "-crlhours 24" ) -out "$1.crl.pem" >/dev/null 2>&1
  ossl crl -in "$1.crl.pem" -outform DER -out "$1.crl.tmp" >/dev/null 2>&1
  mv "$WORK/pki/$1.crl.tmp" "$WORK/pki/$1.crl"
}

# ---------------------------------------------------------------------------
# etcd

# etcdctl inside a throwaway container on the suite network, as a given cert.
# ectl <certname> <endpoint-host> args...
ectl() {
  local who="$1" host="$2"; shift 2
  docker run --rm ${ECTL_DETACH:+-d} ${ECTL_STDIN:+-i} --name "$(cname "ctl-$$-$RANDOM$RANDOM")" --network "$NET" -v "$WORK/pki:/pki:ro" --entrypoint etcdctl "$ETCD_IMAGE" \
    --endpoints "https://$host:2379" --cacert /pki/fleet-ca.crt \
    --cert "/pki/$who.crt" --key "/pki/$who.key" --dial-timeout 3s --command-timeout 5s "$@"
}

wait_healthy() { # wait_healthy <host> [cert]
  local i
  for i in $(seq 1 60); do
    if ectl "${2:-root}" "$1" endpoint health >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "etcd on $1 never became healthy" >&2
  docker logs --tail 30 "$(cname "$1")" >&2 || true
  return 1
}

# Certificates every etcd suite needs: a fleet CA (client and server certs) and
# a separate peer CA (voter peer certs, common name hobby-voter), as F1 step 3
# and F3 describe. Members are named by host.
etcd_pki() { # etcd_pki host...
  mkca fleet-ca hobby-fleet-ca
  mkca peer-ca hobby-peer-ca
  local h
  for h in "$@"; do
    mkcert fleet-ca "server-$h" "$h" both "$(cname "$h"),$h,localhost,127.0.0.1"
    mkcert peer-ca "peer-$h" hobby-voter both "$(cname "$h"),$h"
  done
  mkcert fleet-ca root root client
  mkcrl peer-ca
}

# start_etcd <host> <initial-cluster> <state new|existing> [extra etcd flags...]
start_etcd() {
  local h="$1" cluster="$2" state="$3"; shift 3
  local n; n="$(cname "$h")"
  docker rm -f "$n" >/dev/null 2>&1 || true
  local datamount=()
  if [ "${ETCD_BIND_DATA:-0}" = 1 ]; then mkdir -p "$WORK/data/$h"; datamount=(-v "$WORK/data/$h:/var/lib/etcd"); fi
  docker run -d --name "$n" --network "$NET" --network-alias "$h" \
    -v "$WORK/pki:/pki:ro" ${datamount[@]+"${datamount[@]}"} "$ETCD_IMAGE" etcd \
    --name "$h" --data-dir "/var/lib/etcd" \
    --listen-client-urls https://0.0.0.0:2379 --advertise-client-urls "https://$h:2379" \
    --listen-peer-urls https://0.0.0.0:2380 --initial-advertise-peer-urls "https://$h:2380" \
    --initial-cluster "$cluster" --initial-cluster-state "$state" \
    --cert-file "/pki/server-$h.crt" --key-file "/pki/server-$h.key" \
    --trusted-ca-file /pki/fleet-ca.crt --client-cert-auth \
    --peer-cert-file "/pki/peer-$h.crt" --peer-key-file "/pki/peer-$h.key" \
    --peer-trusted-ca-file /pki/peer-ca.crt --peer-client-cert-auth \
    --peer-cert-allowed-cn hobby-voter --peer-crl-file "/pki/${PEER_CRL_FILE:-peer-ca.crl}" \
    "$@" >/dev/null
}

# Enable auth with the users and roles of F3: root, authority, and one
# node-<id> user per argument.
etcd_auth() { # etcd_auth <host> node-id...
  local h="$1"; shift
  ectl root "$h" user add root --no-password >/dev/null
  ectl root "$h" user grant-role root root >/dev/null
  ectl root "$h" role add authority >/dev/null
  ectl root "$h" role grant-permission authority --prefix readwrite /hobby/v1/ >/dev/null
  ectl root "$h" user add authority --no-password >/dev/null
  ectl root "$h" user grant-role authority authority >/dev/null
  local id
  for id in "$@"; do
    ectl root "$h" role add "$id" >/dev/null
    ectl root "$h" role grant-permission "$id" --prefix read /hobby/v1/ >/dev/null
    ectl root "$h" role grant-permission "$id" --prefix readwrite "/hobby/v1/nodes/$id/" >/dev/null
    ectl root "$h" role grant-permission "$id" --prefix readwrite /hobby/v1/names/ >/dev/null
    ectl root "$h" user add "$id" --no-password >/dev/null
    ectl root "$h" user grant-role "$id" "$id" >/dev/null
  done
  ectl root "$h" auth enable >/dev/null
}

export -f ectl cname
export ETCD_IMAGE PREFIX NET F0_SUITE
