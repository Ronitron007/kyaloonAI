import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { DeviceCallGuard } from '../../src/buying/guard';
import type { GuardVerdict, TaskFacts } from '../../src/buying/hooks';
import { createBuyingHooks } from '../../src/buying/runtime';
import { TaskStore } from '../../src/buying/task-store';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import type { ValidCall } from '../../src/llm/validate-call';
import { runTurn, type RunTurnOutcome } from '../../src/llm/tool_loop';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import type { TurnDeps } from '../../src/llm/tool_loop';
import { callsReply, textReply } from '../llm/loop-kit';
import { settleTurns } from '../direct/kit';
import { CALL_A, CALL_B, TASK_ID } from '../contracts/samples';
import { deliveries, inChat, nextDelivery, phone, runningTask, stubOf } from './kit';
import { seedTaskRun } from './fixtures';

afterEach(() => vi.restoreAllMocks());

const DENY: GuardVerdict = { decision: 'deny', code: 'jev_block' };

let n = 0;
function chat(): string {
  n += 1;
  return `guard-${n}-${Date.now()}`;
}

function guardOf(review: DeviceCallGuard['review']): DeviceCallGuard {
  return { review };
}

async function guardedTurn(guard: DeviceCallGuard, first: { name: string; args: unknown } = { name: 'browser_step', args: CALL_A }, extra: Partial<TurnDeps> = {}) {
  const id = chat();
  const replies = [() => callsReply([first]), () => textReply('done')];
  vi.spyOn(env.AI, 'run').mockImplementation(async () => (replies.shift() ?? (() => textReply('done')))() as unknown as Awaited<ReturnType<typeof env.AI.run>>);
  return inChat(id, async (ctx) => {
    const run = seedTaskRun(ctx, id);
    const outcome: RunTurnOutcome = await runTurn(ctx, env, run, { hooks: createBuyingHooks(ctx), toolRoutes: DEFAULT_TOOL_ROUTES, guard, ...extra });
    const rows = new CallLedger(ctx.storage).listAll().filter((row) => row.tool_name === first.name);
    return { outcome, rows, task: new TaskStore(ctx.storage).get(TASK_ID) };
  });
}

function loggedEvents(spy: ReturnType<typeof vi.spyOn>, event: string): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap((args: unknown[]) => {
    try {
      const parsed = JSON.parse(String(args[0])) as Record<string, unknown>;
      return parsed['event'] === event ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

async function installGuard(id: string, guard: DeviceCallGuard): Promise<void> {
  await runInDurableObject(stubOf(id), async (instance) => {
    (instance as unknown as { turnDeps: Partial<TurnDeps> }).turnDeps = { guard };
  });
}

describe('the Jev seam (node 14 "The Jev seam", N14-D18 to N14-D21)', () => {
  it('a device call with no guard is never issued (an unreviewed call reaches the phone)', async () => {
    const id = chat();
    const replies = [() => callsReply([{ name: 'browser_step', args: CALL_A }]), () => textReply('done')];
    vi.spyOn(env.AI, 'run').mockImplementation(async () => (replies.shift() ?? (() => textReply('done')))() as unknown as Awaited<ReturnType<typeof env.AI.run>>);
    const out = await inChat(id, async (ctx) => {
      const run = seedTaskRun(ctx, id);
      const outcome = await runTurn(ctx, env, run, { hooks: createBuyingHooks(ctx), toolRoutes: DEFAULT_TOOL_ROUTES });
      return { outcome, rows: new CallLedger(ctx.storage).listAll().filter((row) => row.tool_name === 'browser_step') };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.rows).toEqual([expect.objectContaining({ status: 'closed', outcome_cause: 'invalid_input', dispatch_state: 'prepared', issued_at: null })]);
  });

  it('admitWait refuses a device wait with no verdict', async () => {
    const id = chat();
    const admission = await inChat(id, (ctx) => {
      const run = seedTaskRun(ctx, id);
      const call: ValidCall = { tool_use_id: 'tu_9_0', tool_index: 0, name: 'browser_step', capability_kind: 'device', continuation: 'same_run', valid: true, role: 'device', input: CALL_A as unknown as Record<string, unknown> };
      return new ChatStore(ctx.storage).transaction((tx) => createBuyingHooks(ctx).admitWait(tx, run.turn_id, call, null, Date.now()));
    });
    expect(admission).toMatchObject({ ok: false, cause: 'invalid_input', paths: [] });
  });

  it('a denied device call closes invalid_input with paths [] and logs guard_denied', async () => {
    const log = vi.spyOn(console, 'log');
    const seen: Array<{ name: string; task: TaskFacts }> = [];
    const out = await guardedTurn(guardOf(async (call, task) => {
      seen.push({ name: call.name, task });
      return DENY;
    }));
    expect(seen).toEqual([{ name: 'browser_step', task: expect.objectContaining({ task_id: TASK_ID, status: 'running' }) }]);
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.rows).toEqual([expect.objectContaining({
      status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'invalid_input', dispatch_state: 'prepared', issued_at: null, guard_verdict: 'deny:jev_block', task_id: TASK_ID,
    })]);
    expect(out.task?.status).toBe('running');
    expect(loggedEvents(log, 'guard_denied')).toEqual([expect.objectContaining({ task_id: TASK_ID, tool_use_id: out.rows[0]?.tool_use_id, code: 'jev_block' })]);
  });

  it('a denied stop_at_payment never moves the task to at_payment', async () => {
    const payment = { summary_line: 'Ready for you to pay', lines: [{ title: 'Example Whey 2 lb', quantity: 1, unit_price_inr: 2499, line_total_inr: 2499 }], total_inr: 2499 };
    const out = await guardedTurn(guardOf(async () => DENY), { name: 'stop_at_payment', args: payment });
    expect(out.rows).toEqual([expect.objectContaining({ outcome_cause: 'invalid_input', guard_verdict: 'deny:jev_block' })]);
    expect(out.task?.status).toBe('running');
  });

  it('an allowed device call is issued with guard_verdict allow', async () => {
    const out = await guardedTurn(guardOf(async () => ({ decision: 'allow' })));
    expect(out.outcome).toMatchObject({ status: 'waiting', role: 'device' });
    expect(out.rows).toEqual([expect.objectContaining({ status: 'open', dispatch_state: 'issued', guard_verdict: 'allow' })]);
  });

  it('a guard that throws or times out denies the call', async () => {
    const thrown = await guardedTurn(guardOf(async () => {
      throw new Error('jev is down');
    }));
    expect(thrown.rows).toEqual([expect.objectContaining({ outcome_cause: 'invalid_input', guard_verdict: 'deny:guard_error', dispatch_state: 'prepared' })]);
    const hung = await guardedTurn(guardOf(() => new Promise<GuardVerdict>(() => {})), undefined, { guardTimeoutMs: 30 });
    expect(hung.rows).toEqual([expect.objectContaining({ outcome_cause: 'invalid_input', guard_verdict: 'deny:guard_timeout', dispatch_state: 'prepared' })]);
  });

  it('the guard reviews only a device wait call', async () => {
    const review = vi.fn(async (): Promise<GuardVerdict> => DENY);
    const out = await guardedTurn(guardOf(review), { name: 'abort_task', args: { code: 'out_of_stock', reason: 'Every store is out of stock.' } });
    expect(review).not.toHaveBeenCalled();
    expect(out.task).toMatchObject({ status: 'failed', failure_code: 'out_of_stock' });
  });

  it('only the wait call of a batch gets a review', async () => {
    const review = vi.fn<DeviceCallGuard['review']>(async () => ({ decision: 'allow' }));
    const id = chat();
    const replies = [() => callsReply([{ name: 'browser_step', args: CALL_A }, { name: 'browser_step', args: CALL_B }])];
    vi.spyOn(env.AI, 'run').mockImplementation(async () => (replies.shift() ?? (() => textReply('done')))() as unknown as Awaited<ReturnType<typeof env.AI.run>>);
    const out = await inChat(id, async (ctx) => {
      const run = seedTaskRun(ctx, id);
      const outcome = await runTurn(ctx, env, run, { hooks: createBuyingHooks(ctx), toolRoutes: DEFAULT_TOOL_ROUTES, guard: guardOf(review) });
      return { outcome, rows: new CallLedger(ctx.storage).listAll().filter((row) => row.tool_name === 'browser_step') };
    });
    expect(out.outcome).toMatchObject({ status: 'waiting', role: 'device' });
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0]?.[0]).toEqual({ name: 'browser_step', input: CALL_A });
    expect(out.rows.map((row) => [row.guard_verdict, row.outcome_cause])).toEqual([['allow', null], [null, 'dropped_parallel']]);
  });

  it('a stale attempt after the guard await writes nothing', async () => {
    const id = chat();
    vi.spyOn(env.AI, 'run').mockImplementation(async () => callsReply([{ name: 'browser_step', args: CALL_A }]) as unknown as Awaited<ReturnType<typeof env.AI.run>>);
    const out = await inChat(id, async (ctx) => {
      const run = seedTaskRun(ctx, id);
      let reviewed = false;
      const guard = guardOf(async () => {
        reviewed = true;
        ctx.storage.sql.exec('UPDATE turn_runs SET lease_generation = lease_generation + 1 WHERE turn_id = ?', run.turn_id);
        return { decision: 'allow' };
      });
      const outcome = await runTurn(ctx, env, run, { hooks: createBuyingHooks(ctx), toolRoutes: DEFAULT_TOOL_ROUTES, guard });
      return { reviewed, outcome, rows: new CallLedger(ctx.storage).listAll(), task: new TaskStore(ctx.storage).get(TASK_ID) };
    });
    expect(out.reviewed).toBe(true);
    expect(out.outcome).toEqual({ status: 'stale' });
    expect(out.rows).toEqual([]);
    expect(out.task?.status).toBe('running');
  });
});

describe('redispatch needs an allow verdict (N14-D21)', () => {
  it('a denied call is never sent and never redispatched', async () => {
    const r = await runningTask([() => callsReply([{ name: 'browser_step', args: CALL_A }])], async (id) => installGuard(id, guardOf(async () => DENY)));
    await vi.waitFor(() => expect(r.calls.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    expect(deliveries(r.client)).toEqual([]);
    const log = vi.spyOn(console, 'log');
    r.client.ws.close(1000, 'bye');
    const again = await phone(r.id, r.user);
    expect(loggedEvents(log, 'direct_ws_resume').at(-1)).toMatchObject({ redispatched: 0 });
    expect(deliveries(again)).toEqual([]);
    await settleTurns(r.id);
  });

  it('a call with a null verdict is never redispatched', async () => {
    const r = await runningTask([() => callsReply([{ name: 'browser_step', args: CALL_A }])]);
    const block = await nextDelivery(r.client);
    await inChat(r.id, (ctx) => ctx.storage.sql.exec('UPDATE tool_calls SET guard_verdict = NULL WHERE tool_use_id = ?', block.id));
    const log = vi.spyOn(console, 'log');
    r.client.ws.close(1000, 'bye');
    const again = await phone(r.id, r.user);
    expect(loggedEvents(log, 'direct_ws_resume').at(-1)).toMatchObject({ redispatched: 0 });
    expect(deliveries(again)).toEqual([]);
  });

  it('a payment review call redispatches after a reconnect while the task is at_payment', async () => {
    const payment = { summary_line: 'Ready for you to pay', lines: [{ title: 'Example Whey 2 lb', quantity: 1, unit_price_inr: 2499, line_total_inr: 2499 }], total_inr: 2499 };
    const r = await runningTask([() => callsReply([{ name: 'stop_at_payment', args: payment }])]);
    const block = await nextDelivery(r.client);
    expect(await inChat(r.id, (ctx) => new TaskStore(ctx.storage).get(r.task_id)?.status)).toBe('at_payment');
    r.client.ws.close(1000, 'bye');
    const again = await phone(r.id, r.user);
    await again.waitFor(() => deliveries(again).length > 0);
    expect(deliveries(again)[0]).toMatchObject({ block: { id: block.id, name: 'stop_at_payment' }, pending: true });
  });

  it('an allowed call redispatches after a reconnect', async () => {
    const r = await runningTask([() => callsReply([{ name: 'browser_step', args: CALL_A }])]);
    const block = await nextDelivery(r.client);
    expect(await inChat(r.id, (ctx) => new CallLedger(ctx.storage).get(block.id)?.guard_verdict)).toBe('allow');
    r.client.ws.close(1000, 'bye');
    const again = await phone(r.id, r.user);
    await again.waitFor(() => deliveries(again).length > 0);
    expect(deliveries(again)[0]).toMatchObject({ block: { id: block.id, name: 'browser_step' }, pending: true });
  });
});
