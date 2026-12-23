#!/usr/bin/env bash
# Rebuild the portal's database on a plain local PostgreSQL 16 or 17 (no Supabase CLI, no Docker) and test it.
# Supabase-only pieces (auth, vault, pg_net, pg_cron) come from shim.sql; pg_net and pg_cron are stand-ins that
# record calls and never touch the network. It wipes the database named in DB: never point it at a real one.
#
#   PSQL=/path/to/psql PGPORT=5433 supabase/local/run_local.sh       # rebuild + SQL test + end-to-end test
#
# Env: PSQL (psql on PATH), DENO (deno on PATH), PGHOST (127.0.0.1), PGPORT (5432), PGUSER (postgres), DB (pay_local).
set -euo pipefail
SB="$(cd "$(dirname "$0")/.." && pwd)"
export PSQL="${PSQL:-psql}" PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}" PGCLIENTENCODING=UTF8
DB="${DB:-pay_local}"
[[ "$PGHOST" == "127.0.0.1" || "$PGHOST" == "localhost" ]] || { echo "Only a local database."; exit 1; }
q() { "$PSQL" -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "== rebuild $DB on $PGHOST:$PGPORT"
q -d postgres -c "set client_min_messages = warning" -c "drop database if exists \"$DB\" with (force)" -c "create database \"$DB\""
q -d "$DB" -c "alter database \"$DB\" set search_path = \"\$user\", public, extensions"
q -d "$DB" -f - < "$SB/local/shim.sql" >/dev/null
for f in "$SB"/migrations/*.sql; do
  sed -E '/^create extension if not exists (pg_net|pg_cron)/d' "$f" | q -d "$DB" -f - >/dev/null
  echo "   ok $(basename "$f")"
done
echo "== SQL test"
q -d "$DB" -f - < "$SB/tests/payment_service_test.sql" 2>&1 | grep -E "PASSED|FAILED|ERROR"
echo "== end to end"
"${DENO:-deno}" run --allow-run --allow-env "$SB/tests/payments_e2e.ts" "postgresql://$PGUSER@$PGHOST:$PGPORT/$DB"
