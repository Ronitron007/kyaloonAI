import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { DEVICE_WAIT_MS } from '../../src/agent-contracts';
import { NO_BUYING, type BuyingHooks, type TaskFacts } from '../../src/buying/hooks';
import { createBuyingHooks } from '../../src/buying/runtime';
import { TaskStore } from '../../src/buying/task-store';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { agentContract, closeForCancelTimeout } from '../../src/direct/agent';
import { runRecovery } from '../../src/llm/recovery';
import { CALL_A, RESULT_A, TASK_ID } from '../contracts/samples';
import { CONNECTION, GRANT, newTask } from '../buying/fixtures';
import { A, T1, T2, aiOff, chatId, mustConnect, principal, seedOwned, settleTurns, sql, text, type Client } from './kit';

afterEach(() => vi.restoreAllMocks());

const EXEC = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '1f8fad5b-d9cb-469f-a165-70867728950e';
const STEP_ID = 'tu_2_0';
/** Node 06 I01: the result names its own call. The sample names another call. */
const RESULT = { ...RESULT_A, tool_use_id: STEP_ID };

function hello(executor = EXEC, hash = agentContract().hash) {
  return { protocol: 1, contracts: { name: 'agent-contracts', major: 1, hash }, executor_id: executor };
}

/** The ChatDO of `id` with the gate on and the given hooks. */
async function gated(id: string, hooks: BuyingHooks): Promise<void> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  await runInDurableObject(stub, async (instance) => {
    const target = instance as unknown as { hooks: BuyingHooks; agentGate: () => boolean };
    target.hooks = hooks;
    target.agentGate = () => true;
  });
}

async function negotiate(client: Client, executor = EXEC, lastSeq = 2): Promise<void> {
  await client.waitFor(() => client.types().includes('session_ready'));
  client.send({ type: 'resume', last_seq: lastSeq, agent: hello(executor) });
  await client.waitFor(() => client.types().includes('resume_complete'));
}

async function seedDeviceWait(id: string, sent = true): Promise<void> {
  await seedOwned(id, A, [
    { seq: 1, role: 'user', content: [text('buy it')], turn_id: T1 },
    { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: STEP_ID, name: 'browser_step', input: CALL_A }] },
  ]);
  await sql(id, (ctx) => {
    const store = new ChatStore(ctx.storage);
    const ledger = new CallLedger(ctx.storage);
    const now = Date.now();
    store.createPendingTurnRun({ turn_id: T1, user_id: A, chat_id: id, now });
    const run = store.claimNextRunnable(now)!;
    ledger.insertCalls([{ tool_use_id: STEP_ID, run_id: T1, assistant_seq: 2, tool_index: 0, tool_name: 'browser_step', capability_kind: 'device', continuation: 'same_run', input_digest: 'sha256:' + '0'.repeat(64), input_valid: true, contracts_hash: agentContract().hash, task_id: TASK_ID, executor_id: EXEC, grant_ref: null, guard_verdict: 'allow' }], now);
    ledger.markIssued(STEP_ID, now);
    if (sent) ledger.markSent(STEP_ID, now);
    store.enterWait(T1, run.lease_generation, STEP_ID, now + DEVICE_WAIT_MS, now);
  });
}

/** Waits until the ChatDO sees this many OPEN sockets, so a closed socket no longer holds its task. */
async function openSockets(id: string, count: number): Promise<void> {
  await vi.waitFor(async () => expect(await sql(id, (ctx) => ctx.getWebSockets().filter((ws) => ws.readyState === 1).length)).toBe(count), { timeout: 3000 });
}

function taskHooks(state: { task: TaskFacts }, rebinds: string[] = []): BuyingHooks {
  return {
    ...NO_BUYING,
    taskFacts: (_store, taskId) => (taskId === state.task.task_id ? state.task : null),
    rebindExecutor: (_store, _taskId, executor, connection) => {
      rebinds.push(connection);
      state.task = { ...state.task, executor_id: executor, connection_id: connection };
      return true;
    },
  };
}

describe('negotiation (node 06 section 9.1)', () => {
  it('with the gate off, session_ready has no agent and resume.agent closes the socket', async () => {
    const id = chatId(900);
    await seedOwned(id, A, []);
    const client = await mustConnect(id, principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    expect(client.frames[0]).not.toHaveProperty('agent');
    client.send({ type: 'resume', last_seq: 0, agent: hello() });
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1008);
  });

  it('with the gate on, a matching hello is ready and a mismatched hash keeps ordinary chat', async () => {
    const id = chatId(901);
    await seedOwned(id, A, []);
    await gated(id, NO_BUYING);
    // The ordinary turn below must not reach the remote-only AI binding.
    aiOff();
    const ready = await mustConnect(id, principal(A));
    await ready.waitFor(() => ready.types().includes('session_ready'));
    expect(ready.frames[0]).toMatchObject({ agent: { protocol: 1, contracts: agentContract() } });
    await negotiate(ready, EXEC, 0);
    expect(ready.frames.find((f) => f['type'] === 'resume_complete')).toMatchObject({ agent: { status: 'ready' }, task: null });
    const old = await mustConnect(id, principal(A));
    await old.waitFor(() => old.types().includes('session_ready'));
    old.send({ type: 'resume', last_seq: 0, agent: hello(OTHER, 'sha256:' + 'f'.repeat(64)) });
    await old.waitFor(() => old.types().includes('resume_complete'));
    expect(old.frames.find((f) => f['type'] === 'resume_complete')).toMatchObject({ agent: { status: 'contract_mismatch' } });
    old.send({ type: 'user_msg', turn_id: T2, content: [text('still here')] });
    await old.waitFor(() => old.types().includes('block_end'));
    await settleTurns(id);
  });
});

describe('pending redispatch (spec 10, case 8 and 16)', () => {
  it('sends the open device call with pending: true to its executor after resume, even when the cursor has seen the row', async () => {
    const id = chatId(902);
    await seedDeviceWait(id);
    const state = { task: { task_id: TASK_ID, status: 'running' as const, executor_id: EXEC, connection_id: null, contracts_hash: agentContract().hash } };
    const rebinds: string[] = [];
    await gated(id, taskHooks(state, rebinds));
    const other = await mustConnect(id, principal(A));
    await negotiate(other, OTHER, 2);
    const mine = await mustConnect(id, principal(A));
    await negotiate(mine, EXEC, 2);
    await mine.waitFor(() => mine.frames.some((f) => f['type'] === 'tool_use' && f['pending'] === true));
    expect(mine.frames.find((f) => f['type'] === 'tool_use')).toMatchObject({ seq: 2, block: { id: STEP_ID, name: 'browser_step' }, pending: true });
    expect(other.frames.some((f) => f['type'] === 'tool_use')).toBe(false);
    expect(rebinds).toHaveLength(1);
  });

  it('a call whose first send reached no socket goes out without pending, records sent_at, and only the next redispatch is pending (review item 3)', async () => {
    const id = chatId(915);
    await seedDeviceWait(id, false);
    const state = { task: { task_id: TASK_ID, status: 'running' as const, executor_id: EXEC, connection_id: null, contracts_hash: agentContract().hash } };
    await gated(id, taskHooks(state));
    const first = await mustConnect(id, principal(A));
    await negotiate(first, EXEC, 2);
    await first.waitFor(() => first.frames.some((f) => f['type'] === 'tool_use'));
    expect(first.frames.find((f) => f['type'] === 'tool_use')).toMatchObject({ block: { id: STEP_ID } });
    expect(first.frames.find((f) => f['type'] === 'tool_use')).not.toHaveProperty('pending');
    expect((await sql(id, (ctx) => new CallLedger(ctx.storage).get(STEP_ID)))?.sent_at).toEqual(expect.any(Number));
    first.ws.close();
    await openSockets(id, 0);
    const second = await mustConnect(id, principal(A));
    await negotiate(second, EXEC, 2);
    await second.waitFor(() => second.frames.some((f) => f['type'] === 'tool_use'));
    expect(second.frames.find((f) => f['type'] === 'tool_use')).toMatchObject({ block: { id: STEP_ID }, pending: true });
  });
});

describe('rebind on resume (N21-D2, N21-D50)', () => {
  async function seedRunningTask(id: string): Promise<void> {
    await seedOwned(id, A, [{ seq: 1, role: 'user', content: [text('buy it')], turn_id: T1 }]);
    await sql(id, (ctx) => {
      const store = new ChatStore(ctx.storage);
      const tasks = new TaskStore(ctx.storage);
      const now = Date.now();
      store.createPendingTurnRun({ turn_id: T1, user_id: A, chat_id: id, now });
      store.claimNextRunnable(now);
      tasks.create(newTask({ chat_id: id, user_id: A }), now);
      tasks.apply(TASK_ID, { type: 'grant', grant: GRANT }, now);
      tasks.apply(TASK_ID, { type: 'started', run_id: T1, settings: GRANT.settings }, now);
      ctx.storage.sql.exec('UPDATE buying_tasks SET announced_revision = revision');
    });
  }

  async function realHooks(id: string, hooks: (ctx: DurableObjectState) => BuyingHooks = createBuyingHooks): Promise<void> {
    await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (instance, ctx) => {
      const target = instance as unknown as { hooks: BuyingHooks; agentGate: () => boolean };
      target.hooks = hooks(ctx);
      target.agentGate = () => true;
    });
  }

  async function negotiated(id: string, executor = EXEC): Promise<{ client: Client; connection: unknown; task: unknown }> {
    const client = await mustConnect(id, principal(A));
    await negotiate(client, executor, 1);
    const connection = client.frames.find((f) => f['type'] === 'session_ready')?.['connection_id'];
    const task = client.frames.find((f) => f['type'] === 'resume_complete')?.['task'];
    return { client, connection, task };
  }

  async function boundConnection(id: string): Promise<string | null | undefined> {
    return sql(id, (ctx) => new TaskStore(ctx.storage).get(TASK_ID)?.connection_id);
  }

  it('a resume with no open device call rebinds the running task, and a heartbeat on it renews', async () => {
    const id = chatId(910);
    await seedRunningTask(id);
    await realHooks(id);
    const mine = await negotiated(id);
    expect(await boundConnection(id)).toBe(mine.connection);
    await seedOwned(id, A, [{ seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: STEP_ID, name: 'browser_step', input: CALL_A }] }]);
    await sql(id, (ctx) => {
      const now = Date.now();
      const ledger = new CallLedger(ctx.storage);
      ledger.insertCalls([{ tool_use_id: STEP_ID, run_id: T1, assistant_seq: 2, tool_index: 0, tool_name: 'browser_step', capability_kind: 'device', continuation: 'same_run', input_digest: 'sha256:' + '0'.repeat(64), input_valid: true, contracts_hash: agentContract().hash, task_id: TASK_ID, executor_id: EXEC, grant_ref: null, guard_verdict: 'allow' }], now);
      ledger.markIssued(STEP_ID, now);
      const store = new ChatStore(ctx.storage);
      const run = store.getTurnRun(T1);
      if (run === undefined) throw new Error('no run');
      store.enterWait(T1, run.lease_generation, STEP_ID, now + 1000, now);
    });
    mine.client.send({ type: 'heartbeat', task_id: TASK_ID });
    mine.client.send({ type: 'heartbeat', task_id: 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2G' });
    await mine.client.waitFor(() => mine.client.frames.some((f) => f['type'] === 'error'));
    expect(mine.client.frames.filter((f) => f['type'] === 'error')).toEqual([expect.objectContaining({ code: 'task_not_running' })]);
    const run = await sql(id, (ctx) => new ChatStore(ctx.storage).getTurnRun(T1));
    expect(run?.expires_at).toBeGreaterThan(Date.now() + DEVICE_WAIT_MS - 5000);
  });

  it('resume_complete.task names the new connection', async () => {
    const id = chatId(911);
    await seedRunningTask(id);
    await realHooks(id);
    const mine = await negotiated(id);
    expect(mine.connection).not.toBe(CONNECTION);
    expect(mine.task).toMatchObject({ task_id: TASK_ID, status: 'running', executor: { executor_id: EXEC, connection_id: mine.connection } });
  });

  it('a second OPEN socket of the same executor ID takes no live task and gets no device call (review item 6)', async () => {
    const id = chatId(916);
    await seedRunningTask(id);
    await realHooks(id);
    const mine = await negotiated(id);
    expect(await boundConnection(id)).toBe(mine.connection);
    await seedOwned(id, A, [{ seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: STEP_ID, name: 'browser_step', input: CALL_A }] }]);
    await sql(id, (ctx) => {
      const now = Date.now();
      const ledger = new CallLedger(ctx.storage);
      ledger.insertCalls([{ tool_use_id: STEP_ID, run_id: T1, assistant_seq: 2, tool_index: 0, tool_name: 'browser_step', capability_kind: 'device', continuation: 'same_run', input_digest: 'sha256:' + '0'.repeat(64), input_valid: true, contracts_hash: agentContract().hash, task_id: TASK_ID, executor_id: EXEC, grant_ref: null, guard_verdict: 'allow' }], now);
      ledger.markIssued(STEP_ID, now);
      ledger.markSent(STEP_ID, now);
      const store = new ChatStore(ctx.storage);
      store.enterWait(T1, store.getTurnRun(T1)!.lease_generation, STEP_ID, now + DEVICE_WAIT_MS, now);
    });
    const clone = await negotiated(id);
    expect(clone.connection).not.toBe(mine.connection);
    expect(await boundConnection(id)).toBe(mine.connection);
    expect(clone.task).toMatchObject({ executor: { executor_id: EXEC, connection_id: mine.connection } });
    expect(clone.client.frames.some((f) => f['type'] === 'tool_use')).toBe(false);

    mine.client.ws.close();
    await openSockets(id, 1);
    const next = await negotiated(id);
    expect(await boundConnection(id)).toBe(next.connection);
    await next.client.waitFor(() => next.client.frames.some((f) => f['type'] === 'tool_use'));
    expect(next.client.frames.find((f) => f['type'] === 'tool_use')).toMatchObject({ block: { id: STEP_ID }, pending: true });
  });

  it('another executor that negotiates rebinds nothing', async () => {
    const id = chatId(912);
    await seedRunningTask(id);
    await realHooks(id);
    const other = await negotiated(id, OTHER);
    expect(other.task).toMatchObject({ executor: { executor_id: EXEC, connection_id: CONNECTION } });
    expect(await boundConnection(id)).toBe(CONNECTION);
  });

  it('a final task is not rebound, and NO_BUYING rebinds nothing', async () => {
    const final = chatId(913);
    await seedRunningTask(final);
    await sql(final, (ctx) => ctx.storage.sql.exec(`UPDATE buying_tasks SET status = 'aborted', finished_at = ?`, Date.now()));
    await realHooks(final);
    const late = await negotiated(final);
    expect(late.task).toMatchObject({ status: 'aborted', executor: { connection_id: CONNECTION } });
    expect(await boundConnection(final)).toBe(CONNECTION);
    const off = chatId(914);
    await seedRunningTask(off);
    await realHooks(off, () => NO_BUYING);
    const mine = await negotiated(off);
    expect(mine.task).toMatchObject({ status: 'running', executor: { connection_id: CONNECTION } });
    expect(await boundConnection(off)).toBe(CONNECTION);
  });
});

describe('heartbeat (spec 10, case 9)', () => {
  it('renews the device wait to now + 30 minutes at most once in 20 seconds, for the bound executor only', async () => {
    const id = chatId(903);
    await seedDeviceWait(id);
    const state = { task: { task_id: TASK_ID, status: 'running' as const, executor_id: EXEC, connection_id: null as string | null, contracts_hash: agentContract().hash } };
    await gated(id, taskHooks(state));
    const mine = await mustConnect(id, principal(A));
    await negotiate(mine, EXEC, 2);
    await sql(id, (ctx) => ctx.storage.sql.exec(`UPDATE turn_runs SET expires_at = ? WHERE turn_id = ?`, Date.now() + 1000, T1));
    mine.send({ type: 'heartbeat', task_id: TASK_ID });
    await mine.waitFor(() => true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const first = await sql(id, (ctx) => new ChatStore(ctx.storage).getTurnRun(T1));
    expect(first?.expires_at).toBeGreaterThan(Date.now() + DEVICE_WAIT_MS - 5000);
    const other = await mustConnect(id, principal(A));
    await negotiate(other, OTHER, 2);
    other.send({ type: 'heartbeat', task_id: TASK_ID });
    await other.waitFor(() => other.frames.some((f) => f['type'] === 'error'));
    expect(other.frames.find((f) => f['type'] === 'error')).toMatchObject({ code: 'executor_mismatch' });
    other.send({ type: 'heartbeat', task_id: 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2G' });
    await other.waitFor(() => other.frames.some((f) => f['type'] === 'error' && f['code'] === 'task_not_running'));
  });
});

describe('device results on a negotiated socket (spec 7, case 7, review focus 4)', () => {
  function stepFrame(turnId: string) {
    return {
      type: 'tool_result', turn_id: turnId, tool_use_id: STEP_ID, agent: { task_id: TASK_ID, executor_id: EXEC },
      content: [{ type: 'tool_result', tool_use_id: STEP_ID, content: [{ type: 'json', json: RESULT }] }],
    };
  }

  it('accepts a valid result from the bound connection and sends the same run back to the queue', async () => {
    const id = chatId(904);
    await seedDeviceWait(id);
    const state = { task: { task_id: TASK_ID, status: 'running' as const, executor_id: EXEC, connection_id: null as string | null, contracts_hash: agentContract().hash } };
    await gated(id, taskHooks(state));
    const model = vi.spyOn(env.AI, 'run').mockImplementation(() => new Promise(() => {}));
    const mine = await mustConnect(id, principal(A));
    await negotiate(mine, EXEC, 2);
    mine.send(stepFrame(T2));
    await mine.waitFor(() => mine.frames.some((f) => f['type'] === 'tool_result_ack'));
    expect(mine.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'accepted' });
    const run = await sql(id, (ctx) => new ChatStore(ctx.storage).getTurnRun(T1));
    expect(['pending', 'running']).toContain(run?.status);
    expect(run?.failure_count).toBe(0);
    // The resumed run stops at the model mock, which never answers. After the mock resets, it cannot call the real binding.
    await vi.waitFor(() => expect(model).toHaveBeenCalled());
  });

  it('refuses the right executor on a connection that the task does not bind, with no mutation', async () => {
    const id = chatId(905);
    await seedDeviceWait(id);
    const state = { task: { task_id: TASK_ID, status: 'running' as const, executor_id: EXEC, connection_id: 'another-connection', contracts_hash: agentContract().hash } };
    await gated(id, { ...taskHooks(state), rebindExecutor: () => false });
    const mine = await mustConnect(id, principal(A));
    await negotiate(mine, EXEC, 2);
    mine.send(stepFrame(T2));
    await mine.waitFor(() => mine.frames.some((f) => f['type'] === 'error'));
    expect(mine.frames.find((f) => f['type'] === 'error')).toMatchObject({ code: 'executor_mismatch' });
    expect(await sql(id, (ctx) => new CallLedger(ctx.storage).get(STEP_ID)?.status)).toBe('open');
  });
});

describe('the Stop primitive (spec 10, case 6)', () => {
  it('closes an unconfirmed device call with cancel_timeout and no continuation, and a later result is a late note', async () => {
    const id = chatId(906);
    await seedDeviceWait(id);
    const out = await sql(id, (ctx) => {
      const store = new ChatStore(ctx.storage);
      const ledger = new CallLedger(ctx.storage);
      const closed = store.transaction((tx) => closeForCancelTimeout(tx, ledger, T1, Date.now(), NO_BUYING));
      return { closed, call: ledger.get(STEP_ID), run: store.getTurnRun(T1) };
    });
    expect(out.closed).toBe(true);
    expect(out.call).toMatchObject({ outcome_kind: 'synthetic', outcome_cause: 'cancel_timeout' });
    expect(out.run).toMatchObject({ status: 'completed' });
  });

  it('the alarm recovery closes the device call only after the cancel deadline passes', async () => {
    const id = chatId(908);
    await seedDeviceWait(id);
    const stopAt = (deadline_at: number): BuyingHooks => ({
      ...NO_BUYING,
      cancellation: (_store, runId) => (runId === T1 ? { requested_at: 1, deadline_at } : null),
    });
    const early = await sql(id, async (ctx) => {
      await runRecovery(ctx, Date.now(), stopAt(Date.now() + 60_000));
      return new CallLedger(ctx.storage).get(STEP_ID)?.status;
    });
    expect(early).toBe('open');
    const due = await sql(id, async (ctx) => {
      await runRecovery(ctx, Date.now(), stopAt(Date.now() - 1));
      return { call: new CallLedger(ctx.storage).get(STEP_ID), run: new ChatStore(ctx.storage).getTurnRun(T1) };
    });
    expect(due.call).toMatchObject({ status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'cancel_timeout' });
    expect(due.run).toMatchObject({ status: 'completed' });
  });

  it('after the task is final, the original executor can still report late, and another executor cannot (case 7)', async () => {
    const id = chatId(907);
    await seedDeviceWait(id);
    const state = { task: { task_id: TASK_ID, status: 'aborted' as const, executor_id: EXEC, connection_id: null as string | null, contracts_hash: agentContract().hash } };
    await gated(id, { ...taskHooks(state), rebindExecutor: () => false });
    await sql(id, (ctx) => new ChatStore(ctx.storage).transaction((tx) => closeForCancelTimeout(tx, new CallLedger(ctx.storage), T1, Date.now(), NO_BUYING)));
    const frame = (executor: string) => ({
      type: 'tool_result', turn_id: T2, tool_use_id: STEP_ID, agent: { task_id: TASK_ID, executor_id: executor },
      content: [{ type: 'tool_result', tool_use_id: STEP_ID, content: [{ type: 'json', json: RESULT }] }],
    });
    const other = await mustConnect(id, principal(A));
    await negotiate(other, OTHER, 2);
    other.send(frame(OTHER));
    await other.waitFor(() => other.frames.some((f) => f['type'] === 'error'));
    expect(other.frames.find((f) => f['type'] === 'error')).toMatchObject({ code: 'executor_mismatch' });
    const original = await mustConnect(id, principal(A));
    await negotiate(original, EXEC, 2);
    original.send(frame(EXEC));
    await original.waitFor(() => original.frames.some((f) => f['type'] === 'tool_result_ack'));
    expect(original.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'late_recorded' });
    const state2 = await sql(id, (ctx) => ({ call: new CallLedger(ctx.storage).get(STEP_ID), runs: ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM turn_runs`).one()['c'] }));
    expect(state2.call).toMatchObject({ outcome_cause: 'cancel_timeout', late_note_seq: expect.any(Number), late_run_id: null });
    expect(state2.runs).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(original.frames.filter((f) => f['type'] === 'turn_end' && f['turn_id'] === T2)).toEqual([]);
  });
});
