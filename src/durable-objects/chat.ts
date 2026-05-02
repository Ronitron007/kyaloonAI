import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';

export class ChatDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // blockConcurrencyWhile guarantees no request handler runs until migrations finish.
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx.storage.sql, migrations);
    });
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response('chat-do alive', { status: 200 });
  }
}
