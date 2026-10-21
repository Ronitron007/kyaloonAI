CREATE TABLE `find_results` (
	`find_id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`result_json` text NOT NULL,
	`refusals` integer DEFAULT 0 NOT NULL,
	`fallback_sent` integer DEFAULT false NOT NULL
);
