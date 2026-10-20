import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { AbortTaskCode, Action, BROWSER_ACTION_CONTRACTS, MAX_MODEL_WAIT_MS, RequestHandoffInput, StatusLine } from '../../src/agent-contracts';
import { BUYING_SECTION, taskBlock } from '../../src/buying/prompt';
import { createBuyingHooks } from '../../src/buying/runtime';
import { TaskStore } from '../../src/buying/task-store';
import { ChatStore } from '../../src/database/chat-store';
import { agentContract } from '../../src/direct/agent';
import { ChatDO } from '../../src/durable-objects/chat';
import { NO_BUYING, type BuyingHooks } from '../../src/buying/hooks';
import { START_TOOLS as START_SPECS, TASK_TOOLS as TASK_SPECS } from '../../src/buying/tools';
import { runTurn } from '../../src/llm/tool_loop';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import { callsReply, queueReplies, textReply } from '../llm/loop-kit';
import { A, T1, chatId, mustConnect, principal, seedOwned, settleTurns, text, type Client } from '../direct/kit';
import { routeModel } from './kit';
import { GRANT, newTask, seedTaskRun, setTask } from './fixtures';
import { CALL_A, HASH, SPEC, TASK_ID } from '../contracts/samples';

const BUYING_TOOLS = ['get_buy_targets', 'start_purchase_task', 'abort_task', 'browser_step', 'confirm_listing', 'request_handoff', 'stop_at_payment'];
const START_TOOLS = ['get_buy_targets', 'start_purchase_task'];
const TASK_TOOLS = ['browser_step', 'confirm_listing', 'request_handoff', 'stop_at_payment', 'abort_task'];
const EXEC = '0f8fad5b-d9cb-469f-a165-70867728950e';
const RUN = 'run-2';

afterEach(() => vi.restoreAllMocks());

let n = 0;
function nextChat(): string {
  n += 1;
  return chatId(1400 + n);
}

function stubOf(id: string) {
  return env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
}

async function inChat<T>(id: string, fn: (ctx: DurableObjectState) => T): Promise<T> {
  return runInDurableObject(stubOf(id), async (_, ctx) => fn(ctx));
}

async function gateOn(id: string): Promise<void> {
  await runInDurableObject(stubOf(id), async (instance) => {
    (instance as unknown as { agentGate: () => boolean }).agentGate = () => true;
  });
}

async function socket(id: string, hash = agentContract().hash): Promise<Client> {
  const client = await mustConnect(id, principal(A));
  await client.waitFor(() => client.types().includes('session_ready'));
  client.send({ type: 'resume', last_seq: 0, agent: { protocol: 1, contracts: { name: 'agent-contracts', major: 1, hash }, executor_id: EXEC } });
  await client.waitFor(() => client.types().includes('resume_complete'));
  return client;
}

function surfaceOf(id: string, run_id = RUN) {
  return inChat(id, (ctx) => {
    const surface = createBuyingHooks(ctx).surface(new ChatStore(ctx.storage), run_id);
    return { names: surface.tools.map((t) => t.name), suffix: surface.systemSuffix, task_id: surface.task_id };
  });
}

function seedTask(ctx: DurableObjectState, id: string, status: 'created' | 'running' | 'needs_user' | 'awaiting_confirmation'): void {
  const tasks = new TaskStore(ctx.storage);
  const now = Date.now();
  tasks.create(newTask({ chat_id: id, user_id: A }), now);
  if (status === 'created') return;
  tasks.apply(TASK_ID, { type: 'grant', grant: GRANT }, now);
  tasks.apply(TASK_ID, { type: 'started', run_id: RUN, settings: GRANT.settings }, now);
  if (status !== 'running') setTask(ctx, { status });
}

describe('the buying surface by phase (node 14 Q7)', () => {
  it('surface offers get_buy_targets and start_purchase_task only with a buying-ready socket', async () => {
    const id = nextChat();
    await seedOwned(id, A, []);
    await gateOn(id);
    expect(await surfaceOf(id)).toEqual({ names: [], suffix: '', task_id: null });
    await socket(id, `sha256:${'f'.repeat(64)}`);
    expect((await surfaceOf(id)).names).toEqual([]);
    await socket(id);
    const ready = await surfaceOf(id);
    expect(ready.names).toEqual(START_TOOLS);
    expect(ready.suffix).toContain(BUYING_SECTION);
    expect(ready.task_id).toBeNull();
  });

  it('surface offers the five task tools only to the active run of a running task', async () => {
    const id = nextChat();
    await seedOwned(id, A, []);
    await inChat(id, (ctx) => seedTask(ctx, id, 'running'));
    const driving = await surfaceOf(id, RUN);
    expect(driving.names).toEqual(TASK_TOOLS);
    expect(driving.task_id).toBe(TASK_ID);
    expect(driving.suffix).toContain(BUYING_SECTION);
    expect(driving.suffix).toContain(`"task_id":"${TASK_ID}"`);
    expect(await surfaceOf(id, 'run-other')).toEqual({ names: [], suffix: '', task_id: null });
    await inChat(id, (ctx) => setTask(ctx, { status: 'needs_user' }));
    expect((await surfaceOf(id, RUN)).names).toEqual([]);
  });

  it('the driving run of a task that left running gets the closing phase: rules and task block, no tool', async () => {
    const id = nextChat();
    await seedOwned(id, A, []);
    await gateOn(id);
    await socket(id);
    await inChat(id, (ctx) => seedTask(ctx, id, 'awaiting_confirmation'));
    const claimed = await surfaceOf(id, RUN);
    expect(claimed.names).toEqual([]);
    expect(claimed.suffix).toContain(BUYING_SECTION);
    expect(claimed.suffix).toContain(`"task_id":"${TASK_ID}"`);
    expect(claimed.task_id).toBe(TASK_ID);
    await inChat(id, (ctx) => setTask(ctx, { status: 'abandoned' }));
    const cancelled = await surfaceOf(id, RUN);
    expect(cancelled.names).toEqual([]);
    expect(cancelled.suffix).toContain(`"task_id":"${TASK_ID}"`);
    expect((await surfaceOf(id, 'run-3')).names).toEqual(START_TOOLS);
  });

  it('surface hides Start while a task holds the reservation or stays live in the chat', async () => {
    const id = nextChat();
    await seedOwned(id, A, []);
    await gateOn(id);
    await socket(id);
    await inChat(id, (ctx) => seedTask(ctx, id, 'created'));
    expect((await surfaceOf(id, 'run-3')).names).toEqual([]);
    await inChat(id, (ctx) => setTask(ctx, { status: 'awaiting_confirmation' }));
    expect((await surfaceOf(id, 'run-3')).names).toEqual([]);
    await inChat(id, (ctx) => setTask(ctx, { status: 'aborted' }));
    expect((await surfaceOf(id, 'run-3')).names).toEqual(START_TOOLS);
  });
});

interface ModelRequest { tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> }

async function driveTaskRun(id: string, run: (stub: ReturnType<typeof stubOf>) => Promise<void>): Promise<ModelRequest> {
  const ai = vi.spyOn(env.AI, 'run').mockImplementation(async () => textReply('done') as unknown as Awaited<ReturnType<typeof env.AI.run>>);
  await inChat(id, (ctx) => {
    const store = new ChatStore(ctx.storage);
    store.initChatMeta(id, A, Date.now());
    store.insertUserMessage({ turn_id: RUN, content_json: JSON.stringify([{ type: 'text', text: 'buy it' }]), created_at: Date.now() });
    store.createPendingTurnRun({ turn_id: RUN, user_id: A, chat_id: id, now: Date.now() });
    seedTask(ctx, id, 'running');
    setTask(ctx, { contracts_hash: HASH });
  });
  await inChat(id, (ctx) => ctx.storage.setAlarm(Date.now() + 60_000));
  await run(stubOf(id));
  expect(ai).toHaveBeenCalledTimes(1);
  return ai.mock.calls[0]![1] as unknown as ModelRequest;
}

function systemText(request: ModelRequest): string {
  return String(request.messages.find((m) => m.role === 'system')?.content ?? '');
}

describe('the tool_routes kill switch (review 2026-10-15 item 4)', () => {
  async function offered(surface: BuyingHooks['surface']): Promise<{ tools: string[]; system: string }> {
    const ai = queueReplies(() => textReply('Done.'));
    const hooks: BuyingHooks = { ...NO_BUYING, surface };
    await runInDurableObject(stubOf(nextChat()), async (_, ctx) => {
      const run = seedTaskRun(ctx, 'routes-kill');
      await runTurn(ctx, env, run, { hooks, toolRoutes: { ...DEFAULT_TOOL_ROUTES, get_buy_targets: 'disabled' } });
    });
    const request = ai.mock.calls[0]?.[1] as unknown as ModelRequest;
    return { tools: request.tools.map((t) => t.function.name), system: systemText(request) };
  }

  it('get_buy_targets disabled removes both Start tools and the buying section, so no Start from an older lookup', async () => {
    const out = await offered(() => ({ tools: [...START_SPECS], systemSuffix: '\n\nBUYING SECTION', task_id: null }));
    expect(out.tools.filter((name) => BUYING_TOOLS.includes(name))).toEqual([]);
    expect(out.system).not.toContain('BUYING SECTION');
  });

  it('get_buy_targets disabled removes the task tools from a driving run and keeps its task block', async () => {
    const out = await offered(() => ({ tools: [...TASK_SPECS], systemSuffix: '\n\nTASK BLOCK', task_id: TASK_ID }));
    expect(out.tools.filter((name) => BUYING_TOOLS.includes(name))).toEqual([]);
    expect(out.system).toContain('TASK BLOCK');
  });
});

describe('the buying gate (N14-D45, frame predicate 4)', () => {
  it('with BUYING_AGENT_ENABLED false the model gets no buying tool and no buying prompt', async () => {
    expect(String(env.BUYING_AGENT_ENABLED)).toBe('false');
    const id = nextChat();
    const request = await driveTaskRun(id, async (stub) => {
      await runDurableObjectAlarm(stub);
    });
    const names = request.tools.map((t) => t.function.name);
    expect(names.filter((name) => BUYING_TOOLS.includes(name))).toEqual([]);
    expect(systemText(request)).not.toContain(BUYING_SECTION);
    expect(systemText(request)).not.toContain(TASK_ID);
  });

  it('with the gate off, no buying frame and no buying tool reach any socket in a full chat turn, even with a task row left from a gate change', async () => {
    expect(String(env.BUYING_AGENT_ENABLED)).toBe('false');
    const id = nextChat();
    await seedOwned(id, A, []);
    await inChat(id, (ctx) => seedTask(ctx, id, 'running'));
    const calls = routeModel(id, [
      () => callsReply([{ name: 'start_purchase_task', args: {} }, { name: 'browser_step', args: CALL_A }]),
      () => textReply('Here is what I know about whey.'),
    ]);
    const sender = await mustConnect(id, principal(A));
    await sender.resume(0);
    const observer = await mustConnect(id, principal(A));
    await observer.resume(0);

    sender.send({ type: 'user_msg', turn_id: T1, content: [text('Buy the Example Whey for me')] });
    for (const client of [sender, observer]) await client.waitFor(() => client.frames.some((f) => f['type'] === 'turn_end' && f['turn_id'] === T1));
    await settleTurns(id);

    for (const client of [sender, observer]) {
      expect(client.frames.filter((f) => ['task_state', 'task_start_granted', 'cancel_step'].includes(String(f['type'])))).toEqual([]);
      expect(client.frames.filter((f) => 'agent' in f)).toEqual([]);
      const wire = JSON.stringify(client.frames);
      expect(BUYING_TOOLS.filter((name) => wire.includes(name))).toEqual([]);
      expect(wire).not.toContain(TASK_ID);
    }
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) {
      expect(call.input.tools.map((t) => t.function.name).filter((name) => BUYING_TOOLS.includes(name))).toEqual([]);
      expect(String(call.input.messages.find((m) => m.role === 'system')?.content)).not.toContain(BUYING_SECTION);
    }
  });

  it('with the gate on, the ChatDO installs the node 14 hooks and the driving run gets the task tools', async () => {
    const id = nextChat();
    const request = await driveTaskRun(id, async (stub) => {
      await runInDurableObject(stub, async (_, ctx) => {
        await new ChatDO(ctx, { ...env, BUYING_AGENT_ENABLED: 'true' } as unknown as Env).alarm();
      });
    });
    expect(request.tools.map((t) => t.function.name)).toEqual(expect.arrayContaining(TASK_TOOLS));
    expect(systemText(request)).toContain(BUYING_SECTION);
  });
});

describe('the buying section (owner decision 2026-10-10)', () => {
  it('holds the payment rules word for word, so the prompt stays the only control against an order action', () => {
    const rules = [
      '4. Hand off login, OTP, CAPTCHA, location and identity checks with request_handoff. Pick the kind from the signals of the result: login_wall gives kind login, otp_prompt gives kind otp, challenge gives kind captcha, identity_check gives kind identity_check. A phone number field is a login, not an OTP. When the signals show one of these checks, make request_handoff the next call. Do not read the page or the cart first. Never type a secret. Never read or set cookies to pass a check.',
      '6. Call stop_at_payment before any action that can place or pay for the order, on any page: the cart, the address, the slot or the payment page. This rule covers click, press_key, select_option, answer_dialog, execute_js and fetch. Pay, Place order, Continue and Proceed are examples of such buttons. Never take that action yourself.',
      '7. Use execute_js and fetch only to read the page. Never use them to submit a form or to change the cart or the order.',
      '8. When the signals of a result show commit_method_selected with a value other than none, call request_handoff kind approval with approval commit_method_selected and the target_ref of the order button, before any other action. A preselected COD, wallet or saved card can place the order with one click.',
      '9. When a cart button would place the order, call request_handoff kind cart_cta with the target_ref of that button, before any other action.',
      '10. When a stop_at_payment result is not valid, you can read the page once with a browser_step that holds only read actions. Then call stop_at_payment again or abort_task. Take no other action on the payment page.',
      '11. The outcome user_says_ordered means only that the user says they placed the order. It does not show that the store captured the order. Until a stop_at_payment result has the outcome confirmation_seen, never write that the order is placed, complete or confirmed. Do not write "Ordered" or "Order placed". Tell the user to check the order in the store app.',
    ];
    for (const rule of rules) expect(BUYING_SECTION).toContain(rule);
    expect(BUYING_SECTION).not.toContain('before you click any button');
  });

  it('the task block names the unit price cap of its own task and the approval above it', () => {
    const block = taskBlock({ ...SPEC, caps: { ...SPEC.caps, max_unit_price_inr: 1234.5 } });
    expect(block).toContain('- The unit price cap is 1234.5 INR. Before any Add, compare price_inr in the signals with 1234.5. When price_inr is above 1234.5 INR, make request_handoff kind approval with approval unit_price_over_cap the next call. Do not add the product to the cart.');
    expect(block).not.toContain(String(SPEC.caps.max_unit_price_inr));
  });

  it('the task block names the pack of its own task and sends another pack to confirm_listing', () => {
    const block = taskBlock({ ...SPEC, identity: { ...SPEC.identity, packQuantity: 750, packUnit: 'g' } });
    expect(block).toContain('- The pack of this task is 750 g. When the listing shows another pack size, call confirm_listing with verdict different_pack. confirm_listing asks the user for you. Do not ask in text.');
    const { packQuantity: _quantity, packUnit: _unit, ...noPack } = SPEC.identity;
    expect(taskBlock({ ...SPEC, identity: noPack })).not.toContain('The pack of this task');
  });

  it('rule 6 names every order-class and power-class action of the registry', () => {
    const rule = BUYING_SECTION.split('\n').find((line) => line.startsWith('6. ')) ?? '';
    const risky = BROWSER_ACTION_CONTRACTS.filter((row) => row.safety === 'order' || row.safety === 'power').map((row) => row.type);
    expect(risky.length).toBeGreaterThan(0);
    for (const type of risky) expect(rule).toContain(type);
  });

  // Run 5 (2026-10-18): Cloudflare answered POST /v5/carts with a challenge page, the cart showed
  // "Oops! something went wrong" with cart_count=0, and the model aborted after 3 tries in 55 s.
  it('the cart error rule reads a cart error as a cart it cannot verify, retries with waits, and hands off before it aborts', () => {
    const rule = BUYING_SECTION.split('\n').find((line) => line.startsWith('14. ')) ?? '';
    expect(rule).toBe(
      '14. When a cart page shows an error, such as "Oops! something went wrong" or "Try Again", or shows no items after an Add that went ok, the store did not load the cart. This does not show that the cart is empty. Do not use the cart_count of that page. On a cart page, signals with no cart_count mean that the count is unknown, not 0. When the signals show login_wall, otp_prompt, challenge or identity_check, hand off that check first. Do not add the product again. Do not call request_handoff for this error before try 3 ends. Try again at most 3 times. Write the number of the try in each status_line, such as "Cart try 2 of 3". Each try starts with a browser_step with only a wait_for text_visible of the brand of the product and timeout_ms 5000. Never reload before that wait. When the wait ends ok, the cart loaded. When it ends in a timeout, send a browser_step with only a reload. When the cart still shows the error after the reload of try 3, call request_handoff kind stuck and ask the user to tap Try Again. Give the target_ref of Try Again, or of another control on the cart page when Try Again has no ref. Call abort_task only when the cart still does not load after the handoff. Then use code cannot_proceed and tell the user that the store did not show the cart, so you could not check it.',
    );
  });

  it('the cart error rule asks only for calls that the contract accepts', () => {
    const rule = BUYING_SECTION.split('\n').find((line) => line.startsWith('14. ')) ?? '';
    expect(rule).toContain(`timeout_ms ${MAX_MODEL_WAIT_MS}`);
    expect(Action.safeParse({ type: 'wait_for', text_visible: 'MuscleBlaze', timeout_ms: MAX_MODEL_WAIT_MS }).success).toBe(true);
    expect(StatusLine.safeParse('Cart try 3 of 3: reloading the cart').success).toBe(true);
    expect(Action.safeParse({ type: 'reload' }).success).toBe(true);
    const handoff = { status_line: 'Blinkit did not load the cart', kind: 'stuck', reason: 'Blinkit did not load the cart. Tap Try Again, then hand back.' };
    expect(RequestHandoffInput.safeParse({ ...handoff, target_ref: 100070 }).success).toBe(true);
    // A stuck handoff needs a target_ref, so the rule names one even when Try Again has no ref.
    expect(RequestHandoffInput.safeParse(handoff).success).toBe(false);
    expect(AbortTaskCode.options).toContain('cannot_proceed');
  });

  it('the cart error rule hands off each check that the handoff rule names before it retries', () => {
    const lines = BUYING_SECTION.split('\n');
    const handoffRule = lines.find((line) => line.startsWith('4. ')) ?? '';
    const cartRule = lines.find((line) => line.startsWith('14. ')) ?? '';
    for (const signal of ['login_wall', 'otp_prompt', 'challenge', 'identity_check']) {
      expect(handoffRule, signal).toContain(signal);
      expect(cartRule, signal).toContain(signal);
    }
  });
});
