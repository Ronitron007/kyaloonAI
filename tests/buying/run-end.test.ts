import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { createBuyingHooks } from '../../src/buying/runtime';
import { NO_BUYING, type BuyingHooks } from '../../src/buying/hooks';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { recoverExpiredLeases, runRecovery } from '../../src/llm/recovery';
import { applyRunOutcome } from '../../src/llm/run-outcome';
import { runTurn } from '../../src/llm/tool_loop';
import { callsReply, queueReplies, textReply } from '../llm/loop-kit';
import { CALL_A } from '../contracts/samples';
import { readTask, seedTaskRun } from './fixtures';

let n = 0;
async function inChat<T>(fn: (ctx: DurableObjectState, id: string) => Promise<T> | T): Promise<T> {
  n += 1;
  const id = `run-end-${n}`;
  return runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => fn(ctx, id));
}

afterEach(() => vi.restoreAllMocks());

describe('the end of a driving run (node 14 Q3, N14-D15, N14-D38)', () => {
  it('an outcome from a stale attempt changes no run and no task', async () => {
    const out = await inChat((ctx, id) => {
      const run = seedTaskRun(ctx, id);
      ctx.storage.sql.exec('UPDATE turn_runs SET lease_generation = lease_generation + 1');
      const before = readTask(ctx);
      const store = new ChatStore(ctx.storage);
      const hooks = createBuyingHooks(ctx);
      const ends = (['completed', 'limit'] as const).map((status) => store.transaction((tx) => (
        applyRunOutcome(tx, new CallLedger(ctx.storage), run, status === 'limit' ? { status, scope: 'task' } : { status }, Date.now(), hooks)
      )));
      return { ends, before, after: readTask(ctx), run: store.getTurnRun(run.turn_id)?.status };
    });
    expect(out.ends).toEqual([{ kind: 'none' }, { kind: 'none' }]);
    expect(out.run).toBe('running');
    expect(out.after).toEqual(out.before);
  });

  it('a run end leaves a task that already gave back the lock as it is', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = await inChat((ctx, id) => {
      const run = seedTaskRun(ctx, id, { status: 'awaiting_confirmation' });
      const before = readTask(ctx);
      const end = new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, { status: 'completed' }, Date.now(), createBuyingHooks(ctx)));
      return { end, before, after: readTask(ctx) };
    });
    expect(out.end).toEqual({ kind: 'end', reason: 'completed', error: null });
    expect(out.after).toEqual(out.before);
    const refused = logs.mock.calls.filter((call) => String(call[0]).includes('task_transition_refused'));
    expect(refused).toEqual([]);
  });

  it('a text-only end of the driving run fails the task cannot_proceed', async () => {
    queueReplies(() => textReply('I will wait for you.'));
    const out = await inChat(async (ctx, id) => {
      const run = seedTaskRun(ctx, id);
      const hooks = createBuyingHooks(ctx);
      const outcome = await runTurn(ctx, env, run, { hooks });
      const end = new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now(), hooks));
      return { outcome, end, task: readTask(ctx) };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.end).toEqual({ kind: 'end', reason: 'completed', error: null });
    expect(out.task).toMatchObject({ status: 'failed', failure_code: 'cannot_proceed', release_state: 'pending' });
  });

  it('a retryable infra failure keeps the task running, and the third one fails it internal_error', async () => {
    const attempt = (failures: number) => inChat((ctx, id) => {
      const run = seedTaskRun(ctx, id);
      ctx.storage.sql.exec('UPDATE turn_runs SET failure_count = ?', failures);
      const hooks = createBuyingHooks(ctx);
      const end = new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, { status: 'infra_failed', code: 'upstream_error' }, Date.now(), hooks));
      return { end, task: readTask(ctx) };
    });
    const first = await attempt(0);
    expect(first.end).toEqual({ kind: 'none' });
    expect(first.task.status).toBe('running');
    const third = await attempt(2);
    expect(third.end).toEqual({ kind: 'end', reason: 'error', error: 'llm_unavailable' });
    expect(third.task).toMatchObject({ status: 'failed', failure_code: 'internal_error' });
  });

  it('a final lease failure fails the task internal_error', async () => {
    const out = await inChat(async (ctx, id) => {
      seedTaskRun(ctx, id);
      ctx.storage.sql.exec('UPDATE turn_runs SET failure_count = 2, lease_expires_at = 1');
      const ends = await runRecovery(ctx, Date.now(), createBuyingHooks(ctx));
      return { ends, task: readTask(ctx) };
    });
    expect(out.ends).toEqual([{ run_id: 'run-2', end: { kind: 'end', reason: 'error', error: 'internal_error' } }]);
    expect(out.task).toMatchObject({ status: 'failed', failure_code: 'internal_error', release_state: 'pending' });
  });

  it('a lease failure with retries left keeps the task running', async () => {
    const task = await inChat((ctx, id) => {
      seedTaskRun(ctx, id);
      ctx.storage.sql.exec('UPDATE turn_runs SET lease_expires_at = 1');
      recoverExpiredLeases(ctx, Date.now(), createBuyingHooks(ctx));
      return readTask(ctx);
    });
    expect(task.status).toBe('running');
  });

  it('under NO_BUYING a chat run ends as before and touches no task', async () => {
    queueReplies(() => textReply('hello'));
    const out = await inChat(async (ctx, id) => {
      const run = seedTaskRun(ctx, id);
      const hooks: BuyingHooks = NO_BUYING;
      const outcome = await runTurn(ctx, env, run, { hooks });
      new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now(), hooks));
      return readTask(ctx);
    });
    expect(out).toMatchObject({ status: 'running', step_count: 0, cost_micro_usd: 0 });
  });

  it('under NO_BUYING an offered device call with no task closes no_running_task and the model hears it', async () => {
    const ai = queueReplies(() => callsReply([{ name: 'browser_step', args: CALL_A }]), () => textReply('I cannot do that here.'));
    const hooks: BuyingHooks = {
      ...NO_BUYING,
      surface: () => ({ tools: [{ name: 'browser_step', description: 'test', inputSchema: { type: 'object' } }], systemSuffix: '', task_id: null }),
    };
    const out = await inChat(async (ctx, id) => {
      const outcome = await runTurn(ctx, env, seedTaskRun(ctx, id), { hooks });
      return { outcome, call: new CallLedger(ctx.storage).listAll()[0] };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.call).toMatchObject({ tool_name: 'browser_step', status: 'closed', outcome_cause: 'no_running_task', dispatch_state: 'prepared', task_id: null });
    const second = ai.mock.calls[1]?.[1] as { messages: Array<{ role: string; content: unknown }> };
    expect(JSON.stringify(second.messages.find((m) => m.role === 'tool')?.content)).toContain('No buying task is running.');
  });
});
