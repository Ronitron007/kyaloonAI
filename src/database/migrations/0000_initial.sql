CREATE TABLE `chat_meta` (
	`id` integer PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`state_json` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`last_msg_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`seq` integer NOT NULL,
	`role` text NOT NULL,
	`content_json` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_seq_unique` ON `messages` (`seq`);--> statement-breakpoint
CREATE INDEX `messages_seq_idx` ON `messages` (`seq`);--> statement-breakpoint
CREATE TABLE `profile` (
	`id` integer PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`data_json` text DEFAULT '{}' NOT NULL,
	`pending_json` text DEFAULT '{}' NOT NULL,
	`last_updated_at` integer NOT NULL,
	`last_updated_by` text
);
--> statement-breakpoint
CREATE TABLE `throttle_events` (
	`ts` integer PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE `user_chats` (
	`chat_id` text PRIMARY KEY NOT NULL,
	`title` text,
	`last_msg_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
