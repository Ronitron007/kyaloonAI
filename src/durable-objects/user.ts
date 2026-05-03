import { DurableObject } from 'cloudflare:workers';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { desc } from 'drizzle-orm';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';
import type { Profile } from '../database/schemas/user';
import { userChats, type UserChat } from '../database/schemas/user';

export type GetProfileResult =
  | { ok: true; profile: Profile }
  | { ok: false; reason: 'mismatched_user' | 'user_id_required' };

export class UserDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
      const pending = await ctx.storage.getAlarm();
      if (pending === null) {
        await ctx.storage.setAlarm(Date.now() + 86_400_000);
      }
    });
  }

  async alarm(): Promise<void> {
    this.ctx.storage.sql.exec(
      'DELETE FROM throttle_events WHERE ts < ?',
      Date.now() - 86_400_000,
    );
    await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response('user-do alive', { status: 200 });
  }

  async getProfile(user_id?: string): Promise<GetProfileResult> {
    const sql = this.ctx.storage.sql;
    const existing = sql.exec('SELECT * FROM profile WHERE id = 1').toArray();
    if (existing.length > 0) {
      const row = existing[0]!;
      if (user_id !== undefined && row['user_id'] !== user_id) {
        return { ok: false, reason: 'mismatched_user' };
      }
      return { ok: true, profile: row as unknown as Profile };
    }
    if (user_id === undefined) {
      return { ok: false, reason: 'user_id_required' };
    }
    const now = Date.now();
    sql.exec(
      'INSERT INTO profile (id, user_id, last_updated_at) VALUES (1, ?, ?)',
      user_id, now,
    );
    return {
      ok: true,
      profile: sql.exec('SELECT * FROM profile WHERE id = 1').one() as unknown as Profile,
    };
  }

  async updateProfile(patch: Record<string, unknown>, by_chat_id?: string): Promise<Profile> {
    const sql = this.ctx.storage.sql;
    const exists = sql.exec('SELECT id FROM profile WHERE id = 1').toArray();
    if (exists.length === 0) {
      throw new Error('updateProfile called before getProfile (no row to merge into)');
    }
    const now = Date.now();
    // Single atomic statement: json_patch does the RFC 7396 shallow merge.
    sql.exec(
      `UPDATE profile
         SET data_json       = json_patch(data_json, ?),
             last_updated_at = ?,
             last_updated_by = ?
       WHERE id = 1`,
      JSON.stringify(patch), now, by_chat_id ?? null,
    );
    return sql.exec('SELECT * FROM profile WHERE id = 1').one() as unknown as Profile;
  }

  async addChat(
    chat_id: string,
    opts?: { title?: string; last_msg_at?: number },
  ): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO user_chats (chat_id, title, last_msg_at, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET last_msg_at = excluded.last_msg_at`,
      chat_id, opts?.title ?? null, opts?.last_msg_at ?? now, now,
    );
  }

  async listChats(): Promise<UserChat[]> {
    const db = drizzle(this.ctx.storage);
    return db.select().from(userChats).orderBy(desc(userChats.last_msg_at));
  }

  async checkThrottle(): Promise<{ ok: true } | { ok: false; reason: 'rate_limited' }> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();

    const minuteCount = Number(sql.exec(
      'SELECT COUNT(*) AS c FROM throttle_events WHERE ts > ?', now - 600_000,
    ).one()['c']);
    if (minuteCount >= 100) return { ok: false, reason: 'rate_limited' };

    const dayCount = Number(sql.exec(
      'SELECT COUNT(*) AS c FROM throttle_events WHERE ts > ?', now - 86_400_000,
    ).one()['c']);
    if (dayCount >= 1000) return { ok: false, reason: 'rate_limited' };

    sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now);
    return { ok: true };
  }
}
