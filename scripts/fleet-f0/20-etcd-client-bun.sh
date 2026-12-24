#!/usr/bin/env bash
#
# F0 items 3 and 4 through the client the daemon would use: the etcd3 npm
# package (@grpc/grpc-js) and etcd's HTTP/JSON gateway with fetch, both under
# Bun 1.3.5, over mutual TLS. Also the lease behaviour of the create flow in
# spec F4 "Creating a project".
#
# Runs once per key algorithm in ALGS (default: the spec's ed25519, then ec
# for ECDSA P-256), each against a fresh etcd and fresh certificates.
#
#   ./scripts/fleet-f0/20-etcd-client-bun.sh
#   TTL=10 ./scripts/fleet-f0/20-etcd-client-bun.sh   # shorter create lease, quicker run
#   ALGS=ec ./scripts/fleet-f0/20-etcd-client-bun.sh

F0_SUITE=bun
. "$(dirname "$0")/lib.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"
TTL="${TTL:-60}"
ALGS="${ALGS:-ed25519 ec}"

runbun() { # runbun <mode> [extra docker args]
  local mode="$1"; shift
  docker run --rm --name "$(cname "bun-$mode-$RANDOM")" --network "$NET" \
    -v "$WORK/bun:/app" -v "$WORK/pki:/pki:ro" -w /app \
    -e ETCD=https://auth:2379 -e PKI=/pki -e NODE=node-a -e OTHER=node-b -e MODE="$mode" -e TTL="$TTL" "$@" \
    "$BUN_IMAGE" bun run client-check.ts
}

one_alg() {
  KEY_ALG="$1"
  hdr "[$KEY_ALG] setup: etcd $ETCD_VERSION, $BUN_IMAGE, etcd3 $ETCD3_NPM_VERSION"
  rm -rf "$WORK/pki" "$WORK/bun"
  cleanup_docker; docker network create "$NET" >/dev/null
  etcd_pki auth
  mkcert fleet-ca node-a node-a client
  mkcert fleet-ca node-b node-b client
  start_etcd auth "auth=https://auth:2380" new
  wait_healthy auth
  etcd_auth auth node-a node-b
  mkdir -p "$WORK/bun"
  cp "$HERE/bun/package.json" "$HERE/bun/client-check.ts" "$WORK/bun/"
  docker run --rm --name "$(cname install)" -v "$WORK/bun:/app" -w /app "$BUN_IMAGE" bun install --silent
  log "@grpc/grpc-js $(sed -n 's/.*"version": "\(.*\)".*/\1/p' "$WORK/bun/node_modules/@grpc/grpc-js/package.json" | head -1)"

  if ! runbun tls; then
    fail "[$KEY_ALG] Bun cannot complete a TLS handshake with etcd; every client check is skipped for this algorithm"
    return 0
  fi
  pass "[$KEY_ALG] TLS handshake from Bun"
  local m
  for m in grpc gateway lost; do
    if runbun "$m"; then pass "[$KEY_ALG] $m checks"; else fail "[$KEY_ALG] $m checks (see above)"; fi
  done

  hdr "[$KEY_ALG] daemon dies right after step 1 (process exits, keepalive stops)"
  runbun die -e NAME=died1
  local t0 elapsed; t0=$(date +%s)
  while ectl root auth get /hobby/v1/names/died1 | grep -q died1; do
    [ $(( $(date +%s) - t0 )) -gt $(( TTL + 30 )) ] && break
    sleep 1
  done
  elapsed=$(( $(date +%s) - t0 ))
  if ectl root auth get --prefix /hobby/v1/ | grep -q died1; then
    fail "[$KEY_ALG] reservation still present ${elapsed} s after the process died"
  else
    pass "[$KEY_ALG] reservation (names/ and project key) gone within ${elapsed} s of the process dying (TTL $TTL)"
  fi
}

setup
for a in $ALGS; do one_alg "$a"; done
summary
