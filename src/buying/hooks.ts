// Node 07 spec 4.2 and 15: node 07 owns the transactions. Node 14 owns tasks, grants and buying
// tools. Node 10 owns Stop. They plug in here. Every method is synchronous: it runs inside a
// ChatDO transaction or a handler, with no await.
import type { ServerCause, TaskStatus } from '../agent-contracts';
import type { LedgerCall } from '../database/call-ledger';
import type { ChatStore } from '../database/chat-store';
import type { ToolSpec } from '../llm/tool_specs';

export interface TaskFacts {
  task_id: string;
  status: TaskStatus;
  executor_id: string | null;
  connection_id: string | null;
  contracts_hash: string;
}

/** How a Start or device call closed. The payload is the validated phone result. */
export type CallClosure =
  | { kind: 'accepted'; payload: unknown; continuation_run_id: string | null }
  | { kind: 'synthetic'; cause: ServerCause };

export interface CancellationFacts {
  requested_at: number;
  deadline_at: number;
}

export interface BuyingHooks {
  /** Node 14: the buying tools that this run may offer. Empty while buying is off. */
  buyingTools(store: ChatStore, run_id: string): ToolSpec[];
  /** Node 14: the task that owns this run, or null. */
  taskForRun(store: ChatStore, run_id: string): TaskFacts | null;
  /** Node 14: the facts of a task, or null for an unknown task. */
  taskFacts(store: ChatStore, task_id: string): TaskFacts | null;
  /** Node 14: the task transition when a Start or device call closes. Runs in the closing transaction. */
  onCallClosed(store: ChatStore, call: LedgerCall, cause: 'accepted' | ServerCause, now: number): void;
  /** Node 14: the model-step cap of a run that owns a task. Null keeps the chat cap. */
  modelStepCap(store: ChatStore, run_id: string): number | null;
  /** Node 10: the persisted cancellation request of a run, or null. */
  cancellation(store: ChatStore, run_id: string): CancellationFacts | null;
  /** Nodes 10 and 14: more persisted deadlines for the shared alarm. */
  deadlines(store: ChatStore): number[];
  /** Node 14: attach an owned task to a new connection of the same executor after resume. */
  rebindExecutor(store: ChatStore, task_id: string, executor_id: string, connection_id: string): boolean;
}

/** Buying is off: no task, no cancellation, no buying tool. */
export const NO_BUYING: BuyingHooks = {
  buyingTools: () => [],
  taskForRun: () => null,
  taskFacts: () => null,
  onCallClosed: () => {},
  modelStepCap: () => null,
  cancellation: () => null,
  deadlines: () => [],
  rebindExecutor: () => false,
};
