import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';
import { applyMigrations, type Migration } from '../src/database/migrate';

// Two-statement migration where stmt 2 is intentionally invalid.
// If the wrapper transactions correctly, stmt 1's table must NOT exist after
// failure (rollback). And re-running must NOT throw "table already exists".
//
// id=999 is well above any real migration the DO constructor will have applied,
// so this fixture is never skipped by the `m.id <= version` short-circuit.
const FIXTURE: readonly Migration[] = [
  {
    id: 999,
    name: 'fixture_partial_fail',
    sql:
      `CREATE TABLE fixture_a (x INTEGER PRIMARY KEY);` +
      `--> statement-breakpoint` +
      `CREATE TABLE fixture_a (x INTEGER PRIMARY KEY);`, // duplicate → fails
  },
];

describe('applyMigrations transactional behavior', () => {
  it('rolls back the entire migration if any statement fails', async () => {
    const id = env.USER_DO.idFromName('mig-tx-test-1');
    const stub = env.USER_DO.get(id);

    await runInDurableObject(stub, async (_instance, ctx) => {
      // First attempt — must throw.
      expect(() => applyMigrations(ctx, FIXTURE)).toThrow();

      // The successful CREATE TABLE from stmt 1 must have been rolled back.
      const tables = ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='fixture_a'")
        .toArray();
      expect(tables).toHaveLength(0);

      // The migration tracking row must NOT have been inserted.
      const tracked = ctx.storage.sql
        .exec("SELECT id FROM _sql_schema_migrations WHERE id=999 AND name='fixture_partial_fail'")
        .toArray();
      expect(tracked).toHaveLength(0);
    });
  });

  it('re-running after a failure does not produce "already exists" errors', async () => {
    const id = env.USER_DO.idFromName('mig-tx-test-2');
    const stub = env.USER_DO.get(id);

    await runInDurableObject(stub, async (_instance, ctx) => {
      expect(() => applyMigrations(ctx, FIXTURE)).toThrow();
      // Second attempt should still throw the same SQL error (duplicate),
      // NOT "table fixture_a already exists" (which would mean stmt 1 leaked).
      expect(() => applyMigrations(ctx, FIXTURE)).toThrow(/(duplicate|already)/i);
      const tables = ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='fixture_a'")
        .toArray();
      expect(tables).toHaveLength(0);
    });
  });
});
