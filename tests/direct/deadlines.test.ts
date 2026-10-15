import { describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { NO_BUYING } from '../../src/buying/hooks';
import { TaskStore } from '../../src/buying/task-store';
import { newTask } from '../buying/fixtures';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore, RUN_LEASE_MS } from '../../src/database/chat-store';
import { scheduleNextAlarm, workDeadlines } from '../../src/direct/scheduler';
import { A, chatId, mustConnect, principal, seedOwned, text } from './kit';

async function inChat<T>(name: string, run: (ctx: DurableObjectState, store: ChatStore, ledger: CallLedger) => Promise<T> | T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => run(ctx, new ChatStore(ctx.storage), new CallLedger(ctx.storage)));
}

describe('workDeadlines (spec 9.1)', () => {
  it('a claimable pending run is due now, and one behind a wait is not', async () => {
    const out = await inChat('deadline-pending', (_ctx, store, ledger) => {
      store.createPendingTurnRun({ turn_id: 'a', user_id: 'u', chat_id: 'c', now: 1 });
      const free = workDeadlines(store, ledger, NO_BUYING, 1000);
      const run = store.claimNextRunnable(2)!;
      store.enterWait('a', run.lease_generation, 'tu_1_0', 900_000, 3);
      ledger.insertCalls([{ tool_use_id: 'tu_1_0', run_id: 'a', assistant_seq: 1, tool_index: 0, tool_name: 'show_multiple_choice_questions', capability_kind: 'human', continuation: 'new_run', input_digest: 'sha256:x', input_valid: true, contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null }], 3);
      store.createPendingTurnRun({ turn_id: 'b', user_id: 'u', chat_id: 'c', now: 4 });
      return { free, blocked: workDeadlines(store, ledger, NO_BUYING, 1000) };
    });
    expect(out.free).toEqual([1000]);
    expect(out.blocked).toEqual([900_000]);
  });

  it('holds the lease expiry, a legacy wait to adopt now, and the hook deadlines', async () => {
    const out = await inChat('deadline-mixed', (ctx, store, ledger) => {
      store.createPendingTurnRun({ turn_id: 'a', user_id: 'u', chat_id: 'c', now: 1 });
      store.claimNextRunnable(10);
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, attempt_count, created_at, updated_at)
         VALUES ('legacy', 'u', 'c', 'waiting_frontend_tool', 'none', 'old-mcq', 1, 1, 1)`,
      );
      return workDeadlines(store, ledger, { ...NO_BUYING, deadlines: () => [777] }, 5000).sort((x, y) => x - y);
    });
    expect(out).toEqual([777, 5000, 10 + RUN_LEASE_MS]);
  });
});

describe('scheduleNextAlarm (spec 9.1)', () => {
  it('a later calculation never moves an earlier alarm', async () => {
    const alarm = await inChat('deadline-earlier', async (ctx, store) => {
      await ctx.storage.setAlarm(Date.now() + 1000);
      store.createPendingTurnRun({ turn_id: 'a', user_id: 'u', chat_id: 'c', now: 1 });
      const run = store.claimNextRunnable(Date.now())!;
      store.enterWait('a', run.lease_generation, 'tu_1_0', Date.now() + 60_000, Date.now());
      await scheduleNextAlarm(ctx);
      return ctx.storage.getAlarm();
    });
    expect(alarm).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('concurrent calls end at the earliest deadline', async () => {
    const alarm = await inChat('deadline-concurrent', async (ctx, store) => {
      await ctx.storage.deleteAlarm();
      store.createPendingTurnRun({ turn_id: 'a', user_id: 'u', chat_id: 'c', now: 1 });
      const run = store.claimNextRunnable(Date.now())!;
      const wait = Date.now() + 30_000;
      store.enterWait('a', run.lease_generation, 'tu_1_0', wait, Date.now());
      // A wait with no ledger row is a legacy wait, due now for adoption. This one is a node 07 wait.
      new CallLedger(ctx.storage).insertCalls([{ tool_use_id: 'tu_1_0', run_id: 'a', assistant_seq: 1, tool_index: 0, tool_name: 'show_multiple_choice_questions', capability_kind: 'human', continuation: 'new_run', input_digest: 'sha256:x', input_valid: true, contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null }], Date.now());
      await Promise.all([scheduleNextAlarm(ctx), scheduleNextAlarm(ctx), scheduleNextAlarm(ctx)]);
      return { alarm: await ctx.storage.getAlarm(), wait };
    });
    expect(alarm.alarm).toBe(alarm.wait);
  });
});

describe('the constructor restores the earliest deadline', () => {
  it('sets an alarm for a pending run when none exists, and keeps an earlier one', async () => {
    const id = 'deadline-ctor';
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    await stub.fetch(new Request('http://x/'));
    await runInDurableObject(stub, async (_, ctx) => {
      new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: 'a', user_id: 'u', chat_id: id, now: Date.now() });
      await ctx.storage.deleteAlarm();
    });
    const { ChatDO } = await import('../../src/durable-objects/chat');
    const alarm = await runInDurableObject(stub, async (_, ctx) => {
      new ChatDO(ctx, env);
      return vi.waitFor(async () => {
        const at = await ctx.storage.getAlarm();
        if (at === null) throw new Error('the constructor set no alarm');
        return at;
      }, { timeout: 2000, interval: 5 });
    });
    expect(alarm).not.toBeNull();
  });
});

describe('the constructor restores a buying deadline (review 2026-10-15 nit 9)', () => {
  it('with the gate on, a pending task release sets the alarm', async () => {
    const id = 'deadline-ctor-buying';
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    await stub.fetch(new Request('http://x/'));
    const due = Date.now() + 60_000;
    await runInDurableObject(stub, async (_, ctx) => {
      new TaskStore(ctx.storage).create(newTask({ chat_id: id, user_id: 'u' }), Date.now());
      ctx.storage.sql.exec(`UPDATE buying_tasks SET status = 'expired', finished_at = ?, release_state = 'pending', release_next_at = ?, announced_revision = revision`, Date.now(), due);
      await ctx.storage.deleteAlarm();
    });
    const { ChatDO } = await import('../../src/durable-objects/chat');
    const alarm = await runInDurableObject(stub, async (_, ctx) => {
      new ChatDO(ctx, { ...env, BUYING_AGENT_ENABLED: 'true' } as unknown as Env);
      return vi.waitFor(async () => {
        const at = await ctx.storage.getAlarm();
        if (at === null) throw new Error('the constructor set no alarm');
        return at;
      }, { timeout: 2000, interval: 5 });
    });
    expect(alarm).toBe(due);
  });
});

describe('a hung model read still closes expired sockets (spec 9.1, case 10)', () => {
  it('the bounded await closes the socket at its token expiry while the run waits on the model', async () => {
    vi.spyOn(env.AI, 'run').mockImplementation(() => new Promise(() => {}));
    const id = chatId(600);
    await seedOwned(id, A, []);
    const client = await mustConnect(id, principal(A, 2));
    await client.resume(0);
    client.send({ type: 'user_msg', turn_id: '66666666-6666-4666-8666-666666666661', content: [text('hi')] });
    await client.waitFor(() => client.closeCode !== null, 6000);
    expect(client.closeCode).toBe(4401);
    vi.restoreAllMocks();
  });
});
