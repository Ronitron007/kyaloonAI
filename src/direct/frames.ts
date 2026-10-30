// Spec 1 sections 6, 8 and 10: the direct socket protocol, version 1.
import type { ServerFrame } from '../wire/frames';
import {
  parseContract,
  type AgentAdvertisement,
  type AgentHello,
  type AgentResumeComplete,
  type AgentTurnEndFrame,
  type BuyingErrorFrame,
  type CancelStepFrame,
  type DeviceDelivery,
  type TaskStartGranted,
  type TaskStartRequest,
  type TaskStateFrame,
  type ToolResultAck,
} from '../agent-contracts';
import type { DirectAttachment } from './attachment';
import { isUuid } from './request';

export const DIRECT_PROTOCOL = 1;
export const MAX_DIRECT_FRAME_BYTES = 64 * 1024;

export const CLOSE_AUTH_EXPIRED = 4401;
export const CLOSE_NOT_OWNER = 4403;
export const CLOSE_RESUME_TIMEOUT = 4408;
export const CLOSE_INVALID_FRAME = 1008;
export const CLOSE_TOO_MUCH = 1009;

const MAX_TEXT_UNITS = 8000;
const MAX_TEXT_BLOCKS = 16;
const MAX_MENTIONS = 10;
const MAX_MENTION_ID = 256;
const MAX_MENTION_LABEL = 300;
const MAX_TOOL_USE_ID = 128;

export interface DirectTextBlock {
  type: 'text';
  text: string;
}

export interface DirectMentionItem {
  id: string;
  type: 'product' | 'category';
  label: string;
}

export interface DirectMentionsBlock {
  type: 'mentions';
  v: 1;
  items: DirectMentionItem[];
}

export type DirectUserBlock = DirectTextBlock | DirectMentionsBlock;

export type DirectClientFrame =
  | { type: 'resume'; last_seq: number; turn_id?: string; agent?: AgentHello }
  | { type: 'user_msg'; turn_id: string; content: DirectUserBlock[] }
  | { type: 'tool_result'; turn_id: string; tool_use_id: string; content: unknown[]; agent?: unknown }
  | { type: 'abort'; turn_id: string }
  | { type: 'heartbeat'; task_id: string }
  | TaskStartRequest;

export interface ParseOptions {
  /** BUYING_AGENT_ENABLED is on in this environment. */
  gate: boolean;
  /** This socket negotiated a matching contract. */
  ready: boolean;
}

const V1_ONLY: ParseOptions = { gate: false, ready: false };

export type DirectParseResult =
  | { ok: true; frame: DirectClientFrame }
  | { ok: false; close: typeof CLOSE_INVALID_FRAME | typeof CLOSE_TOO_MUCH; message: string };

export type DirectTurnStatus = 'not_found' | 'pending' | 'running' | 'waiting_input' | 'completed' | 'failed';

export type DirectErrorCode =
  | 'invalid_frame'
  | 'invalid_cursor'
  | 'turn_conflict'
  | 'resume_pending'
  | 'tool_pending'
  | 'rate_limited'
  | 'unknown_chat'
  | 'internal_error'
  | 'turn_busy'
  | 'stop_refused';

export type DirectServerFrame =
  | { type: 'session_ready'; protocol: 1; connection_id: string; expires_at: number; agent?: AgentAdvertisement }
  | { type: 'resume_begin'; after_seq: number }
  | {
      type: 'resume_complete';
      replayed_through: number;
      resume_seq: number;
      turn: { turn_id: string; status: DirectTurnStatus } | null;
    }
  | { type: 'turn_end'; turn_id: string; seq: number; resume_seq: number }
  | { type: 'block_end'; seq: number; block: DirectUserBlock }
  | { type: 'error'; code: DirectErrorCode; message: string; turn_id?: string }
  | { type: 'abort_ack'; turn_id: string; state: 'stopping' | 'ended' | 'unknown' };

export type AgentWireFrame =
  | DeviceDelivery | ToolResultAck | BuyingErrorFrame | AgentTurnEndFrame | AgentResumeComplete | CancelStepFrame | TaskStateFrame | TaskStartGranted;
export type OutboundFrame = ServerFrame | DirectServerFrame | AgentWireFrame;

export function sessionReadyFrame(att: DirectAttachment): DirectServerFrame {
  return { type: 'session_ready', protocol: DIRECT_PROTOCOL, connection_id: att.connection_id, expires_at: att.expires_at };
}

export function directError(code: DirectErrorCode, message: string, turnId?: string): DirectServerFrame {
  return turnId === undefined ? { type: 'error', code, message } : { type: 'error', code, message, turn_id: turnId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[] = allowed): boolean {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key)) && required.every((key) => keys.includes(key));
}

function invalid(message: string): DirectParseResult {
  return { ok: false, close: CLOSE_INVALID_FRAME, message };
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function parseResume(frame: Record<string, unknown>): DirectParseResult {
  if (!hasOnlyKeys(frame, ['type', 'last_seq', 'turn_id'], ['type', 'last_seq'])) return invalid('resume has unknown fields');
  const lastSeq = frame['last_seq'];
  if (typeof lastSeq !== 'number' || !Number.isSafeInteger(lastSeq) || lastSeq < 0) {
    return invalid('resume.last_seq must be a whole number of 0 or more');
  }
  const turnId = frame['turn_id'];
  if (turnId === undefined) return { ok: true, frame: { type: 'resume', last_seq: lastSeq } };
  if (typeof turnId !== 'string' || !isUuid(turnId)) return invalid('resume.turn_id must be a uuid');
  return { ok: true, frame: { type: 'resume', last_seq: lastSeq, turn_id: turnId } };
}

function parseMentions(block: Record<string, unknown>): DirectMentionsBlock | string {
  if (!hasOnlyKeys(block, ['type', 'v', 'items']) || block['v'] !== 1) return 'mentions block has the wrong shape';
  const items = block['items'];
  if (!Array.isArray(items) || items.length > MAX_MENTIONS) return 'a message can have 10 mentions at most';
  const seen = new Set<string>();
  const kept: DirectMentionItem[] = [];
  for (const item of items) {
    if (!isRecord(item) || !hasOnlyKeys(item, ['id', 'type', 'label'])) return 'a mention has the wrong shape';
    const { id, type, label } = item;
    if (type !== 'product' && type !== 'category') return 'a mention type must be product or category';
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_MENTION_ID) return 'a mention id is not valid';
    if (typeof label !== 'string' || label.length === 0 || label.length > MAX_MENTION_LABEL) return 'a mention label is not valid';
    const key = `${type}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ id, type, label });
  }
  return { type: 'mentions', v: 1, items: kept };
}

function parseUserMsg(frame: Record<string, unknown>): DirectParseResult {
  if (!hasOnlyKeys(frame, ['type', 'turn_id', 'content'])) return invalid('user_msg has unknown fields');
  const turnId = frame['turn_id'];
  if (typeof turnId !== 'string' || !isUuid(turnId)) return invalid('user_msg.turn_id must be a uuid');
  const content = frame['content'];
  if (!Array.isArray(content)) return invalid('user_msg.content must be an array');
  const blocks: DirectUserBlock[] = [];
  let textBlocks = 0;
  let units = 0;
  let hasWords = false;
  let mentionBlocks = 0;
  for (const block of content) {
    if (!isRecord(block)) return invalid('a content block is not an object');
    if (block['type'] === 'text') {
      const text = block['text'];
      if (!hasOnlyKeys(block, ['type', 'text']) || typeof text !== 'string') return invalid('a text block has the wrong shape');
      textBlocks += 1;
      units += text.length;
      if (text.trim().length > 0) hasWords = true;
      blocks.push({ type: 'text', text });
      continue;
    }
    if (block['type'] === 'mentions') {
      mentionBlocks += 1;
      if (mentionBlocks > 1) return invalid('a message can have one mentions block');
      const mentions = parseMentions(block);
      if (typeof mentions === 'string') return invalid(mentions);
      blocks.push(mentions);
      continue;
    }
    // Spec 1 section 10: a user message carries text and mentions only.
    return invalid('a user message accepts text and mentions blocks only');
  }
  if (textBlocks === 0 || !hasWords) return invalid('a user message needs text');
  if (textBlocks > MAX_TEXT_BLOCKS) return invalid('a user message can have 16 text blocks at most');
  if (units > MAX_TEXT_UNITS) return invalid('a user message can have 8,000 characters at most');
  return { ok: true, frame: { type: 'user_msg', turn_id: turnId, content: blocks } };
}

function parseToolResult(frame: Record<string, unknown>, ready: boolean): DirectParseResult {
  // Node 06 section 9.1: only a negotiated socket sends the agent identity. Admission checks its shape.
  const allowed = ready ? ['type', 'turn_id', 'tool_use_id', 'content', 'agent'] : ['type', 'turn_id', 'tool_use_id', 'content'];
  if (!hasOnlyKeys(frame, allowed, ['type', 'turn_id', 'tool_use_id', 'content'])) return invalid('tool_result has unknown fields');
  const turnId = frame['turn_id'];
  const toolUseId = frame['tool_use_id'];
  const content = frame['content'];
  if (typeof turnId !== 'string' || !isUuid(turnId)) return invalid('tool_result.turn_id must be a uuid');
  if (typeof toolUseId !== 'string' || toolUseId.length === 0 || toolUseId.length > MAX_TOOL_USE_ID) {
    return invalid('tool_result.tool_use_id is not valid');
  }
  if (!Array.isArray(content)) return invalid('tool_result.content must be an array');
  const agent = frame['agent'];
  return { ok: true, frame: { type: 'tool_result', turn_id: turnId, tool_use_id: toolUseId, content, ...(agent === undefined ? {} : { agent }) } };
}

/**
 * Spec 1 section 10. The caller closes the socket with the close code of a failure.
 * Node 06 section 9.1: the negotiated fields parse only behind the gate, and only on a ready socket.
 */
export function parseDirectClientFrame(raw: string | ArrayBuffer, options: ParseOptions = V1_ONLY): DirectParseResult {
  if (typeof raw !== 'string') return invalid('the direct route accepts text frames only');
  // A UTF-16 unit takes at least one UTF-8 byte, so a long string fails before the encode.
  if (raw.length > MAX_DIRECT_FRAME_BYTES || byteLength(raw) > MAX_DIRECT_FRAME_BYTES) {
    return { ok: false, close: CLOSE_TOO_MUCH, message: 'the frame is larger than 64 KiB' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid('the frame is not JSON');
  }
  if (!isRecord(parsed)) return invalid('the frame is not an object');
  switch (parsed['type']) {
    case 'resume': {
      if ('agent' in parsed) {
        if (!options.gate) return invalid('resume has unknown fields');
        const checked = parseContract('AgentResume', parsed);
        if (!checked.ok) return invalid('resume.agent is not valid');
        const value = checked.value as { last_seq: number; turn_id?: string; agent: AgentHello };
        return { ok: true, frame: { type: 'resume', last_seq: value.last_seq, ...(value.turn_id === undefined ? {} : { turn_id: value.turn_id }), agent: value.agent } };
      }
      return parseResume(parsed);
    }
    case 'user_msg':
      return parseUserMsg(parsed);
    case 'heartbeat': {
      if (!options.ready) return invalid('this frame type is not accepted on the direct route');
      const checked = parseContract('HeartbeatFrame', parsed);
      return checked.ok ? { ok: true, frame: { type: 'heartbeat', task_id: (checked.value as { task_id: string }).task_id } } : invalid('heartbeat is not valid');
    }
    case 'task_start': {
      if (!options.ready) return invalid('this frame type is not accepted on the direct route');
      const checked = parseContract('TaskStartRequest', parsed);
      return checked.ok ? { ok: true, frame: checked.value as TaskStartRequest } : invalid('task_start is not valid');
    }
    case 'tool_result':
      return parseToolResult(parsed, options.ready);
    case 'abort': {
      const checked = parseContract('AbortFrame', parsed);
      if (!checked.ok) return invalid('abort is not valid');
      return { ok: true, frame: { type: 'abort', turn_id: checked.value.turn_id } };
    }
    default:
      return invalid('this frame type is not accepted on the direct route');
  }
}
