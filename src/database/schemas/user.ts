import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';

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
// Plan 2 deviation from spec §5.2: `ts` was the PK in spec, but two events in
// the same millisecond collide — possible under fast HTTP/RPC bursts. Schema
// switched to autoincrement PK + indexed `ts` to allow duplicates per ms.
export const throttleEvents = sqliteTable('throttle_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ts: integer('ts').notNull(),
}, (t) => [
  index('throttle_events_ts_idx').on(t.ts),
]);

// Spec 1 section 10: one quota charge for each direct turn. The key is `<chat_id>:<turn_id>`.
// A retry of the same turn finds its key and pays nothing. The daily alarm prunes keys older than 24h.
export const turnCharges = sqliteTable('turn_charges', {
  key: text('key').primaryKey(),
  charged_at: integer('charged_at').notNull(),
}, (t) => [
  index('turn_charges_charged_at_idx').on(t.charged_at),
]);

// Node 14 Q4: the one lock-holding task of the user. Singleton (id = 1). The ChatDO task row is the truth.
export const taskReservation = sqliteTable('task_reservation', {
  id: integer('id').primaryKey(),
  task_id: text('task_id').notNull(),
  chat_id: text('chat_id').notNull(),
  request_id: text('request_id').notNull(),
  reserved_at: integer('reserved_at').notNull(),
});

export type Profile = typeof profile.$inferSelect;
export type NewProfile = typeof profile.$inferInsert;
export type UserChat = typeof userChats.$inferSelect;
export type NewUserChat = typeof userChats.$inferInsert;
export type ThrottleEvent = typeof throttleEvents.$inferSelect;
export type NewThrottleEvent = typeof throttleEvents.$inferInsert;
export type TaskReservation = typeof taskReservation.$inferSelect;
