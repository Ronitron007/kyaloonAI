import { CallLedger } from '../../src/database/call-ledger';
import type { TaskRow } from '../../src/database/schemas/chat';
import type { GrantRecord } from '../../src/buying/transitions';
import { TaskStore, type NewTask } from '../../src/buying/task-store';
import type { ClaimedRun } from '../../src/llm/tool_loop';
import { seedClaimedRun, sse } from '../llm/loop-kit';
import { HASH, SETTINGS, SPEC, TASK_ID, UUID_A, UUID_B, UUID_C } from '../contracts/samples';

export const EXECUTOR = UUID_A;
export const CONNECTION = UUID_B;
export const REQUEST = UUID_C;

export const GRANT: GrantRecord = {
  request_id: REQUEST,
  digest: `sha256:${'a'.repeat(64)}`,
  target_id: SPEC.targets[0]!.targetId,
  executor_id: EXECUTOR,
  connection_id: CONNECTION,
  settings: SETTINGS,
};

export function newTask(overrides: Partial<NewTask> = {}): NewTask {
  return {
    task_id: TASK_ID,
    chat_id: 'chat-1',
    user_id: 'u1',
    contracts_hash: HASH,
    spec: SPEC,
    source_tool_use_id: 'tu_2_0',
    start_tool_use_id: 'tu_3_0',
    ...overrides,
  };
}

/** A row as TaskStore.create writes it, before any event. */
export function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    task_id: TASK_ID, chat_id: 'chat-1', user_id: 'u1', contracts_hash: HASH, status: 'created', failure_code: null,
    revision: 1, spec_json: JSON.stringify(SPEC), settings_json: null, source_tool_use_id: 'tu_2_0', start_tool_use_id: 'tu_3_0',
    active_run_id: null, grant_request_id: null, grant_digest: null, grant_target_id: null, executor_id: null, connection_id: null,
    running_since: null, step_count: 0, closing_steps: 0, input_tokens: 0, output_tokens: 0, cost_micro_usd: 0, reserved_micro_usd: 0,
    release_state: 'none', release_attempts: 0, release_next_at: null, announced_revision: 0, created_at: 1, updated_at: 1, finished_at: null, deadline_at: null,
    ...overrides,
  };
}

/** A row that holds a committed grant. */
export function grantedRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return taskRow({
    grant_request_id: GRANT.request_id, grant_digest: GRANT.digest, grant_target_id: GRANT.target_id,
    executor_id: GRANT.executor_id, connection_id: GRANT.connection_id, settings_json: JSON.stringify(GRANT.settings), ...overrides,
  });
}

/** Meta, a trigger row, the claimed run `run_id`, and a running task that this run drives. */
export function seedTaskRun(ctx: DurableObjectState, chat_id: string, fields: Partial<Record<keyof TaskRow, number | string | null>> = {}, run_id = 'run-2'): ClaimedRun {
  const run = seedClaimedRun(ctx, chat_id, run_id);
  const tasks = new TaskStore(ctx.storage);
  const now = Date.now();
  tasks.create(newTask({ chat_id }), now);
  tasks.apply(TASK_ID, { type: 'grant', grant: GRANT }, now);
  tasks.apply(TASK_ID, { type: 'started', run_id, settings: GRANT.settings }, now);
  setTask(ctx, fields);
  return run;
}

/** Writes task fields directly, as an earlier part of the task would have left them. */
export function setTask(ctx: DurableObjectState, fields: Partial<Record<keyof TaskRow, number | string | null>>): void {
  for (const [key, value] of Object.entries(fields)) ctx.storage.sql.exec(`UPDATE buying_tasks SET ${key} = ? WHERE task_id = ?`, value, TASK_ID);
}

export function readTask(ctx: DurableObjectState): TaskRow {
  const row = new TaskStore(ctx.storage).get(TASK_ID);
  if (row === undefined) throw new Error('no task');
  return row;
}

/** One closed device call of the task, issued at `issued_at` and closed at `closed_at`. */
export function seedDeviceCall(ctx: DurableObjectState, opts: { tool_use_id: string; tool_name: string; issued_at: number; closed_at: number | null }): void {
  const ledger = new CallLedger(ctx.storage);
  const seq = Number(opts.tool_use_id.split('_')[1]);
  ledger.insertCalls([{
    tool_use_id: opts.tool_use_id, run_id: 'run-2', assistant_seq: seq, tool_index: 0, tool_name: opts.tool_name, capability_kind: 'device',
    continuation: 'same_run', input_digest: 'sha256:x', input_valid: true, contracts_hash: HASH, task_id: TASK_ID, executor_id: EXECUTOR,
    grant_ref: null, guard_verdict: 'allow',
  }], opts.issued_at);
  ledger.markIssued(opts.tool_use_id, opts.issued_at);
  if (opts.closed_at !== null) ledger.close(opts.tool_use_id, { outcome_kind: 'accepted', outcome_cause: null, result_digest: null }, opts.closed_at);
}

/** A model reply that ends with the final usage after finish_reason, as the real stream does. */
export function replyWithUsage(delta: Record<string, unknown>, finish: 'stop' | 'tool_calls', usage: { prompt_tokens: number; completion_tokens: number }): ReadableStream<Uint8Array> {
  return sse([{ choices: [{ index: 0, delta, finish_reason: finish }] }, { choices: [], usage }]);
}
