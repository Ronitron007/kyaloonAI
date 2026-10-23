import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { createBuyingHooks } from '../../src/buying/runtime';
import { activeMs, decideStep, priceMicroUsd, projectedUsage } from '../../src/buying/meter';
import { chatModel } from '../../src/llm/chat_models';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { FIXED_ERRORS, announceRunEnd, applyRunOutcome } from '../../src/llm/run-outcome';
import { runTurn, type ClaimedRun, type RunTurnOutcome } from '../../src/llm/tool_loop';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import type { BuyingHooks } from '../../src/buying/hooks';
import type { TaskRow } from '../../src/database/schemas/chat';
import { callsReply, queueReplies, seedClaimedRun, sse, textReply } from '../llm/loop-kit';
import { readTask, replyWithUsage, seedDeviceCall, seedTaskRun, taskRow } from './fixtures';
import { TASK_ID } from '../contracts/samples';
import { buyingChat, fresh, inChat as inBuyingChat, phone } from './kit';

const MIN = 60_000;
const CAP_MICRO_USD = 600_000;
const KIMI_PRICE = chatModel('@cf/moonshotai/kimi-k2.6').price;
const GLM_PRICE = chatModel('@cf/zai-org/glm-5.3-flash').price;
const STATE_CALL = () => callsReply([{ name: 'get_chat_state', args: {} }]);

let n = 0;
async function inChat<T>(fn: (ctx: DurableObjectState, id: string) => Promise<T> | T): Promise<T> {
  n += 1;
  const id = `limits-${n}`;
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  return runInDurableObject(stub, async (_, ctx) => fn(ctx, id));
}

async function drive(ctx: DurableObjectState, run: ClaimedRun, hooks: BuyingHooks = createBuyingHooks(ctx)): Promise<{ outcome: RunTurnOutcome; task: TaskRow }> {
  const outcome = await runTurn(ctx, env, run, { hooks, toolRoutes: DEFAULT_TOOL_ROUTES });
  return { outcome, task: readTask(ctx) };
}

function logged(spy: { mock: { calls: unknown[][] } }, event: string): Array<Record<string, unknown>> {
  return spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>).filter((entry) => entry['event'] === event);
}

afterEach(() => vi.restoreAllMocks());

describe('the meter (node 14 Q5, pure)', () => {
  it('prices integer micro-USD at 0.95 and 4.00 USD per million tokens, rounded up', () => {
    expect(priceMicroUsd({ input: 1_000_000, output: 0, estimated: false }, KIMI_PRICE)).toBe(950_000);
    expect(priceMicroUsd({ input: 0, output: 1_000_000, estimated: false }, KIMI_PRICE)).toBe(4_000_000);
    expect(priceMicroUsd({ input: 1, output: 0, estimated: false }, KIMI_PRICE)).toBe(1);
  });

  it('prices the GLM 5.3 Flash row at 0.15 and 0.50 USD per million tokens, rounded up', () => {
    expect(priceMicroUsd({ input: 1_000_000, output: 0, estimated: false }, GLM_PRICE)).toBe(150_000);
    expect(priceMicroUsd({ input: 0, output: 1_000_000, estimated: false }, GLM_PRICE)).toBe(500_000);
    expect(priceMicroUsd({ input: 1000, output: 200, estimated: false }, GLM_PRICE)).toBe(250);
    expect(priceMicroUsd({ input: 1, output: 0, estimated: false }, GLM_PRICE)).toBe(1);
  });

  it('projects input from the UTF-8 bytes of the messages and tools, and 1024 output tokens', () => {
    expect(projectedUsage([{ role: 'user', content: 'é' }], [])).toEqual({ input: Math.ceil((JSON.stringify([{ role: 'user', content: 'é' }]).length + 1 + 2) / 3), output: 1024, estimated: true });
  });

  it('active time excludes human waits and counts up to 120 s of each browser_step', () => {
    const now = 30 * MIN;
    expect(activeMs(0, [], now)).toBe(30 * MIN);
    expect(activeMs(0, [{ tool_name: 'request_handoff', issued_at: 5 * MIN, closed_at: 25 * MIN }], now)).toBe(10 * MIN);
    expect(activeMs(0, [{ tool_name: 'browser_step', issued_at: 0, closed_at: 3 * MIN }], now)).toBe(29 * MIN);
    expect(activeMs(0, [{ tool_name: 'browser_step', issued_at: 0, closed_at: MIN }], now)).toBe(30 * MIN);
    expect(activeMs(0, [{ tool_name: 'stop_at_payment', issued_at: 20 * MIN, closed_at: null }], now)).toBe(20 * MIN);
  });

  it('decideStep checks steps, then minutes, then cost', () => {
    const row = taskRow({ status: 'running', step_count: 40, cost_micro_usd: CAP_MICRO_USD });
    expect(decideStep(row, 16 * MIN, 10)).toEqual({ refuse: 'steps' });
    expect(decideStep({ ...row, step_count: 1 }, 16 * MIN, 10)).toEqual({ refuse: 'minutes' });
    expect(decideStep({ ...row, step_count: 1 }, MIN, 10)).toEqual({ refuse: 'cost' });
    expect(decideStep({ ...row, step_count: 1, cost_micro_usd: 0 }, MIN, 10)).toEqual({ admit: 'step' });
    const closed = { ...row, status: 'failed' as const, failure_code: 'site_blocked' };
    expect(decideStep({ ...closed, cost_micro_usd: 0 }, MIN, 10)).toEqual({ admit: 'closing' });
    expect(decideStep({ ...closed, cost_micro_usd: CAP_MICRO_USD }, MIN, 10)).toEqual({ refuse: 'closing' });
  });

  it('a task that a Stop ended gets no closing step', () => {
    expect(decideStep(taskRow({ status: 'aborted', cost_micro_usd: 0, closing_steps: 0 }), MIN, 10)).toEqual({ refuse: 'closing' });
  });
});

describe('task limits in the loop (node 14 Q5)', () => {
  it('cached input pays the full price', async () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 800 } };
    queueReplies(() => sse([{ choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] }, { choices: [], usage }]));
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id)));
    expect(out.task).toMatchObject({ cost_micro_usd: 1750, input_tokens: 1000, output_tokens: 200 });
  });

  it('a failed attempt keeps its step, so the retry of the run stops at the cap', async () => {
    const ai = queueReplies();
    const out = await inChat(async (ctx, id) => {
      const run = seedTaskRun(ctx, id, { step_count: 39 });
      const first = await drive(ctx, run);
      const retry = await drive(ctx, run);
      return { first, retry };
    });
    expect(ai).toHaveBeenCalledTimes(1);
    expect(out.first.outcome).toEqual({ status: 'infra_failed', code: 'upstream_error' });
    expect(out.first.task.step_count).toBe(40);
    expect(out.retry.outcome).toEqual({ status: 'limit', scope: 'task' });
  });

  it('step 41 makes no model call and ends the task failed/limit (Notion test 2)', async () => {
    const ai = queueReplies(() => textReply('never'));
    const out = await inChat(async (ctx, id) => {
      const run = seedTaskRun(ctx, id, { step_count: 40 });
      const hooks = createBuyingHooks(ctx);
      const { outcome } = await drive(ctx, run, hooks);
      const end = new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now(), hooks));
      return { outcome, end, task: readTask(ctx) };
    });
    expect(ai).not.toHaveBeenCalled();
    expect(out.outcome).toEqual({ status: 'limit', scope: 'task' });
    expect(out.task).toMatchObject({ status: 'failed', failure_code: 'limit', step_count: 40, release_state: 'pending' });
    expect(out.end).toEqual({ kind: 'end', reason: 'limit', error: 'task_limit' });
  });

  it('the turn ends with reason limit and the task_limit copy', async () => {
    const ends = await inChat((ctx, id) => {
      const run = seedClaimedRun(ctx, id, 'run-9');
      const store = new ChatStore(ctx.storage);
      const ledger = new CallLedger(ctx.storage);
      const task = store.transaction((tx) => applyRunOutcome(tx, ledger, run, { status: 'limit', scope: 'task' }, Date.now()));
      return { task, failed: store.getTurnRun('run-9')?.last_error };
    });
    expect(ends.task).toEqual({ kind: 'end', reason: 'limit', error: 'task_limit' });
    expect(ends.failed).toBe('task_limit');
    expect(FIXED_ERRORS.task_limit).not.toMatch(/5 iterations/);
    const chat = await inChat((ctx, id) => {
      const run = seedClaimedRun(ctx, id, 'run-9');
      return new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, { status: 'limit', scope: 'chat' }, Date.now()));
    });
    expect(chat).toEqual({ kind: 'end', reason: 'limit', error: 'iteration_cap_reached' });
  });

  it('the task_limit copy goes out with the closed contract code iteration_cap_reached', async () => {
    const { id, user } = fresh();
    await buyingChat(id, user);
    const client = await phone(id, user);
    await inBuyingChat(id, (ctx) => announceRunEnd(ctx, 'run-9', { kind: 'end', reason: 'limit', error: 'task_limit' }));
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'error'));
    expect(client.frames.find((f) => f['type'] === 'error')).toMatchObject({ code: 'iteration_cap_reached', message: FIXED_ERRORS.task_limit, turn_id: 'run-9' });
  });

  it('a task that spans two runs counts steps across both runs', async () => {
    const ai = queueReplies(STATE_CALL, STATE_CALL, STATE_CALL);
    const out = await inChat(async (ctx, id) => {
      const run = seedTaskRun(ctx, id, { step_count: 38 });
      const steps = new ChatStore(ctx.storage).getTurnRun(run.turn_id)?.model_steps;
      return { steps, ...(await drive(ctx, run)) };
    });
    expect(out.steps).toBe(0);
    expect(ai).toHaveBeenCalledTimes(2);
    expect(out.outcome).toEqual({ status: 'limit', scope: 'task' });
    expect(out.task.step_count).toBe(40);
  });

  it('a task run is not held to the chat cap of 5 steps', async () => {
    const ai = queueReplies(...Array.from({ length: 7 }, () => STATE_CALL), () => textReply('done'));
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id)));
    expect(ai).toHaveBeenCalledTimes(8);
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.task.step_count).toBe(8);
  });

  it('16 active minutes refuse the next step', async () => {
    const ai = queueReplies(() => textReply('never'));
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id, { running_since: Date.now() - 16 * MIN })));
    expect(ai).not.toHaveBeenCalled();
    expect(out.outcome).toEqual({ status: 'limit', scope: 'task' });
  });

  it('a 20-minute handoff inside 25 minutes of wall time still admits a step', async () => {
    const ai = queueReplies(() => textReply('done'));
    const out = await inChat(async (ctx, id) => {
      const now = Date.now();
      const run = seedTaskRun(ctx, id, { running_since: now - 25 * MIN });
      seedDeviceCall(ctx, { tool_use_id: 'tu_3_0', tool_name: 'request_handoff', issued_at: now - 22 * MIN, closed_at: now - 2 * MIN });
      return drive(ctx, run);
    });
    expect(ai).toHaveBeenCalledTimes(1);
    expect(out.outcome).toEqual({ status: 'completed' });
  });

  it('browser_step phone time counts up to 120 s for each step', async () => {
    const ai = queueReplies(() => textReply('never'));
    const out = await inChat(async (ctx, id) => {
      const now = Date.now();
      const run = seedTaskRun(ctx, id, { running_since: now - 30 * MIN });
      for (let i = 0; i < 10; i += 1) {
        seedDeviceCall(ctx, { tool_use_id: `tu_${i + 3}_0`, tool_name: 'browser_step', issued_at: now - 30 * MIN + i * 3 * MIN, closed_at: now - 27 * MIN + i * 3 * MIN });
      }
      return drive(ctx, run);
    });
    expect(ai).not.toHaveBeenCalled();
    expect(out.outcome).toEqual({ status: 'limit', scope: 'task' });
  });

  it('cost at the cap refuses the step', async () => {
    const ai = queueReplies(() => textReply('never'));
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id, { cost_micro_usd: CAP_MICRO_USD - 10 })));
    expect(ai).not.toHaveBeenCalled();
    expect(out.outcome).toEqual({ status: 'limit', scope: 'task' });
    expect(out.task.cost_micro_usd).toBe(CAP_MICRO_USD - 10);
  });

  it('the cost cap and the settle price each step with the active chat model', async () => {
    // A task step reserves about 17.6k micro-USD at the Kimi price and 2.6k at the GLM price, so 7k of room splits them.
    const seed = { cost_micro_usd: CAP_MICRO_USD - 7000 };
    const kimiAi = queueReplies(() => textReply('never'));
    const kimi = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id, seed)));
    expect(kimiAi).not.toHaveBeenCalled();
    expect(kimi.outcome).toEqual({ status: 'limit', scope: 'task' });
    kimiAi.mockRestore();

    const glmAi = queueReplies(() => replyWithUsage({ content: 'done' }, 'stop', { prompt_tokens: 1000, completion_tokens: 200 }));
    const glmEnv = { ...env, CHAT_MODEL: '@cf/zai-org/glm-5.3-flash' } as unknown as Env;
    const glm = await inChat(async (ctx, id) => {
      await runTurn(ctx, glmEnv, seedTaskRun(ctx, id, seed), { hooks: createBuyingHooks(ctx), toolRoutes: DEFAULT_TOOL_ROUTES });
      return readTask(ctx);
    });
    expect(glmAi).toHaveBeenCalledTimes(1);
    expect(glm).toMatchObject({ cost_micro_usd: CAP_MICRO_USD - 7000 + 250, reserved_micro_usd: 0, step_count: 1 });
  });

  it('settle replaces the reservation with the real cost', async () => {
    queueReplies(() => replyWithUsage({ content: 'done' }, 'stop', { prompt_tokens: 1000, completion_tokens: 200 }));
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id)));
    expect(out.task).toMatchObject({ cost_micro_usd: 1750, reserved_micro_usd: 0, input_tokens: 1000, output_tokens: 200, step_count: 1 });
  });

  it('a crash between admit and settle leaves the reservation charged', async () => {
    const task = await inChat((ctx, id) => {
      const run = seedTaskRun(ctx, id);
      const hooks = createBuyingHooks(ctx);
      const admission = new ChatStore(ctx.storage).transaction((tx) => hooks.admitModelStep(tx, run.turn_id, priceMicroUsd({ input: 3000, output: 1024, estimated: true }, KIMI_PRICE), Date.now()));
      return { admission, row: readTask(ctx) };
    });
    expect(task.admission).toEqual({ kind: 'task', task_id: TASK_ID, reserve_micro_usd: priceMicroUsd({ input: 3000, output: 1024, estimated: true }, KIMI_PRICE) });
    expect(task.row.cost_micro_usd).toBe(priceMicroUsd({ input: 3000, output: 1024, estimated: true }, KIMI_PRICE));
    expect(task.row.reserved_micro_usd).toBe(task.row.cost_micro_usd);
  });

  it('a stale attempt that settles late still pays for its step', async () => {
    const out = await inChat(async (ctx, id) => {
      const run = seedTaskRun(ctx, id);
      vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        ctx.storage.sql.exec('UPDATE turn_runs SET lease_generation = lease_generation + 1');
        return replyWithUsage({ content: 'late' }, 'stop', { prompt_tokens: 1000, completion_tokens: 200 }) as unknown as Awaited<ReturnType<typeof env.AI.run>>;
      });
      return drive(ctx, run);
    });
    expect(out.outcome).toEqual({ status: 'stale' });
    expect(out.task).toMatchObject({ reserved_micro_usd: 0, step_count: 1 });
    expect(out.task.cost_micro_usd).toBeGreaterThan(0);
  });

  it('missing usage charges the projection with the flag estimated', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    queueReplies(() => textReply('done'));
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id)));
    expect(out.task.reserved_micro_usd).toBe(0);
    expect(out.task.cost_micro_usd).toBeGreaterThan(0);
    expect(logged(logs, 'llm_usage')).toEqual([expect.objectContaining({ task_id: TASK_ID, cost_micro_usd: out.task.cost_micro_usd, estimated: true })]);
  });

  it('a failed model step is still charged', async () => {
    queueReplies();
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id)));
    expect(out.outcome).toEqual({ status: 'infra_failed', code: 'upstream_error' });
    expect(out.task.cost_micro_usd).toBeGreaterThan(0);
    expect(out.task.reserved_micro_usd).toBe(0);
  });

  it('a task that goes final in its own run gets at most 2 closing steps', async () => {
    const ai = queueReplies(STATE_CALL, STATE_CALL, STATE_CALL);
    const out = await inChat(async (ctx, id) => {
      const run = seedTaskRun(ctx, id, { status: 'failed', failure_code: 'site_blocked', finished_at: Date.now() });
      const hooks = createBuyingHooks(ctx);
      const { outcome, task } = await drive(ctx, run, hooks);
      const end = new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now(), hooks));
      return { outcome, task, end };
    });
    expect(ai).toHaveBeenCalledTimes(2);
    expect(out.outcome).toEqual({ status: 'closing_spent' });
    expect(out.end).toEqual({ kind: 'end', reason: 'completed', error: null });
    expect(out.task).toMatchObject({ closing_steps: 2, step_count: 0 });
  });

  it('a closing step passes the cost check (the most expensive step escaped the cap)', async () => {
    const ai = queueReplies(() => textReply('never'));
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id, { status: 'failed', failure_code: 'site_blocked', finished_at: Date.now(), cost_micro_usd: CAP_MICRO_USD - 10 })));
    expect(ai).not.toHaveBeenCalled();
    expect(out.outcome).toEqual({ status: 'closing_spent' });
    expect(out.task).toMatchObject({ closing_steps: 0, cost_micro_usd: CAP_MICRO_USD - 10 });
  });

  it('a task that hit its limit gets no closing step', async () => {
    const ai = queueReplies(() => textReply('never'));
    const out = await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id, { status: 'failed', failure_code: 'limit', finished_at: Date.now() })));
    expect(ai).not.toHaveBeenCalled();
    expect(out.outcome).toEqual({ status: 'closing_spent' });
  });

  it('gateway metadata carries task_id', async () => {
    const ai = queueReplies(() => textReply('done'), () => textReply('chat'));
    await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id)));
    await inChat(async (ctx, id) => runTurn(ctx, env, seedClaimedRun(ctx, id), { hooks: createBuyingHooks(ctx) }));
    const metadata = ai.mock.calls.map((call) => (call[2] as { gateway: { metadata: Record<string, unknown> } }).gateway.metadata);
    expect(metadata[0]).toMatchObject({ task_id: TASK_ID });
    expect(metadata[1]).not.toHaveProperty('task_id');
  });

  it('the llm_usage log keeps the token and cost fields', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    queueReplies(() => replyWithUsage({ content: 'done' }, 'stop', { prompt_tokens: 1000, completion_tokens: 200 }));
    await inChat(async (ctx, id) => drive(ctx, seedTaskRun(ctx, id)));
    expect(logged(logs, 'llm_usage')).toEqual([expect.objectContaining({ task_id: TASK_ID, input_tokens: 1000, output_tokens: 200, cost_micro_usd: 1750, estimated: false })]);
  });

  it('the loop alarm calls include the hook deadlines', async () => {
    queueReplies(() => textReply('done'));
    const out = await inChat(async (ctx, id) => {
      const run = seedClaimedRun(ctx, id);
      await ctx.storage.deleteAlarm();
      const due = Date.now() + 60_000;
      await runTurn(ctx, env, run, { hooks: { ...createBuyingHooks(ctx), deadlines: () => [due] } });
      return { due, alarm: await ctx.storage.getAlarm() };
    });
    expect(out.alarm).toBe(out.due);
  });
});
