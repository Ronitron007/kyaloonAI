// Node 07: the fenced tool loop. Save the whole response and its ledger rows in one transaction,
// run server calls one at a time with a commit after each, save a wait before its request goes
// out, and return a typed outcome. Every write proves the run generation first.
import { DEVICE_WAIT_MS, HUMAN_WAIT_MS } from '../agent-contracts';
import { GUARD_TIMEOUT_MS, reviewDeviceCall, type DeviceCallGuard } from '../buying/guard';
import { NO_BUYING, NO_SURFACE, type BuyingHooks, type BuyingSurface, type GuardVerdict, type StepAdmission, type TaskFacts, type WaitAdmission } from '../buying/hooks';
import { chargedUsage, priceMicroUsd, projectedUsage } from '../buying/meter';
import { abortTaskForRun } from '../buying/runtime';
import { createCatalogDb, type CatalogDb } from '../catalog/db';
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import { sendDeviceCall } from '../direct/agent';
import { broadcastFrame, broadcastToBuyingReady } from '../direct/broadcast';
import { closeLapsedDirectSockets, scheduleNextAlarm } from '../direct/scheduler';
import { EMPTY_CHAT_STATE, getChatState, updateChatState, type ChatStateRecord } from '../internal_tools/chat_state';
import { lookupSafety, lookupSupplementFacts } from '../internal_tools/rag';
import { recommendCategoriesFromGoals } from '../internal_tools/recommend';
import { getUserProfile, updateUserProfile } from '../internal_tools/user_profile';
import { ToolCallError } from '../realdose_api/client';
import type { ContentBlock, ToolUseBlock } from '../wire/frames';
import { deriveDeviceActivity } from '../agent-contracts';
import { buildAgentActivityBlock } from './agent_activity';
import { applyAnswerCommit, isAnswerTool, runAnswerTool, type AnswerCommit } from './answer_tools';
import { SETUP_CALL_TIMEOUT_MS, boundedAwait } from './bounded';
import { planBatch, type BatchPlan } from './call-policy';
import { parseChatModel } from './chat_models';
import { LostRace, closeCall } from './closure';
import { maybePromotePending, type TriggerRow } from './confirmation';
import { logEvent, registryToolName } from './log';
import { runModelStep, type ModelFailureCode, type ModelStepResult, type StreamLimits } from './model-step';
import { dispatchServerTool, redactPersistedToolInputs, serverToolExecutor, type ServerToolDeps } from './server_tools';
import { synthesizeResult } from './server-outcomes';
import { createSink, type StreamSink } from './stream';
import { ANSWER_ENGINE_SYSTEM_PROMPT, COMPLETE_SYSTEM_PROMPT } from './system_prompt';
import { TOOL_SPECS, getCapabilityDefinition, isInternalTool, isServerDataTool, withAnswerEngineText, type ToolSpec } from './tool_specs';
import { DEFAULT_TOOL_ROUTES, OLD_PRODUCT_PATH, answerToolsOn, buyingSwitchedOff, disabledTools, loadToolRoutes, type ToolRoutes } from './tool_routes';
import { toOpenAI, toOpenAITools } from './translator';
import { checkCall, inputDigest, type CheckedCall, type ValidCall } from './validate-call';

export const ITERATION_CAP = 5;
/**
 * The model steps of a turn with the answer engine on (review_wiring.step_cap). The flow takes 4:
 * get_category_context, find_products, publish_answer and the closing text. One find_products retry
 * and one publish_answer refusal add 2. One step is spare, for example for a memory call.
 */
export const ANSWER_ENGINE_ITERATION_CAP = 7;
export const SERVER_CALL_TIMEOUT_MS = 120_000;
const EMPTY_PROFILE: Record<string, unknown> = {};
const READ_ONLY_SERVER_PREFIXES = ['lookup_', 'recommend_', 'get_', 'find_'] as const;
const READ_ONLY_CATALOG_READS = new Set(['search_products', 'compare_products']);

/** A read-only server tool. Stop stops waiting on it; a mutating tool runs to its own bound. */
export function isReadOnlyServerTool(name: string): boolean {
  return READ_ONLY_CATALOG_READS.has(name) || READ_ONLY_SERVER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export interface ClaimedRun {
  turn_id: string;
  user_id: string;
  chat_id: string;
  lease_generation: number;
}

export type InfraFailureCode = ModelFailureCode | 'internal_error' | 'config_invalid';

export type RunTurnOutcome =
  | { status: 'completed' }
  | { status: 'closing_spent' }
  | { status: 'waiting'; tool_use_id: string; role: 'human' | 'device' }
  /** answer: the chat cap of a turn with the answer engine on, ANSWER_ENGINE_ITERATION_CAP. */
  | { status: 'limit'; scope: 'chat' | 'answer' | 'task' }
  | { status: 'failed'; code: 'internal_error' }
  | { status: 'infra_failed'; code: InfraFailureCode }
  | { status: 'stale' }
  | { status: 'stopped'; seq: number | null; partial: { text: string; reasoning: string } | null };

export interface TurnDeps {
  openCatalogDb?: () => CatalogDb;
  fetch?: typeof fetch;
  now?: () => number;
  toolRoutes?: ToolRoutes;
  hooks?: BuyingHooks;
  guard?: DeviceCallGuard;
  guardTimeoutMs?: number;
  streamLimits?: Partial<StreamLimits>;
  serverCallTimeoutMs?: number;
  setupCallTimeoutMs?: number;
}

export interface DispatchCtx {
  env: Env;
  storage: DurableObjectStorage;
  user_id: string;
  chat_id: string;
  turn_id: string;
  iteration: number;
  serverTools?: ServerToolDeps;
  isCurrent: () => boolean;
}

export type ToolDispatchResult =
  | { ok: true; tool_use_id: string; result: object | string; commit?: AnswerCommit }
  | { ok: false; tool_use_id: string; error: string };

/** A write found that another path owns the run now. */
class StaleAttempt extends Error {}

/** A stop flag ends the attempt. A lost lease, with no flag, stays stale so recovery can retry it. */
function noPartialStop(store: ChatStore, turn_id: string): RunTurnOutcome {
  if (store.cancellation(turn_id) !== null) return { status: 'stopped', seq: null, partial: null };
  return { status: 'stale' };
}

interface Fence {
  run: ClaimedRun;
  current: () => boolean;
  /** Lease generation is current. The Stop flag does not make this false. */
  leaseOnly: () => boolean;
}

export async function runTurn(ctx: DurableObjectState, env: Env, run: ClaimedRun, deps: TurnDeps = {}): Promise<RunTurnOutcome> {
  const store = new ChatStore(ctx.storage);
  const hooks = deps.hooks ?? NO_BUYING;
  const fence: Fence = {
    run,
    current: () => store.isLeaseCurrent(run.turn_id, run.lease_generation) && store.cancellation(run.turn_id) === null,
    leaseOnly: () => store.isLeaseCurrent(run.turn_id, run.lease_generation),
  };
  const trigger = store.getTriggerRow(run.turn_id);
  if (trigger === undefined) return { status: 'failed', code: 'internal_error' };
  const sink = createSink(ctx);
  sink.emit({ type: 'turn_begin', turn_id: run.turn_id, seq: trigger.seq });
  try {
    await maybePromotePending(ctx, env, trigger satisfies TriggerRow, run.user_id, run.chat_id, deps.setupCallTimeoutMs ?? SETUP_CALL_TIMEOUT_MS);
    return await runSteps(ctx, env, fence, deps, hooks, sink);
  } catch (err) {
    if (err instanceof StaleAttempt || err instanceof LostRace) return noPartialStop(store, run.turn_id);
    logEvent('turn_attempt_failed', { chat_id: run.chat_id, run_id: run.turn_id, generation: run.lease_generation, code: 'internal_error' });
    return { status: 'infra_failed', code: 'internal_error' };
  }
}

/** Spec 9.2: a hung KV read cannot hold the run. The default routes apply. */
async function readToolRoutes(env: Env, timeoutMs: number): Promise<ToolRoutes> {
  const read = await boundedAwait(loadToolRoutes(env.KV_CONFIG), { timeoutMs });
  if (read.kind === 'value') return read.value;
  logEvent('tool_routes_read_failed', { code: 'kv_read_timeout' });
  return DEFAULT_TOOL_ROUTES;
}

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(text) as unknown;
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The kill switch: a driving run keeps its task block, so the model can tell the user, but gets no buying tool. */
function switchedOff(surface: BuyingSurface): BuyingSurface {
  return surface.task_id === null ? NO_SURFACE : { ...surface, tools: [] };
}

async function runSteps(ctx: DurableObjectState, env: Env, fence: Fence, deps: TurnDeps, hooks: BuyingHooks, sink: StreamSink): Promise<RunTurnOutcome> {
  const run = fence.run;
  const model = parseChatModel(env.CHAT_MODEL);
  if (model === null) {
    logEvent('config_invalid', { chat_id: run.chat_id, run_id: run.turn_id, setting: 'CHAT_MODEL', model: env.CHAT_MODEL });
    return { status: 'infra_failed', code: 'config_invalid' };
  }
  const thinking = String(env.THINKING_ENABLED) === 'true';
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  const setupMs = deps.setupCallTimeoutMs ?? SETUP_CALL_TIMEOUT_MS;
  const routes = deps.toolRoutes ?? await readToolRoutes(env, setupMs);
  // mvp.wiring: with the answer engine on, the old product path leaves, the tool texts and the prompt
  // change, and the turn gets more model steps. With the engine off, the turn sends what it sent before.
  const engineOn = answerToolsOn(routes);
  const disabled = new Set([...disabledTools(routes), ...(engineOn ? OLD_PRODUCT_PATH : [])]);
  const basePrompt = engineOn ? ANSWER_ENGINE_SYSTEM_PROMPT : COMPLETE_SYSTEM_PROMPT;
  const stepCap = engineOn ? ANSWER_ENGINE_ITERATION_CAP : ITERATION_CAP;
  const buyingOff = buyingSwitchedOff(routes);
  const chatSpecs = TOOL_SPECS.filter((spec) => !disabled.has(spec.name)).map((spec) => (engineOn ? withAnswerEngineText(spec) : spec));
  const serverTools = buildServerToolDeps(env, routes, deps, new Set(chatSpecs.map((spec) => spec.name)));
  let profile = EMPTY_PROFILE;
  try {
    const read = await boundedAwait(getUserProfile(env.USER_DO.get(env.USER_DO.idFromName(run.user_id)), run.user_id), { timeoutMs: setupMs });
    if (read.kind === 'value') profile = read.value;
    else logEvent('setup_call_timeout', { chat_id: run.chat_id, run_id: run.turn_id, code: 'profile_read' });
  } catch {
    profile = EMPTY_PROFILE;
  }

  for (;;) {
    const surface = buyingOff ? switchedOff(hooks.surface(store, run.turn_id)) : hooks.surface(store, run.turn_id);
    const offeredSpecs: ToolSpec[] = [...chatSpecs, ...surface.tools];
    const offered = new Map(offeredSpecs.map((spec) => [spec.name, spec]));
    const tools = toOpenAITools(offeredSpecs);
    const state: ChatStateRecord = { ...EMPTY_CHAT_STATE, ...parseJsonObject(store.getStateJson() ?? '{}') };
    const messages = toOpenAI({ history: store.listMessages(), calls: ledger.listAll(), systemPrompt: basePrompt + surface.systemSuffix, state, profile, startOffered: offered.has('start_purchase_task') });
    const projected = projectedUsage(messages, tools);
    const reserve = priceMicroUsd(projected, model.price);
    const gate = store.transaction((tx): { step: number; admission: StepAdmission } | null => {
      if (!fence.current()) return null;
      const step = tx.bumpModelSteps(run.turn_id, run.lease_generation);
      if (step === undefined) return null;
      return { step, admission: hooks.admitModelStep(tx, run.turn_id, reserve, Date.now()) };
    });
    if (gate === null) return noPartialStop(store, run.turn_id);
    const { step, admission } = gate;
    if (admission.kind === 'refused') return admission.reason === 'closing' ? { status: 'closing_spent' } : { status: 'limit', scope: 'task' };
    if (admission.kind === 'chat' && step > stepCap) return { status: 'limit', scope: engineOn ? 'answer' : 'chat' };
    const taskId = admission.kind === 'chat' ? null : admission.task_id;
    const { seq } = store.reserveAssistantRow(Date.now());
    if (!store.renewLease(run.turn_id, run.lease_generation, Date.now())) return noPartialStop(store, run.turn_id);
    await scheduleNextAlarm(ctx, hooks);
    sink.setIterSeq(seq);
    const result = await runModelStep({
      open: async () => (await env.AI.run(
        model.id,
        { messages, ...model.request(thinking), tools, parallel_tool_calls: false, stream: true },
        { gateway: { id: env.AI_GATEWAY_ID, metadata: { chat_id: run.chat_id, user_id: run.user_id, turn_id: run.turn_id, iteration: step, ...(taskId === null ? {} : { task_id: taskId }) } } },
      )) as unknown as ReadableStream<Uint8Array>,
      sink,
      assistantSeq: seq,
      limits: deps.streamLimits ?? {},
      isCurrent: fence.current,
      tick: () => closeLapsedDirectSockets(ctx, Date.now()),
    });
    const usage = chargedUsage(result, projected);
    const cost = priceMicroUsd(usage, model.price);
    store.transaction((tx) => hooks.settleModelStep(tx, admission, usage, cost, Date.now()));
    logEvent('llm_call', {
      chat_id: run.chat_id, user_id: run.user_id, run_id: run.turn_id, step, model: model.id, outcome: result.kind,
      code: result.kind === 'model_failed' ? result.code : null, ai_gateway_log_id: env.AI.aiGatewayLogId,
    });
    logEvent('llm_usage', {
      chat_id: run.chat_id, run_id: run.turn_id, step, task_id: taskId, input_tokens: usage.input, output_tokens: usage.output,
      cost_micro_usd: cost, estimated: usage.estimated,
    });
    if (result.kind === 'cancelled') {
      if (store.cancellation(run.turn_id) === null) return { status: 'stale' };
      return { status: 'stopped', seq, partial: { text: result.text, reasoning: result.reasoning } };
    }
    if (result.kind === 'model_failed') return { status: 'infra_failed', code: result.code };

    const checked = result.calls.map((call) => checkCall(call, offered)).map((call) => (call.valid ? hooks.screenCall(store, run.turn_id, call) : call));
    const digests = await Promise.all(checked.map(inputDigest));
    for (const call of checked) {
      if (!call.valid) logEvent('tool_call_invalid', { chat_id: run.chat_id, run_id: run.turn_id, tool_use_id: call.tool_use_id, tool: registryToolName(call.name), reason: call.reason });
    }
    const plan = planBatch(checked);
    const blocks = assistantBlocks(result, checked);
    const guard = await reviewWait(ctx, store, hooks, deps, surface.task_id, checked, plan);
    // Stop can land after the step returns and before this commit. Keep the text; drop the calls.
    let committed: Committed;
    try {
      committed = commitBatch(ctx, fence, hooks, { seq, checked, digests, plan, blocks, guard });
    } catch (err) {
      if (!(err instanceof StaleAttempt) || store.cancellation(run.turn_id) === null) throw err;
      return { status: 'stopped', seq, partial: { text: result.text, reasoning: result.reasoning } };
    }
    if (guard?.decision === 'deny') logEvent('guard_denied', { chat_id: run.chat_id, run_id: run.turn_id, task_id: surface.task_id, tool_use_id: plan.wait, code: guard.code });
    await scheduleNextAlarm(ctx, hooks);
    for (const block of blocks) {
      if (block.type === 'thinking' || block.type === 'text') sink.emit({ type: 'block_end', seq, block });
    }
    // A leak with no text after `</think>` streamed text that the step text drops. Clear the bubble, live only.
    if (result.streamedText && result.text === '') sink.emit({ type: 'block_end', seq, block: { type: 'text', text: '' } });
    deliverBatch(ctx, sink, seq, blocks, plan, committed);
    if (committed.wait !== null) return { status: 'waiting', tool_use_id: committed.wait.tool_use_id, role: committed.wait.role };

    for (const id of plan.server) {
      const call = checked.find((c): c is ValidCall => c.valid && c.tool_use_id === id);
      if (call === undefined) continue;
      const out = await runServerCall(ctx, env, fence, deps, sink, seq, step, call, serverTools);
      if (out === 'stale') return noPartialStop(store, run.turn_id);
      if (out.profile !== undefined) profile = out.profile;
    }
    if (plan.server.length === 0 && !plan.continueModel && !committed.continueModel) return { status: 'completed' };
  }
}

function assistantBlocks(result: Extract<ModelStepResult, { kind: 'completed' }>, checked: readonly CheckedCall[]): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (result.reasoning !== '') blocks.push({ type: 'thinking', thinking: result.reasoning });
  if (result.text !== '') blocks.push({ type: 'text', text: result.text });
  for (const call of checked) blocks.push({ type: 'tool_use', id: call.tool_use_id, name: call.name, input: call.input ?? {} });
  // Location values never reach storage. Dispatch keeps the in-memory input.
  return redactPersistedToolInputs(blocks);
}

async function reviewWait(
  ctx: DurableObjectState, store: ChatStore, hooks: BuyingHooks, deps: TurnDeps, task_id: string | null, checked: readonly CheckedCall[], plan: BatchPlan,
): Promise<GuardVerdict | null> {
  const wait = checked.find((call): call is ValidCall => call.valid && call.tool_use_id === plan.wait);
  const task = wait?.role === 'device' && task_id !== null ? hooks.taskFacts(store, task_id) : null;
  if (wait === undefined || task === null || deps.guard === undefined) return null;
  return reviewDeviceCall(deps.guard, { name: wait.name, input: wait.input }, task, deps.guardTimeoutMs ?? GUARD_TIMEOUT_MS, () => closeLapsedDirectSockets(ctx, Date.now()));
}

interface Committed {
  wait: { tool_use_id: string; role: 'human' | 'device' } | null;
  device: { task: TaskFacts; block: ToolUseBlock } | null;
  /** A call closed at commit time that the model must hear about. */
  continueModel: boolean;
}

interface Batch {
  seq: number;
  checked: readonly CheckedCall[];
  digests: readonly string[];
  plan: BatchPlan;
  blocks: readonly ContentBlock[];
  guard: GuardVerdict | null;
}

/** Spec 5.1: one transaction saves the response, a ledger row for every call, and every decision. */
function commitBatch(ctx: DurableObjectState, fence: Fence, hooks: BuyingHooks, batch: Batch): Committed {
  const ledger = new CallLedger(ctx.storage);
  const run = fence.run;
  return new ChatStore(ctx.storage).transaction((store): Committed => {
    if (!fence.current()) throw new StaleAttempt();
    const now = Date.now();
    const byId = new Map(batch.checked.map((call) => [call.tool_use_id, call]));
    store.fillAssistantContent(batch.seq, JSON.stringify(batch.blocks));
    const waitId = batch.plan.wait;
    const waitCall = waitId === null ? undefined : byId.get(waitId);
    const wait = waitCall?.valid === true ? waitCall : undefined;
    const admission: WaitAdmission | null = wait === undefined ? null : hooks.admitWait(store, run.turn_id, wait, batch.guard, now);
    const pin = admission?.pin ?? null;
    ledger.insertCalls(batch.checked.map((call, i) => {
      const pinned = pin !== null && call.tool_use_id === wait?.tool_use_id;
      return {
        tool_use_id: call.tool_use_id,
        run_id: run.turn_id,
        assistant_seq: batch.seq,
        tool_index: call.tool_index,
        tool_name: call.name,
        capability_kind: call.capability_kind,
        continuation: call.continuation,
        input_digest: batch.digests[i] ?? '',
        input_valid: call.valid,
        contracts_hash: pinned ? pin.contracts_hash : null,
        task_id: pinned ? pin.task_id : null,
        executor_id: pinned ? pin.executor_id : null,
        grant_ref: null,
        guard_verdict: pinned ? pin.guard_verdict : null,
      };
    }), now);
    const synthetic = (id: string, cause: 'invalid_input' | 'dropped_parallel' | 'no_running_task' | 'executor_unavailable' | 'no_targets', paths?: string[]): void => {
      const call = byId.get(id);
      if (call === undefined) return;
      const result = synthesizeResult({
        tool_use_id: id, tool_name: call.name, call_input: call.input, cause, issued: false,
        paths: paths ?? (call.valid ? [] : call.paths), now,
      });
      closeCall(store, ledger, { tool_use_id: id, outcome: { kind: 'synthetic', result }, result_turn_id: null, continuation: { kind: 'none' }, now });
    };
    for (const id of batch.plan.invalid) synthetic(id, 'invalid_input');
    for (const id of batch.plan.dropped) synthetic(id, 'dropped_parallel');
    for (const id of batch.plan.deliver) {
      closeCall(store, ledger, { tool_use_id: id, outcome: { kind: 'ack_only' }, result_turn_id: null, continuation: { kind: 'none' }, now });
    }
    if (wait === undefined || admission === null) return { wait: null, device: null, continueModel: false };
    if (!admission.ok) {
      synthetic(wait.tool_use_id, admission.cause, admission.paths);
      return { wait: null, device: null, continueModel: true };
    }
    if (admission.role === 'human') {
      ledger.markIssued(wait.tool_use_id, now);
      if (!store.enterWait(run.turn_id, run.lease_generation, wait.tool_use_id, now + HUMAN_WAIT_MS, now)) throw new StaleAttempt();
      return { wait: { tool_use_id: wait.tool_use_id, role: 'human' }, device: null, continueModel: false };
    }
    ledger.markIssued(wait.tool_use_id, now);
    if (!store.enterWait(run.turn_id, run.lease_generation, wait.tool_use_id, now + DEVICE_WAIT_MS, now)) throw new StaleAttempt();
    const block: ToolUseBlock = { type: 'tool_use', id: wait.tool_use_id, name: wait.name, input: wait.input };
    return { wait: { tool_use_id: wait.tool_use_id, role: 'device' }, device: { task: admission.task, block }, continueModel: false };
  });
}

function deliverBatch(ctx: DurableObjectState, sink: StreamSink, seq: number, blocks: readonly ContentBlock[], plan: BatchPlan, committed: Committed): void {
  const uses = new Map(blocks.flatMap((block) => (block.type === 'tool_use' ? [[block.id, block] as const] : [])));
  for (const id of plan.deliver) {
    const block = uses.get(id);
    if (block !== undefined) sink.emit({ type: 'tool_use', seq, block });
  }
  if (committed.wait?.role === 'human') {
    const block = uses.get(committed.wait.tool_use_id);
    if (block?.name === 'start_purchase_task') broadcastToBuyingReady(ctx, { type: 'tool_use', seq, block }, Date.now());
    else if (block !== undefined) sink.emit({ type: 'tool_use', seq, block });
  }
  if (committed.device !== null) {
    const { task, block } = committed.device;
    // Observers see an activity line. Only the bound connection gets the raw call.
    broadcastFrame(ctx, { type: 'agent_activity', seq, block: deriveDeviceActivity({ id: block.id, name: block.name, input: block.input }, 'running') });
    if (task.executor_id !== null && task.connection_id !== null) {
      sendDeviceCall(ctx, { task_id: task.task_id, executor_id: task.executor_id, connection_id: task.connection_id, contracts_hash: task.contracts_hash }, seq, block, false, Date.now());
    }
  }
}

function toolResultContent(result: ToolDispatchResult): ContentBlock[] {
  if (result.ok) {
    const text = typeof result.result === 'string' ? result.result : JSON.stringify(result.result);
    return [{ type: 'tool_result', tool_use_id: result.tool_use_id, content: [{ type: 'text', text }] }];
  }
  return [{ type: 'tool_result', tool_use_id: result.tool_use_id, is_error: true, content: [{ type: 'text', text: result.error }] }];
}

/** Spec 6: mark issued and arm recovery before the external await. Commit the outcome at once. */
async function runServerCall(
  ctx: DurableObjectState, env: Env, fence: Fence, deps: TurnDeps, sink: StreamSink,
  seq: number, step: number, call: ValidCall, serverTools: ServerToolDeps,
): Promise<{ profile?: Record<string, unknown> } | 'stale'> {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  const run = fence.run;
  const block: ToolUseBlock = { type: 'tool_use', id: call.tool_use_id, name: call.name, input: call.input };
  const running = buildAgentActivityBlock(block, 'running');
  const issued = ctx.storage.transactionSync(() => {
    if (!fence.current()) return false;
    const now = Date.now();
    if (!store.renewLease(run.turn_id, run.lease_generation, now) || !ledger.markIssued(call.tool_use_id, now)) return false;
    store.appendBlocks(seq, [running]);
    return true;
  });
  if (!issued) return 'stale';
  await scheduleNextAlarm(ctx, deps.hooks ?? NO_BUYING);
  sink.emit({ type: 'agent_activity', seq, block: running });
  const readOnly = isReadOnlyServerTool(call.name);
  const attemptCurrent = readOnly ? fence.current : fence.leaseOnly;
  const outcome = await boundedAwait(
    dispatchInternalTool(block, { env, storage: ctx.storage, user_id: run.user_id, chat_id: run.chat_id, turn_id: run.turn_id, iteration: step, serverTools, isCurrent: attemptCurrent }),
    {
      timeoutMs: deps.serverCallTimeoutMs ?? SERVER_CALL_TIMEOUT_MS,
      tick: () => closeLapsedDirectSockets(ctx, Date.now()),
      ...(readOnly ? { abandon: () => store.cancellation(run.turn_id) !== null } : {}),
    },
  );
  // A stopped read leaves no tool_result. The caller turns the stale return into the stopped outcome.
  if (outcome.kind === 'abandoned') return 'stale';
  const ok = outcome.kind === 'value' && outcome.value.ok;
  const finished = buildAgentActivityBlock(block, ok ? 'complete' : 'error');
  let cards: ToolUseBlock[];
  try {
    // A throw rolls back every write of the close, the writes of an answer tool included.
    cards = ctx.storage.transactionSync((): ToolUseBlock[] => {
      if (!attemptCurrent()) throw new StaleAttempt();
      const now = Date.now();
      const value = outcome.kind === 'value' ? outcome.value : null;
      const delivered = value?.ok === true && value.commit !== undefined
        ? applyAnswerCommit(value.commit, { storage: ctx.storage, run_id: run.turn_id, seq, now })
        : [];
      if (delivered === 'moved') throw new StaleAttempt();
      const close = value !== null
        ? { kind: 'accepted' as const, content_json: JSON.stringify(toolResultContent(value)), digest: null }
        : { kind: 'synthetic' as const, result: synthesizeResult({ tool_use_id: call.tool_use_id, tool_name: call.name, call_input: call.input, cause: 'no_response', issued: true, now }) };
      const out = closeCall(store, ledger, { tool_use_id: call.tool_use_id, outcome: close, result_turn_id: null, continuation: { kind: 'none' }, now });
      if (!out.closed) throw new StaleAttempt();
      // mvp.wiring (the delivery): a published answer card goes out as a display call after the activity line.
      store.appendBlocks(seq, [finished, ...delivered]);
      return delivered;
    });
  } catch (err) {
    if (err instanceof StaleAttempt) return 'stale';
    throw err;
  }
  sink.emit({ type: 'agent_activity', seq, block: finished });
  for (const card of cards) sink.emit({ type: 'tool_use', seq, block: card });
  // The result is already stored. Stop ends the turn before another call or model step.
  if (!readOnly && store.cancellation(run.turn_id) !== null) return 'stale';
  if (call.name === 'update_user_profile' && outcome.kind === 'value' && outcome.value.ok && isRecord(outcome.value.result)) {
    return { profile: outcome.value.result };
  }
  return {};
}

function buildServerToolDeps(env: Env, routes: ToolRoutes, deps: TurnDeps, offered: ReadonlySet<string>): ServerToolDeps {
    return {
        routes,
        openCatalogDb: deps.openCatalogDb ?? (() => createCatalogDb(env.CATALOG_DB.connectionString)),
        realdose: {
            baseUrl: env.REALDOSE_API_URL,
            secret: env.CHAT_TOOLS_HMAC_SECRET ?? '',
            // Wrapped: workerd rejects a bare `fetch` called as a method of another object.
            fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
            now: deps.now ?? Date.now,
        },
        shape: {
            affiliateTag: env.AMAZON_ASSOCIATE_TAG ?? '',
            // Release D: once get_prices is offered, product rows carry no price.
            stripPrices: offered.has('get_prices'),
        },
    };
}

function recordInput(input: object): Record<string, unknown> {
    return input as Record<string, unknown>;
}

function stringInput(input: Record<string, unknown>, key: string, fallback = ''): string {
    const value = input[key];
    return typeof value === 'string' ? value : fallback;
}

function sourceInput(input: Record<string, unknown>): 'user' | 'agent_inferred' {
    return input.source === 'agent_inferred' ? 'agent_inferred' : 'user';
}

function executorName(name: string, ctx: DispatchCtx): string {
    if (isServerDataTool(name) && !isAnswerTool(name) && ctx.serverTools !== undefined) {
        return serverToolExecutor(name, ctx.serverTools.routes);
    }
    return getCapabilityDefinition(name)?.executor ?? 'unknown';
}

export async function dispatchInternalTool(block: ToolUseBlock, ctx: DispatchCtx): Promise<ToolDispatchResult> {
  const start = Date.now();
  const logBase = {
    chat_id: ctx.chat_id, user_id: ctx.user_id, turn_id: ctx.turn_id, iteration: ctx.iteration,
    tool: registryToolName(block.name), tool_use_id: block.id, executor: executorName(block.name, ctx),
  };
  try {
    if (!isInternalTool(block.name)) throw new Error('unknown internal tool');
    let result: object | string;
    let commit: AnswerCommit | undefined;
    let httpStatus: number | undefined;
    if (isAnswerTool(block.name)) {
      if (ctx.serverTools === undefined) throw new Error('no server tool dependencies');
      const out = await runAnswerTool(block, { storage: ctx.storage, routes: ctx.serverTools.routes, openCatalogDb: ctx.serverTools.openCatalogDb });
      result = out.result;
      commit = out.commit;
    } else if (isServerDataTool(block.name)) {
      if (ctx.serverTools === undefined) throw new Error('no server tool dependencies');
      const out = await dispatchServerTool(block, { user_id: ctx.user_id, chat_id: ctx.chat_id, turn_id: ctx.turn_id }, ctx.serverTools);
      result = out.result;
      httpStatus = out.httpStatus;
    } else {
      result = await dispatchCore(block, ctx);
    }
    logEvent('tool_dispatch', { ...logBase, outcome: 'ok', http_status: httpStatus ?? null, latency_ms: Date.now() - start });
    return { ok: true, tool_use_id: block.id, result, ...(commit === undefined ? {} : { commit }) };
  } catch (err) {
    const toolError = err instanceof ToolCallError ? err : undefined;
    logEvent('tool_dispatch', { ...logBase, outcome: toolError?.outcome ?? 'internal_error', http_status: toolError?.httpStatus ?? null, latency_ms: Date.now() - start });
    // A data tool shows the model friendly text, never a driver or HTTP detail.
    return { ok: false, tool_use_id: block.id, error: toolError?.modelText ?? 'The tool failed. Try again or answer without it.' };
  }
}

async function dispatchCore(block: ToolUseBlock, ctx: DispatchCtx): Promise<object | string> {
    const input = recordInput(block.input);

    switch (block.name) {
        case 'get_chat_state':
            return getChatState({ storage: ctx.storage });

        case 'update_chat_state':
            return updateChatState({ storage: ctx.storage }, recordInput(input.updates ?? {}));

        case 'get_user_profile': {
            const stub = ctx.env.USER_DO.get(ctx.env.USER_DO.idFromName(ctx.user_id));
            return getUserProfile(stub, ctx.user_id);
        }

        case 'update_user_profile': {
            const stub = ctx.env.USER_DO.get(ctx.env.USER_DO.idFromName(ctx.user_id));
            const out = await updateUserProfile(
                { userStub: stub, storage: ctx.storage, chat_id: ctx.chat_id },
                {
                    updates: recordInput(input.updates ?? {}),
                    source: sourceInput(input),
                },
            );
            return out.profile;
        }

        case 'lookup_supplement_facts':
            return lookupSupplementFacts({
                query: stringInput(input, 'query'),
                ...(typeof input.supplement === 'string' ? { supplement: input.supplement } : {}),
                ...(typeof input.ailment === 'string' ? { ailment: input.ailment } : {}),
            }, { env: ctx.env });

        case 'lookup_safety':
            return lookupSafety({
                supplement: stringInput(input, 'supplement'),
                user_context: stringInput(input, 'user_context'),
            }, { env: ctx.env });

        case 'recommend_categories_from_goals':
            return recommendCategoriesFromGoals(
                { goals_paragraph: stringInput(input, 'goals_paragraph') },
                {
                    env: ctx.env,
                    ai_metadata: {
                        chat_id: ctx.chat_id,
                        user_id: ctx.user_id,
                        turn_id: ctx.turn_id,
                        iteration: ctx.iteration,
                    },
                },
            );

        case 'abort_task':
            return abortTaskForRun(ctx.storage, ctx.turn_id, block.input, Date.now(), ctx.isCurrent);

        default:
            throw new Error(`unknown internal tool: ${block.name}`);
    }
}
