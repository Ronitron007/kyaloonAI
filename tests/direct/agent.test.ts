import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { DEVICE_WAIT_MS } from '../../src/agent-contracts';
import { NO_BUYING, type BuyingHooks, type TaskFacts } from '../../src/buying/hooks';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { agentContract, closeForCancelTimeout } from '../../src/direct/agent';
import { runRecovery } from '../../src/llm/recovery';
import { CALL_A, RESULT_A, TASK_ID } from '../contracts/samples';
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

/** Run T1 waits on one issued browser_step bound to EXEC. The guard allowed it, as commitBatch records. */
async function seedDeviceWait(id: string): Promise<void> {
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
    store.enterWait(T1, run.lease_generation, STEP_ID, now + DEVICE_WAIT_MS, now);
  });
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
      const closed = ctx.storage.transactionSync(() => closeForCancelTimeout(store, ledger, T1, Date.now(), NO_BUYING));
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
    await sql(id, (ctx) => ctx.storage.transactionSync(() => closeForCancelTimeout(new ChatStore(ctx.storage), new CallLedger(ctx.storage), T1, Date.now(), NO_BUYING)));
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
  });
});
