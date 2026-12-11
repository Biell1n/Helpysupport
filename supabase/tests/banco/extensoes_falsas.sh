#!/bin/bash
# Extensões que só existem no Supabase (pg_cron, pg_net) viram extensões vazias no Postgres de teste:
# o que elas oferecem (cron.schedule, net.http_post) já está em 00_supabase_falso.sql. Precisa de root.
set -e
achou=0
for DIR in /usr/share/postgresql/*/extension; do
  [ -d "$DIR" ] || continue
  for e in pg_cron pg_net; do
    printf "default_version = '1.0'\nrelocatable = false\ncomment = 'falsa, só para testes'\n" > "$DIR/$e.control"
    : > "$DIR/$e--1.0.sql"
  done
  echo "extensões falsas em $DIR"
  achou=1
done
[ "$achou" = 1 ] || { echo "Postgres não encontrado"; exit 1; }
