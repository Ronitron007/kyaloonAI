import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core';
import { FINAL_TASK_STATUSES, type TaskStatus } from '../../contracts/agent-contracts';

// One row per finalized content block (user or assistant).
// `seq` is the resume cursor — server-assigned (MAX(seq)+1 on insert) per spec §5.1.
// Kept as a separate column from `id` so it stays tight if rows are ever deleted.
// `turn_id` is set on rows whose source frame carries one (`user_msg`, `tool_result`),
// NULL on assistant rows and on synthetic rows with no client-side turn (`render_ack`).
//
// The UNIQUE index dedupes user_msg retries. SQLite treats NULL as distinct in UNIQUE
// indexes by default, so multiple assistant/synthetic rows with NULL turn_id coexist
// freely. ON CONFLICT(turn_id) requires a non-partial UNIQUE — partial WHERE clauses
// don't qualify as a constraint target in SQLite.
export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    seq: integer('seq').notNull().unique(),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content_json: text('content_json').notNull(),  // Anthropic-style content blocks (spec §6.5)
    created_at: integer('created_at').notNull(),   // ms epoch
    turn_id: text('turn_id'),
  },
  (t) => [
    uniqueIndex('messages_turn_id_unique').on(t.turn_id),
  ],
);

// Singleton (id=1). Holds chat metadata + serialized chat_state slots.
export const chatMeta = sqliteTable('chat_meta', {
  id: integer('id').primaryKey(),
  chat_id: text('chat_id').notNull(),
  owner_user_id: text('owner_user_id').notNull(),
  state_json: text('state_json').notNull().default('{}'),
  created_at: integer('created_at').notNull(),
  last_msg_at: integer('last_msg_at').notNull(),
});

export const turnRuns = sqliteTable(
  'turn_runs',
  {
    turn_id: text('turn_id').primaryKey(),
    user_id: text('user_id').notNull(),
    chat_id: text('chat_id').notNull(),
    status: text('status', {
      enum: ['pending', 'running', 'waiting_frontend_tool', 'completed', 'failed'],
    }).notNull(),
    thinking_strategy: text('thinking_strategy', {
      enum: ['none', 'last', 'turn', 'all'],
    }).notNull(),
    pending_tool_use_id: text('pending_tool_use_id'),
    attempt_count: integer('attempt_count').notNull().default(0),
    last_error: text('last_error'),
    created_at: integer('created_at').notNull(),
    started_at: integer('started_at'),
    updated_at: integer('updated_at').notNull(),
    // Node 07 spec 4.2. A wait deadline is null outside a wait.
    expires_at: integer('expires_at'),
    last_heartbeat_at: integer('last_heartbeat_at'),
    // Consecutive failed attempts. attempt_count stays a diagnostic claim count.
    failure_count: integer('failure_count').notNull().default(0),
    // Each claim adds one. A stale completion carries an older generation.
    lease_generation: integer('lease_generation').notNull().default(0),
    lease_expires_at: integer('lease_expires_at'),
    failure_recorded_generation: integer('failure_recorded_generation').notNull().default(0),
    model_steps: integer('model_steps').notNull().default(0),
    // Stop-chat I5a. ms epoch. Null until a cancel is requested.
    cancel_requested_at: integer('cancel_requested_at'),
    cancel_deadline_at: integer('cancel_deadline_at'),
  },
  (t) => [
    index('turn_runs_status_idx').on(t.status),
    index('turn_runs_updated_at_idx').on(t.updated_at),
    index('turn_runs_expires_at_idx').on(t.expires_at),
    index('turn_runs_lease_expires_at_idx').on(t.lease_expires_at),
  ],
);

// Node 07 spec 4.1: one row for each tool call of each saved model response.
export type StoredGuardVerdict = 'allow' | `deny:${string}`;

export const toolCalls = sqliteTable(
  'tool_calls',
  {
    tool_use_id: text('tool_use_id').primaryKey(),
    run_id: text('run_id').notNull(),
    assistant_seq: integer('assistant_seq').notNull(),
    tool_index: integer('tool_index').notNull(),
    tool_name: text('tool_name').notNull(),
    capability_kind: text('capability_kind', { enum: ['server', 'display', 'human', 'device', 'unknown'] }).notNull(),
    continuation: text('continuation', { enum: ['continue_loop', 'ack_only', 'new_run', 'same_run', 'none'] }).notNull(),
    contracts_hash: text('contracts_hash'),
    task_id: text('task_id'),
    executor_id: text('executor_id'),
    grant_ref: text('grant_ref'),
    input_digest: text('input_digest').notNull(),
    input_valid: integer('input_valid', { mode: 'boolean' }).notNull(),
    status: text('status', { enum: ['open', 'closed'] }).notNull(),
    dispatch_state: text('dispatch_state', { enum: ['prepared', 'issued'] }).notNull(),
    opened_at: integer('opened_at').notNull(),
    issued_at: integer('issued_at'),
    sent_at: integer('sent_at'),
    closed_at: integer('closed_at'),
    outcome_kind: text('outcome_kind', { enum: ['accepted', 'synthetic', 'ack_only'] }),
    outcome_cause: text('outcome_cause'),
    result_seq: integer('result_seq'),
    result_digest: text('result_digest'),
    late_note_seq: integer('late_note_seq'),
    late_digest: text('late_digest'),
    late_run_id: text('late_run_id'),
    guard_verdict: text('guard_verdict').$type<StoredGuardVerdict>(),
  },
  (t) => [
    uniqueIndex('tool_calls_position_unique').on(t.assistant_seq, t.tool_index),
    index('tool_calls_run_status_idx').on(t.run_id, t.status),
    index('tool_calls_result_seq_idx').on(t.result_seq),
    index('tool_calls_task_status_idx').on(t.task_id, t.status),
  ],
);

// Node 07 spec 4.3: one row for each client submission ID that the Worker admitted.
export const toolResultReceipts = sqliteTable(
  'tool_result_receipts',
  {
    submission_id: text('submission_id').primaryKey(),
    tool_use_id: text('tool_use_id').notNull(),
    digest: text('digest').notNull(),
    disposition: text('disposition', { enum: ['accepted', 'duplicate', 'late_recorded', 'rejected'] }).notNull(),
    result_seq: integer('result_seq'),
    created_at: integer('created_at').notNull(),
  },
  (t) => [index('tool_result_receipts_call_idx').on(t.tool_use_id)],
);

// Node 07 spec 12: the latest UserDO chat-index update that still has to land. Singleton (id = 1).
export const chatIndexSync = sqliteTable('chat_index_sync', {
  id: integer('id').primaryKey(),
  last_msg_at: integer('last_msg_at').notNull(),
  title: text('title'),
  version: integer('version').notNull(),
  attempts: integer('attempts').notNull().default(0),
  next_attempt_at: integer('next_attempt_at').notNull(),
});

export const buyingTasks = sqliteTable(
  'buying_tasks',
  {
    task_id: text('task_id').primaryKey(),
    chat_id: text('chat_id').notNull(),
    user_id: text('user_id').notNull(),
    contracts_hash: text('contracts_hash').notNull(),
    status: text('status').$type<TaskStatus>().notNull(),
    failure_code: text('failure_code'),
    revision: integer('revision').notNull(),
    spec_json: text('spec_json').notNull(),
    settings_json: text('settings_json'),
    source_tool_use_id: text('source_tool_use_id').notNull(),
    start_tool_use_id: text('start_tool_use_id').notNull(),
    active_run_id: text('active_run_id'),
    grant_request_id: text('grant_request_id'),
    grant_digest: text('grant_digest'),
    grant_target_id: text('grant_target_id'),
    executor_id: text('executor_id'),
    connection_id: text('connection_id'),
    running_since: integer('running_since'),
    step_count: integer('step_count').notNull().default(0),
    closing_steps: integer('closing_steps').notNull().default(0),
    input_tokens: integer('input_tokens').notNull().default(0),
    output_tokens: integer('output_tokens').notNull().default(0),
    cost_micro_usd: integer('cost_micro_usd').notNull().default(0),
    reserved_micro_usd: integer('reserved_micro_usd').notNull().default(0),
    release_state: text('release_state', { enum: ['none', 'pending', 'done'] }).notNull().default('none'),
    release_attempts: integer('release_attempts').notNull().default(0),
    release_next_at: integer('release_next_at'),
    announced_revision: integer('announced_revision').notNull().default(0),
    created_at: integer('created_at').notNull(),
    updated_at: integer('updated_at').notNull(),
    finished_at: integer('finished_at'),
    deadline_at: integer('deadline_at'),
  },
  (t) => [
    uniqueIndex('buying_tasks_live_chat_unique')
      .on(t.chat_id)
      .where(sql.raw(`status NOT IN (${FINAL_TASK_STATUSES.map((status) => `'${status}'`).join(', ')})`)),
  ],
);

// RealDose design 2026-10-21-find-products-mvp, `mvp.wiring` (the store): one row for each
// find_products call of this chat. The find id is the tool_use_id of the call. publish_answer reads
// the result back, counts the refusals in a row, and records that the fallback card of the find went
// out, so that it goes out once. The newest 20 rows stay. A result never goes into
// chat_meta.state_json, because that goes into every prompt.
export const findResults = sqliteTable('find_results', {
  find_id: text('find_id').primaryKey(),
  created_at: integer('created_at').notNull(),
  result_json: text('result_json').notNull(),
  refusals: integer('refusals').notNull().default(0),
  fallback_sent: integer('fallback_sent', { mode: 'boolean' }).notNull().default(false),
});

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type ChatMeta = typeof chatMeta.$inferSelect;
export type NewChatMeta = typeof chatMeta.$inferInsert;
export type TurnRun = typeof turnRuns.$inferSelect;
export type NewTurnRun = typeof turnRuns.$inferInsert;
export type ToolCallRow = typeof toolCalls.$inferSelect;
export type ReceiptRow = typeof toolResultReceipts.$inferSelect;
export type ChatIndexSyncRow = typeof chatIndexSync.$inferSelect;
export type TaskRow = typeof buyingTasks.$inferSelect;
export type NewTaskRow = typeof buyingTasks.$inferInsert;
