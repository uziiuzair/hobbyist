#!/usr/bin/env bash
#
# F0 item 3 (etcd permissions), checked with etcdctl. The same checks through
# the Node client from Bun are in 20-etcd-client-bun.sh.
#
# One etcd member with client certificate auth. Users and roles exactly as the
# table in spec section F3 "Permissions for clients": authority (read-write on
# /hobby/v1/) and node-<id> (read /hobby/v1/, read-write on its own prefix and
# names/). Two node ids, node-a and node-ab, so the prefix boundary is tested
# too (node-a must not reach /hobby/v1/nodes/node-ab/).
#
#   ./scripts/fleet-f0/10-etcd-rbac.sh
#   ETCD_VERSION=v3.7.4 ./scripts/fleet-f0/10-etcd-rbac.sh

F0_SUITE=rbac
. "$(dirname "$0")/lib.sh"
setup

hdr "setup: certificates ($KEY_ALG) and one etcd $ETCD_VERSION member"
etcd_pki auth
mkcert fleet-ca authority authority client
mkcert fleet-ca node-a node-a client
mkcert fleet-ca node-ab node-ab client
mkcert fleet-ca stranger node-zzz client
start_etcd auth "auth=https://auth:2380" new
wait_healthy auth
etcd_auth auth node-a node-ab
log "auth enabled, users: root authority node-a node-ab"

V=/hobby/v1
hdr "authority"
expect_ok      "authority writes $V/fleet"                ectl authority auth put $V/fleet '{"epoch":1}'
expect_ok      "authority writes a node prefix"           ectl authority auth put $V/nodes/node-a/projects/p0 '{}'
expect_refused "authority cannot write outside /hobby/v1/" ectl authority auth put /other x

hdr "node-a: allowed"
expect_ok "node-a reads all of /hobby/v1/"               ectl node-a auth get --prefix $V/
expect_ok "node-a writes its own live key"               ectl node-a auth put $V/nodes/node-a/live '{"version":"x"}'
expect_ok "node-a writes names/shop"                     ectl node-a auth put $V/names/shop '{"projectId":"p1","node":"node-a"}'
LEASE="$(ectl node-a auth lease grant 15 | awk '{print $2}')"
expect_ok "node-a grants a lease ($LEASE)"               test -n "$LEASE"
expect_ok "node-a attaches the lease to its own key"     ectl node-a auth put --lease="$LEASE" $V/nodes/node-a/live '{"v":1}'
expect_ok "node-a keeps the lease alive"                 ectl node-a auth lease keep-alive --once "$LEASE"
TXN_OK=$'create("/hobby/v1/names/blog") = "0"\n\nput /hobby/v1/names/blog {"projectId":"p2","node":"node-a"}\nput /hobby/v1/nodes/node-a/projects/p2 {"state":"creating"}\n\n\n'
expect_ok "node-a runs the create transaction (names + own prefix)" \
  bash -c 'printf "%s" "$1" | ECTL_STDIN=1 ectl node-a auth txn | grep -q SUCCESS' _ "$TXN_OK"
expect_ok "node-a revokes its own lease"                 ectl node-a auth lease revoke "$LEASE"
WID="$(ECTL_DETACH=1 ectl node-a auth watch --prefix /hobby/v1/names/)"
sleep 2; ectl node-a auth put $V/names/watched '{}' >/dev/null; sleep 1
expect_ok "node-a watches /hobby/v1/names/ and sees a put" bash -c 'docker logs "$1" 2>&1 | grep -q /hobby/v1/names/watched' _ "$WID"
docker rm -f "$WID" >/dev/null 2>&1 || true

hdr "node-a: refused"
expect_refused "node-a cannot write $V/fleet"                  ectl node-a auth put $V/fleet '{"epoch":99}'
expect_refused "node-a cannot delete $V/fleet"                 ectl node-a auth del $V/fleet
expect_refused "node-a cannot write node-ab's prefix"          ectl node-a auth put $V/nodes/node-ab/projects/x '{}'
expect_refused "node-a cannot write $V/nodes/node-a (no slash)" ectl node-a auth put $V/nodes/node-a '{}'
expect_refused "node-a cannot write outside /hobby/v1/"        ectl node-a auth put /other x
TXN_BAD=$'\n\nput /hobby/v1/names/x {}\nput /hobby/v1/nodes/node-ab/projects/x {}\n\n\n'
expect_refused "node-a txn touching node-ab's prefix is refused whole" \
  bash -c 'printf "%s" "$1" | ECTL_STDIN=1 ectl node-a auth txn' _ "$TXN_BAD"
expect_refused "names/x was not written by the refused txn" \
  bash -c 'ectl authority auth get /hobby/v1/names/x | grep -q x'
expect_refused "node-a cannot add a user"                     ectl node-a auth user add evil --no-password
expect_refused "node-a cannot grant itself a role"            ectl node-a auth user grant-role node-a authority
expect_refused "node-a cannot add an etcd member"             ectl node-a auth member add evil --peer-urls=https://evil:2380
# Spec F3: "Each voter snapshots hourly with etcdctl snapshot save". Voters are
# data nodes with a node-<id> user, and Snapshot is an admin (root) call.
if ectl node-a auth snapshot save /tmp/s.db >/dev/null 2>&1; then
  pass "a node user can take a snapshot"
else
  fail "a node user cannot take a snapshot (root only): F3's hourly voter snapshot needs a root credential on every voter, or only the authority snapshots"
fi
expect_ok "root can take a snapshot" ectl root auth snapshot save /tmp/s.db
expect_refused "node-a cannot defragment"                     ectl node-a auth defrag

hdr "what a node CAN do that the spec does not mention"
ectl authority auth put $V/names/other '{"projectId":"pz","node":"node-ab"}' >/dev/null
if ectl node-a auth del --prefix $V/names/ >/dev/null 2>&1; then
  note "node-a deleted every key under names/ in one call (range delete). The spec's 'squat or redirect a name' understates this: one non-voter can blank the whole name space at once."
else
  pass "node-a cannot range-delete names/"
fi
if ectl node-a auth member list >/dev/null 2>&1; then note "node-a can list etcd members and their peer and client URLs"; fi
if ectl node-a auth lease list >/dev/null 2>&1; then note "node-a can list every lease id in the cluster (lease list), not only its own"; fi
OTHER_LEASE="$(ectl node-ab auth lease grant 60 | awk '{print $2}')"
ectl node-ab auth put --lease="$OTHER_LEASE" $V/nodes/node-ab/live '{}' >/dev/null
if ectl node-a auth lease revoke "$OTHER_LEASE" >/dev/null 2>&1; then
  fail "node-a revoked node-ab's lease (would delete node-ab's live key)"
else
  pass "node-a cannot revoke node-ab's lease (keys under it are not writable by node-a)"
fi
if ectl node-a auth lease keep-alive --once "$OTHER_LEASE" >/dev/null 2>&1; then
  note "node-a can keep node-ab's lease alive (keepalive is not permission checked): a node could hold another node's live key up after it died, if it learns the lease id (lease list gives it)"
else
  pass "node-a cannot keep node-ab's lease alive"
fi

hdr "identity is the certificate's common name"
expect_refused "a fleet-CA certificate for an id with no etcd user is refused" ectl stranger auth get $V/fleet
ectl root auth user delete node-ab >/dev/null
expect_refused "after 'user delete node-ab' (F6 remove step 1) its certificate is refused" ectl node-ab auth get $V/fleet

summary
