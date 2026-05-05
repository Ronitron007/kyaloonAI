import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';
import { runTurn } from '../llm/tool_loop';
import { INTERNAL_TOOL_NAMES } from '../llm/tool_specs';
import type { ThinkingStrategy } from '../llm/translator';
import { parseClientFrame, buildServerFrame, type ClientFrame, type ContentBlock } from '../wire/frames';

interface WsAttachment {
  user_id: string;
  chat_id: string;
  thinking_strategy?: ThinkingStrategy;
}

function parseThinkingStrategy(value: string | null): ThinkingStrategy | undefined {
  return value === 'none' || value === 'last' || value === 'turn' || value === 'all'
    ? value
    : undefined;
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
    const thinkingStrategy = parseThinkingStrategy(url.searchParams.get('thinking_strategy'));

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      user_id: userId,
      chat_id: chatId,
      ...(thinkingStrategy !== undefined ? { thinking_strategy: thinkingStrategy } : {}),
    } satisfies WsAttachment);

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

  async webSocketClose(_ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    console.log('ws_close', { code, reason, wasClean });
  }

  async webSocketError(_ws: WebSocket, err: unknown): Promise<void> {
    console.error('ws_error', { err: err instanceof Error ? err.message : String(err) });
  }

  private resolveThinkingStrategy(att: WsAttachment): ThinkingStrategy {
    return att.thinking_strategy
      ?? parseThinkingStrategy(this.env.THINKING_PRESERVATION_STRATEGY)
      ?? 'turn';
  }

  private scheduleRunTurn(
    triggerTurnId: string,
    user_id: string,
    chat_id: string,
    thinkingStrategy: ThinkingStrategy,
  ): void {
    this.ctx.waitUntil(this.ctx.blockConcurrencyWhile(async () => (
      runTurn(this.ctx, this.env, triggerTurnId, user_id, chat_id, thinkingStrategy)
    )));
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const result = parseClientFrame(raw);
    if (!result.ok) {
      ws.send(buildServerFrame({ type: 'error', code: 'invalid_frame', message: result.message }));
      return;
    }
    const { user_id, chat_id } = ws.deserializeAttachment() as WsAttachment;
    const frame = result.frame;
    switch (frame.type) {
      case 'user_msg':    return this.handleUserMsg(ws, frame, user_id, chat_id);
      case 'tool_result': return this.handleToolResult(ws, frame);
      case 'render_ack':  return this.handleRenderAck(ws, frame);
      case 'resume':      return this.handleResume(ws, frame);
    }
  }

  private async handleResume(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'resume' }>,
  ): Promise<void> {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec(
      'SELECT seq, role, content_json FROM messages WHERE seq > ? ORDER BY seq',
      frame.last_seq,
    ).toArray();

    let highest = frame.last_seq;
    for (const row of rows) {
      const seq = Number(row['seq']);
      const content = JSON.parse(String(row['content_json'])) as ContentBlock[];
      for (const block of content) {
        // Mirror live emission semantics (tool_loop.ts):
        // - frontend tool_use blocks were emitted live as { type: 'tool_use' }; replay the same shape
        // - internal tool_use blocks are server-side only — live flow never emits them; skip on replay too
        // - text/thinking/tool_result blocks were emitted (or not emitted) as block_end; keep that
        if (block.type === 'tool_use') {
          if (INTERNAL_TOOL_NAMES.has(block.name)) continue;
          ws.send(buildServerFrame({ type: 'tool_use', seq, block }));
        } else {
          ws.send(buildServerFrame({ type: 'block_end', seq, block }));
        }
      }
      if (seq > highest) highest = seq;
    }
    ws.send(buildServerFrame({ type: 'turn_end', seq: highest }));
  }

  private async handleUserMsg(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'user_msg' }>,
    user_id: string,
    chat_id: string,
  ): Promise<void> {
    const userStub = this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id));
    const throttle = await userStub.checkThrottle();
    if (!throttle.ok) {
      ws.send(buildServerFrame({
        type: 'error', code: 'rate_limited',
        message: 'too many requests', turn_id: frame.turn_id,
      }));
      return;
    }

    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const contentJson = JSON.stringify(frame.content);

    // Atomic INSERT with monotonic seq + turn_id dedup. RETURNING is empty on conflict.
    const inserted = sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
       VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0) + 1, 'user', ?, ?, ?)
       ON CONFLICT(turn_id) DO NOTHING
       RETURNING seq, content_json`,
      contentJson, now, frame.turn_id,
    ).toArray();

    if (inserted.length === 0) {
      // Dedup hit — re-emit the prior block_end(s) to the sender ONLY.
      const prior = sql.exec(
        'SELECT seq, content_json FROM messages WHERE turn_id = ?',
        frame.turn_id,
      ).toArray();
      if (prior.length > 0) {
        const seq = Number(prior[0]!['seq']);
        const content = JSON.parse(String(prior[0]!['content_json'])) as ContentBlock[];
        for (const block of content) {
          ws.send(buildServerFrame({ type: 'block_end', seq, block }));
        }
      }
      return;
    }

    const seq = Number(inserted[0]!['seq']);

    // Sync recency on chat_meta + user's chat index.
    sql.exec('UPDATE chat_meta SET last_msg_at = ? WHERE id = 1', now);
    await this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id))
      .addChat(chat_id, { last_msg_at: now });

    // Broadcast block_end to ALL attached WSes including sender. One per content block.
    for (const block of frame.content) {
      const out = buildServerFrame({ type: 'block_end', seq, block });
      for (const peer of this.ctx.getWebSockets()) {
        peer.send(out);
      }
    }

    const att = ws.deserializeAttachment() as WsAttachment;
    const thinkingStrategy = this.resolveThinkingStrategy(att);
    this.scheduleRunTurn(frame.turn_id, user_id, chat_id, thinkingStrategy);
  }

  private async handleRenderAck(
    _ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'render_ack' }>,
  ): Promise<void> {
    const synthetic: ContentBlock[] = [{
      type: 'tool_result', tool_use_id: frame.tool_use_id,
      content: [{ type: 'text', text: 'displayed' }],
    }];
    this.ctx.storage.sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at)
       VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0) + 1, 'user', ?, ?)`,
      JSON.stringify(synthetic), Date.now(),
    );
    // No broadcast, no chat_meta update (ack is internal — doesn't bump last_msg_at).
  }

  private async handleToolResult(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'tool_result' }>,
  ): Promise<void> {
    const inserted = this.ctx.storage.sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
       VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0) + 1, 'user', ?, ?, ?)
       ON CONFLICT(turn_id) DO NOTHING
       RETURNING seq`,
      JSON.stringify(frame.content), Date.now(), frame.turn_id,
    ).toArray();
    if (inserted.length === 0) return;

    const att = ws.deserializeAttachment() as WsAttachment;
    const thinkingStrategy = this.resolveThinkingStrategy(att);
    this.scheduleRunTurn(frame.turn_id, att.user_id, att.chat_id, thinkingStrategy);
  }
}
