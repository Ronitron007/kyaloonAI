CREATE TABLE `turn_runs` (
	`turn_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`status` text NOT NULL,
	`thinking_strategy` text NOT NULL,
	`pending_tool_use_id` text,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `turn_runs_status_idx` ON `turn_runs` (`status`);--> statement-breakpoint
CREATE INDEX `turn_runs_updated_at_idx` ON `turn_runs` (`updated_at`);
