// Thin wrapper around DO SQLite. Applies a list of (id, sql) migrations in order,
// tracking applied ids in `_sql_schema_migrations`. Idempotent: re-running with
// the same list applies nothing. Returns the number of migrations applied this call.
//
// PRAGMA user_version is not supported on DO SQLite, so we maintain our own table.

export interface Migration {
  id: number;       // dense 1..N
  name: string;     // for debugging
  sql: string;
}

type SqlExec = {
  exec: (query: string, ...bindings: unknown[]) => {
    one: () => Record<string, unknown>;
    toArray: () => Record<string, unknown>[];
  };
};

export function applyMigrations(sql: SqlExec, migrations: readonly Migration[]): number {
  // Tracking table.
  sql.exec(`
    CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Highest applied id.
  const row = sql.exec(
    'SELECT COALESCE(MAX(id), 0) AS version FROM _sql_schema_migrations',
  ).one();
  const version = Number(row.version ?? 0);

  let applied = 0;
  for (const m of migrations) {
    if (m.id <= version) continue;
    // Drizzle-generated SQL contains multiple statements separated by
    // `--> statement-breakpoint`. Split + exec each (DO SQLite's exec runs one).
    for (const stmt of m.sql.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)) {
      sql.exec(stmt);
    }
    sql.exec(
      'INSERT INTO _sql_schema_migrations (id, name) VALUES (?, ?)',
      m.id, m.name,
    );
    applied += 1;
  }
  return applied;
}
