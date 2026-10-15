import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { FINAL_TASK_STATUSES, TaskState, validateTaskState, type TaskStatus } from '../../src/agent-contracts';
import { CallLedger } from '../../src/database/call-ledger';
import { TaskStore, currentTaskState } from '../../src/buying/task-store';
import type { TaskEvent } from '../../src/buying/transitions';
import { GRANT, newTask } from './fixtures';
import { HASH, SETTINGS, TASK_ID, UUID_C } from '../contracts/samples';

let n = 0;
async function inChat<T>(fn: (ctx: DurableObjectState) => T): Promise<T> {
  n += 1;
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(`task-store-${n}`));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => fn(ctx));
}

function rawRow(ctx: DurableObjectState): Record<string, unknown> {
  return ctx.storage.sql.exec('SELECT * FROM buying_tasks WHERE task_id = ?', TASK_ID).one();
}

const STARTED: TaskEvent = { type: 'started', run_id: 'run-2', settings: SETTINGS };

const PATHS: Record<TaskStatus, TaskEvent[]> = {
  created: [],
  running: [{ type: 'grant', grant: GRANT }, STARTED],
  needs_user: [{ type: 'grant', grant: GRANT }, STARTED, { type: 'user_turn' }],
  at_payment: [{ type: 'grant', grant: GRANT }, STARTED, { type: 'payment_opened' }],
  user_paying: [{ type: 'grant', grant: GRANT }, STARTED, { type: 'payment_opened' }, { type: 'payment_started' }],
  awaiting_confirmation: [{ type: 'grant', grant: GRANT }, STARTED, { type: 'payment_opened' }, { type: 'payment_claimed' }],
  ordered: [{ type: 'grant', grant: GRANT }, STARTED, { type: 'payment_opened' }, { type: 'payment_claimed' }],
  abandoned: [{ type: 'grant', grant: GRANT }, STARTED, { type: 'user_cancelled' }],
  aborted: [{ type: 'grant', grant: GRANT }, STARTED, { type: 'stopped' }],
  expired: [{ type: 'expired' }],
  failed: [{ type: 'grant', grant: GRANT }, STARTED, { type: 'model_aborted', code: 'out_of_stock' }],
};

function seedWait(ctx: DurableObjectState, opts: { tool_use_id: string; tool_name: string; kind: 'device' | 'human'; expires_at: number }): void {
  ctx.storage.sql.exec(
    `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, created_at, updated_at, expires_at)
     VALUES ('run-2', 'u1', 'chat-1', 'waiting_frontend_tool', 'none', ?, 1, 1, ?)
     ON CONFLICT (turn_id) DO UPDATE SET pending_tool_use_id = excluded.pending_tool_use_id, expires_at = excluded.expires_at`,
    opts.tool_use_id, opts.expires_at);
  new CallLedger(ctx.storage).insertCalls([{
    tool_use_id: opts.tool_use_id, run_id: 'run-2', assistant_seq: Number(opts.tool_use_id.split('_')[1]), tool_index: 0, tool_name: opts.tool_name, capability_kind: opts.kind,
    continuation: opts.kind === 'device' ? 'same_run' : 'new_run', input_digest: 'sha256:x', input_valid: true, contracts_hash: HASH,
    task_id: TASK_ID, executor_id: null, grant_ref: null, guard_verdict: null,
  }], 10);
}

afterEach(() => vi.restoreAllMocks());

describe('TaskStore (node 14 Q1)', () => {
  it('create writes a created task at revision 1 that forRun and holdingLock find after Start', async () => {
    await inChat((ctx) => {
      const store = new TaskStore(ctx.storage);
      expect(store.create(newTask(), 5)).toMatchObject({ task_id: TASK_ID, status: 'created', revision: 1, created_at: 5, release_state: 'none' });
      expect(store.holdingLock()?.task_id).toBe(TASK_ID);
      expect(store.forRun('run-2')).toBeUndefined();
      store.apply(TASK_ID, { type: 'grant', grant: GRANT }, 6);
      store.apply(TASK_ID, STARTED, 7);
      expect(store.forRun('run-2')?.status).toBe('running');
      store.apply(TASK_ID, { type: 'run_failed' }, 8);
      expect(store.holdingLock()).toBeUndefined();
      expect(store.forRun('run-2')?.status).toBe('failed');
    });
  });

  it('apply with a stale revision changes nothing', async () => {
    await inChat((ctx) => {
      const store = new TaskStore(ctx.storage);
      store.create(newTask(), 5);
      store.apply(TASK_ID, { type: 'grant', grant: GRANT }, 6);
      const before = rawRow(ctx);
      expect(before['revision']).toBe(2);
      expect(store.apply(TASK_ID, STARTED, 7, 1)).toBeNull();
      expect(rawRow(ctx)).toEqual(before);
      expect(store.apply(TASK_ID, STARTED, 7, 2)).toMatchObject({ status: 'running', revision: 3 });
    });
  });

  it('an illegal event leaves the row and the revision unchanged', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    await inChat((ctx) => {
      const store = new TaskStore(ctx.storage);
      store.create(newTask(), 5);
      const before = rawRow(ctx);
      expect(store.apply(TASK_ID, { type: 'payment_claimed' }, 6)).toBeNull();
      expect(rawRow(ctx)).toEqual(before);
      expect(store.apply('task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2G', { type: 'stopped' }, 6)).toBeNull();
    });
    const events = logs.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
    expect(events).toContainEqual({ event: 'task_transition_refused', task_id: TASK_ID, status: 'created', reason: 'payment_claimed' });
  });

  it('bindConnection moves a task only for its own executor', async () => {
    const out = await inChat((ctx) => {
      const tasks = new TaskStore(ctx.storage);
      tasks.create(newTask(), 1);
      tasks.apply(TASK_ID, { type: 'grant', grant: GRANT }, 1);
      const other = tasks.bindConnection(TASK_ID, UUID_C, 'conn-other');
      const kept = tasks.get(TASK_ID)?.connection_id;
      const own = tasks.bindConnection(TASK_ID, GRANT.executor_id, 'conn-new');
      return { other, kept, own, moved: tasks.get(TASK_ID)?.connection_id };
    });
    expect(out).toEqual({ other: false, kept: GRANT.connection_id, own: true, moved: 'conn-new' });
  });

  it('the same event twice changes the row once', async () => {
    await inChat((ctx) => {
      const store = new TaskStore(ctx.storage);
      store.create(newTask(), 5);
      for (const event of PATHS.running) store.apply(TASK_ID, event, 6);
      expect(store.apply(TASK_ID, { type: 'user_turn' }, 7)).toMatchObject({ status: 'needs_user', revision: 4 });
      expect(store.apply(TASK_ID, { type: 'user_turn' }, 8)).toBeNull();
      expect(rawRow(ctx)).toMatchObject({ status: 'needs_user', revision: 4, updated_at: 7 });
    });
  });
});

describe('the live predicate (N14-D4, W11)', () => {
  it('hasLiveTask and the partial unique index agree on every status: a live task blocks a second task in the chat, a final one does not', async () => {
    const rows = await inChat((ctx) => (Object.entries(PATHS) as Array<[TaskStatus, TaskEvent[]]>).map(([status, events], i) => {
      const chat_id = `live-${i}`;
      const tasks = new TaskStore(ctx.storage);
      const task_id = `task_01J9ZQ3W4X5Y6Z7A8B9C0D1E${String(i).padStart(2, '0')}`;
      tasks.create(newTask({ task_id, chat_id }), Date.now());
      for (const event of events) tasks.apply(task_id, event, Date.now());
      ctx.storage.sql.exec('UPDATE buying_tasks SET status = ? WHERE task_id = ?', status, task_id);
      const live = tasks.hasLiveTask();
      let second = true;
      try {
        tasks.create(newTask({ task_id: `${task_id.slice(0, -1)}Z`, chat_id, start_tool_use_id: 'tu_9_0' }), Date.now());
      } catch {
        second = false;
      }
      ctx.storage.sql.exec('DELETE FROM buying_tasks');
      return { status, live, second };
    }));
    expect(rows).toEqual(rows.map(({ status }) => ({ status, live: !FINAL_TASK_STATUSES.includes(status), second: FINAL_TASK_STATUSES.includes(status) })));
    expect(rows.filter((row) => row.live).map((row) => row.status)).toContain('awaiting_confirmation');
  });
});

describe('currentTaskState (node 14 Q1, I09)', () => {
  it('returns null for a chat with no task', async () => {
    expect(await inChat((ctx) => currentTaskState(ctx.storage))).toBeNull();
  });

  it('currentTaskState passes validateTaskState in every status', async () => {
    for (const [status, path] of Object.entries(PATHS) as Array<[TaskStatus, TaskEvent[]]>) {
      const state = await inChat((ctx) => {
        const store = new TaskStore(ctx.storage);
        store.create(newTask(), 5);
        for (const event of path) expect(store.apply(TASK_ID, event, 6), `${status}: ${event.type}`).not.toBeNull();
        if (status === 'ordered') ctx.storage.sql.exec(`UPDATE buying_tasks SET status = 'ordered', finished_at = 7`);
        return currentTaskState(ctx.storage);
      });
      expect(state, status).not.toBeNull();
      expect(state?.status).toBe(status);
      expect(TaskState.safeParse(state).success, status).toBe(true);
      expect(validateTaskState(state!), status).toEqual([]);
    }
  });

  it('a snapshot that fails I09 never leaves the store', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = await inChat((ctx) => {
      new TaskStore(ctx.storage).create(newTask(), 1);
      ctx.storage.sql.exec('UPDATE buying_tasks SET step_count = 41 WHERE task_id = ?', TASK_ID);
      return currentTaskState(ctx.storage);
    });
    expect(out).toBeNull();
  });

  it('a granted created task shows its grant, and a failed task shows its code', async () => {
    const granted = await inChat((ctx) => {
      const store = new TaskStore(ctx.storage);
      store.create(newTask(), 5);
      seedWait(ctx, { tool_use_id: 'tu_3_0', tool_name: 'start_purchase_task', kind: 'human', expires_at: 600_000 });
      store.apply(TASK_ID, { type: 'grant', grant: GRANT }, 6);
      return currentTaskState(ctx.storage);
    });
    expect(granted).toMatchObject({
      status: 'created', revision: 2, settings: SETTINGS, executor: { executor_id: GRANT.executor_id, connection_id: GRANT.connection_id },
      start_grant: { request_id: GRANT.request_id, target_id: GRANT.target_id, expires_at: 600_000 },
      pending: { tool_use_id: 'tu_3_0', name: 'start_purchase_task', phase: 'start', expires_at: 600_000 },
      contracts: { name: 'agent-contracts', major: 1, hash: HASH },
    });
    const failed = await inChat((ctx) => {
      const store = new TaskStore(ctx.storage);
      store.create(newTask(), 5);
      for (const event of PATHS.failed) store.apply(TASK_ID, event, 6);
      return currentTaskState(ctx.storage);
    });
    expect(failed).toMatchObject({ status: 'failed', failure_code: 'out_of_stock', pending: null, active_run_id: 'run-2' });
    expect(failed).not.toHaveProperty('start_grant');
  });

  it('pending comes from the open ledger call and the run deadline', async () => {
    const [open, closed, final] = await inChat((ctx) => {
      const store = new TaskStore(ctx.storage);
      store.create(newTask(), 5);
      for (const event of PATHS.running) store.apply(TASK_ID, event, 6);
      seedWait(ctx, { tool_use_id: 'tu_4_0', tool_name: 'browser_step', kind: 'device', expires_at: 1_800_000 });
      const whileOpen = currentTaskState(ctx.storage);
      ctx.storage.sql.exec('UPDATE turn_runs SET expires_at = 2400000');
      const renewed = currentTaskState(ctx.storage)?.pending?.expires_at;
      new CallLedger(ctx.storage).close('tu_4_0', { outcome_kind: 'accepted', outcome_cause: null, result_digest: null }, 20);
      const afterClose = currentTaskState(ctx.storage);
      seedWait(ctx, { tool_use_id: 'tu_5_0', tool_name: 'browser_step', kind: 'device', expires_at: 1_900_000 });
      store.apply(TASK_ID, { type: 'stopped' }, 21);
      return [{ whileOpen, renewed }, afterClose, currentTaskState(ctx.storage)] as const;
    });
    expect(open.whileOpen?.pending).toEqual({ tool_use_id: 'tu_4_0', name: 'browser_step', phase: 'device', expires_at: 1_800_000 });
    expect(open.renewed).toBe(2_400_000);
    expect(closed?.pending).toBeNull();
    expect(final).toMatchObject({ status: 'aborted', pending: null });
  });
});
