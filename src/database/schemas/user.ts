import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';

// Singleton (id=1).
export const profile = sqliteTable('profile', {
  id: integer('id').primaryKey(),
  user_id: text('user_id').notNull(),
  data_json: text('data_json').notNull().default('{}'),
  pending_json: text('pending_json').notNull().default('{}'),
  last_updated_at: integer('last_updated_at').notNull(),
  last_updated_by: text('last_updated_by'),
});

// User's chat list — one row per chat the user owns.
export const userChats = sqliteTable('user_chats', {
  chat_id: text('chat_id').primaryKey(),
  title: text('title'),
  last_msg_at: integer('last_msg_at').notNull(),
  created_at: integer('created_at').notNull(),
});

// Sliding-window throttle. Daily alarm prunes ts < now-24h.
export const throttleEvents = sqliteTable('throttle_events', {
  ts: integer('ts').primaryKey(),
});

export type Profile = typeof profile.$inferSelect;
export type NewProfile = typeof profile.$inferInsert;
export type UserChat = typeof userChats.$inferSelect;
export type NewUserChat = typeof userChats.$inferInsert;
export type ThrottleEvent = typeof throttleEvents.$inferSelect;
export type NewThrottleEvent = typeof throttleEvents.$inferInsert;
