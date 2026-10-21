#!/bin/bash
# A throwaway PostgreSQL 18 cluster for the catalog database tests. The recipe is the one of
# RealDose api/tests/db/throwaway-pg.sh: TCP on 127.0.0.1 only, no unix socket, and the Supabase
# roles and schemas that schema.sql expects.
#
#   git -C ../RealDose show ef430b15:api/src/db/schema.sql > /tmp/schema.sql
#   bash scripts/catalog-test-db.sh up /tmp/schema.sql c      # prints the two database URLs
#   CATALOG_TEST_DATABASE_URL=... FIND_PRODUCTS_TEST_DATABASE_URL=... pnpm vitest run tests/catalog
#   bash scripts/catalog-test-db.sh down c
#
# Each fixture loads into its own database, built from the same schema.sql: catalog holds
# fixtures/category_context.sql (get_category_context), and find_products holds the rows of the
# export fixtures/find_products, as scripts/find-products-fixture.py writes them as SQL
# (find_products). With CATALOG_TEST_SCALE=<n>, a third database
# find_products_scale holds the find_products fixture and n copies of its v3 products
# (scripts/find-products-scale-load.sql), for the time check at the design scale. The locale is c
# (libc C, the default) or icu (ICU en-US, as on the live database). The two clusters use their own
# port and folder, so both can run at once. The tests connect as a login in chat_catalog_read, so
# they prove that the chat role can run every query. The fixture rows load as the superuser.
set -euo pipefail

PGBIN=${PGBIN:-/opt/homebrew/opt/postgresql@18/bin}
if [ "${1:-}" = up ]; then LOCALE=${3:-c}; else LOCALE=${2:-c}; fi
case "$LOCALE" in
  c) PORT=${CATALOG_TEST_PORT:-55581}; INITDB_LOCALE=(--locale-provider=libc --locale=C) ;;
  icu) PORT=${CATALOG_TEST_PORT:-55582}; INITDB_LOCALE=(--locale-provider=icu --icu-locale=en-US --locale=en_US.UTF-8) ;;
  *) echo "locale must be c or icu, not $LOCALE" >&2; exit 2 ;;
esac
DIR=${CATALOG_TEST_DIR:-${TMPDIR:-/tmp}/kyaloon-catalog-test-$LOCALE}
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURES="$ROOT/tests/catalog/fixtures"
LOGIN=chat_test

# The macOS postmaster refuses LC_ALL=C for an ICU cluster whose lc_* are en_US.UTF-8.
if [ "$LOCALE" = icu ]; then export LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8; else export LC_ALL=C LANG=C; fi
export PGHOST=127.0.0.1 PGPORT=$PORT PGUSER=postgres
psql_() { "$PGBIN/psql" -X -q -v ON_ERROR_STOP=1 "$@"; }

# One database from schema.sql, with one fixture.
load_database() {
  local db=$1 schema=$2 fixture=$3
  psql_ -d postgres -c "CREATE DATABASE $db"
  psql_ -d "$db" <<'SQL'
CREATE SCHEMA extensions;
GRANT USAGE ON SCHEMA public, extensions TO anon, authenticated, service_role;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
SQL
  # schema.sql has forward references, so RealDose loads it twice. The second load may only
  # report objects that exist already.
  "$PGBIN/psql" -X -q -d "$db" -f "$schema" >/dev/null 2>&1 || true
  "$PGBIN/psql" -X -q -d "$db" -f "$schema" >/dev/null 2>"$DIR/schema-$db.err" || true
  if grep ERROR "$DIR/schema-$db.err" | grep -v 'already exists$' >&2; then
    echo "the second load of $schema into $db has the errors above" >&2; exit 1
  fi
  psql_ -d "$db" -1 -f "$fixture"
}

up() {
  local schema=$1
  if [ ! -f "$schema" ]; then echo "schema file not found: $schema" >&2; exit 1; fi
  if [ -e "$DIR" ]; then echo "$DIR exists. Run: $0 down $LOCALE" >&2; exit 1; fi
  mkdir -p "$DIR"
  "$PGBIN/initdb" -D "$DIR/data" -U postgres --auth=trust -E UTF8 "${INITDB_LOCALE[@]}" >/dev/null
  "$PGBIN/pg_ctl" -D "$DIR/data" -l "$DIR/log" -w start \
    -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" >/dev/null
  psql_ -d postgres <<'SQL'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
ALTER ROLE postgres SET search_path = "$user", public, extensions;
SQL
  python3 -I "$ROOT/scripts/find-products-fixture.py" "$FIXTURES/find_products" "$DIR/find_products.sql" >/dev/null
  load_database catalog "$schema" "$FIXTURES/category_context.sql"
  load_database find_products "$schema" "$DIR/find_products.sql"
  if [ -n "${CATALOG_TEST_SCALE:-}" ]; then
    load_database find_products_scale "$schema" "$DIR/find_products.sql"
    psql_ -d find_products_scale -1 -v n="$CATALOG_TEST_SCALE" -v rows=2 -f "$ROOT/scripts/find-products-scale-load.sql"
  fi
  psql_ -d postgres -c "CREATE ROLE $LOGIN LOGIN IN ROLE chat_catalog_read"
  echo "CATALOG_TEST_DATABASE_URL=postgres://$LOGIN@127.0.0.1:$PORT/catalog"
  echo "FIND_PRODUCTS_TEST_DATABASE_URL=postgres://$LOGIN@127.0.0.1:$PORT/find_products"
  if [ -n "${CATALOG_TEST_SCALE:-}" ]; then echo "FIND_PRODUCTS_SCALE_DATABASE_URL=postgres://$LOGIN@127.0.0.1:$PORT/find_products_scale"; fi
}

down() {
  if [ -d "$DIR/data" ]; then "$PGBIN/pg_ctl" -D "$DIR/data" -m fast -w stop >/dev/null || true; fi
  rm -rf "$DIR"
}

case "${1:-}" in
  up) up "${2:?usage: $0 up <schema.sql> [c|icu]}" ;;
  down) down ;;
  *) echo "usage: $0 up <schema.sql> [c|icu] | down [c|icu]" >&2; exit 2 ;;
esac
