// Spec 1 sections 6 to 10: the direct socket inside ChatDO.
import { STOP_CANCEL_TIMEOUT_MS } from '../agent-contracts';
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import {
  MAX_FRAMES_PER_WINDOW,
  countFrame,
  newDirectAttachment,
  readAttachment,
  type DirectAttachment,
} from '../direct/attachment';
import type { DirectPrincipal } from '../direct/auth';
import { broadcastFrame, safeClose, sendSettledTurnEnd, sendTo } from '../direct/broadcast';
import {
  CLOSE_AUTH_EXPIRED,
  CLOSE_INVALID_FRAME,
  CLOSE_NOT_OWNER,
  CLOSE_RESUME_TIMEOUT,
  CLOSE_TOO_MUCH,
  directError,
  parseDirectClientFrame,
  type OutboundFrame,
  sessionReadyFrame,
  type DirectClientFrame,
} from '../direct/frames';
import { directErrorResponse } from '../direct/http';
import { isDirectChatId } from '../direct/request';
import { directTurnStatus, replayFrames, stableResumeSeq } from '../direct/resume';
import { admitToolResult } from '../direct/results';
import { agentContract, bindingFor, heartbeat, rebindOnResume, redispatchPending } from '../direct/agent';
import { recordIndexIntent, syncChatIndex } from '../direct/chat-index';
import { NO_BUYING, type BuyingHooks } from '../buying/hooks';
import { handleTaskStart, readySocket } from '../buying/start-grant';
import { currentTaskState } from '../buying/task-store';
import { scheduleNextAlarm } from '../direct/scheduler';
import { logEvent } from '../llm/log';
import { announceRunEnd } from '../llm/run-outcome';
import { titleFromContentBlocks } from '../wire/chat-title';

/** Only the Worker sends to this path, through the DO binding. The internet cannot reach it. */
export const DIRECT_INTERNAL_PATH = '/__direct/ws';
export const DIRECT_PRINCIPAL_HEADER = 'x-kyaloon-direct-principal';
export const DIRECT_ANNOUNCE_HEADER = 'x-kyaloon-direct-announce';
export const MAX_DIRECT_SOCKETS_PER_OWNER = 3;

const OPEN = 1;

export interface DirectAnnounce {
  title: string | null;
}

type ResumeFrame = Extract<DirectClientFrame, { type: 'resume' }>;
type UserMsgFrame = Extract<DirectClientFrame, { type: 'user_msg' }>;
type ToolResultFrame = Extract<DirectClientFrame, { type: 'tool_result' }>;
type AbortClientFrame = Extract<DirectClientFrame, { type: 'abort' }>;

/**
 * Spec 1 section 5: a new internal request. The Worker sets the verified principal itself,
 * so no field of the public request can choose an identity.
 */
export function buildDirectInternalRequest(
  chatId: string,
  principal: DirectPrincipal,
  announce: DirectAnnounce | null,
  upgrade: Request,
): Request {
  const headers = new Headers({ Upgrade: 'websocket', [DIRECT_PRINCIPAL_HEADER]: JSON.stringify(principal) });
  if (announce !== null) headers.set(DIRECT_ANNOUNCE_HEADER, JSON.stringify(announce));
  for (const name of ['Sec-WebSocket-Key', 'Sec-WebSocket-Version']) {
    const value = upgrade.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Request(`https://chat-do.internal${DIRECT_INTERNAL_PATH}?chat_id=${encodeURIComponent(chatId)}`, { headers });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function readPrincipal(raw: string | null): DirectPrincipal | null {
  const value = parseJson(raw);
  if (!isRecord(value)) return null;
  const { user_id: userId, session_id: sessionId, expires_at: expiresAt } = value;
  if (typeof userId !== 'string' || userId.length === 0) return null;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  if (typeof expiresAt !== 'number' || !Number.isInteger(expiresAt)) return null;
  return { user_id: userId, session_id: sessionId, expires_at: expiresAt };
}

function readAnnounce(raw: string | null): DirectAnnounce | null {
  const value = parseJson(raw);
  if (!isRecord(value)) return null;
  const title = value['title'];
  return typeof title === 'string' || title === null ? { title } : null;
}

/** Closes the expired direct sockets of this user, then counts the open ones that remain. */
function openDirectSockets(ctx: DurableObjectState, userId: string, now: number): number {
  let open = 0;
  for (const ws of ctx.getWebSockets()) {
    if (ws.readyState !== OPEN) continue;
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct' || att.user_id !== userId) continue;
    if (now >= att.expires_at * 1000) {
      safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
      continue;
    }
    open += 1;
  }
  return open;
}

export function acceptDirectSocket(ctx: DurableObjectState, request: Request, gate = false): Response {
  const chatId = new URL(request.url).searchParams.get('chat_id') ?? '';
  const principal = readPrincipal(request.headers.get(DIRECT_PRINCIPAL_HEADER));
  if (!isDirectChatId(chatId) || principal === null) {
    return directErrorResponse(400, 'invalid_request', 'the internal request is not valid', false);
  }
  if (request.headers.get('Upgrade') !== 'websocket') {
    return directErrorResponse(426, 'upgrade_required', 'this route takes a websocket upgrade only', false);
  }
  const now = Date.now();
  if (now >= principal.expires_at * 1000) return directErrorResponse(401, 'auth_expired', 'the token expired', true);
  const store = new ChatStore(ctx.storage);
  const owner = store.getMeta()?.owner_user_id;
  // ChatDO is the final owner check. The Worker forks a shared chat before it gets here.
  if (owner !== undefined && owner !== principal.user_id) {
    return directErrorResponse(404, 'chat_not_found', 'chat not found', false);
  }
  if (openDirectSockets(ctx, principal.user_id, now) >= MAX_DIRECT_SOCKETS_PER_OWNER) {
    return directErrorResponse(429, 'connection_limit', 'too many open chat connections', true, { 'Retry-After': '10' });
  }
  const { 0: client, 1: server } = new WebSocketPair();
  ctx.acceptWebSocket(server);
  const att = newDirectAttachment(principal, chatId, crypto.randomUUID(), now);
  server.serializeAttachment(att);
  // Node 06 section 9.1: the advertisement goes out only behind the gate.
  const ready = gate ? { ...sessionReadyFrame(att), agent: { protocol: 1, contracts: agentContract() } } : sessionReadyFrame(att);
  sendTo(server, att, ready, 'control', owner, now);
  const announce = readAnnounce(request.headers.get(DIRECT_ANNOUNCE_HEADER));
  if (announce !== null) {
    sendTo(server, att, { type: 'chat_meta', chat_id: chatId, version: store.maxReplayableSeq(), title: announce.title }, 'control', owner, now);
  }
  console.log(JSON.stringify({ event: 'direct_ws_accept', chat_id: chatId, user_id: principal.user_id, connection_id: att.connection_id }));
  return new Response(null, { status: 101, webSocket: client });
}

export async function onDirectMessage(
  ctx: DurableObjectState,
  env: Env,
  ws: WebSocket,
  stored: DirectAttachment,
  raw: string | ArrayBuffer,
  hooks: BuyingHooks = NO_BUYING,
  gate = false,
): Promise<void> {
  const now = Date.now();
  // Spec 1 section 7: check the token expiry before the frame is parsed.
  if (now >= stored.expires_at * 1000) {
    safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
    return;
  }
  if (stored.resume_pending && now >= stored.resume_deadline_at) {
    safeClose(ws, CLOSE_RESUME_TIMEOUT, 'resume_timeout');
    return;
  }
  const att = countFrame(stored, now);
  ws.serializeAttachment(att);
  if (att.frame_count > MAX_FRAMES_PER_WINDOW) {
    safeClose(ws, CLOSE_TOO_MUCH, 'too_many_frames');
    return;
  }
  const parsed = parseDirectClientFrame(raw, { gate, ready: att.agent?.ready === true });
  if (!parsed.ok) {
    if (parsed.close === CLOSE_INVALID_FRAME) sendTo(ws, att, directError('invalid_frame', parsed.message), 'control', undefined, now);
    safeClose(ws, parsed.close, parsed.close === CLOSE_TOO_MUCH ? 'frame_too_large' : 'invalid_frame');
    return;
  }
  const frame = parsed.frame;
  if (frame.type === 'resume') {
    handleDirectResume(ctx, ws, att, frame, gate, hooks);
    return;
  }
  if (frame.type === 'heartbeat') {
    // The parser takes a heartbeat only on a ready socket, so the resume barrier is behind it.
    const result = heartbeat(ctx, att, frame.task_id, hooks, Date.now());
    if (result.error !== null) sendTo(ws, att, { type: 'error', code: result.error.code, message: result.error.message }, 'control', undefined, Date.now());
    if (result.renewed) await scheduleNextAlarm(ctx, hooks);
    return;
  }
  if (att.resume_pending) {
    // Spec 1 section 6: no mutation before the resume barrier.
    sendTo(ws, att, directError('resume_pending', 'send resume before this frame', frame.type === 'task_start' ? undefined : frame.turn_id), 'control', undefined, now);
    return;
  }
  if (frame.type === 'task_start') {
    const socket = readySocket(ctx, ws, att);
    if (socket === null) safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    else await handleTaskStart(ctx, env, socket, frame, hooks);
    return;
  }
  if (frame.type === 'user_msg') {
    await handleDirectUserMsg(ctx, env, ws, att, frame, hooks);
    return;
  }
  if (frame.type === 'abort') {
    await handleDirectAbort(ctx, ws, att, frame, hooks);
    return;
  }
  await handleDirectToolResult(ctx, ws, att, frame, hooks);
}

/**
 * Spec 1 section 8. One synchronous segment from the snapshot to the barrier, with no await,
 * so no live frame can pass the replay.
 */
function handleDirectResume(ctx: DurableObjectState, ws: WebSocket, att: DirectAttachment, frame: ResumeFrame, gate: boolean, hooks: BuyingHooks): void {
  const store = new ChatStore(ctx.storage);
  const now = Date.now();
  const owner = store.getMeta()?.owner_user_id;
  if (owner !== undefined && owner !== att.user_id) {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  if (!att.resume_pending) {
    sendTo(ws, att, directError('invalid_frame', 'a socket resumes once'), 'control', owner, now);
    safeClose(ws, CLOSE_INVALID_FRAME, 'invalid_frame');
    return;
  }
  if (frame.last_seq > store.maxAllocatedSeq()) {
    sendTo(ws, att, directError('invalid_cursor', 'last_seq is past the end of this chat'), 'control', owner, now);
    return;
  }
  const resumeSeq = stableResumeSeq(store);
  const afterSeq = Math.min(frame.last_seq, resumeSeq);
  const replay = replayFrames(store, new CallLedger(ctx.storage), afterSeq);
  sendTo(ws, att, { type: 'resume_begin', after_seq: afterSeq }, 'control', owner, now);
  for (const replayed of replay.frames) sendTo(ws, att, replayed, 'replay', owner, now);
  const turn = frame.turn_id === undefined ? null : { turn_id: frame.turn_id, status: directTurnStatus(store, new CallLedger(ctx.storage), frame.turn_id) };
  // Node 06 section 9.1: a hello gets the agreement. A resume with no hello keeps the v1 frame.
  const negotiated = frame.agent === undefined ? null : bindingFor(gate, frame.agent);
  const done = { type: 'resume_complete' as const, replayed_through: replay.replayedThrough, resume_seq: resumeSeq, turn };
  const saved: DirectAttachment = { ...att, resume_pending: false, ...(negotiated?.binding ? { agent: negotiated.binding } : {}) };
  if (saved.agent?.ready === true) rebindOnResume(ctx, saved, currentTaskState(ctx.storage), hooks);
  const task = negotiated?.agreement?.status === 'ready' ? currentTaskState(ctx.storage) : null;
  if (negotiated?.agreement) sendTo(ws, att, { ...done, agent: negotiated.agreement, task }, 'control', owner, now);
  else sendTo(ws, att, done, 'control', owner, now);
  ws.serializeAttachment(saved);
  // Spec 10: after the barrier, an open device call goes again to its own executor.
  const redispatched = redispatchPending(ctx, saved, hooks, now);
  console.log(JSON.stringify({
    event: 'direct_ws_resume',
    chat_id: att.chat_id,
    connection_id: att.connection_id,
    after_seq: afterSeq,
    resume_seq: resumeSeq,
    frames: replay.frames.length,
    turn_status: turn?.status ?? null,
    agent: negotiated?.agreement?.status ?? null,
    redispatched,
  }));
}

/** Spec 1 section 8: an exact retry makes no second run or charge. Other content under the same id is a conflict. */
function answerRepeatedTurn(
  ws: WebSocket,
  att: DirectAttachment,
  store: ChatStore,
  ledger: CallLedger,
  turnId: string,
  prior: { role: 'user' | 'assistant'; content_json: string },
  contentJson: string,
): void {
  const owner = store.getMeta()?.owner_user_id;
  const now = Date.now();
  if (prior.role !== 'user' || prior.content_json !== contentJson) {
    sendTo(ws, att, directError('turn_conflict', 'this turn id holds other content', turnId), 'control', owner, now);
    return;
  }
  const status = directTurnStatus(store, ledger, turnId);
  if (status === 'completed' || status === 'failed' || status === 'waiting_input') {
    sendSettledTurnEnd(ws, att, { type: 'turn_end', turn_id: turnId, seq: store.maxReplayableSeq(), resume_seq: stableResumeSeq(store) }, status, owner, now);
  }
}

/** Spec 1 section 7: after a claim, the direct sockets of other users close. */
function evictOtherUsers(ctx: DurableObjectState, ownerUserId: string): void {
  for (const ws of ctx.getWebSockets()) {
    if (ws.readyState !== OPEN) continue;
    const att = readAttachment(ws.deserializeAttachment());
    if (att !== null && att.mode === 'direct' && att.user_id !== ownerUserId) safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
  }
}

type UserMsgWrite =
  | { kind: 'owner_lost' }
  | { kind: 'repeated' }
  | { kind: 'busy'; run_id: string }
  | { kind: 'accepted'; seq: number; claimed: boolean };

function rejectBusy(ws: WebSocket, att: DirectAttachment, turnId: string, runId: string, owner: string | undefined): void {
  logEvent('turn_busy_rejected', { chat_id: att.chat_id, run_id: runId });
  sendTo(ws, att, directError('turn_busy', 'a turn is already running', turnId), 'control', owner, Date.now());
}

async function handleDirectUserMsg(
  ctx: DurableObjectState,
  env: Env,
  ws: WebSocket,
  att: DirectAttachment,
  frame: UserMsgFrame,
  hooks: BuyingHooks,
): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const contentJson = JSON.stringify(frame.content);
  const owner = store.getMeta()?.owner_user_id;
  if (owner !== undefined && owner !== att.user_id) {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  const prior = store.getTriggerRow(frame.turn_id);
  if (prior !== undefined) {
    answerRepeatedTurn(ws, att, store, new CallLedger(ctx.storage), frame.turn_id, prior, contentJson);
    return;
  }
  if (store.blockingWaitRun(new CallLedger(ctx.storage)) !== undefined) {
    sendTo(ws, att, directError('tool_pending', 'answer the open question first', frame.turn_id), 'control', owner, Date.now());
    return;
  }
  // R-S12: one live run per chat. Checked before the charge and again inside the write.
  const live = store.liveRunId();
  if (live !== undefined) {
    rejectBusy(ws, att, frame.turn_id, live, owner);
    return;
  }
  // Spec 1 section 10: one charge for each (chat_id, turn_id). The charge is not part of the chat transaction.
  const charge = await env.USER_DO.get(env.USER_DO.idFromName(att.user_id)).chargeTurnOnce(`${att.chat_id}:${frame.turn_id}`);
  if (!charge.ok) {
    sendTo(ws, att, directError('rate_limited', 'too many messages', frame.turn_id), 'control', owner, Date.now());
    return;
  }
  // The charge awaited. Check the socket and its token again before the write (spec 1 section 7).
  const now = Date.now();
  if (ws.readyState !== OPEN) return;
  if (now >= att.expires_at * 1000) {
    safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
    return;
  }
  const title = titleFromContentBlocks(frame.content);
  const write = ctx.storage.transactionSync((): UserMsgWrite => {
    const meta = store.getMeta();
    if (meta !== undefined && meta.owner_user_id !== att.user_id) return { kind: 'owner_lost' };
    if (store.getTriggerRow(frame.turn_id) !== undefined) return { kind: 'repeated' };
    const racing = store.liveRunId();
    if (racing !== undefined) return { kind: 'busy', run_id: racing };
    if (meta === undefined) store.initChatMeta(att.chat_id, att.user_id, now);
    const seq = store.insertUserMessage({ turn_id: frame.turn_id, content_json: contentJson, created_at: now })[0]?.seq;
    if (seq === undefined) throw new Error('the user message insert returned no row');
    store.createPendingTurnRun({ turn_id: frame.turn_id, user_id: att.user_id, chat_id: att.chat_id, now });
    store.updateLastMessageAt(now);
    // Node 07 spec 12: the index update is a durable intent in the same transaction.
    recordIndexIntent(store, { last_msg_at: now, title }, now);
    return { kind: 'accepted', seq, claimed: meta === undefined };
  });
  if (write.kind === 'owner_lost') {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  if (write.kind === 'busy') {
    rejectBusy(ws, att, frame.turn_id, write.run_id, owner);
    return;
  }
  if (write.kind === 'repeated') {
    const again = store.getTriggerRow(frame.turn_id);
    if (again !== undefined) answerRepeatedTurn(ws, att, store, new CallLedger(ctx.storage), frame.turn_id, again, contentJson);
    return;
  }
  if (write.claimed) evictOtherUsers(ctx, att.user_id);
  for (const block of frame.content) broadcastFrame(ctx, { type: 'block_end', seq: write.seq, block });
  // Spec 12: arm the committed run before the index call. A slow addChat never holds it back.
  await scheduleNextAlarm(ctx, hooks);
  await syncChatIndex(ctx, env, Date.now());
}

type AbortAckState = 'stopping' | 'ended' | 'unknown';
export type AbortOutcome =
  | { kind: 'not_owner' }
  | { kind: 'ack'; state: AbortAckState; announce: boolean; settled: 'completed' | 'failed' | null }
  | { kind: 'refused' };

/** One synchronous decision. No await: the caller commits this transaction, then sends. */
export function applyDirectAbort(ctx: DurableObjectState, userId: string, turnId: string, now: number): AbortOutcome {
  const store = new ChatStore(ctx.storage);
  if (store.getMeta()?.owner_user_id !== userId) return { kind: 'not_owner' };
  const run = store.getTurnRun(turnId);
  if (run === undefined) return { kind: 'ack', state: 'unknown', announce: false, settled: null };
  if (run.status === 'completed' || run.status === 'failed') {
    return { kind: 'ack', state: 'ended', announce: false, settled: run.status };
  }
  if (run.status === 'pending') {
    if (!store.stopPending(turnId, now)) return { kind: 'ack', state: 'unknown', announce: false, settled: null };
    return { kind: 'ack', state: 'ended', announce: true, settled: null };
  }
  if (run.status === 'running') {
    store.requestCancel(turnId, now, STOP_CANCEL_TIMEOUT_MS);
    return { kind: 'ack', state: 'stopping', announce: false, settled: null };
  }
  const ledger = new CallLedger(ctx.storage);
  const toolUseId = run.pending_tool_use_id;
  if (store.waitKind(run, ledger) !== 'human' || toolUseId === null) return { kind: 'refused' };
  if (!ledger.close(toolUseId, { outcome_kind: 'synthetic', outcome_cause: 'user_cancelled', result_digest: null }, now)) {
    return { kind: 'refused' };
  }
  if (!store.leaveWait(turnId, toolUseId, 'completed', 'stopped', now)) throw new Error('the waiting run moved');
  store.markCancelRequested(turnId, now);
  return { kind: 'ack', state: 'ended', announce: true, settled: null };
}

async function handleDirectAbort(
  ctx: DurableObjectState,
  ws: WebSocket,
  att: DirectAttachment,
  frame: AbortClientFrame,
  hooks: BuyingHooks,
): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const meta = store.getMeta();
  if (meta === undefined) {
    sendTo(ws, att, directError('unknown_chat', 'chat not found', frame.turn_id), 'control', undefined, Date.now());
    return;
  }
  if (meta.owner_user_id !== att.user_id) {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  const now = Date.now();
  const outcome = ctx.storage.transactionSync(() => applyDirectAbort(ctx, att.user_id, frame.turn_id, now));
  if (outcome.kind === 'not_owner') {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  if (outcome.kind === 'refused') {
    sendTo(ws, att, directError('stop_refused', 'a device step cannot be stopped here', frame.turn_id), 'control', meta.owner_user_id, now);
    await scheduleNextAlarm(ctx, hooks);
    return;
  }
  logEvent('turn_abort_requested', { chat_id: att.chat_id, run_id: frame.turn_id, state: outcome.state });
  sendTo(ws, att, { type: 'abort_ack', turn_id: frame.turn_id, state: outcome.state }, 'control', meta.owner_user_id, now);
  if (outcome.settled !== null) {
    sendSettledTurnEnd(
      ws,
      att,
      { type: 'turn_end', turn_id: frame.turn_id, seq: store.maxReplayableSeq(), resume_seq: stableResumeSeq(store) },
      outcome.settled,
      meta.owner_user_id,
      now,
    );
  } else if (outcome.announce) {
    announceRunEnd(ctx, frame.turn_id, { kind: 'end', reason: 'aborted', error: null });
  }
  await scheduleNextAlarm(ctx, hooks);
}

async function handleDirectToolResult(ctx: DurableObjectState, ws: WebSocket, att: DirectAttachment, frame: ToolResultFrame, hooks: BuyingHooks): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const meta = store.getMeta();
  if (meta === undefined) {
    sendTo(ws, att, directError('unknown_chat', 'chat not found', frame.turn_id), 'control', undefined, Date.now());
    return;
  }
  if (meta.owner_user_id !== att.user_id) {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  const reply = await admitToolResult(ctx, att, frame as unknown as Record<string, unknown>, Date.now(), hooks);
  const now = Date.now();
  // Spec 7: the ACK is a control reply to the submitting socket. It does not move the resume cursor.
  if (reply.ack !== null) sendTo(ws, att, reply.ack, 'control', meta.owner_user_id, now);
  if (reply.error !== null) sendTo(ws, att, { type: 'error', code: reply.error.code, message: reply.error.message, turn_id: frame.turn_id } as OutboundFrame, 'control', meta.owner_user_id, now);
  if (reply.turnEnd !== null) {
    sendSettledTurnEnd(ws, att, { type: 'turn_end', turn_id: frame.turn_id, seq: store.maxReplayableSeq(), resume_seq: stableResumeSeq(store) }, reply.turnEnd, meta.owner_user_id, now);
  }
  if (reply.close !== null) safeClose(ws, reply.close, 'invalid_frame');
  if (reply.arm) await scheduleNextAlarm(ctx, hooks);
}
