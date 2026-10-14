import type { TaskRow } from '../../src/database/schemas/chat';
import type { GrantRecord } from '../../src/buying/transitions';
import type { NewTask } from '../../src/buying/task-store';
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
    release_state: 'none', release_attempts: 0, release_next_at: null, announced_revision: 0, created_at: 1, updated_at: 1, finished_at: null,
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
