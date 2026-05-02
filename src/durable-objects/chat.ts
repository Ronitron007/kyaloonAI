import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';

interface WsAttachment {
  user_id: string;
  chat_id: string;
}

export class ChatDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const url = new URL(request.url);
    const userId = url.searchParams.get('user_id');
    const chatId = url.searchParams.get('chat_id');
    if (!userId || !chatId) {
      return new Response('missing user_id or chat_id', { status: 400 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ user_id: userId, chat_id: chatId } satisfies WsAttachment);

    // Lazy chat_meta init — single atomic INSERT OR IGNORE.
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at)
       VALUES (1, ?, ?, ?, ?)`,
      chatId, userId, now, now,
    );

    // Mirror in user's chat index ONLY for the actual owner. In Plan 2 every
    // connect IS the owner; the guard is forward-compat for Plan 4 sharing.
    const meta = this.ctx.storage.sql.exec(
      'SELECT owner_user_id FROM chat_meta WHERE id = 1',
    ).one();
    if (meta['owner_user_id'] === userId) {
      await this.env.USER_DO.get(this.env.USER_DO.idFromName(userId))
        .addChat(chatId, { last_msg_at: now });
    }

    return new Response(null, { status: 101, webSocket: client });
  }
}
