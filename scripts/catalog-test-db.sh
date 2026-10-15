#!/bin/bash
# A throwaway PostgreSQL 18 cluster for the answer-engine catalog tests. The recipe is the one of
# RealDose api/tests/db/throwaway-pg.sh: TCP on 127.0.0.1 only, no unix socket, and the Supabase
# roles and schemas that schema.sql expects.
#
#   git -C ../RealDose show 586f23f6:api/src/db/schema.sql > /tmp/schema.sql
#   scripts/catalog-test-db.sh up /tmp/schema.sql      # prints CATALOG_TEST_DATABASE_URL=...
#   CATALOG_TEST_DATABASE_URL=... pnpm vitest run tests/catalog/answer_engine.db.test.ts
#   scripts/catalog-test-db.sh down
#
# The tests connect as a login in chat_catalog_read, so they prove that the chat role can run
# every query. The fixture rows load as the superuser.
set -euo pipefail

PGBIN=${PGBIN:-/opt/homebrew/opt/postgresql@18/bin}
PORT=${CATALOG_TEST_PORT:-55491}
DIR=${CATALOG_TEST_DIR:-${TMPDIR:-/tmp}/kyaloon-catalog-test}
FIXTURE="$(cd "$(dirname "$0")/.." && pwd)/tests/catalog/fixtures/answer_engine.sql"
LOGIN=chat_test

export LC_ALL=C LANG=C PGHOST=127.0.0.1 PGPORT=$PORT PGUSER=postgres
psql_() { "$PGBIN/psql" -X -q -v ON_ERROR_STOP=1 "$@"; }

up() {
  local schema=$1
  if [ ! -f "$schema" ]; then echo "schema file not found: $schema" >&2; exit 1; fi
  if [ -e "$DIR" ]; then echo "$DIR exists. Run: $0 down" >&2; exit 1; fi
  mkdir -p "$DIR"
  "$PGBIN/initdb" -D "$DIR/data" -U postgres --auth=trust >/dev/null
  "$PGBIN/pg_ctl" -D "$DIR/data" -l "$DIR/log" -w start \
    -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" >/dev/null
  psql_ -d postgres <<'SQL'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
ALTER ROLE postgres SET search_path = "$user", public, extensions;
CREATE DATABASE catalog;
SQL
  psql_ -d catalog <<'SQL'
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
  "$PGBIN/psql" -X -q -d catalog -f "$schema" >/dev/null 2>&1 || true
  "$PGBIN/psql" -X -q -d catalog -f "$schema" >/dev/null 2>"$DIR/schema.err" || true
  if grep ERROR "$DIR/schema.err" | grep -v 'already exists$' >&2; then
    echo "the second load of $schema has the errors above" >&2; exit 1
  fi
  psql_ -d catalog -1 -f "$FIXTURE"
  psql_ -d catalog -c "CREATE ROLE $LOGIN LOGIN IN ROLE chat_catalog_read"
  echo "CATALOG_TEST_DATABASE_URL=postgres://$LOGIN@127.0.0.1:$PORT/catalog"
}

down() {
  if [ -d "$DIR/data" ]; then "$PGBIN/pg_ctl" -D "$DIR/data" -m fast -w stop >/dev/null || true; fi
  rm -rf "$DIR"
}

case "${1:-}" in
  up) up "${2:?usage: $0 up <schema.sql>}" ;;
  down) down ;;
  *) echo "usage: $0 up <schema.sql> | down" >&2; exit 2 ;;
esac
