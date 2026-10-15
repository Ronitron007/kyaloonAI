import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { migrations } from '../../src/database/migrations-list';

type Stub = DurableObjectStub;

async function warm(stub: Stub): Promise<Stub> {
  await stub.fetch(new Request('http://x/'));
  return stub;
}

async function columns(stub: Stub, table: string): Promise<string[]> {
  return runInDurableObject(stub, async (_, ctx) =>
    ctx.storage.sql.exec(`PRAGMA table_info('${table}')`).toArray().map((row) => String(row['name'])));
}

function insertTask(ctx: DurableObjectState, task_id: string, chat_id: string, status: string): void {
  ctx.storage.sql.exec(
    `INSERT INTO buying_tasks (task_id, chat_id, user_id, contracts_hash, status, revision, spec_json, source_tool_use_id, start_tool_use_id, created_at, updated_at)
     VALUES (?, ?, 'u1', 'sha256:x', ?, 1, '{}', 'tu_1_0', 'tu_2_0', 1, 1)`, task_id, chat_id, status);
}

describe('migration 7: buying tasks (node 14 Q1)', () => {
  it('registers 0006_buying_tasks as migration 7, after 0005_tool_call_ledger', () => {
    expect(migrations.map((m) => [m.id, m.name])).toContainEqual([6, '0005_tool_call_ledger']);
    expect(migrations.map((m) => [m.id, m.name])).toContainEqual([7, '0006_buying_tasks']);
  });

  it('migration 7 creates buying_tasks, task_reservation and guard_verdict in the ChatDO and the UserDO', async () => {
    const chat = await warm(env.CHAT_DO.get(env.CHAT_DO.idFromName('mig7-chat')));
    const user = await warm(env.USER_DO.get(env.USER_DO.idFromName('mig7-user')));
    for (const stub of [chat, user]) {
      expect(await columns(stub, 'buying_tasks')).toEqual(expect.arrayContaining([
        'task_id', 'chat_id', 'user_id', 'contracts_hash', 'status', 'failure_code', 'revision', 'spec_json', 'settings_json',
        'source_tool_use_id', 'start_tool_use_id', 'active_run_id', 'grant_request_id', 'grant_digest', 'grant_target_id',
        'executor_id', 'connection_id', 'running_since', 'step_count', 'closing_steps', 'input_tokens', 'output_tokens',
        'cost_micro_usd', 'reserved_micro_usd', 'release_state', 'release_attempts', 'release_next_at', 'announced_revision',
        'created_at', 'updated_at', 'finished_at',
      ]));
      expect(await columns(stub, 'task_reservation')).toEqual(['id', 'task_id', 'chat_id', 'request_id', 'reserved_at']);
      expect(await columns(stub, 'tool_calls')).toContain('guard_verdict');
      const applied = await runInDurableObject(stub, async (_, ctx) =>
        ctx.storage.sql.exec('SELECT id FROM _sql_schema_migrations WHERE id = 7').toArray().length);
      expect(applied).toBe(1);
    }
  });

  it('the partial index refuses a second live task in one chat', async () => {
    const stub = await warm(env.CHAT_DO.get(env.CHAT_DO.idFromName('mig7-live')));
    await runInDurableObject(stub, async (_, ctx) => {
      insertTask(ctx, 'task_a', 'c1', 'running');
      expect(() => insertTask(ctx, 'task_b', 'c1', 'created')).toThrow(/UNIQUE/);
      insertTask(ctx, 'task_c', 'c2', 'created');
    });
  });

  it('the partial index accepts a new task after the first is final', async () => {
    const stub = await warm(env.CHAT_DO.get(env.CHAT_DO.idFromName('mig7-final')));
    await runInDurableObject(stub, async (_, ctx) => {
      insertTask(ctx, 'task_a', 'c1', 'running');
      ctx.storage.sql.exec(`UPDATE buying_tasks SET status = 'failed' WHERE task_id = 'task_a'`);
      insertTask(ctx, 'task_b', 'c1', 'created');
      ctx.storage.sql.exec(`UPDATE buying_tasks SET status = 'aborted' WHERE task_id = 'task_b'`);
      insertTask(ctx, 'task_c', 'c1', 'awaiting_confirmation');
      expect(() => insertTask(ctx, 'task_d', 'c1', 'created')).toThrow(/UNIQUE/);
      const count = ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM buying_tasks').one()['n'];
      expect(count).toBe(3);
    });
  });
});
