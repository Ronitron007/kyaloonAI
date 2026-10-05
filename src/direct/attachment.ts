// Spec 1 sections 6 and 7. Each socket keeps its context in its attachment, so it survives hibernation.
import type { DirectPrincipal } from './auth';

export interface LegacyAttachment {
  mode: 'legacy';
  user_id: string;
  chat_id: string;
}

/** Node 06 section 9.1: the executor that negotiated on this socket. `ready` means the hashes matched. */
export interface AgentBinding {
  executor_id: string;
  contracts_hash: string;
  ready: boolean;
}

export interface DirectAttachment {
  v: 2;
  mode: 'direct';
  protocol: 1;
  connection_id: string;
  user_id: string;
  session_id: string;
  chat_id: string;
  /** Unix seconds, from the verified token. */
  expires_at: number;
  resume_pending: boolean;
  /** Unix ms. The socket closes with 4408 if its first resume does not finish by then. */
  resume_deadline_at: number;
  frame_window_started_at: number;
  frame_count: number;
  /** Present after a negotiated resume (node 06 section 9.1). */
  agent?: AgentBinding;
}

export type SocketAttachment = LegacyAttachment | DirectAttachment;

export const RESUME_DEADLINE_MS = 15_000;
export const FRAME_WINDOW_MS = 60_000;
export const MAX_FRAMES_PER_WINDOW = 60;

/** The legacy route writes this. Sockets from before this change carry { user_id, chat_id } with no v. */
export function legacyAttachmentRecord(
  user_id: string,
  chat_id: string,
): { v: 1; mode: 'legacy'; user_id: string; chat_id: string } {
  return { v: 1, mode: 'legacy', user_id, chat_id };
}

export function newDirectAttachment(
  principal: DirectPrincipal,
  chat_id: string,
  connection_id: string,
  now: number,
): DirectAttachment {
  return {
    v: 2,
    mode: 'direct',
    protocol: 1,
    connection_id,
    user_id: principal.user_id,
    session_id: principal.session_id,
    chat_id,
    expires_at: principal.expires_at,
    resume_pending: true,
    resume_deadline_at: now + RESUME_DEADLINE_MS,
    frame_window_started_at: now,
    frame_count: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isWhole(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Spec 1 section 7: an unknown or broken attachment fails closed (null). */
export function readAttachment(raw: unknown): SocketAttachment | null {
  if (!isRecord(raw)) return null;
  const version = raw['v'];
  if (version === undefined || version === 1) {
    if (version === undefined && raw['mode'] !== undefined) return null;
    if (version === 1 && raw['mode'] !== 'legacy') return null;
    const userId = raw['user_id'];
    const chatId = raw['chat_id'];
    return isText(userId) && isText(chatId) ? { mode: 'legacy', user_id: userId, chat_id: chatId } : null;
  }
  if (version !== 2 || raw['mode'] !== 'direct' || raw['protocol'] !== 1) return null;
  const connectionId = raw['connection_id'];
  const userId = raw['user_id'];
  const sessionId = raw['session_id'];
  const chatId = raw['chat_id'];
  const expiresAt = raw['expires_at'];
  const resumePending = raw['resume_pending'];
  const resumeDeadlineAt = raw['resume_deadline_at'];
  const windowStartedAt = raw['frame_window_started_at'];
  const frameCount = raw['frame_count'];
  if (!isText(connectionId) || !isText(userId) || !isText(sessionId) || !isText(chatId)) return null;
  if (!isWhole(expiresAt) || typeof resumePending !== 'boolean' || !isWhole(resumeDeadlineAt)) return null;
  if (!isWhole(windowStartedAt) || !isWhole(frameCount)) return null;
  const rawAgent = raw['agent'];
  let agent: AgentBinding | undefined;
  if (rawAgent !== undefined) {
    if (!isRecord(rawAgent)) return null;
    const executorId = rawAgent['executor_id'];
    const hash = rawAgent['contracts_hash'];
    const ready = rawAgent['ready'];
    if (!isText(executorId) || !isText(hash) || typeof ready !== 'boolean') return null;
    agent = { executor_id: executorId, contracts_hash: hash, ready };
  }
  return {
    v: 2,
    mode: 'direct',
    protocol: 1,
    connection_id: connectionId,
    user_id: userId,
    session_id: sessionId,
    chat_id: chatId,
    expires_at: expiresAt,
    resume_pending: resumePending,
    resume_deadline_at: resumeDeadlineAt,
    frame_window_started_at: windowStartedAt,
    frame_count: frameCount,
    ...(agent === undefined ? {} : { agent }),
  };
}

/** Spec 1 section 10: 60 frames in 60 s for each direct socket, invalid frames included. */
export function countFrame(att: DirectAttachment, now: number): DirectAttachment {
  if (now - att.frame_window_started_at >= FRAME_WINDOW_MS) {
    return { ...att, frame_window_started_at: now, frame_count: 1 };
  }
  return { ...att, frame_count: att.frame_count + 1 };
}
