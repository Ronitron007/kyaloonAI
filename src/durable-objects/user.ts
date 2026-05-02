import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';

export class UserDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx.storage.sql, migrations);
    });
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response('user-do alive', { status: 200 });
  }

  // Phase 3 stub: returns empty until Phase 4 (KYA-70) implements the real query.
  async listChats(): Promise<Array<{ chat_id: string; title: string | null; last_msg_at: number }>> {
    return [];
  }
}
