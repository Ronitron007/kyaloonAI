CREATE TABLE `chat_index_sync` (
	`id` integer PRIMARY KEY NOT NULL,
	`last_msg_at` integer NOT NULL,
	`title` text,
	`version` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tool_calls` (
	`tool_use_id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`assistant_seq` integer NOT NULL,
	`tool_index` integer NOT NULL,
	`tool_name` text NOT NULL,
	`capability_kind` text NOT NULL,
	`continuation` text NOT NULL,
	`contracts_hash` text,
	`task_id` text,
	`executor_id` text,
	`grant_ref` text,
	`input_digest` text NOT NULL,
	`input_valid` integer NOT NULL,
	`status` text NOT NULL,
	`dispatch_state` text NOT NULL,
	`opened_at` integer NOT NULL,
	`issued_at` integer,
	`closed_at` integer,
	`outcome_kind` text,
	`outcome_cause` text,
	`result_seq` integer,
	`result_digest` text,
	`late_note_seq` integer,
	`late_digest` text,
	`late_run_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tool_calls_position_unique` ON `tool_calls` (`assistant_seq`,`tool_index`);--> statement-breakpoint
CREATE INDEX `tool_calls_run_status_idx` ON `tool_calls` (`run_id`,`status`);--> statement-breakpoint
CREATE INDEX `tool_calls_result_seq_idx` ON `tool_calls` (`result_seq`);--> statement-breakpoint
CREATE INDEX `tool_calls_task_status_idx` ON `tool_calls` (`task_id`,`status`);--> statement-breakpoint
CREATE TABLE `tool_result_receipts` (
	`submission_id` text PRIMARY KEY NOT NULL,
	`tool_use_id` text NOT NULL,
	`digest` text NOT NULL,
	`disposition` text NOT NULL,
	`result_seq` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tool_result_receipts_call_idx` ON `tool_result_receipts` (`tool_use_id`);--> statement-breakpoint
ALTER TABLE `turn_runs` ADD `expires_at` integer;--> statement-breakpoint
ALTER TABLE `turn_runs` ADD `last_heartbeat_at` integer;--> statement-breakpoint
ALTER TABLE `turn_runs` ADD `failure_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `turn_runs` ADD `lease_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `turn_runs` ADD `lease_expires_at` integer;--> statement-breakpoint
ALTER TABLE `turn_runs` ADD `failure_recorded_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `turn_runs` ADD `model_steps` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `turn_runs_expires_at_idx` ON `turn_runs` (`expires_at`);--> statement-breakpoint
CREATE INDEX `turn_runs_lease_expires_at_idx` ON `turn_runs` (`lease_expires_at`);