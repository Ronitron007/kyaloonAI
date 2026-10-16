# Live systems (RealDose) `rules.live_systems`

- RealDose staging and production share one Supabase database. Each migration reaches production.

- The permission classifier blocks `supabase db push`. Rohan runs it, after a dry run from a checkout with exactly the pending migration files.

- Never edit an applied migration. To retire an unapplied migration, delete its file and restore `api/src/db/schema.sql` to the live state.

- You can run read-only SQL on the live database through the Supabase MCP `execute_sql` tool on project `jcwjehiiilfougysswis`.

- Test SQL on a throwaway local Postgres 18 on TCP 127.0.0.1, started with `-c unix_socket_directories=''`.
