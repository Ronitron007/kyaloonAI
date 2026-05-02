import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';
import { migrations } from '../src/database/migrations-list';
import { applyMigrations } from '../src/database/migrate';

describe('applyMigrations', () => {
  it('populates _sql_schema_migrations and is idempotent on re-run', async () => {
    // The DO constructor already calls applyMigrations on materialization
    // (see Task 8 / do-init.test.ts for the fresh-apply count verification).
    // Here we verify the post-state: tracking table is correct, re-runs are no-ops.
    const id = env.USER_DO.idFromName('mig-test-user');
    const stub = env.USER_DO.get(id);

    await runInDurableObject(stub, async (_instance, ctx) => {
      const rows = ctx.storage.sql
        .exec('SELECT id FROM _sql_schema_migrations ORDER BY id')
        .toArray();
      expect(rows.map((r) => r.id)).toEqual(migrations.map((_, i) => i + 1));

      // Re-running with the same list is a no-op.
      const applied = applyMigrations(ctx.storage.sql, migrations);
      expect(applied).toBe(0);
    });
  });
});
