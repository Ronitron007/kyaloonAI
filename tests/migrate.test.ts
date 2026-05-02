import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';
import { migrations } from '../src/database/migrations-list';
import { applyMigrations } from '../src/database/migrate';

describe('applyMigrations', () => {
  it('applies all pending migrations on a fresh DO and is idempotent on re-run', async () => {
    const id = env.USER_DO.idFromName('mig-test-user');
    const stub = env.USER_DO.get(id);

    await runInDurableObject(stub, async (_instance, ctx) => {
      // First call: applies all migrations.
      const applied1 = applyMigrations(ctx.storage.sql, migrations);
      expect(applied1).toBe(migrations.length);

      // _sql_schema_migrations table should now hold one row per migration.
      const rows = ctx.storage.sql
        .exec('SELECT id FROM _sql_schema_migrations ORDER BY id')
        .toArray();
      expect(rows.map((r) => r.id)).toEqual(migrations.map((_, i) => i + 1));

      // Second call: no-op (idempotent).
      const applied2 = applyMigrations(ctx.storage.sql, migrations);
      expect(applied2).toBe(0);
    });
  });
});
