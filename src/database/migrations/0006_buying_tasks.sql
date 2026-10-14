CREATE TABLE `buying_tasks` (
	`task_id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL,
	`user_id` text NOT NULL,
	`contracts_hash` text NOT NULL,
	`status` text NOT NULL,
	`failure_code` text,
	`revision` integer NOT NULL,
	`spec_json` text NOT NULL,
	`settings_json` text,
	`source_tool_use_id` text NOT NULL,
	`start_tool_use_id` text NOT NULL,
	`active_run_id` text,
	`grant_request_id` text,
	`grant_digest` text,
	`grant_target_id` text,
	`executor_id` text,
	`connection_id` text,
	`running_since` integer,
	`step_count` integer DEFAULT 0 NOT NULL,
	`closing_steps` integer DEFAULT 0 NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cost_micro_usd` integer DEFAULT 0 NOT NULL,
	`reserved_micro_usd` integer DEFAULT 0 NOT NULL,
	`release_state` text DEFAULT 'none' NOT NULL,
	`release_attempts` integer DEFAULT 0 NOT NULL,
	`release_next_at` integer,
	`announced_revision` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finished_at` integer,
	`deadline_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `buying_tasks_live_chat_unique` ON `buying_tasks` (`chat_id`) WHERE status NOT IN ('ordered', 'abandoned', 'aborted', 'expired', 'failed');--> statement-breakpoint
CREATE TABLE `task_reservation` (
	`id` integer PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`request_id` text NOT NULL,
	`reserved_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `tool_calls` ADD `guard_verdict` text;