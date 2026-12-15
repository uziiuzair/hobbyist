#!/usr/bin/env bash
#
# H0 local checks for ADR 0023 (multi-node Postgres with Patroni on the fleet
# index). See docs/engine/research/2026-12-09-failover-tools-for-the-fleet.md ("Local checks") for what
# each check is for and what it found.
#
# Runs in Docker only. Every container, volume and network is named with the
# hobby-h0- prefix and removed on exit. Needs: docker and openssl (curl runs in a container).
#
#   ./patroni-local.sh            Debian image (postgres:18.7 + PGDG Patroni)
#   IMAGE=hobby-h0-patroni:18-alpine DOCKERFILE=Dockerfile.alpine STOCK=postgres:18.7-alpine \
#     PGBIN=/usr/local/bin PATRONI=/opt/patroni/bin/patroni ./patroni-local.sh
#                                 Alpine image (postgres:18.7-alpine + Patroni from PyPI)
#
# Checks:
#   1  Patroni's etcd3 client against an etcd shaped like ADR 0024's
#      (TLS, --client-cert-auth, auth enabled): a client certificate with a
#      common name is refused by the gateway; one without, plus a password, works
#   2  per-project etcd roles: a node user cannot write outside its keys,
#      /config can be read-only for Patroni when the authority wrote it first
#   3  a data directory made by the stock image is taken over by Patroni
#      (the single-box upgrade path), with config_dir outside PGDATA: the
#      data directory's own config files are unchanged afterwards
#   4  a second node clones from it, synchronous mode, REST health endpoints
#   5  the primary's container is killed: the synchronous standby is promoted,
#      no acknowledged row is lost, time to promotion
#   6  etcd stopped: the primary demotes (failsafe off), and what /primary says
#   7  Patroni frozen (SIGSTOP) on the primary: Postgres keeps running as a
#      primary after the standby is promoted (what the missing watchdog costs)
#   8  eject: the stock image starts on a data directory Patroni ran, as a primary
#   9  memory of the Patroni process

set -euo pipefail

P=hobby-h0
NET=$P-net
IMAGE=${IMAGE:-hobby-h0-patroni:18}
DOCKERFILE=${DOCKERFILE:-Dockerfile}
STOCK=${STOCK:-postgres:18.7}
PGBIN=${PGBIN:-/usr/lib/postgresql/18/bin}
PATRONI=${PATRONI:-patroni}
ETCD_IMAGE=${ETCD_IMAGE:-gcr.io/etcd-development/etcd:v3.6.17}
HERE="$(cd "$(dirname "$0")" && pwd)"
W="$(mktemp -d "${TMPDIR:-/tmp}/hobby-h0.XXXXXX")"
NS=/hobby/v1/patroni
SCOPE=shop

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf '  PASS  %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
note() { printf '  NOTE  %s\n' "$*"; }
hdr()  { printf '\n== %s\n' "$*"; }

cleanup() {
  docker rm -f $(docker ps -aq --filter "name=^$P-") >/dev/null 2>&1 || true
  docker volume rm $(docker volume ls -q --filter "name=^$P-") >/dev/null 2>&1 || true
  docker network rm $NET >/dev/null 2>&1 || true
  rm -rf "$W"
}
trap cleanup EXIT
cleanup_start() {
  docker rm -f $(docker ps -aq --filter "name=^$P-") >/dev/null 2>&1 || true
  docker volume rm $(docker volume ls -q --filter "name=^$P-") >/dev/null 2>&1 || true
  docker network rm $NET >/dev/null 2>&1 || true
}
cleanup_start

docker image inspect $IMAGE >/dev/null 2>&1 || docker build -q -t $IMAGE -f "$HERE/$DOCKERFILE" "$HERE" >/dev/null
docker network create $NET >/dev/null

# --- certificates: ECDSA P-256, as ADR 0024 F1 -------------------------------
C="$W/certs"; mkdir -p "$C"
ec() { openssl ecparam -name prime256v1 -genkey -noout -out "$1" 2>/dev/null; }
ec "$C/ca.key"
# The CA needs critical basicConstraints and keyUsage: Python 3.14's strict
# verification refused it without keyUsage ("CA cert does not include key
# usage extension").
openssl req -x509 -new -key "$C/ca.key" -subj "/CN=hobby-h0-fleet-ca" -days 2 \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -addext "subjectKeyIdentifier=hash" -out "$C/ca.pem" 2>/dev/null
leaf() { # name subject usage san
  ec "$C/$1.key"
  openssl req -new -key "$C/$1.key" -subj "$2" -out "$C/$1.csr" 2>/dev/null
  # authorityKeyIdentifier is required: Python 3.14's strict verification (the
  # Alpine image's Patroni) refuses a leaf without it ("Missing Authority Key
  # Identifier"); the Debian image's Python 3.13 did not.
  printf 'extendedKeyUsage=%s\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n%s\n' "$3" "${4:+subjectAltName=$4}" > "$C/$1.ext"
  openssl x509 -req -in "$C/$1.csr" -CA "$C/ca.pem" -CAkey "$C/ca.key" -CAcreateserial \
    -days 2 -extfile "$C/$1.ext" -out "$C/$1.pem" 2>/dev/null
}
leaf etcd "/CN=etcd" "serverAuth,clientAuth" "DNS:$P-etcd,IP:127.0.0.1"
leaf root "/CN=root" "clientAuth"
leaf patroni-cn "/CN=pg-shop-node-a" "clientAuth"
leaf patroni-nocn "/O=hobby-patroni" "clientAuth"
chmod 644 "$C"/*

# --- etcd as ADR 0024 F3 runs it: TLS, client certs required, auth on --------
docker run -d --name $P-etcd --network $NET -v "$C":/certs:ro "$ETCD_IMAGE" etcd \
  --name e1 --data-dir /tmp/e \
  --listen-client-urls https://0.0.0.0:2379 --advertise-client-urls https://$P-etcd:2379 \
  --listen-peer-urls http://127.0.0.1:2380 --initial-advertise-peer-urls http://127.0.0.1:2380 \
  --initial-cluster e1=http://127.0.0.1:2380 \
  --cert-file /certs/etcd.pem --key-file /certs/etcd.key \
  --trusted-ca-file /certs/ca.pem --client-cert-auth >/dev/null
ctl() { docker exec $P-etcd etcdctl --endpoints https://127.0.0.1:2379 --cacert /certs/ca.pem \
          --cert /certs/root.pem --key /certs/root.key "$@"; }
for _ in $(seq 30); do ctl endpoint health >/dev/null 2>&1 && break; sleep 1; done
ctl user add root --no-password >/dev/null
ctl user grant-role root root >/dev/null
ctl auth enable >/dev/null

# Per project: a read role on the whole scope, a pair role on the keys a
# leader writes, and a role per node on its own member key. /config is
# written by root (the authority) and read-only for Patroni.
K="$NS/$SCOPE"
ctl role add pg-$SCOPE-read >/dev/null
ctl role grant-permission --prefix pg-$SCOPE-read read "$K/" >/dev/null
ctl role add pg-$SCOPE-pair >/dev/null
for key in leader sync failover history initialize status failsafe; do
  ctl role grant-permission pg-$SCOPE-pair readwrite "$K/$key" >/dev/null
done
ctl role grant-permission --prefix pg-$SCOPE-pair readwrite "$K/optime/" >/dev/null
for n in node-a node-b; do
  ctl role add pg-$SCOPE-$n >/dev/null
  ctl role grant-permission pg-$SCOPE-$n readwrite "$K/members/$n" >/dev/null
  ctl user add "pg-$SCOPE-$n:pw-$n" >/dev/null
  for r in read pair $n; do ctl user grant-role pg-$SCOPE-$n pg-$SCOPE-$r >/dev/null; done
done
ctl put "$K/config" '{"ttl":30,"loop_wait":10,"retry_timeout":10,"maximum_lag_on_failover":1048576,"synchronous_mode":true,"synchronous_mode_strict":false,"check_timeline":true,"failsafe_mode":false,"postgresql":{"use_pg_rewind":false,"use_slots":true,"parameters":{"wal_log_hints":"on","max_wal_senders":10,"max_replication_slots":10,"wal_keep_size":"1GB","hot_standby":"on"}}}' >/dev/null

hdr "1. Patroni's etcd3 client against ADR 0024's etcd"
gw() { # cert key -> http code of an authenticate call through the gateway
  docker run --rm --network $NET -v "$C":/certs:ro curlimages/curl:8.11.1 -s -o /dev/null -w '%{http_code}' \
    --cacert /certs/ca.pem --cert "/certs/$1.pem" --key "/certs/$1.key" \
    -X POST https://$P-etcd:2379/v3/auth/authenticate -d '{"name":"pg-shop-node-a","password":"pw-node-a"}'
}
code=$(gw patroni-cn); [ "$code" = 400 ] && pass "gateway refuses a client cert with a common name (HTTP $code)" || fail "cert with CN got HTTP $code"
code=$(gw patroni-nocn); [ "$code" = 200 ] && pass "gateway accepts a client cert with no common name plus a password (HTTP $code)" || fail "cert without CN got HTTP $code"

hdr "2. per-project etcd permissions"
uctl() { docker exec $P-etcd etcdctl --endpoints https://127.0.0.1:2379 --cacert /certs/ca.pem \
          --cert /certs/patroni-nocn.pem --key /certs/patroni-nocn.key --user "$1" "${@:2}"; }
uctl pg-shop-node-a:pw-node-a put "$K/members/node-b" x >/dev/null 2>&1 && fail "node-a wrote node-b's member key" || pass "node-a cannot write node-b's member key"
uctl pg-shop-node-a:pw-node-a put "$K/config" x >/dev/null 2>&1 && fail "node-a wrote /config" || pass "node-a cannot write /config"
uctl pg-shop-node-a:pw-node-a put "/hobby/v1/patroni/blog/leader" x >/dev/null 2>&1 && fail "node-a wrote another project's key" || pass "node-a cannot write another project's keys"
uctl pg-shop-node-a:pw-node-a put "/hobby/v1/nodes/node-a/x" x >/dev/null 2>&1 && fail "patroni user wrote the node prefix" || pass "the Patroni user cannot write ADR 0024's node prefix"

hdr "3. single-box data directory taken over by Patroni (upgrade path)"
docker volume create $P-a-data >/dev/null; docker volume create $P-a-conf >/dev/null
docker run -d --name $P-stock --network $NET -e POSTGRES_PASSWORD=supw -v $P-a-data:/var/lib/postgresql $STOCK >/dev/null
for _ in $(seq 60); do docker exec $P-stock pg_isready -q -U postgres 2>/dev/null && break; sleep 1; done
sleep 2
docker exec $P-stock psql -qU postgres -c "create table t(id int primary key, at timestamptz default now()); insert into t select generate_series(1,100);" \
  -c "create role hobby_replicator replication login password 'replpw';" \
  -c "grant execute on function pg_catalog.pg_ls_dir(text, boolean, boolean) to hobby_replicator;" \
  -c "grant execute on function pg_catalog.pg_stat_file(text, boolean) to hobby_replicator;" \
  -c "grant execute on function pg_catalog.pg_read_binary_file(text) to hobby_replicator;" \
  -c "grant execute on function pg_catalog.pg_read_binary_file(text, bigint, bigint, boolean) to hobby_replicator;" >/dev/null
docker stop -t 30 $P-stock >/dev/null; docker rm $P-stock >/dev/null
PGD=/var/lib/postgresql/18/docker
sums() { docker run --rm -v $1:/var/lib/postgresql $STOCK sh -c "cd $PGD && sha256sum postgresql.conf pg_hba.conf postgresql.auto.conf | cut -c1-16; ls -1A | sort | tr '\n' ' '"; }
before="$(sums $P-a-data)"

mkconf() { # node
  local n=$1 d="$W/$1"; mkdir -p "$d"
  cp "$C/ca.pem" "$C/patroni-nocn.pem" "$C/patroni-nocn.key" "$d/"
  cat > "$d/patroni.yml" <<EOF
scope: $SCOPE
namespace: $NS/
name: $n
log: {level: INFO}
restapi:
  listen: 0.0.0.0:8008
  connect_address: $P-$n:8008
  authentication: {username: hobby, password: restpw}
etcd3:
  hosts: $P-etcd:2379
  protocol: https
  cacert: /etc/hobby/patroni/ca.pem
  cert: /etc/hobby/patroni/patroni-nocn.pem
  key: /etc/hobby/patroni/patroni-nocn.key
  username: pg-$SCOPE-$n
  password: pw-$n
postgresql:
  listen: 0.0.0.0:5432
  connect_address: $P-$n:5432
  data_dir: $PGD
  config_dir: /var/lib/hobby-pgconf
  custom_conf: $PGD/postgresql.conf
  bin_dir: $PGBIN
  pgpass: /tmp/pgpass
  use_unix_socket: true
  use_pg_rewind: false
  remove_data_directory_on_rewind_failure: false
  remove_data_directory_on_diverged_timelines: false
  authentication:
    superuser: {username: postgres}
    replication: {username: hobby_replicator, password: replpw}
  pg_hba:
    - local all all trust
    - local replication all trust
    - host replication hobby_replicator all scram-sha-256
    - host all hobby_replicator all reject
    - host all all all scram-sha-256
  parameters:
    archive_command: ''
    restore_command: ''
watchdog: {mode: 'off'}
tags: {}
EOF
  chmod 644 "$d"/*
}
runp() { # node
  docker run -d --init --name $P-$1 --network $NET --user postgres \
    -v $P-${1#node-}-data:/var/lib/postgresql -v $P-${1#node-}-conf:/var/lib/hobby-pgconf \
    -v "$W/$1":/etc/hobby/patroni:ro --entrypoint $PATRONI $IMAGE /etc/hobby/patroni/patroni.yml >/dev/null
}
# What the design's daemon does with a copy that cannot follow: stop it,
# clone from the leader into a new directory with pg_basebackup in a one-off
# container, and only on success move the old directory aside and the new one
# into place. Patroni then finds a data directory and follows.
reclone() { # node leader
  docker stop $P-$1 >/dev/null
  docker run --rm --network $NET --user postgres -e PGPASSWORD=replpw \
    -v $P-${1#node-}-data:/var/lib/postgresql --entrypoint sh $IMAGE -c "
      set -e; rm -rf $PGD.new; mkdir -m 700 $PGD.new
      pg_basebackup -h $P-$2 -U hobby_replicator -D $PGD.new -X stream -c fast
      touch $PGD.new/standby.signal
      mv $PGD $PGD.aside-\$(date +%s); mv $PGD.new $PGD" >/dev/null 2>&1
  docker start $P-$1 >/dev/null
}
api() { docker run --rm --network $NET curlimages/curl:8.11.1 -s -o /dev/null -w '%{http_code}' -m 3 "http://$P-$1:8008/$2" || true; }
sql() { docker exec $P-$1 psql -h /var/run/postgresql -U postgres -tAc "$2" 2>&1; }
# replication_state from GET /patroni: /replica answers 200 for any running
# replica, streaming or not (a diverged copy is "running" too).
repl() { docker run --rm --network $NET curlimages/curl:8.11.1 -s -m 3 "http://$P-$1:8008/patroni" | sed -n 's/.*"replication_state": *"\([^"]*\)".*/\1/p'; }
wait_code() { # node path code seconds
  local i; for i in $(seq "$4"); do [ "$(api "$1" "$2")" = "$3" ] && { echo "$i"; return 0; }; sleep 1; done; echo "timeout"; return 1
}

mkconf node-a; runp node-a
if t=$(wait_code node-a primary 200 90); then pass "Patroni took over the stock data directory and is primary (${t}s)"; else fail "node-a never became primary"; docker logs $P-node-a 2>&1 | tail -20; fi
[ "$(sql node-a 'select count(*) from t')" = 100 ] && pass "the 100 rows written before Patroni are there" || fail "rows missing"
cfg=$(ctl get "$K/config" --print-value-only); echo "$cfg" | grep -q '"check_timeline":true' && pass "/config is still the one root wrote (Patroni did not need to write it)" || fail "/config changed: $cfg"
docker logs $P-node-a 2>&1 | grep -iE 'permission denied|error' | grep -v 'no such' | head -3 | sed 's/^/        log: /' || true
sql node-a "show config_file" | sed 's/^/        config_file: /' || true
sql node-a "show hba_file" | sed 's/^/        hba_file: /' || true
sql node-a "select name||'='||setting from pg_settings where name in ('listen_addresses','wal_log_hints','synchronous_standby_names','archive_command')" | sed 's/^/        /' || true

hdr "4. a second node, synchronous mode, REST endpoints"
docker volume create $P-b-data >/dev/null; docker volume create $P-b-conf >/dev/null
mkconf node-b; runp node-b
if t=$(wait_code node-b replica 200 120); then pass "node-b cloned and streams (${t}s)"; else fail "node-b not a replica"; docker logs $P-node-b 2>&1 | tail -20; fi
t=$(wait_code node-b sync 200 60) && pass "node-b is the synchronous standby (/sync 200 after ${t}s)" || fail "node-b never sync"
note "node-a: /primary $(api node-a primary) /replica $(api node-a replica) /sync $(api node-a sync) /leader $(api node-a leader) /liveness $(api node-a liveness)"
note "node-b: /primary $(api node-b primary) /replica $(api node-b replica) /sync $(api node-b sync) /leader $(api node-b leader) /liveness $(api node-b liveness)"
sql node-a "show synchronous_standby_names" | sed 's/^/        synchronous_standby_names on node-a: /' || true
ctl get "$K/sync" --print-value-only | sed 's/^/        \/sync: /' || true
code=$(docker run --rm --network $NET curlimages/curl:8.11.1 -s -o /dev/null -w '%{http_code}' -X POST http://$P-node-a:8008/restart)
[ "$code" = 401 ] && pass "an unsafe REST call without the password is refused (HTTP $code)" || fail "POST /restart without auth gave $code"
sql node-a "insert into t select generate_series(101,200)" >/dev/null
after="$(sums $P-a-data)"
if [ "$(echo "$before" | head -3)" = "$(echo "$after" | head -3)" ]; then pass "PGDATA's postgresql.conf, pg_hba.conf and postgresql.auto.conf unchanged"; else fail "PGDATA config changed"; fi
note "PGDATA entries before: $(echo "$before" | tail -1)"
note "PGDATA entries after:  $(echo "$after" | tail -1)"
note "config_dir on node-a: $(docker exec $P-node-a ls -1A /var/lib/hobby-pgconf | tr '\n' ' ')"
note "node-b PGDATA has: $(docker exec $P-node-b sh -c "ls -1A $PGD | grep -E 'signal|patroni|conf' | tr '\n' ' '")"

hdr "9. memory"
for n in node-a node-b; do
  rss=$(docker exec $P-$n sh -c 'ps -o rss=,args= -u postgres | awk "/python3/ {print \$1}"')
  note "$n Patroni RSS ${rss} kB"
done

hdr "5. the primary's container is killed"
sql node-a "insert into t select generate_series(201,300)" >/dev/null
start=$(date +%s); docker kill $P-node-a >/dev/null
if t=$(wait_code node-b primary 200 90); then pass "node-b promoted $(( $(date +%s) - start ))s after the kill (ttl 30, loop_wait 10)"; else fail "node-b never promoted"; docker logs $P-node-b 2>&1 | tail -20; fi
[ "$(sql node-b 'select count(*) from t')" = 300 ] && pass "all 300 acknowledged rows are on node-b" || fail "rows on node-b: $(sql node-b 'select count(*) from t')"
ctl get "$K/history" --print-value-only | sed 's/^/        \/history: /' || true
sql node-b "select timeline_id from pg_control_checkpoint()" | sed 's/^/        node-b timeline after promotion (checkpoint): /' || true

hdr "5b. the old primary returns and rejoins"
docker rm $P-node-a >/dev/null; runp node-a
# use_pg_rewind is off: node-a either follows (its WAL did not pass the fork)
# or stays a replica that does not stream, with its data directory kept.
wait_code node-a replica 200 75 >/dev/null; sleep 10
if [ "$(repl node-a)" = streaming ]; then pass "node-a rejoined as a streaming replica without a rewind (it had not written past the fork)"; else
  ro=$(sql node-a "select pg_is_in_recovery()")
  [ "$ro" = t ] && pass "node-a diverged: it stays in recovery, not streaming, and is not primary" || fail "node-a pg_is_in_recovery=$ro"
  docker exec $P-node-a test -f $PGD/PG_VERSION && pass "Patroni kept node-a's data directory (no rewind, no removal)" || fail "node-a's data directory is gone"
  reclone node-a node-b
  wait_code node-a replica 200 90 >/dev/null; sleep 5
  [ "$(repl node-a)" = streaming ] && pass "after the daemon-style reclone, Patroni started node-a on it and it streams" || { fail "node-a not streaming after reclone"; docker logs $P-node-a 2>&1 | tail -10; }
fi
docker logs $P-node-a 2>&1 | grep -iE 'rewind|timeline|diverg' | head -4 | sed 's/^/        log: /' || true

hdr "6. etcd stopped (failsafe_mode off)"
sql node-b "insert into t values (1000)" >/dev/null
start=$(date +%s); docker stop $P-etcd >/dev/null
if t=$(wait_code node-b primary 503 60); then
  pass "the primary stopped answering /primary 200 $(( $(date +%s) - start ))s after etcd stopped"
else fail "node-b still /primary 200 after 60s"; fi
ro=$(sql node-b "select pg_is_in_recovery()")
[ "$ro" = t ] && pass "node-b's Postgres was demoted to read-only (pg_is_in_recovery = t)" || note "node-b pg_is_in_recovery = $ro"
docker logs $P-node-b 2>&1 | grep -iE 'demot|read-only|failsafe' | tail -3 | sed 's/^/        log: /' || true
docker start $P-etcd >/dev/null
if t=$(wait_code node-b primary 200 90); then pass "with etcd back, node-b is primary again after ${t}s"; else
  t2=$(wait_code node-a primary 200 30) && note "node-a became primary instead (${t2}s)" || fail "no primary 90s after etcd returned"; fi

hdr "7. Patroni frozen on the primary (no watchdog)"
prim=node-b; [ "$(api node-a primary)" = 200 ] && prim=node-a
other=node-a; [ $prim = node-a ] && other=node-b
# In synchronous mode only the member in /sync may be promoted, so wait for
# the other member to be back in /sync before freezing (the 2026-12-14 Alpine
# run froze it too early, and Patroni rightly promoted nobody).
wait_code $other sync 200 90 >/dev/null || note "$other not in /sync before the freeze"
ppid=$(docker exec $P-$prim sh -c 'pgrep -f "python3 .*patroni /etc"' | head -1)
docker exec $P-$prim kill -STOP "$ppid"
start=$(date +%s)
if t=$(wait_code $other primary 200 90); then pass "$other promoted $(( $(date +%s) - start ))s after Patroni on $prim was frozen"; else fail "$other never promoted"; fi
ro=$(sql $prim "select pg_is_in_recovery()")
w=$(sql $prim "set synchronous_commit=local; insert into t values (2000) returning id")
[ "$ro" = f ] && note "SPLIT BRAIN WITHOUT A WATCHDOG: $prim's Postgres is still a primary and accepted a local commit ($w)" || note "$prim pg_is_in_recovery=$ro"
docker exec $P-$prim kill -CONT "$ppid"
sleep 15
note "after SIGCONT: $prim pg_is_in_recovery=$(sql $prim 'select pg_is_in_recovery()'), /primary $(api $prim primary)"
docker logs $P-$prim 2>&1 | tail -4 | sed 's/^/        log: /' || true
# With rewind off the frozen side holds a commit the new primary never had:
# it must not stream again, and Patroni must keep its data directory.
sleep 30
note "$prim: /replica $(api $prim replica) (200 means running, not streaming), replication_state '$(repl $prim)'"
if [ "$(repl $prim)" = streaming ]; then fail "$prim streams again although it diverged"; else
  [ "$(sql $prim 'select count(*) from t where id = 2000')" = 1 ] && pass "$prim diverged, does not stream, and still holds its own commit (nothing discarded)" || fail "$prim lost its own commit: $(sql $prim 'select pg_is_in_recovery()')"; fi
reclone $prim $other
wait_code $prim replica 200 90 >/dev/null; sleep 5
[ "$(repl $prim)" = streaming ] && pass "after the daemon-style reclone, Patroni started $prim on it and it streams from $other" || fail "$prim not streaming after reclone ($(repl $prim))"
n=$(docker run --rm --user postgres -v $P-${prim#node-}-data:/var/lib/postgresql --entrypoint sh $IMAGE -c "ls -d $PGD.aside-* | wc -l")
[ "$n" -ge 1 ] && pass "the diverged data directory was kept aside ($n aside)" || fail "no aside"

hdr "10. etcd stopped with failsafe_mode on"
prim=node-b; [ "$(api node-a primary)" = 200 ] && prim=node-a
other=node-a; [ $prim = node-a ] && other=node-b
wait_code $other replica 200 120 >/dev/null || fail "$other not back as a replica"
ctl put "$K/config" '{"ttl":30,"loop_wait":10,"retry_timeout":10,"maximum_lag_on_failover":1048576,"synchronous_mode":true,"synchronous_mode_strict":false,"check_timeline":true,"failsafe_mode":true,"postgresql":{"use_pg_rewind":false,"use_slots":true,"parameters":{"wal_log_hints":"on","max_wal_senders":10,"max_replication_slots":10,"wal_keep_size":"1GB","hot_standby":"on"}}}' >/dev/null
for _ in $(seq 40); do ctl get "$K/failsafe" --print-value-only 2>/dev/null | grep -q "$other" && break; sleep 1; done
ctl get "$K/failsafe" --print-value-only | sed 's/^/        \/failsafe: /' || true
docker stop $P-etcd >/dev/null
sleep 45
[ "$(api $prim primary)" = 200 ] && [ "$(sql $prim 'select pg_is_in_recovery()')" = f ] && pass "with failsafe on, $prim is still primary 45s after etcd stopped (it reaches every member)" || fail "$prim demoted with failsafe on: /primary $(api $prim primary)"
docker stop $P-$other >/dev/null
start=$(date +%s)
if t=$(wait_code $prim primary 503 60); then pass "with failsafe on and $other also stopped, $prim stopped being primary $(( $(date +%s) - start ))s later"; else fail "$prim stayed primary without reaching $other"; fi
docker start $P-etcd >/dev/null; docker start $P-$other >/dev/null
for _ in $(seq 60); do [ "$(api node-a primary)" = 200 ] || [ "$(api node-b primary)" = 200 ] && break; sleep 1; done

hdr "8. eject: the stock image on a data directory Patroni ran"
prim=node-b; [ "$(api node-a primary)" = 200 ] && prim=node-a
n=$(sql $prim 'select count(*) from t')
docker stop -t 60 $P-$prim >/dev/null
v=$P-${prim#node-}-data
docker run -d --name $P-eject --network $NET -e POSTGRES_PASSWORD=ignored -v $v:/var/lib/postgresql $STOCK >/dev/null
for _ in $(seq 60); do docker exec $P-eject pg_isready -q -U postgres 2>/dev/null && break; sleep 1; done
sleep 2
got=$(docker exec $P-eject psql -U postgres -tAc "select count(*) from t" 2>&1 || true)
rec=$(docker exec $P-eject psql -U postgres -tAc "select pg_is_in_recovery()" 2>&1 || true)
[ "$got" = "$n" ] && [ "$rec" = f ] && pass "the stock image started the ejected data directory as a primary with all $n rows" || fail "eject: rows=$got recovery=$rec"
docker logs $P-eject 2>&1 | grep -iE 'slot|ready to accept|FATAL' | tail -3 | sed 's/^/        log: /' || true
docker exec $P-eject psql -U postgres -tAc "select slot_name from pg_replication_slots" 2>&1 | sed 's/^/        slot left behind: /' || true

printf '\n-- %d passed, %d failed\n' "$PASS" "$FAIL"
