CREATE TABLE `turn_charges` (
	`key` text PRIMARY KEY NOT NULL,
	`charged_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `turn_charges_charged_at_idx` ON `turn_charges` (`charged_at`);