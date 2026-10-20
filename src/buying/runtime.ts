import { z } from 'zod/v4';
import {
  AbortTaskInput, BrowserStep, BuyTargets, CONTRACT_MAJOR, CONTRACT_NAME, GetBuyTargetsInput, RequestHandoffInput, StopAtPaymentInput, TaskSettings, TaskSpec, getBrowserActionContract, hostOfUrl, isHostInScope, normalizeUuid, toPaise, validateBrowserStepForTask,
  type AbortTaskResult, type ControlFacts, type TaskCaps,
} from '../agent-contracts';
import { CallLedger, type LedgerCall } from '../database/call-ledger';
import type { ChatStore, TxChatStore } from '../database/chat-store';
import type { StoredGuardVerdict, TaskRow } from '../database/schemas/chat';
import { agentContract } from '../direct/agent';
import { buyingReadySockets } from '../direct/broadcast';
import { ToolCallError } from '../realdose_api/client';
import type { CheckedCall, ValidCall } from '../llm/validate-call';
import { hasStrandedTask } from './effects';
import { logEvent } from '../llm/log';
import {
  NO_BUYING, NO_SURFACE,
  type BuyingHooks, type BuyingSurface, type CallClosure, type GuardVerdict, type RunEndKind, type StepAdmission, type TaskFacts, type TokenUsage, type WaitAdmission,
} from './hooks';
import { activeMs, decideStep, priceMicroUsd } from './meter';
import { BUYING_SECTION, taskBlock } from './prompt';
import { buildTaskSpec, mintTaskId } from './task-spec';
import { TaskStore } from './task-store';
import { START_TOOLS, TASK_TOOLS } from './tools';
import { eventForClosure, eventForIssue, holdsLock, type TaskEvent } from './transitions';

const RUN_END_EVENTS: Readonly<Record<RunEndKind, TaskEvent>> = {
  completed: { type: 'run_completed' },
  limit: { type: 'run_limit' },
  failed: { type: 'run_failed' },
  stopped: { type: 'stopped' },
};

const NO_TARGETS: WaitAdmission = { ok: false, cause: 'no_targets', paths: [] };
const NO_PHONE: WaitAdmission = { ok: false, cause: 'executor_unavailable', paths: [] };
export const LOOKUP_MAX_AGE_MS = 15 * 60_000;

function jsonText<T extends z.ZodType>(schema: T) {
  return z.string().transform((text, ctx): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'not JSON' });
      return z.NEVER;
    }
  }).pipe(schema);
}

const StoredBuyTargets = jsonText(z.tuple([
  z.object({
    is_error: z.unknown().refine((value) => value !== true),
    content: z.tuple([z.object({ text: jsonText(BuyTargets) })], z.unknown()),
  }),
], z.unknown()));

const StoredHandoffOutcome = jsonText(z.tuple([
  z.object({ content: z.tuple([z.object({ json: z.object({ outcome: z.string() }) })], z.unknown()) }),
], z.unknown()));

/** The user approved a cart line that the task did not ask for: a request_handoff of the task with approval unexpected_cart_line and outcome approved. */
function approvedExtraLine(store: ChatStore, ledger: CallLedger, task_id: string): boolean {
  return ledger.listAll().some((call) => {
    if (call.task_id !== task_id || call.tool_name !== 'request_handoff' || call.result_seq === null) return false;
    const input = RequestHandoffInput.safeParse(store.findToolUseInput(call.assistant_seq, call.tool_use_id));
    const result = StoredHandoffOutcome.safeParse(store.getContentJson(call.result_seq));
    return input.success && input.data.approval === 'unexpected_cart_line' && result.success && result.data[0].content[0].json.outcome === 'approved';
  });
}

function storedBuyTargets(store: ChatStore, call: LedgerCall): BuyTargets | null {
  const parsed = StoredBuyTargets.safeParse(call.result_seq === null ? undefined : store.getContentJson(call.result_seq));
  return parsed.success ? parsed.data[0].content[0].text : null;
}

function verdictOf(guard: GuardVerdict): StoredGuardVerdict {
  return guard.decision === 'allow' ? 'allow' : `deny:${guard.code}`;
}

/** A browser_step whose every action has no side effect. The note of an unknown outcome asks for one at_payment. */
function isReadOnlyStep(call: ValidCall): boolean {
  if (call.name !== 'browser_step') return false;
  const step = BrowserStep.safeParse(call.input);
  return step.success && step.data.actions.every((action) => !getBrowserActionContract(action.type).side_effect);
}

function admitDevice(tasks: TaskStore, run_id: string, call: ValidCall, guard: GuardVerdict | null, now: number): WaitAdmission {
  const task = tasks.forRun(run_id);
  const admits = task?.status === 'running' || (task?.status === 'at_payment' && (call.name === 'stop_at_payment' || isReadOnlyStep(call)));
  if (task === undefined || !admits) return { ok: false, cause: 'no_running_task', paths: [] };
  if (task.executor_id === null || task.connection_id === null) return NO_PHONE;
  if (guard === null) return { ok: false, cause: 'invalid_input', paths: [] };
  const pin = { task_id: task.task_id, executor_id: task.executor_id, contracts_hash: task.contracts_hash, guard_verdict: verdictOf(guard) };
  if (guard.decision === 'deny') return { ok: false, cause: 'invalid_input', paths: [], pin };
  const issue = task.status === 'running' ? eventForIssue(call.name, call.input) : null;
  if (issue !== null) tasks.apply(task.task_id, { type: issue }, now);
  return { ok: true, role: 'device', pin, task: factsOf(task) };
}

function fetchOutsideScope(step: BrowserStep, spec: TaskSpec): string[] {
  const scope = spec.targets.flatMap((target) => target.scopeHosts);
  return step.actions.flatMap((action, i) => {
    if (action.type !== 'fetch') return [];
    const host = hostOfUrl(action.url);
    return host !== null && isHostInScope(host, scope) ? [] : [`/actions/${i}/url`];
  });
}

function paymentOverCaps(payment: StopAtPaymentInput, caps: TaskCaps): string[] {
  const lines = payment.lines.flatMap((line, i) => (toPaise(line.unit_price_inr) > toPaise(caps.max_unit_price_inr) ? [`/lines/${i}/unit_price_inr`] : []));
  return toPaise(payment.total_inr) > toPaise(caps.max_total_inr) ? [...lines, '/total_inr'] : lines;
}

/** A payment with more than one line holds a line that the task did not ask for, until the user approves it. */
function screenPaths(task: TaskRow | undefined, call: ValidCall, extraLineApproved: () => boolean): string[] {
  if (task === undefined) return [];
  if (call.name === 'stop_at_payment') {
    const payment = StopAtPaymentInput.safeParse(call.input);
    if (!payment.success) return [];
    const overCaps = paymentOverCaps(payment.data, TaskSpec.parse(JSON.parse(task.spec_json)).caps);
    return payment.data.lines.length > 1 && !extraLineApproved() ? [...overCaps, '/lines'] : overCaps;
  }
  if (call.name !== 'browser_step' || task.status !== 'running') return [];
  const step = BrowserStep.safeParse(call.input);
  if (!step.success) return [];
  const spec = TaskSpec.parse(JSON.parse(task.spec_json));
  return [...validateBrowserStepForTask(step.data, spec).map((error) => error.path), ...fetchOutsideScope(step.data, spec)];
}

function factsOf(row: TaskRow): TaskFacts {
  return { task_id: row.task_id, status: row.status, executor_id: row.executor_id, connection_id: row.connection_id, contracts_hash: row.contracts_hash };
}

export function createBuyingHooks(ctx: DurableObjectState): BuyingHooks {
  const tasks = new TaskStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  return {
    ...NO_BUYING,

    surface(_store: ChatStore, run_id: string): BuyingSurface {
      const driven = tasks.forRun(run_id);
      if (driven !== undefined) {
        const systemSuffix = `\n\n${BUYING_SECTION}\n\n${taskBlock(TaskSpec.parse(JSON.parse(driven.spec_json)))}`;
        return { tools: driven.status === 'running' || driven.status === 'at_payment' ? [...TASK_TOOLS] : [], systemSuffix, task_id: driven.task_id };
      }
      if (tasks.hasLiveTask() || buyingReadySockets(ctx).length === 0) return NO_SURFACE;
      return { tools: [...START_TOOLS], systemSuffix: `\n\n${BUYING_SECTION}`, task_id: null };
    },

    admitModelStep(_store: TxChatStore, run_id: string, projected: TokenUsage, now: number): StepAdmission {
      const task = tasks.forRun(run_id);
      if (task === undefined) return { kind: 'chat' };
      const reserve = priceMicroUsd(projected);
      const active = task.running_since === null ? 0 : activeMs(task.running_since, ledger.deviceIntervals(task.task_id), now);
      const decision = decideStep(task, active, reserve);
      if ('refuse' in decision) {
        logEvent('task_step_refused', { task_id: task.task_id, run_id, status: task.status, reason: decision.refuse });
        return { kind: 'refused', task_id: task.task_id, reason: decision.refuse };
      }
      tasks.admitStep(task.task_id, decision.admit, reserve, now);
      return { kind: decision.admit === 'step' ? 'task' : 'closing', task_id: task.task_id, reserve_micro_usd: reserve };
    },

    settleModelStep(_store: TxChatStore, admission: StepAdmission, usage: TokenUsage, now: number): void {
      if (admission.kind !== 'task' && admission.kind !== 'closing') return;
      tasks.settleStep(admission.task_id, admission.reserve_micro_usd, usage, priceMicroUsd(usage), now);
    },

    screenCall(store: ChatStore, run_id: string, call: ValidCall): CheckedCall {
      const task = tasks.forRun(run_id);
      const paths = screenPaths(task, call, () => task !== undefined && approvedExtraLine(store, ledger, task.task_id));
      if (paths.length === 0) return call;
      const { valid: _valid, role: _role, ...base } = call;
      return { ...base, valid: false, reason: 'invalid_input', paths };
    },

    admitWait(store: TxChatStore, run_id: string, call: ValidCall, guard: GuardVerdict | null, now: number): WaitAdmission {
      if (call.role === 'device') return admitDevice(tasks, run_id, call, guard, now);
      if (call.name !== 'start_purchase_task') return NO_BUYING.admitWait(store, run_id, call, guard, now);
      if (buyingReadySockets(ctx).length === 0) return NO_PHONE;
      const run = store.getTurnRun(run_id);
      const source = ledger.latestAccepted('get_buy_targets');
      const age = now - (source?.closed_at ?? Number.NEGATIVE_INFINITY);
      if (run === undefined || source === undefined || age > LOOKUP_MAX_AGE_MS || tasks.hasLiveTask()) return NO_TARGETS;
      const input = GetBuyTargetsInput.safeParse(store.findToolUseInput(source.assistant_seq, source.tool_use_id));
      const targets = storedBuyTargets(store, source);
      const task_id = mintTaskId(now);
      const spec = input.success && targets !== null ? buildTaskSpec(targets, input.data.qty, task_id, now) : null;
      if (spec === null) return NO_TARGETS;
      const contracts_hash = agentContract().hash;
      tasks.create({ task_id, chat_id: run.chat_id, user_id: run.user_id, contracts_hash, spec, source_tool_use_id: source.tool_use_id, start_tool_use_id: call.tool_use_id }, now);
      return { ok: true, role: 'human', pin: { task_id, executor_id: null, contracts_hash, guard_verdict: null } };
    },

    controlFacts(_store: ChatStore, call: LedgerCall): ControlFacts {
      const task = call.task_id === null ? undefined : tasks.get(call.task_id);
      if (task === undefined) return {};
      const contracts = { name: CONTRACT_NAME, major: CONTRACT_MAJOR, hash: task.contracts_hash } as const;
      const spec = TaskSpec.parse(JSON.parse(task.spec_json));
      const { grant_request_id, executor_id, grant_target_id, settings_json } = task;
      const granted = call.tool_name === 'start_purchase_task' && grant_request_id !== null && executor_id !== null && grant_target_id !== null && settings_json !== null;
      if (!granted) return { spec, contracts };
      const settings = TaskSettings.parse(JSON.parse(settings_json));
      return { spec, contracts, grant: { request_id: grant_request_id, executor_id, target_id: grant_target_id, settings, contracts } };
    },

    onCallClosed(_store: TxChatStore, call: LedgerCall, closure: CallClosure, now: number): void {
      if (call.task_id === null) return;
      const event = eventForClosure(call.tool_name, closure);
      const readAtPayment = call.tool_name === 'browser_step' && event?.type === 'device_returned' && tasks.get(call.task_id)?.status === 'at_payment';
      if (event !== null && !readAtPayment) tasks.apply(call.task_id, event, now);
    },

    onRunContinued(_store: TxChatStore, run_id: string, next_run_id: string, now: number): void {
      const task = tasks.forRun(run_id);
      if (task !== undefined && (task.status === 'running' || task.status === 'at_payment')) tasks.apply(task.task_id, { type: 'run_continued', run_id: next_run_id }, now);
    },

    taskFacts(_store: ChatStore, task_id: string): TaskFacts | null {
      const task = tasks.get(task_id);
      return task === undefined ? null : factsOf(task);
    },

    rebindExecutor(_store: TxChatStore, task_id: string, executor_id: string, connection_id: string): boolean {
      return tasks.bindConnection(task_id, normalizeUuid(executor_id), connection_id);
    },

    deadlines(_store: ChatStore, now: number): number[] {
      const out = [...tasks.pendingReleases().map((task) => Math.max(now, task.release_next_at ?? now)), ...tasks.liveDeadlines()];
      if (tasks.unannounced().length > 0 || hasStrandedTask(ctx)) out.push(now);
      return out;
    },

    onRunEnded(_store: TxChatStore, run_id: string, end: RunEndKind, now: number): void {
      const task = tasks.forRun(run_id);
      if (task === undefined || !holdsLock(task.status)) return;
      tasks.apply(task.task_id, RUN_END_EVENTS[end], now);
    },
  };
}

const NO_TASK_TO_ABORT = 'No purchase task is running in this turn. Tell the user what happened.';

export function abortTaskForRun(storage: DurableObjectStorage, run_id: string, input: unknown, now: number, isCurrent: () => boolean): AbortTaskResult {
  const parsed = AbortTaskInput.safeParse(input);
  if (!parsed.success) throw new ToolCallError('bad_input', 'The abort_task input is not valid.', 'abort_task input failed AbortTaskInput');
  const { code } = parsed.data;
  const tasks = new TaskStore(storage);
  const aborted = storage.transactionSync((): TaskRow | null | 'stale' => {
    if (!isCurrent()) return 'stale';
    const task = tasks.forRun(run_id);
    return task === undefined ? null : tasks.apply(task.task_id, { type: 'model_aborted', code }, now);
  });
  if (aborted === 'stale') throw new Error('abort_task ran in a stale attempt');
  if (aborted === null) throw new ToolCallError('internal_error', NO_TASK_TO_ABORT, 'abort_task found no running task');
  return { task_status: 'failed', code };
}
