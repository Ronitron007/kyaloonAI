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
CREATE UNIQUE INDEX \`messages_turn_id_unique\` ON \`messages\` (\`turn_id\`) WHERE "messages"."turn_id" IS NOT NULL;`;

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

export const migrations: readonly Migration[] = [
  { id: 1, name: '0000_initial', sql: M0000_INITIAL },
  { id: 2, name: '0001_messages_turn_id', sql: M0001_MESSAGES_TURN_ID },
  { id: 3, name: '0002_throttle_events_id_pk', sql: M0002_THROTTLE_EVENTS_ID_PK },
] as const;
