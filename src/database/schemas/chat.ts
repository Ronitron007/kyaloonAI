import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

// One row per finalized content block (user or assistant).
// `seq` is the resume cursor — server-assigned (MAX(seq)+1 on insert) per spec §5.1.
// Kept as a separate column from `id` so it stays tight if rows are ever deleted.
// `turn_id` is set on rows whose source frame carries one (`user_msg`, `tool_result`),
// NULL on assistant rows and on synthetic rows with no client-side turn (`render_ack`).
//
// The UNIQUE index dedupes user_msg retries. SQLite treats NULL as distinct in UNIQUE
// indexes by default, so multiple assistant/synthetic rows with NULL turn_id coexist
// freely. ON CONFLICT(turn_id) requires a non-partial UNIQUE — partial WHERE clauses
// don't qualify as a constraint target in SQLite.
export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    seq: integer('seq').notNull().unique(),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content_json: text('content_json').notNull(),  // Anthropic-style content blocks (spec §6.5)
    created_at: integer('created_at').notNull(),   // ms epoch
    turn_id: text('turn_id'),
  },
  (t) => [
    uniqueIndex('messages_turn_id_unique').on(t.turn_id),
  ],
);

// Singleton (id=1). Holds chat metadata + serialized chat_state slots.
export const chatMeta = sqliteTable('chat_meta', {
  id: integer('id').primaryKey(),
  chat_id: text('chat_id').notNull(),
  owner_user_id: text('owner_user_id').notNull(),
  state_json: text('state_json').notNull().default('{}'),
  created_at: integer('created_at').notNull(),
  last_msg_at: integer('last_msg_at').notNull(),
});

export const turnRuns = sqliteTable(
  'turn_runs',
  {
    turn_id: text('turn_id').primaryKey(),
    user_id: text('user_id').notNull(),
    chat_id: text('chat_id').notNull(),
    status: text('status', {
      enum: ['pending', 'running', 'waiting_frontend_tool', 'completed', 'failed'],
    }).notNull(),
    thinking_strategy: text('thinking_strategy', {
      enum: ['none', 'last', 'turn', 'all'],
    }).notNull(),
    pending_tool_use_id: text('pending_tool_use_id'),
    attempt_count: integer('attempt_count').notNull().default(0),
    last_error: text('last_error'),
    created_at: integer('created_at').notNull(),
    started_at: integer('started_at'),
    updated_at: integer('updated_at').notNull(),
  },
  (t) => [
    index('turn_runs_status_idx').on(t.status),
    index('turn_runs_updated_at_idx').on(t.updated_at),
  ],
);

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type ChatMeta = typeof chatMeta.$inferSelect;
export type NewChatMeta = typeof chatMeta.$inferInsert;
export type TurnRun = typeof turnRuns.$inferSelect;
export type NewTurnRun = typeof turnRuns.$inferInsert;
