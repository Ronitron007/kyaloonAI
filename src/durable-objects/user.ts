import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';
import type { Profile } from '../database/schemas/user';

export class UserDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
    });
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response('user-do alive', { status: 200 });
  }

  async getProfile(user_id?: string): Promise<Profile> {
    const sql = this.ctx.storage.sql;
    const existing = sql.exec('SELECT * FROM profile WHERE id = 1').toArray();
    if (existing.length > 0) {
      const row = existing[0]!;
      if (user_id !== undefined && row['user_id'] !== user_id) {
        throw new Error(`mismatched user_id (stored=${row['user_id']}, given=${user_id})`);
      }
      return row as unknown as Profile;
    }
    if (user_id === undefined) {
      throw new Error('user_id required for first getProfile call');
    }
    const now = Date.now();
    sql.exec(
      'INSERT INTO profile (id, user_id, last_updated_at) VALUES (1, ?, ?)',
      user_id, now,
    );
    return sql.exec('SELECT * FROM profile WHERE id = 1').one() as unknown as Profile;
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

  // Phase 3 stub kept until Task 8 replaces it.
  async listChats(): Promise<Array<{ chat_id: string; title: string | null; last_msg_at: number }>> {
    return [];
  }
}
