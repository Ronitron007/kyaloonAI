import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';
import { migrations } from '../../src/database/migrations-list';

async function columns(name: string, table: string): Promise<string[]> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) =>
    ctx.storage.sql.exec(`PRAGMA table_info('${table}')`).toArray().map((row) => String(row['name'])));
}

describe('migration 6: the tool-call ledger (spec 4 and 14)', () => {
  it('registers 0005_tool_call_ledger as migration 6, after 0004_turn_charges', () => {
    expect(migrations.map((m) => [m.id, m.name])).toContainEqual([5, '0004_turn_charges']);
    expect(migrations.map((m) => [m.id, m.name])).toContainEqual([6, '0005_tool_call_ledger']);
  });

  it('creates the ledger, the receipts and the index intent', async () => {
    expect(await columns('mig6-ledger', 'tool_calls')).toEqual(expect.arrayContaining([
      'tool_use_id', 'run_id', 'assistant_seq', 'tool_index', 'tool_name', 'capability_kind', 'continuation',
      'contracts_hash', 'task_id', 'executor_id', 'grant_ref', 'input_digest', 'input_valid', 'status',
      'dispatch_state', 'opened_at', 'issued_at', 'closed_at', 'outcome_kind', 'outcome_cause', 'result_seq',
      'result_digest', 'late_note_seq', 'late_digest', 'late_run_id',
    ]));
    expect(await columns('mig6-receipts', 'tool_result_receipts')).toEqual(expect.arrayContaining([
      'submission_id', 'tool_use_id', 'digest', 'disposition', 'result_seq', 'created_at',
    ]));
    expect(await columns('mig6-index', 'chat_index_sync')).toEqual(expect.arrayContaining([
      'id', 'last_msg_at', 'title', 'version', 'attempts', 'next_attempt_at',
    ]));
  });

  it('adds the run fields with failure_count starting at zero', async () => {
    expect(await columns('mig6-runs', 'turn_runs')).toEqual(expect.arrayContaining([
      'expires_at', 'last_heartbeat_at', 'failure_count', 'lease_generation', 'lease_expires_at',
      'failure_recorded_generation', 'model_steps', 'attempt_count',
    ]));
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('mig6-defaults'));
    await stub.fetch(new Request('http://x/'));
    const row = await runInDurableObject(stub, async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, attempt_count, created_at, updated_at)
         VALUES ('t', 'u', 'c', 'running', 'none', 2, 1, 1)`,
      );
      return ctx.storage.sql.exec(`SELECT failure_count, lease_generation, model_steps, failure_recorded_generation FROM turn_runs`).one();
    });
    expect(row).toEqual({ failure_count: 0, lease_generation: 0, model_steps: 0, failure_recorded_generation: 0 });
  });

  it('never copies attempt_count into failure_count', () => {
    expect(migrations.find((m) => m.id === 6)?.sql).not.toMatch(/attempt_count/);
  });

  it('refuses a second call at the same response position', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('mig6-unique'));
    await stub.fetch(new Request('http://x/'));
    await runInDurableObject(stub, async (_, ctx) => {
      const insert = (id: string) => ctx.storage.sql.exec(
        `INSERT INTO tool_calls (tool_use_id, run_id, assistant_seq, tool_index, tool_name, capability_kind, continuation,
           input_digest, input_valid, status, dispatch_state, opened_at)
         VALUES (?, 'r', 4, 0, 'get_chat_state', 'server', 'continue_loop', 'sha256:x', 1, 'open', 'prepared', 1)`, id);
      insert('tu_4_0');
      expect(() => insert('tu_4_0_again')).toThrow(/UNIQUE/);
    });
  });
});

describe('migration 8: tool_calls.sent_at (review 2026-10-15 item 3)', () => {
  it('registers 0007_tool_calls_sent_at as migration 8 and adds a nullable sent_at', async () => {
    expect(migrations.find((m) => m.id === 8)).toMatchObject({ id: 8, name: '0007_tool_calls_sent_at' });
    expect(await columns('mig8-sent-at', 'tool_calls')).toContain('sent_at');
  });
});

describe('migration 10: turn cancel columns (stop-chat I5a)', () => {
  it('leaves both cancel columns null on a new run of a fresh ChatDO', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('mig10-cancel'));
    await stub.fetch(new Request('http://x/'));
    const row = await runInDurableObject(stub, async (_, ctx) => {
      new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: 't', user_id: 'u', chat_id: 'c', now: 1 });
      return ctx.storage.sql.exec<{ cancel_requested_at: number | null; cancel_deadline_at: number | null }>(
        `SELECT cancel_requested_at, cancel_deadline_at FROM turn_runs WHERE turn_id = 't'`,
      ).one();
    });
    expect(row).toEqual({ cancel_requested_at: null, cancel_deadline_at: null });
  });
});
