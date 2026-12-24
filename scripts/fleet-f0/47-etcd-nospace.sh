#!/bin/sh
# The review of 2026-12-24, S7, against the real etcd v3.6.17 (spec item 60):
# with the settings the fleet wrote
# before the fix (a quota, no auto-compaction) one client that rewrites one
# key fills the backend, etcd raises NOSPACE, and every write is refused
# until someone compacts, defragments and disarms. Then the same three calls
# the authority now makes (index-space.ts tendIndexSpace) clear it.
# A 16 MiB quota stands in for the fleet's 256 MiB so the run takes seconds.
set -eu
NAME=hobby-f0-nospace-etcd
IMG=gcr.io/etcd-development/etcd:v3.6.17
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" "$IMG" etcd --quota-backend-bytes=16777216 \
  --listen-client-urls http://127.0.0.1:2379 --advertise-client-urls http://127.0.0.1:2379 >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
e() { docker exec "$NAME" etcdctl "$@"; }
i=0; until e endpoint health >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 30 ] || exit 1; sleep 1; done
V=$(head -c 100000 /dev/zero | tr '\0' x)
echo "== one client rewrites /hobby/v1/names/app until etcd refuses"
n=0
while e put /hobby/v1/names/app "$V" >/dev/null 2>&1; do n=$((n+1)); [ $n -lt 400 ] || break; done
echo "writes before the refusal: $n"
e put /hobby/v1/names/app "$V" 2>&1 | tail -1 | cut -c1-200 || true
echo "== alarm list"; e alarm list
echo "== another key, another client: also refused"
e put /hobby/v1/nodes/n1/live x 2>&1 | tail -1 || true
echo "== deleting the key does not help"
e del /hobby/v1/names/app 2>&1 | tail -1 || true
e put /hobby/v1/nodes/n1/live x 2>&1 | tail -1 || true
echo "== what the authority does now: compact, defragment, disarm"
rev=$(e endpoint status -w json | sed 's/.*"revision":\([0-9]*\).*/\1/')
e compact --physical "$rev" | tail -1
e defrag | tail -1
e alarm disarm | tail -1
e endpoint status -w table | sed -n 4p
echo "== and a write is taken again"
e put /hobby/v1/nodes/n1/live x
