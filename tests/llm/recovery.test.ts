import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { HUMAN_WAIT_MS } from '../../src/agent-contracts';
import { NO_BUYING, type BuyingHooks, type TaskFacts } from '../../src/buying/hooks';
import { CallLedger, type NewCall } from '../../src/database/call-ledger';
import { ChatStore, MAX_CONSECUTIVE_FAILURES, RUN_LEASE_MS } from '../../src/database/chat-store';
import { expireWaits, recoverExpiredLeases, runRecovery } from '../../src/llm/recovery';
import { MCQ_INPUT, queueReplies, textReply } from './loop-kit';

afterEach(() => vi.restoreAllMocks());

const STEP = { status_line: 'Adding the pack to the cart', actions: [{ type: 'click', ref: 4102 }] };

function newCall(id: string, seq: number, index: number, extra: Partial<NewCall> = {}): NewCall {
  return {
    tool_use_id: id, run_id: 'run-1', assistant_seq: seq, tool_index: index, tool_name: 'show_multiple_choice_questions',
    capability_kind: 'human', continuation: 'new_run', input_digest: 'sha256:' + '0'.repeat(64), input_valid: true,
    contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null, ...extra,
  };
}

async function inChat<T>(name: string, run: (ctx: DurableObjectState, store: ChatStore, ledger: CallLedger) => Promise<T> | T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => run(ctx, new ChatStore(ctx.storage), new CallLedger(ctx.storage)));
}

/** A run that waits on one call at assistant row 2. */
function seedWait(ctx: DurableObjectState, store: ChatStore, ledger: CallLedger, call: NewCall, input: unknown, expiresAt: number): void {
  store.initChatMeta('c', 'u', 1);
  store.insertUserMessage({ turn_id: 'run-1', content_json: JSON.stringify([{ type: 'text', text: 'hi' }]), created_at: 1 });
  ctx.storage.sql.exec(`INSERT INTO messages (seq, role, content_json, created_at) VALUES (2, 'assistant', ?, 1)`,
    JSON.stringify([{ type: 'tool_use', id: call.tool_use_id, name: call.tool_name, input }]));
  store.createPendingTurnRun({ turn_id: 'run-1', user_id: 'u', chat_id: 'c', now: 1 });
  const run = store.claimNextRunnable(2)!;
  ledger.insertCalls([call], 2);
  ledger.markIssued(call.tool_use_id, 2);
  store.enterWait('run-1', run.lease_generation, call.tool_use_id, expiresAt, 3);
}

const task = (status: TaskFacts['status']): TaskFacts => ({ task_id: 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2F', status, executor_id: 'e', connection_id: 'k', contracts_hash: 'sha256:a' });

describe('wait expiry (spec 8.2)', () => {
  it('an expired question closes no_response and queues one expiry continuation', async () => {
    const out = await inChat('rec-human', (ctx, store, ledger) => {
      seedWait(ctx, store, ledger, newCall('tu_2_0', 2, 0), MCQ_INPUT, 100);
      expireWaits(ctx, 100, NO_BUYING);
      expireWaits(ctx, 101, NO_BUYING);
      return {
        call: ledger.get('tu_2_0'),
        old: store.getTurnRun('run-1'),
        next: store.getTurnRun('expiry:tu_2_0'),
        trigger: store.getTriggerRow('expiry:tu_2_0'),
      };
    });
    expect(out.call).toMatchObject({ status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'no_response' });
    expect(out.old).toMatchObject({ status: 'completed' });
    expect(out.next).toMatchObject({ status: 'pending' });
    expect(out.trigger?.content_json).toContain('No answer arrived before the deadline.');
  });

  it('Stop wins over the expiry continuation', async () => {
    const out = await inChat('rec-human-stop', (ctx, store, ledger) => {
      seedWait(ctx, store, ledger, newCall('tu_2_0', 2, 0), MCQ_INPUT, 100);
      expireWaits(ctx, 100, { ...NO_BUYING, cancellation: () => ({ requested_at: 50, deadline_at: 55 }) });
      return { old: store.getTurnRun('run-1'), next: store.getTurnRun('expiry:tu_2_0') };
    });
    expect(out).toEqual({ old: expect.objectContaining({ status: 'completed' }), next: undefined });
  });

  it('an expired device wait sends the same run back to the queue while its task runs', async () => {
    const closed: string[] = [];
    const hooks: BuyingHooks = { ...NO_BUYING, taskFacts: () => task('running'), onCallClosed: (_s, call, closure) => { closed.push(`${call.tool_use_id}:${closure.kind === 'synthetic' ? closure.cause : 'accepted'}`); } };
    const out = await inChat('rec-device', (ctx, store, ledger) => {
      seedWait(ctx, store, ledger, newCall('tu_2_0', 2, 0, { tool_name: 'browser_step', capability_kind: 'device', continuation: 'same_run', task_id: task('running').task_id, executor_id: 'e' }), STEP, 100);
      expireWaits(ctx, 100, hooks);
      return { run: store.getTurnRun('run-1'), row: store.listMessages().at(-1)?.content_json };
    });
    expect(out.run).toMatchObject({ status: 'pending', failure_count: 0 });
    expect(out.row).toContain('"status":"outcome_unknown"');
    expect(closed).toEqual(['tu_2_0:no_response']);
  });

  it('an expired device wait of a final task completes the run with no continuation', async () => {
    const out = await inChat('rec-device-final', (ctx, store, ledger) => {
      seedWait(ctx, store, ledger, newCall('tu_2_0', 2, 0, { tool_name: 'browser_step', capability_kind: 'device', continuation: 'same_run', task_id: task('aborted').task_id }), STEP, 100);
      expireWaits(ctx, 100, { ...NO_BUYING, taskFacts: () => task('aborted') });
      return store.getTurnRun('run-1');
    });
    expect(out).toMatchObject({ status: 'completed' });
  });
});

describe('lease recovery (spec 9.2, 9.3 and 9.4)', () => {
  it('repairs a prepared call as not sent and an issued call as orphan_recovered, once for each generation', async () => {
    const out = await inChat('rec-lease', (ctx, store, ledger) => {
      store.createPendingTurnRun({ turn_id: 'run-1', user_id: 'u', chat_id: 'c', now: 1 });
      store.claimNextRunnable(10);
      ledger.insertCalls([
        newCall('tu_5_0', 5, 0, { tool_name: 'search_products', capability_kind: 'server', continuation: 'continue_loop' }),
        newCall('tu_5_1', 5, 1, { tool_name: 'get_chat_state', capability_kind: 'server', continuation: 'continue_loop' }),
      ], 10);
      ledger.markIssued('tu_5_0', 11);
      const first = recoverExpiredLeases(ctx, 10 + RUN_LEASE_MS, NO_BUYING);
      const second = recoverExpiredLeases(ctx, 10 + RUN_LEASE_MS + 1, NO_BUYING);
      return { first, second, a: ledger.get('tu_5_0'), b: ledger.get('tu_5_1'), run: store.getTurnRun('run-1') };
    });
    expect(out.a).toMatchObject({ outcome_cause: 'orphan_recovered' });
    expect(out.b).toMatchObject({ outcome_cause: 'executor_unavailable' });
    expect(out.run).toMatchObject({ status: 'pending', failure_count: 1 });
    expect(out.first).toEqual([]);
    expect(out.second).toEqual([]);
  });

  it('the third failed generation fails the run and reports one end', async () => {
    const ends = await inChat('rec-lease-three', (ctx, store) => {
      store.createPendingTurnRun({ turn_id: 'run-1', user_id: 'u', chat_id: 'c', now: 1 });
      const all = [];
      for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
        const now = 1000 * (i + 1);
        store.claimNextRunnable(now);
        all.push(...recoverExpiredLeases(ctx, now + RUN_LEASE_MS, NO_BUYING));
      }
      return { all, run: store.getTurnRun('run-1') };
    });
    expect(ends.run).toMatchObject({ status: 'failed', failure_count: 3 });
    expect(ends.all).toEqual([{ run_id: 'run-1', end: { kind: 'end', reason: 'error', error: 'internal_error' } }]);
  });

  it('recovers a running row from before migration 6 once', async () => {
    const run = await inChat('rec-premigration', (ctx, store) => {
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, attempt_count, created_at, updated_at)
         VALUES ('old', 'u', 'c', 'running', 'none', 3, 1, 1000)`,
      );
      recoverExpiredLeases(ctx, 1000 + RUN_LEASE_MS, NO_BUYING);
      recoverExpiredLeases(ctx, 2000 + RUN_LEASE_MS, NO_BUYING);
      return store.getTurnRun('old');
    });
    expect(run).toMatchObject({ status: 'pending', failure_count: 1 });
  });

  it('after a crash between server calls, the retry reruns nothing and every call has one outcome (review focus 3)', async () => {
    const ai = queueReplies(() => textReply('Here is what I found.'));
    const id = 'rec-three-calls';
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    await stub.fetch(new Request('http://x/'));
    await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);
      const ledger = new CallLedger(ctx.storage);
      store.initChatMeta(id, 'u', 1);
      store.insertUserMessage({ turn_id: 'run-1', content_json: JSON.stringify([{ type: 'text', text: 'hi' }]), created_at: 1 });
      ctx.storage.sql.exec(`INSERT INTO messages (seq, role, content_json, created_at) VALUES (2, 'assistant', ?, 1)`, JSON.stringify([
        { type: 'tool_use', id: 'tu_2_0', name: 'get_chat_state', input: {} },
        { type: 'tool_use', id: 'tu_2_1', name: 'update_chat_state', input: { updates: { primary_goal: 'sleep' } } },
        { type: 'tool_use', id: 'tu_2_2', name: 'get_chat_state', input: {} },
      ]));
      store.createPendingTurnRun({ turn_id: 'run-1', user_id: 'u', chat_id: id, now: 1 });
      store.claimNextRunnable(10);
      ledger.insertCalls([0, 1, 2].map((i) => newCall(`tu_2_${i}`, 2, i, { tool_name: i === 1 ? 'update_chat_state' : 'get_chat_state', capability_kind: 'server', continuation: 'continue_loop' })), 10);
      ledger.markIssued('tu_2_0', 11);
      store.insertResultRow({ content_json: JSON.stringify([{ type: 'tool_result', tool_use_id: 'tu_2_0', content: [{ type: 'text', text: '{}' }] }]), turn_id: null, created_at: 12 });
      ledger.close('tu_2_0', { outcome_kind: 'accepted', outcome_cause: null, result_digest: null }, 12);
      ledger.markIssued('tu_2_1', 13);
      ctx.storage.sql.exec(`UPDATE turn_runs SET lease_expires_at = 0 WHERE turn_id = 'run-1'`);
    });
    await runInDurableObject(stub, async (instance) => { await (instance as unknown as { alarm(): Promise<void> }).alarm(); });
    await runInDurableObject(stub, async (instance) => { await (instance as unknown as { alarm(): Promise<void> }).alarm(); });
    const calls = await runInDurableObject(stub, async (_, ctx) => new CallLedger(ctx.storage).listAll().map((c) => [c.tool_use_id, c.outcome_kind, c.outcome_cause]));
    expect(calls).toEqual([
      ['tu_2_0', 'accepted', null],
      ['tu_2_1', 'synthetic', 'orphan_recovered'],
      ['tu_2_2', 'synthetic', 'executor_unavailable'],
    ]);
    const request = ai.mock.calls[0]?.[1] as { messages: Array<{ role: string }> };
    expect(request.messages.filter((m) => m.role === 'tool')).toHaveLength(3);
  });
});

describe('legacy waits (spec 14)', () => {
  function legacy(ctx: DurableObjectState, rows: Array<{ seq: number; role: 'user' | 'assistant'; content: unknown[] }>, pending: string | null, updatedAt: number): void {
    const store = new ChatStore(ctx.storage);
    store.initChatMeta('c', 'u', 1);
    store.insertUserMessage({ turn_id: 'run-1', content_json: JSON.stringify([{ type: 'text', text: 'hi' }]), created_at: 1 });
    for (const row of rows) ctx.storage.sql.exec(`INSERT INTO messages (seq, role, content_json, created_at) VALUES (?, ?, ?, 1)`, row.seq, row.role, JSON.stringify(row.content));
    ctx.storage.sql.exec(
      `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, attempt_count, created_at, updated_at)
       VALUES ('run-1', 'u', 'c', 'waiting_frontend_tool', 'none', ?, 1, 1, ?)`, pending, updatedAt,
    );
  }
  const mcq = (id: string) => ({ type: 'tool_use', id, name: 'show_multiple_choice_questions', input: MCQ_INPUT });

  it('adopts an old question wait with the old fixed deadline', async () => {
    const out = await inChat('rec-legacy-human', async (ctx, store, ledger) => {
      legacy(ctx, [{ seq: 2, role: 'assistant', content: [mcq('functions.show_multiple_choice_questions:0')] }], 'functions.show_multiple_choice_questions:0', 5000);
      await runRecovery(ctx, 6000, NO_BUYING);
      await runRecovery(ctx, 6001, NO_BUYING);
      return { call: ledger.get('functions.show_multiple_choice_questions:0'), run: store.getTurnRun('run-1') };
    });
    expect(out.call).toMatchObject({ status: 'open', capability_kind: 'human', dispatch_state: 'issued', assistant_seq: 2, tool_index: 0 });
    expect(out.run).toMatchObject({ status: 'waiting_frontend_tool', expires_at: 5000 + HUMAN_WAIT_MS });
  });

  it('adopts and expires an overdue question wait in one pass', async () => {
    const out = await inChat('rec-legacy-overdue', async (ctx, store) => {
      legacy(ctx, [{ seq: 2, role: 'assistant', content: [mcq('q1')] }], 'q1', 1000);
      await runRecovery(ctx, 1000 + HUMAN_WAIT_MS + 1, NO_BUYING);
      return { run: store.getTurnRun('run-1'), next: store.getTurnRun('expiry:q1') };
    });
    expect(out.run).toMatchObject({ status: 'completed' });
    expect(out.next).toMatchObject({ status: 'pending' });
  });

  it('fails a legacy data wait, a missing call, a repeated provider ID and a contradicted wait once each', async () => {
    const cases: Array<[string, Array<{ seq: number; role: 'user' | 'assistant'; content: unknown[] }>, string | null, string]> = [
      ['rec-legacy-data', [{ seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: 'd1', name: 'search_products', input: {} }] }], 'd1', 'legacy proxy tool wait'],
      ['rec-legacy-missing', [], 'gone', 'legacy_wait_without_call'],
      ['rec-legacy-repeat', [
        { seq: 2, role: 'assistant', content: [mcq('functions.show_multiple_choice_questions:0')] },
        { seq: 3, role: 'assistant', content: [mcq('functions.show_multiple_choice_questions:0')] },
      ], 'functions.show_multiple_choice_questions:0', 'legacy_wait_ambiguous'],
      ['rec-legacy-contradicted', [
        { seq: 2, role: 'assistant', content: [mcq('q1')] },
        { seq: 3, role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: [] }] },
      ], 'q1', 'legacy_wait_contradicted'],
    ];
    for (const [name, rows, pending, code] of cases) {
      const run = await inChat(name, async (ctx, store) => {
        legacy(ctx, rows, pending, 1000);
        await runRecovery(ctx, 2000, NO_BUYING);
        await runRecovery(ctx, 3000, NO_BUYING);
        return store.getTurnRun('run-1');
      });
      expect(run, name).toMatchObject({ status: 'failed', last_error: code });
    }
  });

  it('changes nothing in a settled conversation', async () => {
    const out = await inChat('rec-settled', async (ctx, store) => {
      store.initChatMeta('c', 'u', 1);
      store.insertUserMessage({ turn_id: 't', content_json: '[{"type":"text","text":"hi"}]', created_at: 1 });
      const before = ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM messages`).one();
      await runRecovery(ctx, 10_000_000, NO_BUYING);
      return { before, after: ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM messages`).one() };
    });
    expect(out.after).toEqual(out.before);
  });
});
