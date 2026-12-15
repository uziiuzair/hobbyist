#!/usr/bin/env bash
#
# The daemon's certificate code in a compiled Bun binary, and its output
# against real etcd. Fleet F1a: packages/cli/src/daemon/fleet/ca.ts and
# ca-store.ts, built on @peculiar/x509.
#
#   1. bun build --compile bun/x509-issue.ts with the host's Bun ($BUN,
#      default ~/.bun/bin/bun), run the binary from a folder with no
#      node_modules, and check what it wrote with openssl.
#   2. The same inside each image in BUN_IMAGES (default oven/bun:1.3.14,
#      the version install.sh pins), as a Linux binary. BUN_IMAGES= skips it.
#   3. etcd $ETCD_VERSION on the certificates from step 1: a client with the
#      root and a node certificate over mutual TLS, no `incompatible key usage`
#      from the server certificate, the DER revocation list loaded, and on
#      the peer port a valid voter answered and a revoked one refused.
#
# Needs a built tree (`npm run build`, or `npx tsc --build`) for @hobby.sh/core,
# openssl on the host or in Docker, and Docker for steps 2 and 3.

F0_SUITE=x509
. "$(dirname "$0")/lib.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
BUN="${BUN:-$HOME/.bun/bin/bun}"
BUN_IMAGES="${BUN_IMAGES-oven/bun:1.3.14}"
CURL_IMAGE="${CURL_IMAGE:-curlimages/curl:8.11.1}"
SUBNET_PREFIX="${SUBNET_PREFIX:-172.31.250}"
AUTH_IP="$SUBNET_PREFIX.200"
GOOD_IP="$SUBNET_PREFIX.201"
BAD_IP="$SUBNET_PREFIX.202"

if [ ! -f "$ROOT/packages/core/dist/src/index.js" ]; then
  echo "packages/core is not built; run npx tsc --build first" >&2
  exit 2
fi

# osl <pki dir> args...: openssl with the PKI folder as working directory.
osl() {
  local dir="$1"; shift
  if command -v openssl >/dev/null 2>&1; then (cd "$dir" && openssl "$@")
  else docker run --rm -u "$(id -u):$(id -g)" -v "$dir:/pki" -w /pki "$OPENSSL_IMAGE" "$@"; fi
}

# check_pki <label> <home>: what the binary wrote, through openssl.
check_pki() {
  local label="$1" pki="$2/pki"
  expect_ok "[$label] etcd server certificate verifies against the fleet CA, as a server" osl "$pki" verify -purpose sslserver -CAfile fleet-ca.crt server-auth.crt
  expect_ok "[$label] etcd server certificate also verifies as a client" osl "$pki" verify -purpose sslclient -CAfile fleet-ca.crt server-auth.crt
  expect_ok "[$label] root certificate verifies as a client" osl "$pki" verify -purpose sslclient -CAfile fleet-ca.crt root.crt
  expect_refused "[$label] node client certificate does not verify as a server" osl "$pki" verify -purpose sslserver -CAfile fleet-ca.crt node-a.crt
  expect_ok "[$label] listener certificate (from a signing request) verifies as a server" osl "$pki" verify -purpose sslserver -CAfile fleet-ca.crt listener-a.crt
  expect_refused "[$label] a peer certificate does not verify against the fleet CA" osl "$pki" verify -CAfile fleet-ca.crt peer-good.crt
  if osl "$pki" x509 -in node-a.crt -noout -subject | grep -q 'chosen-by-the-node'; then
    fail "[$label] the node's own subject leaked into its certificate"
  else
    pass "[$label] the signing request's subject was ignored: $(osl "$pki" x509 -in node-a.crt -noout -subject)"
  fi
  if [ "$(head -c 5 "$pki/peer-ca.crl")" = "-----" ]; then fail "[$label] the revocation list is PEM"; else pass "[$label] the revocation list is DER"; fi
  expect_ok "[$label] the DER revocation list parses" osl "$pki" crl -inform DER -in peer-ca.crl -noout -text
  osl "$pki" crl -inform DER -in peer-ca.crl -out peer-ca.crl.pem >/dev/null 2>&1
  expect_ok "[$label] an unrevoked peer certificate passes a CRL check" osl "$pki" verify -crl_check -CRLfile peer-ca.crl.pem -CAfile peer-ca.crt peer-good.crt
  expect_refused "[$label] the revoked peer certificate fails a CRL check" osl "$pki" verify -crl_check -CRLfile peer-ca.crl.pem -CAfile peer-ca.crt peer-bad.crt
}

setup

hdr "1. host Bun: $("$BUN" --version 2>/dev/null || echo missing)"
if ! "$BUN" --version >/dev/null 2>&1; then
  fail "no Bun at $BUN"
else
  if out="$("$BUN" build --compile "$HERE/bun/x509-issue.ts" --outfile "$WORK/x509-issue" 2>&1)"; then
    pass "bun build --compile :: $(printf '%s' "$out" | tail -n 1)"
    # On macOS 27 a binary compiled by Bun 1.3.5 is killed at launch (exit
    # 137, even for console.log) until it is signed again ad hoc. Not about
    # this code: see docs/fleet/research/2026-12-15-x509-in-bun.md.
    if [ "$(uname -s)" = Darwin ]; then codesign --force -s - "$WORK/x509-issue" >/dev/null 2>&1 && note "macOS: re-signed the binary ad hoc before running it"; fi
    mkdir -p "$WORK/host"
    # From a folder with no node_modules anywhere above it: the binary has to
    # carry @peculiar/x509 and the Reflect polyfill inside it.
    if out="$(cd "$WORK" && ./x509-issue "$WORK/host" "$AUTH_IP" "$GOOD_IP" "$BAD_IP" 2>&1)"; then
      pass "the compiled binary made the CAs and the certificates :: $out"
      check_pki host "$WORK/host"
    else
      fail "the compiled binary failed :: $out"
    fi
  else
    fail "bun build --compile :: $out"
  fi
fi

for image in $BUN_IMAGES; do
  hdr "2. $image, compiled and run as a Linux binary"
  label="${image##*:}"
  mkdir -p "$WORK/img-$label"
  if out="$(docker run --rm --name "$(cname "bun-$RANDOM")" -u "$(id -u):$(id -g)" -e HOME=/tmp \
      -v "$ROOT:/repo:ro" -v "$WORK/img-$label:/out" -w /out "$image" \
      sh -c "cd /tmp && bun build --compile /repo/scripts/fleet-f0/bun/x509-issue.ts --outfile /tmp/x509-issue >/dev/null && ./x509-issue /out $AUTH_IP $GOOD_IP $BAD_IP" 2>&1)"; then
    pass "[$label] compiled and ran :: $(printf '%s' "$out" | tail -n 1)"
    check_pki "$label" "$WORK/img-$label"
  else
    fail "[$label] $(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"
  fi
done

hdr "3. etcd $ETCD_VERSION on the certificates the host binary made"
if [ ! -f "$WORK/host/pki/server-auth.crt" ]; then
  fail "no certificates from step 1, so etcd is skipped"
else
  # Fixed addresses, because every server and peer certificate names an IP
  # and nothing else (F1 "Certificates"), as on the mesh.
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker network create --subnet "$SUBNET_PREFIX.0/24" "$NET" >/dev/null
  rm -rf "$WORK/pki"; cp -R "$WORK/host/pki" "$WORK/pki"
  docker run -d --name "$(cname auth)" --network "$NET" --ip "$AUTH_IP" -v "$WORK/pki:/pki:ro" "$ETCD_IMAGE" etcd \
    --name auth --data-dir /var/lib/etcd \
    --listen-client-urls https://0.0.0.0:2379 --advertise-client-urls "https://$AUTH_IP:2379" \
    --listen-peer-urls https://0.0.0.0:2380 --initial-advertise-peer-urls "https://$AUTH_IP:2380" \
    --initial-cluster "auth=https://$AUTH_IP:2380" --initial-cluster-state new \
    --cert-file /pki/server-auth.crt --key-file /pki/server-auth.key \
    --trusted-ca-file /pki/fleet-ca.crt --client-cert-auth \
    --peer-cert-file /pki/peer-auth.crt --peer-key-file /pki/peer-auth.key \
    --peer-trusted-ca-file /pki/peer-ca.crt --peer-client-cert-auth \
    --peer-cert-allowed-cn hobby-voter --peer-crl-file /pki/peer-ca.crl >/dev/null
  if wait_healthy "$AUTH_IP"; then
    pass "etcd started with the issued server and peer certificates and the DER list"
    expect_ok "a client with the root certificate writes over mutual TLS" ectl root "$AUTH_IP" put /hobby/v1/f0 ok
    expect_ok "a client with a node certificate (signed from a request) reads" ectl node-a "$AUTH_IP" get /hobby/v1/f0
    sleep 3
    if docker logs "$(cname auth)" 2>&1 | grep -q 'incompatible key usage'; then
      fail "etcd logged incompatible key usage for its server certificate"
    else
      pass "no incompatible key usage: the server certificate carries clientAuth"
    fi
    if docker logs "$(cname auth)" 2>&1 | grep -qi 'malformed crl'; then fail "etcd could not parse the list"; else pass "etcd parsed the DER list"; fi
    probe() { # probe <cert> <ip>
      docker run --rm --name "$(cname "curl-$RANDOM")" --network "$NET" --ip "$2" -v "$WORK/pki:/pki:ro" "$CURL_IMAGE" \
        -sS --http1.1 --max-time 5 --cacert /pki/peer-ca.crt --cert "/pki/$1.crt" --key "/pki/$1.key" "https://$AUTH_IP:2380/members"
    }
    expect_ok      "peer port: a valid voter certificate is answered" probe peer-good "$GOOD_IP"
    expect_refused "peer port: the revoked voter certificate is refused" probe peer-bad "$BAD_IP"
    expect_refused "peer port: a fleet-CA node certificate is refused" probe node-a "$GOOD_IP"
    log "etcd's log on those refusals:"
    docker logs "$(cname auth)" 2>&1 | grep -E 'rejected connection on peer endpoint' | sed -E 's/.*"error":"([^"]*)".*/    \1/' | sort | uniq -c | head -4
  else
    fail "etcd did not become healthy on the issued certificates"
  fi
fi

summary
