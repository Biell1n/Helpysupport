#!/bin/bash
# Testes do banco: cria um banco novo, sobe o Supabase falso e TODAS as migrações (na ordem)
# e roda os testes de cota e travas. Uso: PSQL="psql -h ... -U postgres" bash supabase/tests/banco/rodar.sh
set -eo pipefail
PSQL="${PSQL:-psql -U postgres}"
AQUI="$(cd "$(dirname "$0")" && pwd)"
RAIZ="$(cd "$AQUI/../../.." && pwd)"
PGOPTIONS="-c client_min_messages=warning" $PSQL -v ON_ERROR_STOP=1 -q -c "drop database if exists helpy_teste" -c "create database helpy_teste"
rodar() { PGOPTIONS="-c client_min_messages=warning" $PSQL -d helpy_teste -v ON_ERROR_STOP=1 -q < "$1"; }
rodar "$AQUI/00_supabase_falso.sql"
n=0
for m in "$RAIZ"/supabase/migrations/*.sql; do
  rodar "$m" > /dev/null || { echo "A migração $(basename "$m") falhou num banco novo"; exit 1; }
  n=$((n + 1))
done
echo "$n migrações aplicadas num banco novo"
for t in "$AQUI"/[1-9]*.sql; do
  echo "== $(basename "$t")"
  rodar "$t"
done
echo "testes do banco: ok"
