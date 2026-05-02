ALTER TABLE `messages` ADD `turn_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `messages_turn_id_unique` ON `messages` (`turn_id`) WHERE "messages"."turn_id" IS NOT NULL;