import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';

// One row per finalized content block (user or assistant).
// `seq` is the resume cursor — server-assigned (MAX(seq)+1 on insert) per spec §5.1.
// Kept as a separate column from `id` so it stays tight if rows are ever deleted.
export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    seq: integer('seq').notNull().unique(),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content_json: text('content_json').notNull(),  // Anthropic-style content blocks (spec §6.5)
    created_at: integer('created_at').notNull(),   // ms epoch
  },
  (t) => [index('messages_seq_idx').on(t.seq)],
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

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type ChatMeta = typeof chatMeta.$inferSelect;
export type NewChatMeta = typeof chatMeta.$inferInsert;
