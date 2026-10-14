// Node 14: the BuyingHooks that node 07 calls. The object keeps no state. Each member reads SQLite.
import {
  AbortTaskInput, BrowserStep, BuyTargets, CONTRACT_MAJOR, CONTRACT_NAME, GetBuyTargetsInput, TaskSettings, TaskSpec, hostOfUrl, isHostInScope, normalizeUuid, validateBrowserStepForTask,
  type AbortTaskResult, type ControlFacts,
} from '../agent-contracts';
import { CallLedger, type LedgerCall } from '../database/call-ledger';
import type { ChatStore } from '../database/chat-store';
import type { TaskRow } from '../database/schemas/chat';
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
/** W9: Start pins only a store lookup this recent, so the fixed price cap is never days old. */
export const LOOKUP_MAX_AGE_MS = 15 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The stored result of a server call, parsed again: the stored row is the authority. */
function storedBuyTargets(store: ChatStore, call: LedgerCall): BuyTargets | null {
  const content = call.result_seq === null ? undefined : store.getContentJson(call.result_seq);
  if (content === undefined) return null;
  try {
    const block: unknown = (JSON.parse(content) as unknown[])[0];
    if (!isRecord(block) || block['is_error'] === true || !Array.isArray(block['content'])) return null;
    const text: unknown = (block['content'][0] as Record<string, unknown> | undefined)?.['text'];
    const parsed = typeof text === 'string' ? BuyTargets.safeParse(JSON.parse(text)) : null;
    return parsed?.success === true ? parsed.data : null;
  } catch {
    return null;
  }
}

function verdictOf(guard: GuardVerdict): string {
  return guard.decision === 'allow' ? 'allow' : `deny:${guard.code}`;
}

/**
 * Spec 6, N14-D23, N14-D49 and N14-D50: a new device call needs a running task, its bound executor
 * and a guard verdict. A task at_payment admits only stop_at_payment.
 */
function admitDevice(tasks: TaskStore, run_id: string, call: ValidCall, guard: GuardVerdict | null, now: number): WaitAdmission {
  const task = tasks.forRun(run_id);
  const admits = task?.status === 'running' || (task?.status === 'at_payment' && call.name === 'stop_at_payment');
  if (task === undefined || !admits) return { ok: false, cause: 'no_running_task', paths: [] };
  if (task.executor_id === null || task.connection_id === null) return { ok: false, cause: 'executor_unavailable', paths: [] };
  if (guard === null) return { ok: false, cause: 'invalid_input', paths: [] };
  const pin = { task_id: task.task_id, executor_id: task.executor_id, contracts_hash: task.contracts_hash, guard_verdict: verdictOf(guard) };
  // N14-D19: a denied call keeps its verdict on the row and moves no task.
  if (guard.decision === 'deny') return { ok: false, cause: 'invalid_input', paths: [], pin };
  const issue = task.status === 'running' ? eventForIssue(call.name, call.input) : null;
  if (issue !== null) tasks.apply(task.task_id, { type: issue }, now);
  return { ok: true, pin, device: factsOf(task) };
}

/** W7: the contract leaves fetch to a native same-site rule. The Worker also keeps it inside the task scope. */
function fetchOutsideScope(step: BrowserStep, spec: TaskSpec): string[] {
  const scope = spec.targets.flatMap((target) => target.scopeHosts);
  return step.actions.flatMap((action, i) => {
    if (action.type !== 'fetch') return [];
    const host = hostOfUrl(action.url);
    return host !== null && isHostInScope(host, scope) ? [] : [`/actions/${i}/url`];
  });
}

function factsOf(row: TaskRow): TaskFacts {
  return { task_id: row.task_id, status: row.status, executor_id: row.executor_id, connection_id: row.connection_id, contracts_hash: row.contracts_hash };
}

export function createBuyingHooks(ctx: DurableObjectState, _env: Env): BuyingHooks {
  const tasks = new TaskStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  return {
    ...NO_BUYING,

    /**
     * Node 14 Q7 and N14-D48: the driving run of a task running or at_payment gets the five task tools. Any other
     * status of the driven task is the closing phase: the rules and the task block, and no buying tool.
     * Start shows only while the chat has no live task and a buying-ready phone is connected.
     */
    surface(_store: ChatStore, run_id: string): BuyingSurface {
      const driven = tasks.forRun(run_id);
      if (driven !== undefined) {
        const systemSuffix = `\n\n${BUYING_SECTION}\n\n${taskBlock(TaskSpec.parse(JSON.parse(driven.spec_json)))}`;
        return { tools: driven.status === 'running' || driven.status === 'at_payment' ? [...TASK_TOOLS] : [], systemSuffix, task_id: driven.task_id };
      }
      if (tasks.hasLiveTask() || buyingReadySockets(ctx).length === 0) return NO_SURFACE;
      return { tools: [...START_TOOLS], systemSuffix: `\n\n${BUYING_SECTION}`, task_id: null };
    },

    admitModelStep(_store: ChatStore, run_id: string, projected: TokenUsage, now: number): StepAdmission {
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

    settleModelStep(_store: ChatStore, admission: StepAdmission, usage: TokenUsage, now: number): void {
      if (admission.kind !== 'task' && admission.kind !== 'closing') return;
      tasks.settleStep(admission.task_id, admission.reserve_micro_usd, usage, priceMicroUsd(usage), now);
    },

    /** N14-D17: I08 before the batch plan, so a call outside the task scope never gets the wait slot. */
    screenCall(_store: ChatStore, run_id: string, call: ValidCall): CheckedCall {
      if (call.name !== 'browser_step') return call;
      const task = tasks.forRun(run_id);
      const step = BrowserStep.safeParse(call.input);
      if (task?.status !== 'running' || !step.success) return call;
      const spec = TaskSpec.parse(JSON.parse(task.spec_json));
      const paths = [...validateBrowserStepForTask(step.data, spec).map((error) => error.path), ...fetchOutsideScope(step.data, spec)];
      if (paths.length === 0) return call;
      const { valid: _valid, role: _role, ...base } = call;
      return { ...base, valid: false, reason: 'invalid_input', paths };
    },

    /** Node 14 Q2 `create`, and the issue events of a device call. Both run in the commit transaction. */
    admitWait(store: ChatStore, run_id: string, call: ValidCall, guard: GuardVerdict | null, now: number): WaitAdmission {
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
      return { ok: true, pin: { task_id, executor_id: null, contracts_hash, guard_verdict: null }, device: null };
    },

    /** Node 06 I10: the grant, the spec and the pinned contract that a result must match. */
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

    onCallClosed(_store: ChatStore, call: LedgerCall, closure: CallClosure, now: number): void {
      const event = call.task_id === null ? null : eventForClosure(call.tool_name, closure);
      if (call.task_id !== null && event !== null) tasks.apply(call.task_id, event, now);
    },

    taskFacts(_store: ChatStore, task_id: string): TaskFacts | null {
      const task = tasks.get(task_id);
      return task === undefined ? null : factsOf(task);
    },

    rebindExecutor(_store: ChatStore, task_id: string, executor_id: string, connection_id: string): boolean {
      return tasks.bindConnection(task_id, normalizeUuid(executor_id), connection_id);
    },

    /** A due release, a due task_state send or a stranded task wakes the alarm now. A release in backoff and a task deadline wake it later. */
    deadlines(_store: ChatStore): number[] {
      const now = Date.now();
      const out = [...tasks.pendingReleases().map((task) => Math.max(now, task.release_next_at ?? now)), ...tasks.liveDeadlines()];
      if (tasks.unannounced().length > 0 || hasStrandedTask(ctx)) out.push(now);
      return out;
    },

    onRunEnded(_store: ChatStore, run_id: string, end: RunEndKind, now: number): void {
      const task = tasks.forRun(run_id);
      // A task that already left its lock-holding status needs nothing from the end of its run.
      if (task === undefined || !holdsLock(task.status)) return;
      tasks.apply(task.task_id, RUN_END_EVENTS[end], now);
    },
  };
}

const NO_TASK_TO_ABORT = 'No purchase task is running in this turn. Tell the user what happened.';

/** N14-D37: the Worker side of abort_task. One fenced transaction moves the driving task to failed/<code>. */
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
