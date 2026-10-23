// Node 07 spec 4.2 and 15: node 07 owns the transactions. Node 14 owns tasks, grants and buying
// tools. Node 10 owns Stop. They plug in here. Every method is synchronous: it runs inside a
// ChatDO transaction or a handler, with no await.
import type { ControlFacts, ServerCause, TaskStatus } from '../agent-contracts';
import type { LedgerCall } from '../database/call-ledger';
import type { ChatStore, TxChatStore } from '../database/chat-store';
import type { StoredGuardVerdict } from '../database/schemas/chat';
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
  estimated: boolean;
}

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

export interface CallPin {
  task_id: string;
  executor_id: string | null;
  contracts_hash: string;
  guard_verdict: StoredGuardVerdict | null;
}

export type WaitAdmission =
  | { ok: true; role: 'human'; pin: CallPin | null }
  | { ok: true; role: 'device'; pin: CallPin; task: TaskFacts }
  | { ok: false; cause: 'no_targets' | 'no_running_task' | 'executor_unavailable' | 'invalid_input'; paths: string[]; pin?: CallPin };

export type CallClosure =
  | { kind: 'accepted'; payload: unknown; continuation_run_id: string | null }
  | { kind: 'synthetic'; cause: ServerCause };

export type RunEndKind = 'completed' | 'limit' | 'failed' | 'stopped';

export interface BuyingHooks {
  surface(store: ChatStore, run_id: string): BuyingSurface;
  /** The tool loop prices each step with the active chat model, so these two members take micro-USD. */
  admitModelStep(store: TxChatStore, run_id: string, reserve_micro_usd: number, now: number): StepAdmission;
  settleModelStep(store: TxChatStore, admission: StepAdmission, usage: TokenUsage, cost_micro_usd: number, now: number): void;
  screenCall(store: ChatStore, run_id: string, call: ValidCall): CheckedCall;
  admitWait(store: TxChatStore, run_id: string, call: ValidCall, guard: GuardVerdict | null, now: number): WaitAdmission;
  controlFacts(store: ChatStore, call: LedgerCall): ControlFacts;
  /** Node 14: the task transition when a Start or device call closes. */
  onCallClosed(store: TxChatStore, call: LedgerCall, closure: CallClosure, now: number): void;
  onRunEnded(store: TxChatStore, run_id: string, end: RunEndKind, now: number): void;
  /** Node 14: a human answer ends the run of its call and starts a new run, which drives the task from now on. */
  onRunContinued(store: TxChatStore, run_id: string, next_run_id: string, now: number): void;
  /** Node 14: the facts of a task, or null for an unknown task. */
  taskFacts(store: ChatStore, task_id: string): TaskFacts | null;
  /** Node 14: attach an owned task to a new connection of the same executor after resume. */
  rebindExecutor(store: TxChatStore, task_id: string, executor_id: string, connection_id: string): boolean;
  /** Node 10: the persisted cancellation request of a run, or null. */
  cancellation(store: ChatStore, run_id: string): CancellationFacts | null;
  /** Nodes 10 and 14: more persisted deadlines for the shared alarm. */
  deadlines(store: ChatStore, now: number): number[];
}

export const NO_SURFACE: BuyingSurface = Object.freeze({ tools: [], systemSuffix: '', task_id: null });

export const NO_BUYING: BuyingHooks = {
  surface: () => NO_SURFACE,
  admitModelStep: () => ({ kind: 'chat' }),
  settleModelStep: () => {},
  screenCall: (_store, _run_id, call) => call,
  admitWait: (_store, _run_id, call) => (call.role === 'device'
    ? { ok: false, cause: 'no_running_task', paths: [] }
    : { ok: true, role: 'human', pin: null }),
  controlFacts: () => ({}),
  onCallClosed: () => {},
  onRunEnded: () => {},
  onRunContinued: () => {},
  taskFacts: () => null,
  rebindExecutor: () => false,
  cancellation: () => null,
  deadlines: () => [],
};
