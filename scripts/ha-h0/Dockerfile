# Postgres 18.7 official image, unchanged, plus Patroni 4.1.5 from the PGDG apt
# repository the image already uses for Postgres itself.
FROM postgres:18.7
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends patroni=4.1.5-3.pgdg13+1 python3-etcd procps >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && install -d -o postgres -g postgres -m 0700 /var/lib/hobby-pgconf \
 && patroni --version && python3 -c "import patroni.dcs.etcd3"
