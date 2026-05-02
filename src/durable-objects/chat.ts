import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';

export class ChatDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx.storage.sql, migrations);
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') === 'websocket') {
      const { 0: client, 1: server } = new WebSocketPair();
      // Phase 5 (KYA-74) replaces this with ctx.acceptWebSocket(server) for hibernation.
      // For now, plain accept just to confirm the upgrade path is wired.
      server.accept();
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('chat-do alive', { status: 200 });
  }
}
