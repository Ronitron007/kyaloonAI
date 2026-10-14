import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { RELEASE_RETRY_DELAYS_MS, announceTaskStates, drainReleases, sweepTasks } from '../../src/buying/effects';
import { createBuyingHooks } from '../../src/buying/runtime';
import { TaskStore } from '../../src/buying/task-store';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { textReply } from '../llm/loop-kit';
import { GRANT, newTask, readTask, seedTaskRun, setTask } from './fixtures';
import { HASH, TASK_ID } from '../contracts/samples';

let n = 0;
function chatName(): string {
  n += 1;
  return `effects-${n}`;
}

async function inChat<T>(id: string, fn: (ctx: DurableObjectState) => Promise<T> | T): Promise<T> {
  return runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => fn(ctx));
}

async function reservation(user_id: string): Promise<unknown> {
  return runInDurableObject(env.USER_DO.get(env.USER_DO.idFromName(user_id)), async (_, ctx) =>
    ctx.storage.sql.exec('SELECT task_id FROM task_reservation').toArray()[0] ?? null);
}

async function seedPendingRelease(id: string, user_id: string, at: number): Promise<void> {
  await env.USER_DO.get(env.USER_DO.idFromName(user_id)).reserveTask({ task_id: TASK_ID, chat_id: id, request_id: GRANT.request_id });
  await inChat(id, (ctx) => {
    const tasks = new TaskStore(ctx.storage);
    tasks.create(newTask({ chat_id: id, user_id }), at);
    tasks.apply(TASK_ID, { type: 'grant', grant: GRANT }, at);
    tasks.apply(TASK_ID, { type: 'user_cancelled' }, at);
    setTask(ctx, { announced_revision: readTask(ctx).revision });
  });
}

const DOWN = {
  ...env,
  USER_DO: { idFromName: (name: string) => env.USER_DO.idFromName(name), get: () => ({ releaseTask: () => Promise.reject(new Error('down')) }) },
} as unknown as Env;

afterEach(() => vi.restoreAllMocks());

describe('the release outbox (node 14 Q4, N14-D7)', () => {
  it('a failed release retries after 1 s, 5 s, 30 s, then 5 minutes', async () => {
    const id = chatName();
    const t0 = 1_000_000;
    await seedPendingRelease(id, `${id}-user`, t0);
    const schedule = await inChat(id, async (ctx) => {
      const seen: Array<number | null> = [];
      let at = t0;
      for (let i = 0; i < 5; i += 1) {
        await drainReleases(ctx, DOWN, at - 1);
        expect(readTask(ctx).release_attempts, `not due before ${at}`).toBe(i);
        await drainReleases(ctx, DOWN, at);
        const row = readTask(ctx);
        seen.push(row.release_next_at === null ? null : row.release_next_at - at);
        at = row.release_next_at ?? at;
      }
      return seen;
    });
    expect(RELEASE_RETRY_DELAYS_MS).toEqual([1_000, 5_000, 30_000, 300_000]);
    expect(schedule).toEqual([1_000, 5_000, 30_000, 300_000, 300_000]);
    expect(await reservation(`${id}-user`)).toEqual({ task_id: TASK_ID });
    const done = await inChat(id, async (ctx) => {
      await drainReleases(ctx, env, t0 + 10_000_000);
      return readTask(ctx);
    });
    expect(done).toMatchObject({ release_state: 'done', release_next_at: null });
    expect(await reservation(`${id}-user`)).toBeNull();
  });

  it('deadlines return now while a release is due', async () => {
    const id = chatName();
    const before = Date.now();
    await seedPendingRelease(id, `${id}-user`, before);
    const out = await inChat(id, async (ctx) => {
      const hooks = createBuyingHooks(ctx);
      const store = new ChatStore(ctx.storage);
      const due = hooks.deadlines(store, Date.now());
      await drainReleases(ctx, DOWN, Date.now());
      const backoff = hooks.deadlines(store, Date.now());
      const next = readTask(ctx).release_next_at;
      await drainReleases(ctx, env, next ?? 0);
      return { due, backoff, next, done: hooks.deadlines(store, Date.now()) };
    });
    expect(out.due).toHaveLength(1);
    expect(out.due[0]).toBeGreaterThanOrEqual(before);
    expect(out.due[0]).toBeLessThanOrEqual(Date.now());
    expect(out.backoff).toEqual([out.next]);
    expect(out.done).toEqual([]);
  });

  it('deadlines use the caller now', async () => {
    const id = chatName();
    const before = Date.now();
    await seedPendingRelease(id, `${id}-user`, before);
    const later = before + 3_600_000;
    const out = await inChat(id, (ctx) => createBuyingHooks(ctx).deadlines(new ChatStore(ctx.storage), later));
    expect(out).toEqual([later]);
  });

  it('a wake skips a release that another wake settled while it waited', async () => {
    const id = chatName();
    const OTHER = 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2G';
    const calls: string[] = [];
    let finishFirst: (() => void) | undefined;
    const slowFirst = {
      ...env,
      USER_DO: {
        idFromName: (name: string) => env.USER_DO.idFromName(name),
        get: () => ({
          releaseTask: (task_id: string) => {
            calls.push(task_id);
            return task_id === TASK_ID ? new Promise<void>((resolve) => { finishFirst = resolve; }) : Promise.resolve();
          },
        }),
      },
    } as unknown as Env;
    const out = await inChat(id, async (ctx) => {
      const tasks = new TaskStore(ctx.storage);
      const now = Date.now();
      for (const task_id of [TASK_ID, OTHER]) {
        tasks.create(newTask({ task_id, chat_id: id }), now);
        tasks.apply(task_id, { type: 'grant', grant: GRANT }, now);
        tasks.apply(task_id, { type: 'user_cancelled' }, now);
      }
      const first = drainReleases(ctx, slowFirst, now);
      await drainReleases(ctx, slowFirst, now);
      finishFirst?.();
      await first;
      return tasks.dueReleases(Number.MAX_SAFE_INTEGER).length;
    });
    expect(calls).toEqual([TASK_ID, OTHER]);
    expect(out).toBe(0);
  });

  it('the release RPC runs after the claimed run', async () => {
    const id = chatName();
    const user_id = `${id}-user`;
    await seedPendingRelease(id, user_id, Date.now());
    const heldDuringRun: unknown[] = [];
    vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      heldDuringRun.push(await reservation(user_id));
      return textReply('hello') as unknown as Awaited<ReturnType<typeof env.AI.run>>;
    });
    await inChat(id, (ctx) => {
      const store = new ChatStore(ctx.storage);
      store.initChatMeta(id, user_id, Date.now());
      store.insertUserMessage({ turn_id: 'run-1', content_json: JSON.stringify([{ type: 'text', text: 'hi' }]), created_at: Date.now() });
      store.createPendingTurnRun({ turn_id: 'run-1', user_id, chat_id: id, now: Date.now() });
      return ctx.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)));
    expect(heldDuringRun).toEqual([{ task_id: TASK_ID }]);
    expect(await reservation(user_id)).toBeNull();
    expect(await inChat(id, (ctx) => new ChatStore(ctx.storage).getTurnRun('run-1')?.status)).toBe('completed');
  });
});

describe('the task sweep and the task_state sends (node 14 Q2, N14-D46)', () => {
  it('the sweep runs before the claimed run', async () => {
    const id = chatName();
    let chat: DurableObjectState | undefined;
    const seenDuringRun: string[] = [];
    vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      seenDuringRun.push(chat === undefined ? 'none' : readTask(chat).status);
      return textReply('hello') as unknown as Awaited<ReturnType<typeof env.AI.run>>;
    });
    await inChat(id, (ctx) => {
      chat = ctx;
      seedTaskRun(ctx, id);
      ctx.storage.sql.exec(`UPDATE turn_runs SET status = 'completed' WHERE turn_id = 'run-2'`);
      const store = new ChatStore(ctx.storage);
      store.insertUserMessage({ turn_id: 'run-3', content_json: JSON.stringify([{ type: 'text', text: 'hi' }]), created_at: Date.now() });
      store.createPendingTurnRun({ turn_id: 'run-3', user_id: 'u1', chat_id: id, now: Date.now() });
      return ctx.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)));
    expect(seenDuringRun).toEqual(['failed']);
  });

  it('a stranded task wakes the alarm now', async () => {
    const out = await inChat(chatName(), (ctx) => {
      seedTaskRun(ctx, 'stranded-a');
      ctx.storage.sql.exec(`UPDATE turn_runs SET status = 'completed' WHERE turn_id = 'run-2'`);
      setTask(ctx, { announced_revision: readTask(ctx).revision });
      const now = Date.now();
      return { now, deadlines: createBuyingHooks(ctx).deadlines(new ChatStore(ctx.storage), now) };
    });
    expect(out.deadlines).toContain(out.now);
  });

  it('the sweep fails a lock-holding task whose run is terminal', async () => {
    const terminal = await inChat(chatName(), (ctx) => {
      seedTaskRun(ctx, 'sweep-a');
      ctx.storage.sql.exec(`UPDATE turn_runs SET status = 'completed' WHERE turn_id = 'run-2'`);
      sweepTasks(ctx, Date.now());
      return readTask(ctx);
    });
    expect(terminal).toMatchObject({ status: 'failed', failure_code: 'internal_error', release_state: 'pending' });

    const waiting = await inChat(chatName(), (ctx) => {
      seedTaskRun(ctx, 'sweep-b');
      ctx.storage.sql.exec(`UPDATE turn_runs SET status = 'waiting_frontend_tool' WHERE turn_id = 'run-2'`);
      sweepTasks(ctx, Date.now());
      return readTask(ctx);
    });
    expect(waiting.status).toBe('running');
  });

  it('the sweep fails a created task whose Start call is closed, and keeps one whose Start call is open', async () => {
    const run = (closed: boolean) => inChat(chatName(), (ctx) => {
      const now = Date.now();
      new TaskStore(ctx.storage).create(newTask(), now);
      const ledger = new CallLedger(ctx.storage);
      ledger.insertCalls([{
        tool_use_id: 'tu_3_0', run_id: 'run-1', assistant_seq: 3, tool_index: 0, tool_name: 'start_purchase_task', capability_kind: 'human',
        continuation: 'new_run', input_digest: 'sha256:x', input_valid: true, contracts_hash: HASH, task_id: TASK_ID, executor_id: null,
        grant_ref: null, guard_verdict: null,
      }], now);
      if (closed) ledger.close('tu_3_0', { outcome_kind: 'synthetic', outcome_cause: 'orphan_recovered', result_digest: null }, now);
      sweepTasks(ctx, now);
      return readTask(ctx).status;
    });
    expect(await run(true)).toBe('failed');
    expect(await run(false)).toBe('created');
  });

  it('the sweep expires a task past its deadline and arms the release (the unbounded hold)', async () => {
    const out = await inChat(chatName(), (ctx) => {
      seedTaskRun(ctx, 'deadline-a');
      ctx.storage.sql.exec(`UPDATE turn_runs SET status = 'waiting_frontend_tool' WHERE turn_id = 'run-2'`);
      setTask(ctx, { status: 'needs_user', deadline_at: Date.now() - 1 });
      sweepTasks(ctx, Date.now());
      return readTask(ctx);
    });
    expect(out).toMatchObject({ status: 'expired', release_state: 'pending' });
  });

  it('the sweep expires awaiting_confirmation after its wait, so the chat can start again', async () => {
    const out = await inChat(chatName(), (ctx) => {
      seedTaskRun(ctx, 'deadline-b');
      setTask(ctx, { status: 'awaiting_confirmation', deadline_at: Date.now() + 60_000 });
      sweepTasks(ctx, Date.now());
      const early = readTask(ctx).status;
      setTask(ctx, { deadline_at: Date.now() - 1 });
      sweepTasks(ctx, Date.now());
      return { early, late: readTask(ctx).status, live: new TaskStore(ctx.storage).hasLiveTask() };
    });
    expect(out).toEqual({ early: 'awaiting_confirmation', late: 'expired', live: false });
  });

  it('deadlines include the task deadline', async () => {
    const at = Date.now() + 10 * 60_000;
    const out = await inChat(chatName(), (ctx) => {
      seedTaskRun(ctx, 'deadline-c');
      ctx.storage.sql.exec(`UPDATE turn_runs SET status = 'waiting_frontend_tool' WHERE turn_id = 'run-2'`);
      setTask(ctx, { status: 'needs_user', deadline_at: at, announced_revision: readTask(ctx).revision });
      return createBuyingHooks(ctx).deadlines(new ChatStore(ctx.storage), Date.now());
    });
    expect(out).toEqual([at]);
  });

  it('announceTaskStates marks the newest revision sent, so the deadline stops', async () => {
    const out = await inChat(chatName(), (ctx) => {
      seedTaskRun(ctx, 'announce');
      const hooks = createBuyingHooks(ctx);
      const store = new ChatStore(ctx.storage);
      const due = hooks.deadlines(store, Date.now()).length;
      announceTaskStates(ctx, Date.now());
      return { due, after: hooks.deadlines(store, Date.now()), row: readTask(ctx) };
    });
    expect(out.due).toBe(2);
    expect(out.after).toEqual([out.row.deadline_at]);
    expect(out.row.announced_revision).toBe(out.row.revision);
  });
});
