import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInDurableObject } from 'cloudflare:test';
import { TaskStateFrame, getCapabilityContract, maxUnitPriceInrFor, validateTaskState } from '../../src/agent-contracts';
import { priceMicroUsd } from '../../src/buying/meter';
import { chatModel } from '../../src/llm/chat_models';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import type { TurnDeps } from '../../src/llm/tool_loop';
import { settleTurns, text } from '../direct/kit';
import { BLINKIT_TARGET, CALL_A, IDENTITY, RESULT_A, SETTINGS } from '../contracts/samples';
import { agentContract } from '../../src/direct/agent';
import {
  EXEC, PAGE, buyingChat, deliveries, deviceResult, exchange, framesOf, fresh, inChat, nextDelivery, phone, plainSocket, reservationOf, routeModel, stubOf, taskOf,
} from './kit';
import { replyWithUsage } from './fixtures';

afterEach(() => vi.restoreAllMocks());

const USER_TURN = '36fd2706-8baf-433b-82eb-8c7fada847da';
const DRIVING = '46fd2706-8baf-433b-82eb-8c7fada847da';
const USAGE = { prompt_tokens: 1000, completion_tokens: 50 };
const PAY_LINE = { title: 'Example Whey 2 lb', quantity: 1, unit_price_inr: 2499, line_total_inr: 2499 };
const PAYMENT = { summary_line: 'Ready for you to pay', lines: [PAY_LINE], total_inr: 2548, fees_inr: 49 };
const FINAL_TEXT = 'You told me you placed the order. I will check the confirmation next.';
const BLINKIT_URL = 'https://blinkit.com/prn/whey/prid/1';
const onBlinkit = (observation: string) => observation.replace('host="shop.example" path="/p/whey"', 'host="blinkit.com" path="/prn/whey/prid/1"');
const BLINKIT_PAGE = { ...PAGE, url: BLINKIT_URL, observation: onBlinkit(PAGE.observation) };
const BLINKIT_STEP = { ...RESULT_A, url: BLINKIT_URL, observation: onBlinkit(RESULT_A.observation) };
const BLINKIT_TARGETS = { identity: IDENTITY, targets: [BLINKIT_TARGET], maxUnitPriceInr: maxUnitPriceInrFor(BLINKIT_TARGET.expectedPriceInr) };

function callWithUsage(name: string, args: unknown) {
  return () => replyWithUsage({ tool_calls: [{ index: 0, id: 'p0', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls', USAGE);
}

function isDeviceOrStart(name: unknown): boolean {
  return name === 'start_purchase_task' || getCapabilityContract(String(name))?.role === 'device';
}

interface Flow {
  user_text: string;
  product_id: string;
  step: typeof CALL_A;
  step_result: typeof BLINKIT_STEP;
  start_page: typeof BLINKIT_PAGE;
  final_text: string;
}

const PLAIN: Flow = { user_text: 'Buy the Example Whey on Blinkit', product_id: 'prod_1', step: CALL_A, step_result: BLINKIT_STEP, start_page: BLINKIT_PAGE, final_text: FINAL_TEXT };

async function purchase(flow: Flow) {
    const { id, user } = fresh();
    await buyingChat(id, user);
    const lookups: unknown[] = [];
    const fetchStub = (async (_url: unknown, init?: RequestInit) => {
      lookups.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ result: BLINKIT_TARGETS }), { status: 200 });
    }) as unknown as typeof fetch;
    await runInDurableObject(stubOf(id), async (instance) => {
      (instance as unknown as { turnDeps: Partial<TurnDeps> }).turnDeps = { fetch: fetchStub };
    });
    const calls = routeModel(id, [
      callWithUsage('get_buy_targets', { product_id: flow.product_id, qty: 1 }),
      callWithUsage('start_purchase_task', {}),
      callWithUsage('browser_step', flow.step),
      callWithUsage('browser_step', flow.step),
      callWithUsage('browser_step', flow.step),
      callWithUsage('stop_at_payment', PAYMENT),
      () => replyWithUsage({ content: flow.final_text }, 'stop', USAGE),
    ]);
    const agentSocket = await phone(id, user);
    const observer = await plainSocket(id, user);

    agentSocket.send({ type: 'user_msg', turn_id: USER_TURN, content: [text(flow.user_text)] });
    await agentSocket.waitFor(() => agentSocket.frames.some((f) => f['type'] === 'tool_use' && (f['block'] as { name?: string })?.name === 'start_purchase_task'));
    await agentSocket.waitFor(() => framesOf(agentSocket, 'task_state').length > 0);
    expect(lookups).toHaveLength(1);
    const card = agentSocket.frames.find((f) => f['type'] === 'tool_use' && (f['block'] as { name?: string })?.name === 'start_purchase_task')!;
    const start_id = (card['block'] as { id: string }).id;
    const created = TaskStateFrame.parse(framesOf(agentSocket, 'task_state')[0]);
    expect(created.task.status).toBe('created');
    const task_id = created.task.task_id;

    const granted = await exchange(agentSocket, {
      type: 'task_start', request_id: '56fd2706-8baf-433b-82eb-8c7fada847da', task_id, tool_use_id: start_id, executor_id: EXEC,
      contracts: agentContract(), target_id: BLINKIT_TARGET.targetId, settings: SETTINGS,
    }, ['task_start_granted', 'error']);
    expect(granted).toMatchObject({ type: 'task_start_granted', task_id });
    const startPayload = { source: 'phone', tool_use_id: start_id, status: 'started', contracts: agentContract(), settings: SETTINGS, target_id: BLINKIT_TARGET.targetId, page: flow.start_page };
    const started = await exchange(agentSocket, {
      type: 'tool_result', turn_id: DRIVING, tool_use_id: start_id, agent: { task_id, executor_id: EXEC },
      content: [{ type: 'tool_result', tool_use_id: start_id, content: [{ type: 'json', json: startPayload }] }],
    }, ['tool_result_ack', 'error']);
    expect(started).toMatchObject({ disposition: 'accepted' });

    for (let k = 1; k <= 3; k++) {
      const block = await nextDelivery(agentSocket, k);
      expect(block).toMatchObject({ name: 'browser_step', input: flow.step });
      expect(await exchange(agentSocket, deviceResult(task_id, block.id, flow.step_result), ['tool_result_ack', 'error'])).toMatchObject({ disposition: 'accepted' });
    }

    const pay = await nextDelivery(agentSocket, 4);
    expect(pay).toMatchObject({ name: 'stop_at_payment', input: PAYMENT });
    expect(await taskOf(id, task_id)).toMatchObject({ status: 'at_payment' });
    expect(await inChat(id, (ctx) => new ChatStore(ctx.storage).getTurnRun(DRIVING))).toMatchObject({ status: 'waiting_frontend_tool', pending_tool_use_id: pay.id });

    expect(await exchange(agentSocket, deviceResult(task_id, pay.id, { outcome: 'user_says_ordered' }), ['tool_result_ack', 'error'])).toMatchObject({ disposition: 'accepted' });
    await agentSocket.waitFor(() => agentSocket.frames.some((f) => f['type'] === 'block_end' && (f['block'] as { text?: string })?.text === flow.final_text));
    await settleTurns(id);
  return { id, user, task_id, calls, agentSocket, observer, lookups };
}

describe('one purchase task end to end through the real loop (U10, frame predicate 3)', () => {
  it('get_buy_targets, Start, three browser steps and stop_at_payment reach at_payment, then awaiting_confirmation', async () => {
    const { id, user, task_id, calls, agentSocket, observer } = await purchase(PLAIN);

    const task = await taskOf(id, task_id);
    expect(task).toMatchObject({ status: 'awaiting_confirmation', active_run_id: DRIVING });

    const ledger = await inChat(id, (ctx) => {
      const rows = new CallLedger(ctx.storage).listAll();
      const resultIds = new ChatStore(ctx.storage).listMessages().flatMap((m) => (JSON.parse(m.content_json) as Array<{ type: string; tool_use_id?: string }>))
        .filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
      return { rows, resultIds };
    });
    expect(ledger.rows.map((r) => r.tool_name)).toEqual(['get_buy_targets', 'start_purchase_task', 'browser_step', 'browser_step', 'browser_step', 'stop_at_payment']);
    expect(ledger.rows.every((r) => r.status === 'closed' && r.closed_at !== null)).toBe(true);
    expect([...ledger.resultIds].sort()).toEqual(ledger.rows.map((r) => r.tool_use_id).sort());

    const driving = calls.filter((c) => c.metadata['turn_id'] === DRIVING);
    expect(driving).toHaveLength(5);
    expect(driving.every((c) => c.metadata['task_id'] === task_id)).toBe(true);
    expect(task).toMatchObject({ step_count: 4, closing_steps: 1 });

    expect(task?.cost_micro_usd).toBeGreaterThan(0);
    expect(task).toMatchObject({ cost_micro_usd: 5 * priceMicroUsd({ input: 1000, output: 50, estimated: false }, chatModel('@cf/moonshotai/kimi-k2.6').price), reserved_micro_usd: 0, input_tokens: 5000, output_tokens: 250 });

    await vi.waitFor(async () => expect(await reservationOf(user)).toBeNull(), { timeout: 3000 });

    await agentSocket.waitFor(() => framesOf(agentSocket, 'task_state').some((f) => (f['task'] as { status?: string })?.status === 'awaiting_confirmation'));
    const snapshots = framesOf(agentSocket, 'task_state').map((f) => TaskStateFrame.parse(f).task);
    const revisions = snapshots.map((s) => s.revision);
    expect(revisions.length).toBeGreaterThanOrEqual(3);
    expect(revisions.every((rev, i) => i === 0 || rev > revisions[i - 1]!)).toBe(true);
    expect(snapshots.map((s) => validateTaskState(s))).toEqual(snapshots.map(() => []));
    expect(snapshots.map((s) => s.task_id)).toEqual(snapshots.map(() => task_id));

    expect(deliveries(observer)).toEqual([]);
    const leaked = observer.frames.filter((f) => f['type'] === 'task_state' || (f['type'] === 'tool_use' && isDeviceOrStart((f['block'] as { name?: string })?.name)));
    expect(leaked).toEqual([]);
    expect(observer.frames.some((f) => f['type'] === 'agent_activity')).toBe(true);
    expect(JSON.stringify(observer.frames)).not.toContain('"ref":4102');
  });

  it('no log line holds page text, tool input or a result value (Notion review focus: a secret leak)', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
    const marked: Flow = {
      user_text: 'Buy the user-sentinel-7741 whey on Blinkit',
      product_id: 'prod_input_7741',
      step: { ...CALL_A, status_line: 'input-sentinel-7741 adding the pack' },
      step_result: { ...BLINKIT_STEP, observation: BLINKIT_STEP.observation.replace('heading 1 "Example Whey 2 lb"', 'heading 1 "page-sentinel-7741 whey"') },
      start_page: BLINKIT_PAGE,
      final_text: 'final-sentinel-7741 You told me you placed the order.',
    };
    const { calls, lookups } = await purchase(marked);

    const sentinels = ['user-sentinel-7741', 'prod_input_7741', 'input-sentinel-7741', 'page-sentinel-7741', 'final-sentinel-7741', 'Ready for you to pay', 'Example Whey 2 lb', 'prn/whey'];
    expect(lines.some((line) => line.includes('"event":"llm_usage"'))).toBe(true);
    expect(sentinels.flatMap((value) => lines.filter((line) => line.includes(value)).map((line) => `${value}: ${line}`))).toEqual([]);

    expect(JSON.stringify(calls.map((c) => c.input))).toContain('page-sentinel-7741');
    expect(JSON.stringify(lookups)).toContain('prod_input_7741');
  });
});
