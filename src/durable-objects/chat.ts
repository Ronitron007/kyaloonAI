import { DurableObject } from 'cloudflare:workers';
import {
  ChatStore,
  type CloneMessage,
  type LoadCloneInput,
} from '../database/chat-store';
import { CallLedger } from '../database/call-ledger';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';
import { runTurn, type ClaimedRun, type RunTurnOutcome, type TurnDeps } from '../llm/tool_loop';
import { announceRunEnd, applyRunOutcome } from '../llm/run-outcome';
import { adoptLegacyWaitFor, runRecovery } from '../llm/recovery';
import { recordIndexIntent, syncChatIndex } from '../direct/chat-index';
import { closeCall } from '../llm/closure';
import { announceTaskStates, drainReleases, sweepTasks } from '../buying/effects';
import { ALLOW_ALL } from '../buying/guard';
import { NO_BUYING, type BuyingHooks } from '../buying/hooks';
import { createBuyingHooks } from '../buying/runtime';
import { TaskStore } from '../buying/task-store';
import { holdsLock } from '../buying/transitions';
import { logEvent } from '../llm/log';
import { INTERNAL_TOOL_NAMES, isHumanInputTool } from '../llm/tool_specs';
import { forkChatId, isTempUser } from '../sharing';
import { titleFromContentBlocks } from '../wire/chat-title';
import { parseClientFrame, buildServerFrame, type ClientFrame, type ContentBlock } from '../wire/frames';
import { collectProjectionIndex, projectPublicContent, projectPublicMessages } from '../wire/public-content';
import { legacyAttachmentRecord, readAttachment } from '../direct/attachment';
import { broadcastFrame, safeClose } from '../direct/broadcast';
import { stableResumeSeq } from '../direct/resume';
import { closeLapsedDirectSockets, scheduleNextAlarm } from '../direct/scheduler';
import { acceptDirectSocket, applyDirectAbort, DIRECT_INTERNAL_PATH, onDirectMessage } from './chat-direct';
import { CLOSE_INVALID_FRAME } from '../direct/frames';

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

export type ChatAccessResult =
  | { kind: 'missing' }
  | { kind: 'owned'; owner_user_id: string }
  | { kind: 'shared_temp'; owner_user_id: string }
  | { kind: 'private'; owner_user_id: string };

export type LoadCloneResult =
  | { ok: true }
  | { ok: false; reason: 'target_exists' };

export type CloneIntoResult =
  | { ok: true; chat_id: string; version: number; title: string | null }
  | { ok: false; reason: 'not_found' | 'not_shareable' };

interface ChatCloneLoader {
  loadFromClone(input: LoadCloneInput): Promise<LoadCloneResult>;
}

function titleFromCloneMessages(messages: CloneMessage[]): string | null {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const parsed: unknown = JSON.parse(message.content_json);
    if (!Array.isArray(parsed)) continue;
    const title = titleFromContentBlocks(parsed);
    if (title !== undefined) return title;
  }
  return null;
}

function maxCloneSeq(messages: CloneMessage[]): number {
  return messages.reduce((max, message) => Math.max(max, message.seq), 0);
}

/** N14-D46: it takes no env, so no RPC can run before the claim. */
async function repairBeforeClaim(ctx: DurableObjectState, hooks: BuyingHooks): Promise<void> {
  const now = Date.now();
  closeLapsedDirectSockets(ctx, now);
  const ends = await runRecovery(ctx, now, hooks);
  for (const { run_id, end } of ends) announceRunEnd(ctx, run_id, end);
  sweepTasks(ctx, Date.now());
  announceTaskStates(ctx, Date.now());
}

async function syncAfterTurn(ctx: DurableObjectState, env: Env): Promise<void> {
  await syncChatIndex(ctx, env, Date.now());
  await drainReleases(ctx, env, Date.now());
}

export class ChatDO extends DurableObject<Env> {
  /** Nodes 10 and 14 plug in here. Tests set a fake inside runInDurableObject. */
  protected hooks: BuyingHooks = NO_BUYING;
  protected turnDeps: Omit<TurnDeps, 'hooks'> = {};

  /** Node 06 section 9.1: the buying advertisement. Tests turn it on for one instance. */
  protected agentGate(): boolean {
    return String(this.env.BUYING_AGENT_ENABLED) === 'true';
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (this.agentGate()) this.hooks = createBuyingHooks(ctx);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
      // Spec 9.1: restore the earliest deadline when no alarm exists. Never replace an earlier alarm.
      if ((await ctx.storage.getAlarm()) === null) await scheduleNextAlarm(ctx, this.hooks);
    });
  }

  async fetch(request: Request): Promise<Response> {
    // Spec 1 section 5: the Worker sends verified direct upgrades to this internal path.
    if (new URL(request.url).pathname === DIRECT_INTERNAL_PATH) {
      const response = acceptDirectSocket(this.ctx, request, this.agentGate());
      if (response.status === 101) await scheduleNextAlarm(this.ctx, this.hooks);
      return response;
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const url = new URL(request.url);
    const userId = url.searchParams.get('user_id');
    const chatId = url.searchParams.get('chat_id');
    if (!userId || !chatId) {
      return new Response('missing user_id or chat_id', { status: 400 });
    }
    const announceChatMeta = url.searchParams.get('announce_chat_meta') === '1';
    const announceTitle = url.searchParams.get('announce_title');

    const store = new ChatStore(this.ctx.storage);
    const meta = store.getMeta();

    // Connect is side-effect-free. A metaless chat is NOT created here — the
    // chat_meta row, KV_SHARES mapping, and UserDO chat-index entry are all
    // written on the first user_msg (claim-on-first-write, see handleUserMsg).
    // Spec: docs/superpowers/specs/2026-07-13-lazy-chat-creation-design.md.
    // This lets the frontend pre-connect the socket while the user is still
    // typing, without littering empty chats when the drawer is opened but
    // never used. The connect-time recency bump (addChat) is likewise dropped:
    // reopening a chat to read it no longer reorders it in history — only
    // sending a message does (handleUserMsg).
    if (
      meta !== undefined
      && meta.owner_user_id !== userId
      && !isTempUser(meta.owner_user_id)
    ) {
      return new Response('not_owner', { status: 403 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(legacyAttachmentRecord(userId, chatId));

    if (announceChatMeta) {
      // Fork flow only: cloneInto already created the fork's meta + index, so
      // meta exists here.
      // title is threaded from cloneInto (CloneIntoResult.title) so this hot
      // connection-setup path doesn't re-scan the whole message table to
      // re-derive it. version stays an authoritative read — a reused fork may
      // hold more messages than the source snapshot's count.
      server.send(buildServerFrame({
        type: 'chat_meta',
        chat_id: chatId,
        version: store.maxReplayableSeq(),
        title: announceTitle,
      }));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketClose(_ws: WebSocket, code: number, _reason: string, wasClean: boolean): Promise<void> {
    // The close reason is client text. It never reaches a log (node 07 spec 13).
    logEvent('ws_close', { code, outcome: wasClean ? 'clean' : 'unclean' });
  }

  async webSocketError(_ws: WebSocket, _err: unknown): Promise<void> {
    logEvent('ws_error', {});
  }

  async getHistory(viewer_user_id: string): Promise<GetHistoryResult> {
    const store = new ChatStore(this.ctx.storage);
    const meta = store.getMeta();
    if (meta === undefined) return { ok: false, reason: 'not_found' };
    if (meta.owner_user_id !== viewer_user_id) return { ok: false, reason: 'not_owner' };

    return {
      ok: true,
      version: store.maxReplayableSeq(),
      messages: projectPublicMessages(store.listMessages(), new CallLedger(this.ctx.storage).listAll()),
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

  async getAccess(viewer_user_id: string): Promise<ChatAccessResult> {
    const meta = new ChatStore(this.ctx.storage).getMeta();
    if (meta === undefined) return { kind: 'missing' };
    if (meta.owner_user_id === viewer_user_id) {
      return { kind: 'owned', owner_user_id: meta.owner_user_id };
    }
    if (isTempUser(meta.owner_user_id)) {
      return { kind: 'shared_temp', owner_user_id: meta.owner_user_id };
    }
    return { kind: 'private', owner_user_id: meta.owner_user_id };
  }

  async loadFromClone(input: LoadCloneInput): Promise<LoadCloneResult> {
    const loaded = this.ctx.storage.transactionSync(() => (
      new ChatStore(this.ctx.storage).loadFromClone(input)
    ));
    return loaded ? { ok: true } : { ok: false, reason: 'target_exists' };
  }

  async cloneInto(viewer_user_id: string): Promise<CloneIntoResult> {
    const source = new ChatStore(this.ctx.storage).getCloneSnapshot();
    if (source === undefined) return { ok: false, reason: 'not_found' };
    if (!isTempUser(source.owner_user_id) || source.owner_user_id === viewer_user_id) {
      return { ok: false, reason: 'not_shareable' };
    }

    // Derive a deterministic destination id from (viewer, source) so repeated
    // forks converge on one DO. target_exists then means "fork already minted"
    // and we reuse it idempotently rather than minting a duplicate.
    const destId = await forkChatId(viewer_user_id, source.chat_id);
    const now = Date.now();
    const title = titleFromCloneMessages(source.messages);
    const dest = this.env.CHAT_DO.get(
      this.env.CHAT_DO.idFromName(destId),
    ) as unknown as ChatCloneLoader;

    const loaded = await dest.loadFromClone({
      chat_id: destId,
      owner_user_id: viewer_user_id,
      state_json: source.state_json,
      created_at: now,
      last_msg_at: source.last_msg_at,
      messages: source.messages,
    });
    // Whether this was a fresh load (ok) or a reuse (target_exists), the fork
    // contents are identical, so we always (re)assert the UserDO chat index and
    // KV_SHARES entry idempotently. addChat upserts on chat_id (PK), so re-adding
    // never duplicates the index row.
    if (!loaded.ok && loaded.reason !== 'target_exists') {
      return { ok: false, reason: loaded.reason };
    }

    await this.env.USER_DO.get(this.env.USER_DO.idFromName(viewer_user_id))
      .addChat(destId, {
        last_msg_at: source.last_msg_at,
        ...(title !== null ? { title } : {}),
      });

    if (isTempUser(viewer_user_id)) {
      // Forward-compat chat_id→owner index (spec §9); see fetch(). Not read yet.
      await this.env.KV_SHARES.put(destId, viewer_user_id);
    }

    return {
      ok: true,
      chat_id: destId,
      version: maxCloneSeq(source.messages),
      title,
    };
  }

  async alarm(): Promise<void> {
    try {
      await repairBeforeClaim(this.ctx, this.hooks);
      await this.runNextTurn();
      await syncAfterTurn(this.ctx, this.env);
    } finally {
      // Spec 9.1: every exit path sets the next alarm.
      await scheduleNextAlarm(this.ctx, this.hooks);
    }
  }

  async taskHoldsReservation(task_id: string): Promise<boolean> {
    const task = new TaskStore(this.ctx.storage).get(task_id);
    return task !== undefined && holdsLock(task.status);
  }

  private async runNextTurn(): Promise<void> {
    const store = new ChatStore(this.ctx.storage);
    const now = Date.now();
    const claimed = store.claimNextRunnable(now);
    if (claimed === undefined) return;
    const run: ClaimedRun = { turn_id: claimed.turn_id, user_id: claimed.user_id, chat_id: claimed.chat_id, lease_generation: claimed.lease_generation };
    await scheduleNextAlarm(this.ctx, this.hooks);
    let outcome: RunTurnOutcome;
    try {
      outcome = await runTurn(this.ctx, this.env, run, { guard: ALLOW_ALL, ...this.turnDeps, hooks: this.hooks });
    } catch {
      outcome = { status: 'infra_failed', code: 'internal_error' };
    }
    const ledger = new CallLedger(this.ctx.storage);
    const end = store.transaction((tx) => applyRunOutcome(tx, ledger, run, outcome, Date.now(), this.hooks));
    announceRunEnd(this.ctx, run.turn_id, end);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null) {
      // Spec 1 section 7: an unknown attachment fails closed.
      safeClose(ws, CLOSE_INVALID_FRAME, 'invalid_attachment');
      return;
    }
    if (att.mode === 'direct') {
      await onDirectMessage(this.ctx, this.env, ws, att, raw, this.hooks, this.agentGate());
      return;
    }
    const result = parseClientFrame(raw);
    if (!result.ok) {
      ws.send(buildServerFrame({ type: 'error', code: 'invalid_frame', message: result.message }));
      return;
    }
    const { user_id, chat_id } = att;
    const frame = result.frame;
    const turnId = frame.type === 'user_msg' || frame.type === 'tool_result' || frame.type === 'abort'
      ? frame.turn_id
      : undefined;
    // user_msg may claim a metaless chat (creates it on first write); every
    // other mutation frame on a metaless chat stays a hard unknown_chat error.
    const allowMetaless = frame.type === 'user_msg';
    if (
      frame.type !== 'resume'
      && !this.ensureOwnerForMutation(ws, user_id, turnId, allowMetaless)
    ) {
      return;
    }
    switch (frame.type) {
      case 'user_msg':    return this.handleUserMsg(ws, frame, user_id, chat_id);
      case 'tool_result': return this.handleToolResult(ws, frame);
      case 'render_ack':  return this.handleRenderAck(ws, frame);
      case 'resume':      return this.handleResume(ws, frame);
      case 'abort':       return this.handleAbort(ws, frame, user_id, chat_id);
    }
  }

  private ensureOwnerForMutation(
    ws: WebSocket,
    user_id: string,
    turn_id?: string,
    allowMetaless = false,
  ): boolean {
    const meta = new ChatStore(this.ctx.storage).getMeta();
    if (meta === undefined) {
      // Metaless + user_msg (allowMetaless): let it through; handleUserMsg
      // claims the chat. Metaless + tool_result/render_ack: protocol violation
      // — both presuppose a prior turn, so a missing chat is a hard error, not
      // a silent create owned by whoever sent a stray frame.
      if (allowMetaless) return true;
      ws.send(buildServerFrame({
        type: 'error',
        code: 'unknown_chat',
        message: 'chat not found',
        ...(turn_id !== undefined ? { turn_id } : {}),
      }));
      return false;
    }
    if (meta.owner_user_id === user_id) return true;

    ws.send(buildServerFrame({
      type: 'error',
      code: 'not_owner',
      message: 'connect to the forked chat before mutating this shared chat',
      ...(turn_id !== undefined ? { turn_id } : {}),
    }));
    return false;
  }

  private async handleResume(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'resume' }>,
  ): Promise<void> {
    const store = new ChatStore(this.ctx.storage);
    const rows = store.replayAfter(frame.last_seq);
    const index = collectProjectionIndex(store.listMessages(), new CallLedger(this.ctx.storage).listAll());

    let highest = frame.last_seq;
    for (const row of rows) {
      const seq = Number(row['seq']);
      const rawContent = JSON.parse(String(row['content_json'])) as ContentBlock[];
      const content = projectPublicContent(rawContent, index);
      for (const block of content) {
        // Mirror live emission semantics (tool_loop.ts):
        // - frontend tool_use blocks were emitted live as { type: 'tool_use' }; replay the same shape
        // - internal tool_use blocks are server-side only — live flow never emits them; skip on replay too
        // - agent_activity blocks were emitted live as { type: 'agent_activity' }; replay the same shape.
        //   A legacy data-tool tool_use arrives here already projected to agent_activity (rule L1).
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

    // Claim-on-first-write: a metaless chat is created here, on the first
    // user_msg, not on WS connect (see fetch). initChatMeta is idempotent
    // (INSERT OR IGNORE on the singleton row), so a concurrent second claim is
    // a no-op and the first sender wins ownership; a later user_msg from a
    // different user then fails ensureOwnerForMutation with not_owner.
    if (store.getMeta() === undefined) {
      store.initChatMeta(chat_id, user_id, now);
      if (isTempUser(user_id)) {
        // chat_id→owner index (spec §9), mirrored at claim time.
        await this.env.KV_SHARES.put(chat_id, user_id);
      }
    }

    // Node 07 spec 6: the one capability-aware wait predicate.
    if (store.blockingWaitRun(new CallLedger(this.ctx.storage)) !== undefined) {
      ws.send(buildServerFrame({
        type: 'error',
        code: 'tool_pending',
        message: 'waiting for tool result before accepting a new message',
        turn_id: frame.turn_id,
      }));
      return;
    }

    // R-S12: one live run per chat. A repeated turn_id is a dedup hit, not a new turn.
    const isRepeat = store.getMessageByTurnId(frame.turn_id).length > 0;
    const live = isRepeat ? undefined : store.liveRunId();
    if (live !== undefined) {
      this.rejectBusy(ws, frame.turn_id, chat_id, live);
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

    // Node 07 spec 12: the row, the run and the index intent commit together.
    const title = titleFromContentBlocks(frame.content);
    const inserted = this.ctx.storage.transactionSync(() => {
      // A run may have started during the throttle await.
      const racing = store.getMessageByTurnId(frame.turn_id).length > 0 ? undefined : store.liveRunId();
      if (racing !== undefined) return racing;
      const rows = store.insertUserMessage({ turn_id: frame.turn_id, content_json: contentJson, created_at: now });
      if (rows.length === 0) return rows;
      store.createPendingTurnRun({ turn_id: frame.turn_id, user_id, chat_id, now });
      store.updateLastMessageAt(now);
      recordIndexIntent(store, { last_msg_at: now, title }, now);
      return rows;
    });

    if (typeof inserted === 'string') {
      this.rejectBusy(ws, frame.turn_id, chat_id, inserted);
      return;
    }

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
    // Echo the user row to every socket, checked for each recipient (spec 1 section 7).
    for (const block of frame.content) {
      broadcastFrame(this.ctx, { type: 'block_end', seq, block });
    }

    // Spec 12: arm the committed run before the index call.
    await scheduleNextAlarm(this.ctx, this.hooks);
    await syncChatIndex(this.ctx, this.env, Date.now());
  }

  private rejectBusy(ws: WebSocket, turn_id: string, chat_id: string, run_id: string): void {
    logEvent('turn_busy_rejected', { chat_id, run_id });
    ws.send(buildServerFrame({ type: 'error', code: 'turn_busy', message: 'a turn is already running', turn_id }));
  }

  private async handleAbort(ws: WebSocket, frame: Extract<ClientFrame, { type: 'abort' }>, user_id: string, chat_id: string): Promise<void> {
    const now = Date.now();
    const outcome = this.ctx.storage.transactionSync(() => applyDirectAbort(this.ctx, user_id, frame.turn_id, now));
    if (outcome.kind === 'not_owner') {
      ws.send(buildServerFrame({ type: 'error', code: 'not_owner', message: 'not the owner of this chat', turn_id: frame.turn_id }));
      return;
    }
    if (outcome.kind === 'refused') {
      ws.send(buildServerFrame({ type: 'error', code: 'stop_refused', message: 'a device step cannot be stopped here', turn_id: frame.turn_id }));
      await scheduleNextAlarm(this.ctx, this.hooks);
      return;
    }
    logEvent('turn_abort_requested', { chat_id, run_id: frame.turn_id, state: outcome.state });
    ws.send(buildServerFrame({ type: 'abort_ack', turn_id: frame.turn_id, state: outcome.state }));
    if (outcome.announce) announceRunEnd(this.ctx, frame.turn_id, { kind: 'end', reason: 'aborted', error: null });
    await scheduleNextAlarm(this.ctx, this.hooks);
  }

  private async handleRenderAck(
    _ws: WebSocket,
    _frame: Extract<ClientFrame, { type: 'render_ack' }>,
  ): Promise<void> {
    // Display calls close ack_only when they go out (node 07 spec 5.2). A render_ack changes nothing.
  }

  private async handleToolResult(ws: WebSocket, frame: Extract<ClientFrame, { type: 'tool_result' }>): Promise<void> {
    const now = Date.now();
    await adoptLegacyWaitFor(this.ctx, frame.tool_use_id, now);
    const store = new ChatStore(this.ctx.storage);
    const ledger = new CallLedger(this.ctx.storage);
    const call = ledger.get(frame.tool_use_id);
    if (call === undefined || call.capability_kind !== 'human' || call.status !== 'open') {
      ws.send(buildServerFrame({ type: 'error', code: 'tool_pending', message: 'tool_result does not match the pending frontend tool', turn_id: frame.turn_id }));
      return;
    }
    if (store.getMessageByTurnId(frame.turn_id).length > 0) return;
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null) return;
    // The legacy relay is trusted. It uses the same compare-and-close, with no receipt or ACK.
    const out = this.ctx.storage.transactionSync(() => closeCall(store, ledger, {
      tool_use_id: call.tool_use_id,
      outcome: { kind: 'accepted', content_json: JSON.stringify(frame.content), digest: null },
      result_turn_id: frame.turn_id,
      continuation: { kind: 'new_run', turn_id: frame.turn_id, user_id: att.user_id, chat_id: att.chat_id, complete_run_id: call.run_id },
      now,
    }));
    if (out.closed) await scheduleNextAlarm(this.ctx, this.hooks);
  }
}
