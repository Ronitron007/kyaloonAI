PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_throttle_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ts` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_throttle_events`("ts") SELECT "ts" FROM `throttle_events`;--> statement-breakpoint
DROP TABLE `throttle_events`;--> statement-breakpoint
ALTER TABLE `__new_throttle_events` RENAME TO `throttle_events`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `throttle_events_ts_idx` ON `throttle_events` (`ts`);