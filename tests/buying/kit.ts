// Node 14 test kit: a gated ChatDO with the real hooks, negotiated phones, and a Start that the
// model asks for through the real tool loop.
import { vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { maxUnitPriceInrFor, type PageSnapshot } from '../../src/agent-contracts';
import type { BuyingHooks } from '../../src/buying/hooks';
import { createBuyingHooks } from '../../src/buying/runtime';
import { TaskStore } from '../../src/buying/task-store';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import type { TaskRow } from '../../src/database/schemas/chat';
import { agentContract } from '../../src/direct/agent';
import { applyRunOutcome } from '../../src/llm/run-outcome';
import { runTurn, type RunTurnOutcome } from '../../src/llm/tool_loop';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import { callsReply, textReply } from '../llm/loop-kit';
import { chatId, mustConnect, principal, seedOwned, type Client } from '../direct/kit';
import { EXAMPLE_A, IDENTITY, SETTINGS, TARGET } from '../contracts/samples';

export const EXEC = '0f8fad5b-d9cb-469f-a165-70867728950e';
export const OTHER_EXEC = '1f8fad5b-d9cb-469f-a165-70867728950e';

export const BUY_TARGETS = { identity: IDENTITY, targets: [TARGET], maxUnitPriceInr: maxUnitPriceInrFor(TARGET.expectedPriceInr) };

export const PAGE: PageSnapshot = {
  observation: EXAMPLE_A.split('\n').slice(0, 12).join('\n'),
  stage: 'product',
  url: 'https://shop.example/p/whey',
  tab: { index: 0, count: 1 },
  signals: { cart_count: 1, price_inr: 2499, out_of_stock: false },
  observation_meta: { format: 2, truncated: false, omitted_items: 0 },
};

let n = 0;
/** A fresh chat and a fresh user, so no test shares a UserDO reservation. */
export function fresh(): { id: string; user: string } {
  n += 1;
  return { id: chatId(14_000 + n), user: `77777777-7777-4777-8777-${String(14_000 + n).padStart(12, '0')}` };
}

export function stubOf(id: string) {
  return env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
}

export async function inChat<T>(id: string, fn: (ctx: DurableObjectState) => Promise<T> | T): Promise<T> {
  return runInDurableObject(stubOf(id), async (_, ctx) => fn(ctx));
}

/** An owned chat with the gate on and the real node 14 hooks, as the constructor installs them. */
export async function buyingChat(id: string, user: string): Promise<void> {
  await seedOwned(id, user, []);
  await runInDurableObject(stubOf(id), async (instance, ctx) => {
    const target = instance as unknown as { hooks: BuyingHooks; agentGate: () => boolean };
    target.hooks = createBuyingHooks(ctx, env);
    target.agentGate = () => true;
  });
}

/** A direct socket of `user`. A hash other than the build hash gives a socket that is not buying-ready. */
export async function phone(id: string, user: string, executor = EXEC, hash = agentContract().hash): Promise<Client> {
  const client = await mustConnect(id, principal(user));
  await client.waitFor(() => client.types().includes('session_ready'));
  client.send({ type: 'resume', last_seq: 0, agent: { protocol: 1, contracts: { name: 'agent-contracts', major: 1, hash }, executor_id: executor } });
  await client.waitFor(() => client.types().includes('resume_complete'));
  return client;
}

/** A v1 direct socket: no hello, so no buying frame may reach it. */
export async function plainSocket(id: string, user: string): Promise<Client> {
  const client = await mustConnect(id, principal(user));
  await client.resume(0);
  return client;
}

export interface StartedTask {
  run_id: string;
  outcome: RunTurnOutcome;
  task: TaskRow | undefined;
  start_id: string;
  requests: unknown[];
}

interface Lookup {
  qty: number;
  result: unknown;
}

/**
 * Run 1 of a buying chat: the model calls get_buy_targets once for each lookup, then
 * start_purchase_task, then the `after` replies. RealDose answers each lookup in order.
 */
export async function startTask(id: string, user: string, opts: { lookups?: Lookup[]; after?: Array<() => ReadableStream<Uint8Array>> } = {}): Promise<StartedTask> {
  const lookups = opts.lookups ?? [{ qty: 1, result: BUY_TARGETS }];
  const replies = [
    ...lookups.map((lookup) => () => callsReply([{ name: 'get_buy_targets', args: { product_id: 'prod_1', qty: lookup.qty } }])),
    () => callsReply([{ name: 'start_purchase_task', args: {} }]),
    ...(opts.after ?? []),
  ];
  const requests: unknown[] = [];
  // A background run of another chat gets plain text, so it never takes a reply of this chat.
  const ai = vi.spyOn(env.AI, 'run').mockImplementation(async (_model, input, options) => {
    const chat = (options as { gateway?: { metadata?: { chat_id?: string } } } | undefined)?.gateway?.metadata?.chat_id;
    if (chat !== id) return textReply('done') as unknown as Awaited<ReturnType<typeof env.AI.run>>;
    requests.push(input);
    const next = replies.shift();
    if (next === undefined) throw new Error('no queued model reply');
    return next() as unknown as Awaited<ReturnType<typeof env.AI.run>>;
  });
  const answers = lookups.map((lookup) => lookup.result);
  const fetchStub = (async () => new Response(JSON.stringify({ result: answers.shift() }), { status: 200 })) as unknown as typeof fetch;
  const run_id = crypto.randomUUID();
  const out = await inChat(id, async (ctx) => {
    const store = new ChatStore(ctx.storage);
    const now = Date.now();
    store.insertUserMessage({ turn_id: run_id, content_json: JSON.stringify([{ type: 'text', text: 'buy it' }]), created_at: now });
    store.createPendingTurnRun({ turn_id: run_id, user_id: user, chat_id: id, now });
    const claimed = store.claimNextRunnable(now);
    if (claimed === undefined) throw new Error('no claim');
    const run = { turn_id: claimed.turn_id, user_id: user, chat_id: id, lease_generation: claimed.lease_generation };
    const hooks = createBuyingHooks(ctx, env);
    const outcome = await runTurn(ctx, env, run, { hooks, toolRoutes: DEFAULT_TOOL_ROUTES, fetch: fetchStub });
    ctx.storage.transactionSync(() => applyRunOutcome(store, new CallLedger(ctx.storage), run, outcome, Date.now(), hooks));
    const start = new CallLedger(ctx.storage).listAll().find((call) => call.tool_name === 'start_purchase_task' && call.run_id === run_id);
    return { outcome, task: new TaskStore(ctx.storage).latest(), start_id: start?.tool_use_id ?? '' };
  });
  // Later runs, here or in a background alarm, get plain text until the test restores the mocks.
  ai.mockImplementation(async () => textReply('done') as unknown as Awaited<ReturnType<typeof env.AI.run>>);
  return { run_id, requests, ...out };
}

export function taskStart(task: StartedTask, overrides: Record<string, unknown> = {}) {
  return {
    type: 'task_start', request_id: '16fd2706-8baf-433b-82eb-8c7fada847da', task_id: task.task?.task_id, tool_use_id: task.start_id,
    executor_id: EXEC, contracts: agentContract(), target_id: TARGET.targetId, settings: SETTINGS, ...overrides,
  };
}

/** A Start result frame. `json` replaces fields of the started payload. */
export function startResult(task: StartedTask, turn_id: string, json: Record<string, unknown> = {}, executor = EXEC) {
  const payload = { source: 'phone', tool_use_id: task.start_id, status: 'started', contracts: agentContract(), settings: SETTINGS, target_id: TARGET.targetId, page: PAGE, ...json };
  return {
    type: 'tool_result', turn_id, tool_use_id: task.start_id, agent: { task_id: task.task?.task_id, executor_id: executor },
    content: [{ type: 'tool_result', tool_use_id: task.start_id, content: [{ type: 'json', json: payload }] }],
  };
}

export async function taskOf(id: string, task_id: string): Promise<TaskRow | undefined> {
  return inChat(id, (ctx) => new TaskStore(ctx.storage).get(task_id));
}

export async function reservationOf(user: string): Promise<{ task_id: string } | null> {
  return runInDurableObject(env.USER_DO.get(env.USER_DO.idFromName(user)), async (_, ctx) =>
    (ctx.storage.sql.exec('SELECT task_id FROM task_reservation').toArray()[0] as { task_id: string } | undefined) ?? null);
}

/** The model answers every later run with plain text. */
export function modelSaysDone() {
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => textReply('done') as unknown as Awaited<ReturnType<typeof env.AI.run>>);
}

export function framesOf(client: Client, type: string): Array<Record<string, unknown>> {
  return client.frames.filter((frame) => frame['type'] === type);
}

export interface ModelCall {
  input: { messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>; tools: Array<{ function: { name: string } }> };
  metadata: Record<string, unknown>;
}

/** The model answers the runs of chat `id` from `replies` in order, then with plain text. Other chats get plain text. */
export function routeModel(id: string, replies: Array<() => ReadableStream<Uint8Array>>): ModelCall[] {
  const calls: ModelCall[] = [];
  vi.spyOn(env.AI, 'run').mockImplementation(async (_model, input, options) => {
    const metadata = (options as { gateway?: { metadata?: Record<string, unknown> } } | undefined)?.gateway?.metadata ?? {};
    if (metadata['chat_id'] !== id) return textReply('done') as unknown as Awaited<ReturnType<typeof env.AI.run>>;
    calls.push({ input: input as unknown as ModelCall['input'], metadata });
    const next = replies.shift() ?? (() => textReply('done'));
    return next() as unknown as Awaited<ReturnType<typeof env.AI.run>>;
  });
  return calls;
}

/** Sends a frame and returns the first later frame of one of `types`. */
export async function exchange(client: Client, frame: unknown, types: readonly string[]): Promise<Record<string, unknown>> {
  const before = client.frames.length;
  client.send(frame);
  await client.waitFor(() => client.frames.slice(before).some((f) => types.includes(String(f['type']))));
  return client.frames.slice(before).find((f) => types.includes(String(f['type'])))!;
}

export const DRIVING_RUN = '26fd2706-8baf-433b-82eb-8c7fada847da';

export interface RunningTask {
  id: string;
  user: string;
  client: Client;
  task: StartedTask;
  task_id: string;
  calls: ModelCall[];
}

/**
 * A granted Start that the phone answered `started`. The alarm then claims the driving run, and the
 * model answers it from `replies`.
 */
export async function runningTask(replies: Array<() => ReadableStream<Uint8Array>>, beforeStart?: (id: string, user: string) => Promise<void>): Promise<RunningTask> {
  const { id, user } = fresh();
  await buyingChat(id, user);
  const client = await phone(id, user);
  await beforeStart?.(id, user);
  const task = await startTask(id, user);
  const task_id = task.task?.task_id;
  if (task_id === undefined) throw new Error('no task');
  const granted = await exchange(client, taskStart(task), ['task_start_granted', 'error']);
  if (granted['type'] !== 'task_start_granted') throw new Error(`no grant: ${JSON.stringify(granted)}`);
  const calls = routeModel(id, replies);
  const ack = await exchange(client, startResult(task, DRIVING_RUN), ['tool_result_ack', 'error']);
  if (ack['disposition'] !== 'accepted') throw new Error(`Start not accepted: ${JSON.stringify(ack)}`);
  return { id, user, client, task, task_id, calls };
}

/** The raw device calls that reached this socket. */
export function deliveries(client: Client): Array<{ block: { id: string; name: string; input: unknown }; pending?: boolean }> {
  return client.frames.filter((f) => f['type'] === 'tool_use' && 'agent' in f) as unknown as Array<{ block: { id: string; name: string; input: unknown }; pending?: boolean }>;
}

export async function nextDelivery(client: Client, count = 1): Promise<{ id: string; name: string; input: unknown }> {
  await client.waitFor(() => deliveries(client).length >= count);
  return deliveries(client)[count - 1]!.block;
}

/** A device result frame for `tool_use_id`, under a fresh submission id. */
export function deviceResult(task_id: string, tool_use_id: string, json: Record<string, unknown>, executor = EXEC) {
  return {
    type: 'tool_result', turn_id: crypto.randomUUID(), tool_use_id, agent: { task_id, executor_id: executor },
    content: [{ type: 'tool_result', tool_use_id, content: [{ type: 'json', json: { ...json, source: 'phone', tool_use_id } }] }],
  };
}
