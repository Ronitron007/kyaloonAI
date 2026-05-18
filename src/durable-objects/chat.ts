import { DurableObject } from 'cloudflare:workers';
import { ChatStore } from '../database/chat-store';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';
import { runTurn } from '../llm/tool_loop';
import { INTERNAL_TOOL_NAMES, isHumanInputTool, isProxyDataTool } from '../llm/tool_specs';
import type { ThinkingStrategy } from '../llm/translator';
import { titleFromContentBlocks } from '../wire/chat-title';
import { parseClientFrame, buildServerFrame, type ClientFrame, type ContentBlock } from '../wire/frames';
import { collectInternalToolUseIds, projectPublicContent, projectPublicMessages } from '../wire/public-content';

interface WsAttachment {
  user_id: string;
  chat_id: string;
  thinking_strategy?: ThinkingStrategy;
}

export interface ChatHistoryMessage {
  role: 'user' | 'assistant';
  seq: number;
  content: ContentBlock[];
}

export interface GetHistoryResult {
  ok: boolean;
  version?: number;
  messages?: ChatHistoryMessage[];
  reason?: 'not_found' | 'not_owner';
}

export interface GetTitleResult {
  ok: boolean;
  title?: string | null;
  reason?: 'not_found' | 'not_owner';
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
      const store = new ChatStore(ctx.storage);
      const pendingAlarm = await ctx.storage.getAlarm();
      if (pendingAlarm === null && store.hasRunnableTurnRuns(Date.now())) {
        await ctx.storage.setAlarm(Date.now());
      }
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

    const store = new ChatStore(this.ctx.storage);

    // Lazy chat_meta init — single atomic insert-if-absent.
    const now = Date.now();
    store.initChatMeta(chatId, userId, now);

    // Mirror in user's chat index ONLY for the actual owner. In Plan 2 every
    // connect IS the owner; the guard is forward-compat for Plan 4 sharing.
    const meta = store.getMeta();
    if (meta?.owner_user_id === userId) {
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

  async getHistory(viewer_user_id: string): Promise<GetHistoryResult> {
    const store = new ChatStore(this.ctx.storage);
    const meta = store.getMeta();
    if (meta === undefined) return { ok: false, reason: 'not_found' };
    if (meta.owner_user_id !== viewer_user_id) return { ok: false, reason: 'not_owner' };

    return {
      ok: true,
      version: store.maxReplayableSeq(),
      messages: projectPublicMessages(store.listMessages()),
    };
  }

  async getTitle(viewer_user_id: string): Promise<GetTitleResult> {
    const store = new ChatStore(this.ctx.storage);
    const meta = store.getMeta();
    if (meta === undefined) return { ok: false, reason: 'not_found' };
    if (meta.owner_user_id !== viewer_user_id) return { ok: false, reason: 'not_owner' };

    for (const message of store.listMessages()) {
      if (message.role !== 'user') continue;
      const parsed: unknown = JSON.parse(message.content_json);
      if (!Array.isArray(parsed)) continue;
      const title = titleFromContentBlocks(parsed);
      if (title !== undefined) return { ok: true, title };
    }

    return { ok: true, title: null };
  }

  private resolveThinkingStrategy(att: WsAttachment): ThinkingStrategy {
    return att.thinking_strategy
      ?? parseThinkingStrategy(this.env.THINKING_PRESERVATION_STRATEGY)
      ?? 'turn';
  }

  async alarm(): Promise<void> {
    const store = new ChatStore(this.ctx.storage);
    const now = Date.now();
    store.recoverStaleRunningTurnRuns(now);

    const run = store.claimNextPendingTurnRun(now);
    if (run === undefined) return;

    try {
      const outcome = await runTurn(
        this.ctx,
        this.env,
        run.turn_id,
        run.user_id,
        run.chat_id,
        run.thinking_strategy,
      );

      const finishedAt = Date.now();
      if (outcome.status === 'waiting_tool_result') {
        store.markTurnRunWaitingForFrontendTool(
          run.turn_id,
          outcome.tool_use_id,
          finishedAt,
        );
      } else {
        store.completeTurnRun(run.turn_id, finishedAt);
      }
    } catch (err) {
      store.failTurnRun(run.turn_id, err, Date.now());
    } finally {
      if (store.hasPendingTurnRuns() && !store.hasWaitingFrontendToolRun()) {
        await this.ctx.storage.setAlarm(Date.now());
      }
    }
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
    const store = new ChatStore(this.ctx.storage);
    const rows = store.replayAfter(frame.last_seq);
    const internalToolUseIds = collectInternalToolUseIds(store.listMessages());

    let highest = frame.last_seq;
    for (const row of rows) {
      const seq = Number(row['seq']);
      const rawContent = JSON.parse(String(row['content_json'])) as ContentBlock[];
      const content = projectPublicContent(rawContent, internalToolUseIds);
      for (const block of content) {
        // Mirror live emission semantics (tool_loop.ts):
        // - frontend tool_use blocks were emitted live as { type: 'tool_use' }; replay the same shape
        // - internal tool_use blocks are server-side only — live flow never emits them; skip on replay too
        // - agent_activity blocks were emitted live as { type: 'agent_activity' }; replay the same shape
        // - text/thinking/tool_result blocks were emitted (or not emitted) as block_end; keep that
        if (block.type === 'tool_use') {
          if (INTERNAL_TOOL_NAMES.has(block.name)) continue;
          ws.send(buildServerFrame({ type: 'tool_use', seq, block }));
        } else if (block.type === 'agent_activity') {
          ws.send(buildServerFrame({ type: 'agent_activity', seq, block }));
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
    const now = Date.now();
    const contentJson = JSON.stringify(frame.content);
    const store = new ChatStore(this.ctx.storage);

    const waitingRun = store.getWaitingFrontendToolRun();
    const waitingToolName = waitingRun?.pending_tool_use_id == null
      ? undefined
      : store.findToolUseName(waitingRun.pending_tool_use_id);
    if (waitingRun !== undefined && (waitingToolName === undefined || isHumanInputTool(waitingToolName))) {
      ws.send(buildServerFrame({
        type: 'error',
        code: 'tool_pending',
        message: 'waiting for tool result before accepting a new message',
        turn_id: frame.turn_id,
      }));
      return;
    }

    const userStub = this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id));
    const throttle = await userStub.checkThrottle();
    if (!throttle.ok) {
      ws.send(buildServerFrame({
        type: 'error', code: 'rate_limited',
        message: 'too many requests', turn_id: frame.turn_id,
      }));
      return;
    }

    const att = ws.deserializeAttachment() as WsAttachment;
    const thinkingStrategy = this.resolveThinkingStrategy(att);

    const inserted = store.insertUserMessage({
      turn_id: frame.turn_id,
      content_json: contentJson,
      created_at: now,
    });

    if (inserted.length === 0) {
      // Dedup hit — re-emit the prior block_end(s) to the sender ONLY.
      const prior = store.getMessageByTurnId(frame.turn_id);
      if (prior.length > 0) {
        const seq = prior[0]!.seq;
        const content = JSON.parse(prior[0]!.content_json) as ContentBlock[];
        for (const block of content) {
          ws.send(buildServerFrame({ type: 'block_end', seq, block }));
        }
      }
      return;
    }

    const seq = Number(inserted[0]!['seq']);
    store.createPendingTurnRun({
      turn_id: frame.turn_id,
      user_id,
      chat_id,
      thinking_strategy: thinkingStrategy,
      now,
    });

    // Sync recency on chat_meta + user's chat index.
    store.updateLastMessageAt(now);
    const title = titleFromContentBlocks(frame.content);
    await this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id))
      .addChat(chat_id, {
        last_msg_at: now,
        ...(title !== undefined ? { title } : {}),
      });

    // Broadcast block_end to ALL attached WSes including sender. One per content block.
    for (const block of frame.content) {
      const out = buildServerFrame({ type: 'block_end', seq, block });
      for (const peer of this.ctx.getWebSockets()) {
        peer.send(out);
      }
    }

    await this.ctx.storage.setAlarm(Date.now());
  }

  private async handleRenderAck(
    _ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'render_ack' }>,
  ): Promise<void> {
    const store = new ChatStore(this.ctx.storage);
    const resolved = store.completeWaitingFrontendToolRun(frame.tool_use_id, Date.now());
    if (resolved !== undefined && store.hasPendingTurnRuns()) {
      await this.ctx.storage.setAlarm(Date.now());
    }
    // Display acknowledgements are runtime receipts. New display effects do not
    // become model-visible tool_result rows by default.
  }

  private async handleToolResult(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'tool_result' }>,
  ): Promise<void> {
    const store = new ChatStore(this.ctx.storage);
    const waiting = store.getWaitingFrontendToolRun();
    if (waiting?.pending_tool_use_id !== frame.tool_use_id) {
      ws.send(buildServerFrame({
        type: 'error',
        code: 'tool_pending',
        message: 'tool_result does not match the pending frontend tool',
        turn_id: frame.turn_id,
      }));
      return;
    }

    const toolName = store.findToolUseName(frame.tool_use_id);
    const now = Date.now();

    if (toolName !== undefined && isProxyDataTool(toolName)) {
      store.insertSyntheticUserMessage(JSON.stringify(frame.content), now);
      const requeued = store.requeueWaitingFrontendToolRun(frame.tool_use_id, now);
      if (requeued !== undefined) {
        await this.ctx.storage.setAlarm(Date.now());
      }
      return;
    }

    if (store.getMessageByTurnId(frame.turn_id).length > 0) return;

    const inserted = store.insertToolResultMessage({
      turn_id: frame.turn_id,
      content_json: JSON.stringify(frame.content),
      created_at: now,
    });
    if (inserted.length === 0) return;

    const att = ws.deserializeAttachment() as WsAttachment;
    const thinkingStrategy = this.resolveThinkingStrategy(att);
    store.completeWaitingFrontendToolRun(frame.tool_use_id, now);
    store.createPendingTurnRun({
      turn_id: frame.turn_id,
      user_id: att.user_id,
      chat_id: att.chat_id,
      thinking_strategy: thinkingStrategy,
      now,
    });
    await this.ctx.storage.setAlarm(Date.now());
  }
}
