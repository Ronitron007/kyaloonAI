import type { Migration } from './migrate';

// SQL bodies are copied verbatim from src/database/migrations/*.sql. Keeping them
// inline (vs a `?raw` import) avoids esbuild/wrangler bundling fragility.
//
// To add a migration:
//   1. Edit a schema in src/database/schemas/.
//   2. Run `pnpm db:generate` → produces src/database/migrations/000N_<random>.sql.
//   3. Rename to 000N_<descriptive>.sql.
//   4. Append a new entry below with the file's contents inline.

const M0000_INITIAL = `CREATE TABLE \`chat_meta\` (
	\`id\` integer PRIMARY KEY NOT NULL,
	\`chat_id\` text NOT NULL,
	\`owner_user_id\` text NOT NULL,
	\`state_json\` text DEFAULT '{}' NOT NULL,
	\`created_at\` integer NOT NULL,
	\`last_msg_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE \`messages\` (
	\`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	\`seq\` integer NOT NULL,
	\`role\` text NOT NULL,
	\`content_json\` text NOT NULL,
	\`created_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`messages_seq_unique\` ON \`messages\` (\`seq\`);--> statement-breakpoint
CREATE TABLE \`profile\` (
	\`id\` integer PRIMARY KEY NOT NULL,
	\`user_id\` text NOT NULL,
	\`data_json\` text DEFAULT '{}' NOT NULL,
	\`pending_json\` text DEFAULT '{}' NOT NULL,
	\`last_updated_at\` integer NOT NULL,
	\`last_updated_by\` text
);
--> statement-breakpoint
CREATE TABLE \`throttle_events\` (
	\`ts\` integer PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE \`user_chats\` (
	\`chat_id\` text PRIMARY KEY NOT NULL,
	\`title\` text,
	\`last_msg_at\` integer NOT NULL,
	\`created_at\` integer NOT NULL
);`;

const M0001_MESSAGES_TURN_ID = `ALTER TABLE \`messages\` ADD \`turn_id\` text;--> statement-breakpoint
CREATE UNIQUE INDEX \`messages_turn_id_unique\` ON \`messages\` (\`turn_id\`);`;

// Switch throttle_events PK from `ts` to autoincrement `id`. The original `ts`-as-PK
// design (spec §5.2) collides under sub-millisecond bursts; with id PK + indexed ts,
// duplicates per ms are allowed without losing throttle counter accuracy.
const M0002_THROTTLE_EVENTS_ID_PK = `PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE \`__new_throttle_events\` (
	\`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	\`ts\` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO \`__new_throttle_events\`("ts") SELECT "ts" FROM \`throttle_events\`;--> statement-breakpoint
DROP TABLE \`throttle_events\`;--> statement-breakpoint
ALTER TABLE \`__new_throttle_events\` RENAME TO \`throttle_events\`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX \`throttle_events_ts_idx\` ON \`throttle_events\` (\`ts\`);`;

const M0003_TURN_RUNS = `CREATE TABLE \`turn_runs\` (
	\`turn_id\` text PRIMARY KEY NOT NULL,
	\`user_id\` text NOT NULL,
	\`chat_id\` text NOT NULL,
	\`status\` text NOT NULL,
	\`thinking_strategy\` text NOT NULL,
	\`pending_tool_use_id\` text,
	\`attempt_count\` integer DEFAULT 0 NOT NULL,
	\`last_error\` text,
	\`created_at\` integer NOT NULL,
	\`started_at\` integer,
	\`updated_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX \`turn_runs_status_idx\` ON \`turn_runs\` (\`status\`);--> statement-breakpoint
CREATE INDEX \`turn_runs_updated_at_idx\` ON \`turn_runs\` (\`updated_at\`);`;

const M0004_TURN_CHARGES = `CREATE TABLE \`turn_charges\` (
	\`key\` text PRIMARY KEY NOT NULL,
	\`charged_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX \`turn_charges_charged_at_idx\` ON \`turn_charges\` (\`charged_at\`);`;

// Node 07 spec 4 and 14: the tool-call ledger, the result receipts, the chat-index intent and the
// run lease fields. Additive only. failure_count starts at zero for every row.
const M0005_TOOL_CALL_LEDGER = `CREATE TABLE \`chat_index_sync\` (
	\`id\` integer PRIMARY KEY NOT NULL,
	\`last_msg_at\` integer NOT NULL,
	\`title\` text,
	\`version\` integer NOT NULL,
	\`attempts\` integer DEFAULT 0 NOT NULL,
	\`next_attempt_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE \`tool_calls\` (
	\`tool_use_id\` text PRIMARY KEY NOT NULL,
	\`run_id\` text NOT NULL,
	\`assistant_seq\` integer NOT NULL,
	\`tool_index\` integer NOT NULL,
	\`tool_name\` text NOT NULL,
	\`capability_kind\` text NOT NULL,
	\`continuation\` text NOT NULL,
	\`contracts_hash\` text,
	\`task_id\` text,
	\`executor_id\` text,
	\`grant_ref\` text,
	\`input_digest\` text NOT NULL,
	\`input_valid\` integer NOT NULL,
	\`status\` text NOT NULL,
	\`dispatch_state\` text NOT NULL,
	\`opened_at\` integer NOT NULL,
	\`issued_at\` integer,
	\`closed_at\` integer,
	\`outcome_kind\` text,
	\`outcome_cause\` text,
	\`result_seq\` integer,
	\`result_digest\` text,
	\`late_note_seq\` integer,
	\`late_digest\` text,
	\`late_run_id\` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`tool_calls_position_unique\` ON \`tool_calls\` (\`assistant_seq\`,\`tool_index\`);--> statement-breakpoint
CREATE INDEX \`tool_calls_run_status_idx\` ON \`tool_calls\` (\`run_id\`,\`status\`);--> statement-breakpoint
CREATE INDEX \`tool_calls_result_seq_idx\` ON \`tool_calls\` (\`result_seq\`);--> statement-breakpoint
CREATE INDEX \`tool_calls_task_status_idx\` ON \`tool_calls\` (\`task_id\`,\`status\`);--> statement-breakpoint
CREATE TABLE \`tool_result_receipts\` (
	\`submission_id\` text PRIMARY KEY NOT NULL,
	\`tool_use_id\` text NOT NULL,
	\`digest\` text NOT NULL,
	\`disposition\` text NOT NULL,
	\`result_seq\` integer,
	\`created_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX \`tool_result_receipts_call_idx\` ON \`tool_result_receipts\` (\`tool_use_id\`);--> statement-breakpoint
ALTER TABLE \`turn_runs\` ADD \`expires_at\` integer;--> statement-breakpoint
ALTER TABLE \`turn_runs\` ADD \`last_heartbeat_at\` integer;--> statement-breakpoint
ALTER TABLE \`turn_runs\` ADD \`failure_count\` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE \`turn_runs\` ADD \`lease_generation\` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE \`turn_runs\` ADD \`lease_expires_at\` integer;--> statement-breakpoint
ALTER TABLE \`turn_runs\` ADD \`failure_recorded_generation\` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE \`turn_runs\` ADD \`model_steps\` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX \`turn_runs_expires_at_idx\` ON \`turn_runs\` (\`expires_at\`);--> statement-breakpoint
CREATE INDEX \`turn_runs_lease_expires_at_idx\` ON \`turn_runs\` (\`lease_expires_at\`);`;

const M0006_BUYING_TASKS = `CREATE TABLE \`buying_tasks\` (
	\`task_id\` text PRIMARY KEY NOT NULL,
	\`chat_id\` text NOT NULL,
	\`user_id\` text NOT NULL,
	\`contracts_hash\` text NOT NULL,
	\`status\` text NOT NULL,
	\`failure_code\` text,
	\`revision\` integer NOT NULL,
	\`spec_json\` text NOT NULL,
	\`settings_json\` text,
	\`source_tool_use_id\` text NOT NULL,
	\`start_tool_use_id\` text NOT NULL,
	\`active_run_id\` text,
	\`grant_request_id\` text,
	\`grant_digest\` text,
	\`grant_target_id\` text,
	\`executor_id\` text,
	\`connection_id\` text,
	\`running_since\` integer,
	\`step_count\` integer DEFAULT 0 NOT NULL,
	\`closing_steps\` integer DEFAULT 0 NOT NULL,
	\`input_tokens\` integer DEFAULT 0 NOT NULL,
	\`output_tokens\` integer DEFAULT 0 NOT NULL,
	\`cost_micro_usd\` integer DEFAULT 0 NOT NULL,
	\`reserved_micro_usd\` integer DEFAULT 0 NOT NULL,
	\`release_state\` text DEFAULT 'none' NOT NULL,
	\`release_attempts\` integer DEFAULT 0 NOT NULL,
	\`release_next_at\` integer,
	\`announced_revision\` integer DEFAULT 0 NOT NULL,
	\`created_at\` integer NOT NULL,
	\`updated_at\` integer NOT NULL,
	\`finished_at\` integer,
	\`deadline_at\` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`buying_tasks_live_chat_unique\` ON \`buying_tasks\` (\`chat_id\`) WHERE status NOT IN ('ordered', 'abandoned', 'aborted', 'expired', 'failed');--> statement-breakpoint
CREATE TABLE \`task_reservation\` (
	\`id\` integer PRIMARY KEY NOT NULL,
	\`task_id\` text NOT NULL,
	\`chat_id\` text NOT NULL,
	\`request_id\` text NOT NULL,
	\`reserved_at\` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE \`tool_calls\` ADD \`guard_verdict\` text;`;

const M0007_TOOL_CALLS_SENT_AT = `ALTER TABLE \`tool_calls\` ADD \`sent_at\` integer;`;

const M0008_FIND_RESULTS = `CREATE TABLE \`find_results\` (
	\`find_id\` text PRIMARY KEY NOT NULL,
	\`created_at\` integer NOT NULL,
	\`result_json\` text NOT NULL,
	\`refusals\` integer DEFAULT 0 NOT NULL,
	\`fallback_sent\` integer DEFAULT false NOT NULL
);`;

const M0009_TURN_CANCEL = `ALTER TABLE \`turn_runs\` ADD \`cancel_requested_at\` integer;--> statement-breakpoint
ALTER TABLE \`turn_runs\` ADD \`cancel_deadline_at\` integer;`;

export const migrations: readonly Migration[] = [
  { id: 1, name: '0000_initial', sql: M0000_INITIAL },
  { id: 2, name: '0001_messages_turn_id', sql: M0001_MESSAGES_TURN_ID },
  { id: 3, name: '0002_throttle_events_id_pk', sql: M0002_THROTTLE_EVENTS_ID_PK },
  { id: 4, name: '0003_turn_runs', sql: M0003_TURN_RUNS },
  { id: 5, name: '0004_turn_charges', sql: M0004_TURN_CHARGES },
  { id: 6, name: '0005_tool_call_ledger', sql: M0005_TOOL_CALL_LEDGER },
  { id: 7, name: '0006_buying_tasks', sql: M0006_BUYING_TASKS },
  { id: 8, name: '0007_tool_calls_sent_at', sql: M0007_TOOL_CALLS_SENT_AT },
  { id: 9, name: '0008_find_results', sql: M0008_FIND_RESULTS },
  { id: 10, name: '0009_turn_cancel', sql: M0009_TURN_CANCEL },
] as const;
