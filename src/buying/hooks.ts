// Node 07 spec 4.2 and 15: node 07 owns the transactions. Node 14 owns tasks, grants and buying
// tools. Node 10 owns Stop. They plug in here. Every method is synchronous: it runs inside a
// ChatDO transaction or a handler, with no await.
import type { ControlFacts, ServerCause, TaskStatus } from '../agent-contracts';
import type { LedgerCall } from '../database/call-ledger';
import type { ChatStore } from '../database/chat-store';
import type { ToolSpec } from '../llm/tool_specs';
import type { CheckedCall, ValidCall } from '../llm/validate-call';

export interface TaskFacts {
  task_id: string;
  status: TaskStatus;
  executor_id: string | null;
  connection_id: string | null;
  contracts_hash: string;
}

export interface CancellationFacts {
  requested_at: number;
  deadline_at: number;
}

export interface TokenUsage {
  input: number;
  output: number;
  /** False only for the final usage that the provider sent. */
  estimated: boolean;
}

/** What one model step offers the model. Read before each step, so a task change inside the attempt shows at once. */
export interface BuyingSurface {
  tools: ToolSpec[];
  systemSuffix: string;
  task_id: string | null;
}

export type StepAdmission =
  | { kind: 'chat' }
  | { kind: 'task' | 'closing'; task_id: string; reserve_micro_usd: number }
  | { kind: 'refused'; task_id: string; reason: 'steps' | 'minutes' | 'cost' | 'closing' };

export type GuardVerdict = { decision: 'allow' } | { decision: 'deny'; code: string };

/** The task fields that the wait call row keeps. */
export interface CallPin {
  task_id: string;
  executor_id: string | null;
  contracts_hash: string;
  guard_verdict: string | null;
}

export type WaitAdmission =
  | { ok: true; pin: CallPin | null; device: TaskFacts | null }
  | { ok: false; cause: 'no_targets' | 'no_running_task' | 'executor_unavailable' | 'invalid_input'; paths: string[]; pin?: CallPin };

/** How a Start or device call closed. The payload is the validated phone result. */
export type CallClosure =
  | { kind: 'accepted'; payload: unknown; continuation_run_id: string | null }
  | { kind: 'synthetic'; cause: ServerCause };

export type RunEndKind = 'completed' | 'limit' | 'failed' | 'stopped';

export interface BuyingHooks {
  /** Node 14: the buying tools and prompt of one model step. Empty while buying is off. */
  surface(store: ChatStore, run_id: string): BuyingSurface;
  /** Node 14: runs in the transaction that bumps the run step, before the model call. */
  admitModelStep(store: ChatStore, run_id: string, projected: TokenUsage, now: number): StepAdmission;
  /** Node 14: replaces the reserved cost of a step with its real cost. No fence: a stale step still spent the money. */
  settleModelStep(store: ChatStore, admission: StepAdmission, usage: TokenUsage, now: number): void;
  /** Node 14: the I08 scope check of a valid call, before the batch plan. */
  screenCall(store: ChatStore, run_id: string, call: ValidCall): CheckedCall;
  /** Node 14: admits the wait call in the commit transaction, before its ledger row exists. */
  admitWait(store: ChatStore, run_id: string, call: ValidCall, guard: GuardVerdict | null, now: number): WaitAdmission;
  /** Node 14: the grant, spec and contract that the I10 result check needs. */
  controlFacts(store: ChatStore, call: LedgerCall): ControlFacts;
  /** Node 14: the task transition when a Start or device call closes. Runs in the closing transaction. */
  onCallClosed(store: ChatStore, call: LedgerCall, closure: CallClosure, now: number): void;
  /** Node 14: the end of a run. Runs in the transaction that records the run outcome. */
  onRunEnded(store: ChatStore, run_id: string, end: RunEndKind, now: number): void;
  /** Node 14: the facts of a task, or null for an unknown task. */
  taskFacts(store: ChatStore, task_id: string): TaskFacts | null;
  /** Node 14: attach an owned task to a new connection of the same executor after resume. */
  rebindExecutor(store: ChatStore, task_id: string, executor_id: string, connection_id: string): boolean;
  /** Node 10: the persisted cancellation request of a run, or null. */
  cancellation(store: ChatStore, run_id: string): CancellationFacts | null;
  /** Nodes 10 and 14: more persisted deadlines for the shared alarm. */
  deadlines(store: ChatStore, now: number): number[];
}

export const NO_SURFACE: BuyingSurface = Object.freeze({ tools: [], systemSuffix: '', task_id: null });

/** Buying is off: no task, no cancellation, no buying tool. A device call finds no running task. */
export const NO_BUYING: BuyingHooks = {
  surface: () => NO_SURFACE,
  admitModelStep: () => ({ kind: 'chat' }),
  settleModelStep: () => {},
  screenCall: (_store, _run_id, call) => call,
  admitWait: (_store, _run_id, call) => (call.role === 'device'
    ? { ok: false, cause: 'no_running_task', paths: [] }
    : { ok: true, pin: null, device: null }),
  controlFacts: () => ({}),
  onCallClosed: () => {},
  onRunEnded: () => {},
  taskFacts: () => null,
  rebindExecutor: () => false,
  cancellation: () => null,
  deadlines: () => [],
};
