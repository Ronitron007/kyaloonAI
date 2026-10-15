import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { HUMAN_WAIT_MS, TaskStartRequest, TaskStateFrame, validateTaskSpec, validateTaskState } from '../../src/agent-contracts';
import { handleTaskStart, readySocket } from '../../src/buying/start-grant';
import { TaskStore } from '../../src/buying/task-store';
import { readAttachment } from '../../src/direct/attachment';
import { LOOKUP_MAX_AGE_MS, createBuyingHooks } from '../../src/buying/runtime';
import type { ValidCall } from '../../src/llm/validate-call';
import { buildTaskSpec, maxTotalInrFor, mintTaskId } from '../../src/buying/task-spec';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { drainReleases } from '../../src/buying/effects';
import { runRecovery } from '../../src/llm/recovery';
import { NOTES } from '../../src/llm/server-outcomes';
import { CALL_A, TARGET, TASK_ID } from '../contracts/samples';
import {
  BUY_TARGETS, EXEC, OTHER_EXEC, buyingChat, framesOf, fresh, inChat, modelSaysDone, nextDelivery, phone, plainSocket, reservationOf, routeModel, startResult, startTask,
  taskOf, taskStart, type StartedTask,
} from './kit';
import { callsReply, textReply } from '../llm/loop-kit';
import { settleTurns, type Client } from '../direct/kit';

afterEach(() => vi.restoreAllMocks());

const TURN_2 = '26fd2706-8baf-433b-82eb-8c7fada847da';

async function started(): Promise<{ id: string; user: string; client: Client; task: StartedTask }> {
  const { id, user } = fresh();
  await buyingChat(id, user);
  const client = await phone(id, user);
  const task = await startTask(id, user);
  return { id, user, client, task };
}

async function grant(client: Client, task: StartedTask, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const before = client.frames.length;
  client.send(taskStart(task, overrides));
  await client.waitFor(() => client.frames.slice(before).some((f) => f['type'] === 'task_start_granted' || f['type'] === 'error'));
  return client.frames.slice(before).find((f) => f['type'] === 'task_start_granted' || f['type'] === 'error')!;
}

async function answer(client: Client, frame: unknown): Promise<Record<string, unknown>> {
  const before = client.frames.length;
  client.send(frame);
  await client.waitFor(() => client.frames.slice(before).some((f) => f['type'] === 'tool_result_ack' || f['type'] === 'error'));
  return client.frames.slice(before).find((f) => f['type'] === 'tool_result_ack' || f['type'] === 'error')!;
}

function taskId(task: StartedTask): string {
  const id = task.task?.task_id;
  if (id === undefined) throw new Error('no task');
  return id;
}

describe('the TaskSpec (N14-D31, pure)', () => {
  it('mints a task id that the TaskId pattern accepts, with the time first', () => {
    const id = mintTaskId(Date.UTC(2026, 9, 14), new Uint8Array(16));
    expect(id).toMatch(/^task_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(mintTaskId(Date.UTC(2026, 9, 15), new Uint8Array(16)) > id).toBe(true);
  });

  it('keeps the eligible targets, sets the caps and passes validateTaskSpec', () => {
    const out = { ...TARGET, targetId: 'gone', availability: 'out_of_stock' as const };
    const spec = buildTaskSpec({ ...BUY_TARGETS, targets: [TARGET, out] }, 2, TASK_ID, Date.UTC(2026, 9, 14));
    expect(spec?.targets.map((t) => t.targetId)).toEqual([TARGET.targetId]);
    expect(spec?.caps).toEqual({ quantity: 2, max_unit_price_inr: BUY_TARGETS.maxUnitPriceInr, max_total_inr: Math.ceil(BUY_TARGETS.maxUnitPriceInr * 2) + 500, max_steps: 40, max_active_minutes: 15, max_cost_usd: 0.6 });
    expect(validateTaskSpec(spec!)).toEqual([]);
    expect(maxTotalInrFor(90_000, 5)).toBe(100_000);
    expect(buildTaskSpec({ ...BUY_TARGETS, targets: [out], maxUnitPriceInr: 0 }, 1, TASK_ID, 0)).toBeNull();
  });

  it('keeps two eligible targets lowest price first, and refuses them in the other order', () => {
    const dearer = { ...TARGET, targetId: 'dearer', expectedPriceInr: TARGET.expectedPriceInr + 100 };
    const spec = buildTaskSpec({ ...BUY_TARGETS, targets: [TARGET, dearer] }, 1, TASK_ID, Date.UTC(2026, 9, 14));
    expect(spec?.targets.map((t) => t.targetId)).toEqual([TARGET.targetId, 'dearer']);
    expect(buildTaskSpec({ ...BUY_TARGETS, targets: [dearer, TARGET] }, 1, TASK_ID, Date.UTC(2026, 9, 14))).toBeNull();
  });
});

describe('Start creates the task (node 14 Q2 create)', () => {
  it('Start creates a created task pinned to the newest accepted get_buy_targets result', async () => {
    const { id, user } = fresh();
    await buyingChat(id, user);
    await phone(id, user);
    const cheaper = { ...BUY_TARGETS, targets: [{ ...TARGET, expectedPriceInr: 1999 }], maxUnitPriceInr: 2298.85 };
    const task = await startTask(id, user, { lookups: [{ qty: 1, result: BUY_TARGETS }, { qty: 2, result: cheaper }] });
    expect(task.outcome).toEqual({ status: 'waiting', tool_use_id: task.start_id, role: 'human' });
    const rows = await inChat(id, (ctx) => new CallLedger(ctx.storage).listAll());
    const lookups = rows.filter((row) => row.tool_name === 'get_buy_targets');
    const start = rows.find((row) => row.tool_use_id === task.start_id);
    expect(task.task).toMatchObject({ status: 'created', source_tool_use_id: lookups[1]?.tool_use_id, start_tool_use_id: task.start_id });
    const spec = JSON.parse(task.task!.spec_json) as { targets: Array<{ expectedPriceInr: number }>; caps: { quantity: number } };
    expect(spec.targets[0]?.expectedPriceInr).toBe(1999);
    expect(spec.caps.quantity).toBe(2);
    expect(start).toMatchObject({ status: 'open', dispatch_state: 'issued', task_id: taskId(task), contracts_hash: task.task!.contracts_hash });
  });

  it('Start with no eligible target closes no_targets and the model hears it', async () => {
    const { id, user } = fresh();
    await buyingChat(id, user);
    await phone(id, user);
    const none = { ...BUY_TARGETS, targets: [{ ...TARGET, availability: 'out_of_stock' }], maxUnitPriceInr: 0 };
    const task = await startTask(id, user, { lookups: [{ qty: 1, result: none }], after: [() => textReply('Not buyable now.')] });
    expect(task.task).toBeUndefined();
    expect(task.outcome).toEqual({ status: 'completed' });
    const start = await inChat(id, (ctx) => new CallLedger(ctx.storage).get(task.start_id));
    expect(start).toMatchObject({ status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'no_targets' });
    expect(JSON.stringify(task.requests[2])).toContain(NOTES.no_targets);
  });

  it('Start after a lookup whose result failed the BuyTargets check closes no_targets and never falls back to an older lookup', async () => {
    const { id, user } = fresh();
    await buyingChat(id, user);
    await phone(id, user);
    const broken = { ...BUY_TARGETS, maxUnitPriceInr: -1 };
    const task = await startTask(id, user, { lookups: [{ qty: 1, result: BUY_TARGETS }, { qty: 2, result: broken }], after: [() => textReply('Not buyable now.')] });
    expect(task.task).toBeUndefined();
    const rows = await inChat(id, (ctx) => new CallLedger(ctx.storage).listAll().filter((row) => row.tool_name === 'get_buy_targets')
      .map((row) => ({ kind: row.outcome_kind, is_error: (JSON.parse(new ChatStore(ctx.storage).getContentJson(row.result_seq!) ?? '[]') as Array<{ is_error?: boolean }>)[0]?.is_error === true })));
    expect(rows).toEqual([{ kind: 'accepted', is_error: false }, { kind: 'accepted', is_error: true }]);
    const start = await inChat(id, (ctx) => new CallLedger(ctx.storage).get(task.start_id));
    expect(start).toMatchObject({ status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'no_targets' });
  });

  it('Start with no buying-ready socket closes executor_unavailable, and an old lookup closes no_targets', async () => {
    const { id, user } = fresh();
    await buyingChat(id, user);
    await phone(id, user);
    const first = await startTask(id, user);
    const out = await inChat(id, (ctx) => {
      ctx.storage.sql.exec('DELETE FROM buying_tasks');
      const store = new ChatStore(ctx.storage);
      const hooks = createBuyingHooks(ctx);
      const closed_at = new CallLedger(ctx.storage).latestAccepted('get_buy_targets')?.closed_at ?? 0;
      const start: ValidCall = { tool_use_id: 'tu_99_0', tool_index: 0, name: 'start_purchase_task', capability_kind: 'human', continuation: 'new_run', valid: true, role: 'human', input: {} };
      const old = store.transaction((tx) => hooks.admitWait(tx, first.run_id, start, null, closed_at + LOOKUP_MAX_AGE_MS + 1));
      for (const ws of ctx.getWebSockets()) {
        const att = ws.deserializeAttachment() as { agent?: { ready: boolean } };
        if (att.agent !== undefined) ws.serializeAttachment({ ...att, agent: { ...att.agent, ready: false } });
      }
      const noSocket = store.transaction((tx) => hooks.admitWait(tx, first.run_id, start, null, closed_at + 1));
      return { old, noSocket, tasks: ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM buying_tasks').one()['n'] };
    });
    expect(out.old).toEqual({ ok: false, cause: 'no_targets', paths: [] });
    expect(out.noSocket).toEqual({ ok: false, cause: 'executor_unavailable', paths: [] });
    expect(out.tasks).toBe(0);
  });

  it('Start with a fresh lookup and a ready socket creates the task', async () => {
    const { id, user } = fresh();
    await buyingChat(id, user);
    await phone(id, user);
    const first = await startTask(id, user);
    const out = await inChat(id, (ctx) => {
      ctx.storage.sql.exec('DELETE FROM buying_tasks');
      const closed_at = new CallLedger(ctx.storage).latestAccepted('get_buy_targets')?.closed_at ?? 0;
      const start: ValidCall = { tool_use_id: 'tu_99_0', tool_index: 0, name: 'start_purchase_task', capability_kind: 'human', continuation: 'new_run', valid: true, role: 'human', input: {} };
      return new ChatStore(ctx.storage).transaction((tx) => createBuyingHooks(ctx).admitWait(tx, first.run_id, start, null, closed_at + LOOKUP_MAX_AGE_MS));
    });
    expect(out).toMatchObject({ ok: true });
  });

  it('the Start card and task_state(created) go only to buying-ready sockets', async () => {
    const { id, user } = fresh();
    await buyingChat(id, user);
    const ready = await phone(id, user);
    const old = await plainSocket(id, user);
    const mismatched = await phone(id, user, OTHER_EXEC, `sha256:${'f'.repeat(64)}`);
    const task = await startTask(id, user);
    await ready.waitFor(() => framesOf(ready, 'task_state').length > 0);
    expect(framesOf(ready, 'tool_use')).toEqual([expect.objectContaining({ block: expect.objectContaining({ id: task.start_id, name: 'start_purchase_task', input: {} }) })]);
    expect(framesOf(ready, 'task_state')[0]).toMatchObject({ task: { task_id: taskId(task), status: 'created' } });
    for (const other of [old, mismatched]) {
      expect(framesOf(other, 'tool_use')).toEqual([]);
      expect(framesOf(other, 'task_state')).toEqual([]);
    }
  });

  it('task_start on a socket that is not ready is an invalid frame', async () => {
    const { id, user, task } = await started();
    const old = await plainSocket(id, user);
    old.send(taskStart(task));
    await old.waitFor(() => old.closeCode !== null);
    expect(old.closeCode).toBe(1008);
    expect(framesOf(old, 'error')).toEqual([expect.objectContaining({ code: 'invalid_frame' })]);
    expect((await taskOf(id, taskId(task)))?.grant_request_id).toBeNull();
  });
});

describe('the grant (node 14 Q4, node 06 section 9.2)', () => {
  it('a grant pins the target, the settings and the connection, and replies with the fixed Start deadline', async () => {
    const { id, user, client, task } = await started();
    const reply = await grant(client, task);
    const row = await taskOf(id, taskId(task));
    const run = await inChat(id, (ctx) => new ChatStore(ctx.storage).getTurnRun(task.run_id));
    expect(reply).toMatchObject({ type: 'task_start_granted', task_id: taskId(task), tool_use_id: task.start_id, executor_id: EXEC, target_id: TARGET.targetId, replayed: false, expires_at: run?.expires_at });
    expect(row).toMatchObject({ status: 'created', grant_target_id: TARGET.targetId, executor_id: EXEC, connection_id: reply['connection_id'] });
    expect(await inChat(id, (ctx) => new CallLedger(ctx.storage).get(task.start_id))).toMatchObject({ grant_ref: reply['request_id'], executor_id: EXEC });
    expect(await reservationOf(user)).toEqual({ task_id: taskId(task) });
  });

  it('a throw between the reserve and the grant, then a retry, gives one grant', async () => {
    const { id, user, client, task } = await started();
    await env.USER_DO.get(env.USER_DO.idFromName(user)).reserveTask({ task_id: taskId(task), chat_id: id, request_id: '16fd2706-8baf-433b-82eb-8c7fada847da' });
    expect((await taskOf(id, taskId(task)))?.grant_request_id).toBeNull();
    const before = (await taskOf(id, taskId(task)))!.revision;
    expect(await grant(client, task)).toMatchObject({ type: 'task_start_granted', replayed: false });
    expect(await grant(client, task)).toMatchObject({ type: 'task_start_granted', replayed: true });
    expect((await taskOf(id, taskId(task)))?.revision).toBe(before + 1);
    expect(await reservationOf(user)).toEqual({ task_id: taskId(task) });
  });

  it('the same request twice replies replayed true with no second RPC', async () => {
    const { id, user, client, task } = await started();
    const first = await grant(client, task);
    await runInDurableObject(env.USER_DO.get(env.USER_DO.idFromName(user)), async (_, ctx) => ctx.storage.sql.exec('DELETE FROM task_reservation'));
    const again = await grant(client, task);
    expect(again).toEqual({ ...first, replayed: true });
    expect(await reservationOf(user)).toBeNull();
    expect((await taskOf(id, taskId(task)))?.grant_request_id).toBe(first['request_id']);
  });

  it('the same request id with another digest gets request_conflict', async () => {
    const { client, task } = await started();
    await grant(client, task);
    const conflict = await grant(client, task, { settings: { max_total_inr: 2000, auto_pick_address: false, auto_apply_coupon: false } });
    expect(conflict).toMatchObject({ type: 'error', code: 'request_conflict', request_id: '16fd2706-8baf-433b-82eb-8c7fada847da', task_id: taskId(task), tool_use_id: task.start_id });
  });

  it('a second request id for a granted Start gets task_busy', async () => {
    const { id, user, client, task } = await started();
    const first = await grant(client, task);
    const second = await phone(id, user);
    expect(await grant(second, task, { request_id: '36fd2706-8baf-433b-82eb-8c7fada847da' })).toMatchObject({ type: 'error', code: 'task_busy' });
    expect((await taskOf(id, taskId(task)))?.grant_request_id).toBe(first['request_id']);
  });

  it('a task that ends while its reserve is in flight gives the reservation back', async () => {
    const { id, user, client, task } = await started();
    let chat: DurableObjectState | undefined;
    await inChat(id, (ctx) => {
      chat = ctx;
    });
    const real = env.USER_DO.get.bind(env.USER_DO);
    vi.spyOn(env.USER_DO, 'get').mockImplementation((doId) => new Proxy(real(doId), {
      get: (target, key) => (key !== 'reserveTask' ? Reflect.get(target, key) : async (req: Parameters<typeof target.reserveTask>[0]) => {
        const out = await target.reserveTask(req);
        chat?.storage.sql.exec(`UPDATE buying_tasks SET status = 'abandoned', release_state = 'done' WHERE task_id = ?`, taskId(task));
        return out;
      }),
    }));
    expect(await grant(client, task)).toMatchObject({ type: 'error', code: 'task_not_running' });
    vi.restoreAllMocks();
    expect((await taskOf(id, taskId(task)))?.grant_request_id).toBeNull();
    await inChat(id, (ctx) => drainReleases(ctx, env, Date.now()));
    expect(await reservationOf(user)).toBeNull();
  });

  it('an error for a task that this chat does not own echoes no task ids', async () => {
    const { client, task } = await started();
    for (const overrides of [{ task_id: 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2Z' }, { tool_use_id: 'tu_99_0' }]) {
      const reply = await grant(client, task, overrides);
      expect(reply).toMatchObject({ type: 'error', code: 'task_not_running', request_id: '16fd2706-8baf-433b-82eb-8c7fada847da' });
      expect(reply).not.toHaveProperty('task_id');
      expect(reply).not.toHaveProperty('tool_use_id');
    }
  });

  it('settings above the caps are refused', async () => {
    const { id, user, client, task } = await started();
    const caps = JSON.parse(task.task!.spec_json) as { caps: { max_total_inr: number } };
    const over = await grant(client, task, { settings: { max_total_inr: caps.caps.max_total_inr + 1, auto_pick_address: false, auto_apply_coupon: false } });
    expect(over).toMatchObject({ type: 'error', code: 'invalid_frame' });
    expect(await grant(client, task, { request_id: '46fd2706-8baf-433b-82eb-8c7fada847da', target_id: 'not-a-target' })).toMatchObject({ type: 'error', code: 'invalid_frame' });
    expect((await taskOf(id, taskId(task)))?.grant_request_id).toBeNull();
    expect(await reservationOf(user)).toBeNull();
  });
});

describe('the Start result (node 14 Q2, node 06 I10 and I12)', () => {
  it('started with the granted target moves the task to running under the new run id', async () => {
    const { id, client, task } = await started();
    await grant(client, task);
    const ai = modelSaysDone();
    expect(await answer(client, startResult(task, TURN_2))).toMatchObject({ type: 'tool_result_ack', disposition: 'accepted' });
    await client.waitFor(() => framesOf(client, 'task_state').some((f) => (f['task'] as { status: string }).status === 'running'));
    const running = framesOf(client, 'task_state').map((f) => f['task'] as { status: string; active_run_id: string | null }).find((t) => t.status === 'running');
    expect(running?.active_run_id).toBe(TURN_2);
    const metadataOf = (call: unknown[]) => (call[2] as { gateway: { metadata: Record<string, unknown> } }).gateway.metadata;
    await vi.waitFor(() => expect(ai.mock.calls.map(metadataOf)).toContainEqual(expect.objectContaining({ turn_id: TURN_2, task_id: taskId(task) })));
    expect((await taskOf(id, taskId(task)))?.active_run_id).toBe(TURN_2);
    await settleTurns(id);
  });

  it('started with another target closes invalid_result and fails the task internal_error', async () => {
    const { id, user, client, task } = await started();
    await grant(client, task);
    expect(await reservationOf(user)).toEqual({ task_id: taskId(task) });
    const ack = await answer(client, startResult(task, TURN_2, { target_id: 't2' }));
    expect(ack).toMatchObject({ disposition: 'rejected', code: 'invalid_tool_result' });
    expect(await taskOf(id, taskId(task))).toMatchObject({ status: 'failed', failure_code: 'internal_error', release_state: expect.stringMatching(/^(pending|done)$/) });
    await vi.waitFor(async () => expect(await reservationOf(user)).toBeNull());
  });

  it('cancelled gives abandoned and arms the release', async () => {
    const { id, user, client, task } = await started();
    modelSaysDone();
    const other = await phone(id, user, OTHER_EXEC);
    const cancel = startResult(task, TURN_2, { status: 'cancelled', settings: undefined, target_id: undefined, page: undefined }, OTHER_EXEC);
    expect(await answer(other, cancel)).toMatchObject({ disposition: 'accepted' });
    expect(await taskOf(id, taskId(task))).toMatchObject({ status: 'abandoned', release_state: expect.stringMatching(/^(pending|done)$/) });
    expect(client.closeCode).toBeNull();
    await settleTurns(id);
  });

  it('Start expiry gives expired and arms the release', async () => {
    const { id, task } = await started();
    await inChat(id, async (ctx) => runRecovery(ctx, Date.now() + HUMAN_WAIT_MS + 1, createBuyingHooks(ctx)));
    expect(await taskOf(id, taskId(task))).toMatchObject({ status: 'expired', release_state: expect.stringMatching(/^(pending|done)$/) });
  });

  it('a late started cannot revive a final task', async () => {
    const { id, client, task } = await started();
    await grant(client, task);
    await inChat(id, async (ctx) => runRecovery(ctx, Date.now() + HUMAN_WAIT_MS + 1, createBuyingHooks(ctx)));
    expect(await answer(client, startResult(task, TURN_2))).toMatchObject({ disposition: 'late_recorded' });
    expect(await taskOf(id, taskId(task))).toMatchObject({ status: 'expired', active_run_id: null });
  });

  it('a granted Start result from another connection gets executor_mismatch', async () => {
    const { id, user, client, task } = await started();
    await grant(client, task);
    // The bound socket stays open, so a second socket of the same executor does not take the task (review item 6).
    const second = await phone(id, user);
    expect(await answer(second, startResult(task, TURN_2))).toMatchObject({ type: 'error', code: 'executor_mismatch' });
    const otherExecutor = await phone(id, user, OTHER_EXEC);
    expect(await answer(otherExecutor, startResult(task, TURN_2, {}, OTHER_EXEC))).toMatchObject({ type: 'error', code: 'executor_mismatch' });
    expect(await inChat(id, (ctx) => new CallLedger(ctx.storage).get(task.start_id)?.status)).toBe('open');
    expect((await taskOf(id, taskId(task)))?.status).toBe('created');
  });
});

describe('a Start across a reconnect (N21-D2, N21-D50)', () => {
  it('a grant on socket 1, then started on socket 2 after a resume, is accepted, and a task_start replay names socket 2', async () => {
    const { id, user, client, task } = await started();
    const first = await grant(client, task);
    client.ws.close();
    const second = await phone(id, user);
    const connection = framesOf(second, 'session_ready')[0]?.['connection_id'];
    expect(connection).not.toBe(first['connection_id']);
    expect(await grant(second, task)).toMatchObject({ type: 'task_start_granted', replayed: true, request_id: first['request_id'], connection_id: connection });
    routeModel(id, [() => callsReply([{ name: 'browser_step', args: CALL_A }])]);
    expect(await answer(second, startResult(task, TURN_2))).toMatchObject({ type: 'tool_result_ack', disposition: 'accepted' });
    expect(await nextDelivery(second)).toMatchObject({ name: 'browser_step' });
    expect(await taskOf(id, taskId(task))).toMatchObject({ status: 'running', connection_id: connection });
    await settleTurns(id);
  });
});

describe('a resume during the reserve await (review 2026-10-15 item 5)', () => {
  it('a task_start replay from a new connection of the same executor rebinds the task and names the new connection', async () => {
    const { id, user, client, task } = await started();
    const first = await grant(client, task);
    client.ws.close();
    const second = await phone(id, user);
    const connection = framesOf(second, 'session_ready')[0]?.['connection_id'];
    // The grant committed after the resume of socket 2, so the resume found no executor and the task still names socket 1.
    await inChat(id, (ctx) => ctx.storage.sql.exec('UPDATE buying_tasks SET connection_id = ? WHERE task_id = ?', first['connection_id'], taskId(task)));
    expect(await grant(second, task)).toMatchObject({ type: 'task_start_granted', replayed: true, request_id: first['request_id'], connection_id: connection });
    expect(await taskOf(id, taskId(task))).toMatchObject({ status: 'created', connection_id: connection });
  });

  it('the same request id from another executor ID gets no grant and moves nothing', async () => {
    const { id, user, client, task } = await started();
    const first = await grant(client, task);
    const other = await phone(id, user, OTHER_EXEC);
    expect(await grant(other, task, { executor_id: OTHER_EXEC })).toMatchObject({ type: 'error', code: 'request_conflict' });
    expect((await taskOf(id, taskId(task)))?.connection_id).toBe(first['connection_id']);
  });
});

describe('the alarm after a task_start (review 2026-10-15 nit 8)', () => {
  it('a release that the grant compensation arms again also arms the alarm', async () => {
    const { id, task } = await started();
    const out = await inChat(id, async (ctx) => {
      const ws = ctx.getWebSockets()[0]!;
      const att = readAttachment(ws.deserializeAttachment());
      const socket = att?.mode === 'direct' ? readySocket(ctx, ws, att) : null;
      if (socket === null) throw new Error('no ready socket');
      // The task ends during the reserve await, after its first release went out.
      const raceEnv = {
        ...env,
        USER_DO: {
          idFromName: (name: string) => env.USER_DO.idFromName(name),
          get: () => ({
            reserveTask: async () => {
              ctx.storage.sql.exec(`UPDATE buying_tasks SET status = 'expired', finished_at = ?, release_state = 'done', announced_revision = revision`, Date.now());
              return { kind: 'reserved' };
            },
            releaseTask: async () => {},
          }),
        },
      } as unknown as Env;
      await ctx.storage.deleteAlarm();
      const setAlarm = vi.spyOn(ctx.storage, 'setAlarm');
      await handleTaskStart(ctx, raceEnv, socket, TaskStartRequest.parse(taskStart(task)), createBuyingHooks(ctx));
      return { release: new TaskStore(ctx.storage).get(taskId(task))?.release_state, armed: setAlarm.mock.calls.length };
    });
    expect(out.release).toBe('pending');
    expect(out.armed).toBeGreaterThan(0);
  });
});

describe('task snapshots (node 06 section 9.3)', () => {
  it('resume_complete carries the current task state', async () => {
    const { id, user, client, task } = await started();
    const granted = await grant(client, task);
    const later = await phone(id, user);
    const done = framesOf(later, 'resume_complete')[0];
    expect(done).toMatchObject({ agent: { status: 'ready' }, task: { task_id: taskId(task), status: 'created', start_grant: { request_id: granted['request_id'], target_id: TARGET.targetId } } });
    const mismatched = await phone(id, user, OTHER_EXEC, `sha256:${'f'.repeat(64)}`);
    expect(framesOf(mismatched, 'resume_complete')[0]).toMatchObject({ agent: { status: 'contract_mismatch' }, task: null });
  });

  it('every task_state frame passes validateTaskState', async () => {
    const { id, client, task } = await started();
    await grant(client, task);
    modelSaysDone();
    await answer(client, startResult(task, TURN_2));
    await client.waitFor(() => framesOf(client, 'task_state').some((f) => (f['task'] as { status: string }).status === 'failed'));
    const states = framesOf(client, 'task_state');
    expect(states.length).toBeGreaterThanOrEqual(3);
    const revisions: number[] = [];
    for (const frame of states) {
      const parsed = TaskStateFrame.safeParse(frame);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(validateTaskState(parsed.data.task)).toEqual([]);
        revisions.push(parsed.data.task.revision);
      }
    }
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    await settleTurns(id);
  });
});
