import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';

// One row per finalized content block (user or assistant). `id` is the resume cursor.
export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content_json: text('content_json').notNull(),  // Anthropic-style content blocks (spec §6.5)
    created_at: integer('created_at').notNull(),   // ms epoch
  },
  (t) => [index('messages_created_at_idx').on(t.created_at)],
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
