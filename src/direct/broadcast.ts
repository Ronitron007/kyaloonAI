// Spec 1 section 7: one send path, checked for each recipient of each frame.
import type { AgentTurnEndFrame } from '../agent-contracts';
import { ChatStore } from '../database/chat-store';
import { readAttachment, type DirectAttachment, type SocketAttachment } from './attachment';
import { CLOSE_AUTH_EXPIRED, CLOSE_NOT_OWNER, type OutboundFrame } from './frames';

export type SendKind = 'control' | 'replay' | 'live';
export type SendDecision = 'send' | 'skip' | 'close_expired' | 'close_not_owner';

const OPEN = 1;

export function sendDecision(
  att: SocketAttachment,
  frame: OutboundFrame,
  kind: SendKind,
  ownerUserId: string | undefined,
  nowMs: number,
): SendDecision {
  if (att.mode === 'legacy') {
    // The legacy route keeps its frames. A live frame skips a user who does not own the chat.
    if (kind === 'live' && ownerUserId !== undefined && ownerUserId !== att.user_id) return 'skip';
    return 'send';
  }
  if (nowMs >= att.expires_at * 1000) return 'close_expired';
  if (kind === 'control') return 'send';
  // An unclaimed chat has no content to send.
  if (ownerUserId === undefined) return 'skip';
  if (ownerUserId !== att.user_id) return 'close_not_owner';
  if (kind === 'live') {
    // Live frames wait for the resume barrier.
    if (att.resume_pending) return 'skip';
    // The turn_end with no resume_seq is the legacy terminal. A direct socket gets its own after the outcome is stored.
    if (frame.type === 'turn_end' && !('resume_seq' in frame)) return 'skip';
  }
  return 'send';
}

export function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // The socket is already closing.
  }
}

export function sendTo(
  ws: WebSocket,
  att: SocketAttachment,
  frame: OutboundFrame,
  kind: SendKind,
  ownerUserId: string | undefined,
  nowMs: number,
): boolean {
  if (ws.readyState !== OPEN) return false;
  const decision = sendDecision(att, frame, kind, ownerUserId, nowMs);
  if (decision === 'close_expired') {
    safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
    return false;
  }
  if (decision === 'close_not_owner') {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return false;
  }
  if (decision === 'skip') return false;
  try {
    ws.send(JSON.stringify(frame));
    return true;
  } catch {
    // A dead socket. Persistence and replay cover the client.
    return false;
  }
}

/** Sends one frame to every socket of this chat. A socket with a broken attachment gets nothing. */
export function broadcastFrame(
  ctx: DurableObjectState,
  frame: OutboundFrame,
  kind: SendKind = 'live',
  only?: 'direct',
): void {
  const ownerUserId = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
  const nowMs = Date.now();
  for (const ws of ctx.getWebSockets()) {
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null) continue;
    if (only === 'direct' && att.mode !== 'direct') continue;
    sendTo(ws, att, frame, kind, ownerUserId, nowMs);
  }
}

export function buyingReadySockets(ctx: DurableObjectState): Array<{ ws: WebSocket; att: DirectAttachment }> {
  return ctx.getWebSockets().flatMap((ws) => {
    const att = readAttachment(ws.deserializeAttachment());
    return att !== null && att.mode === 'direct' && att.agent?.ready === true ? [{ ws, att }] : [];
  });
}

export function broadcastToBuyingReady(ctx: DurableObjectState, frame: OutboundFrame, nowMs: number): void {
  const ownerUserId = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
  for (const { ws, att } of buyingReadySockets(ctx)) sendTo(ws, att, frame, 'live', ownerUserId, nowMs);
}

type TurnEnd = { type: 'turn_end'; turn_id: string; seq: number; resume_seq: number };

/** A negotiated socket gets the node 06 turn_end with its reason. A v1 socket gets the v1 shape. */
function withReason(att: DirectAttachment, frame: TurnEnd, reason: AgentTurnEndFrame['reason']): OutboundFrame {
  return att.agent?.ready === true ? { ...frame, reason } : frame;
}

export type SettledTurnStatus = 'completed' | 'failed' | 'waiting_input';

const SETTLED_REASON: Readonly<Record<SettledTurnStatus, AgentTurnEndFrame['reason']>> = {
  completed: 'completed',
  failed: 'error',
  waiting_input: 'waiting_tool',
};

/** The turn_end of a repeated submission whose turn already settled, to the submitting socket. */
export function sendSettledTurnEnd(ws: WebSocket, att: DirectAttachment, frame: TurnEnd, status: SettledTurnStatus, ownerUserId: string | undefined, nowMs: number): void {
  sendTo(ws, att, withReason(att, frame, SETTLED_REASON[status]), 'live', ownerUserId, nowMs);
}

export function broadcastTurnEnd(
  ctx: DurableObjectState,
  frame: TurnEnd,
  reason: AgentTurnEndFrame['reason'],
): void {
  const ownerUserId = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
  const nowMs = Date.now();
  for (const ws of ctx.getWebSockets()) {
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct') continue;
    sendTo(ws, att, withReason(att, frame, reason), 'live', ownerUserId, nowMs);
  }
}
