// Verbatim port of lambda_function.py:_classify_user_confirmation.
// First-word match against fixed token sets.

import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { chatMeta } from '../database/schemas/chat';
import type { ContentBlock } from './translator';
import { SETUP_CALL_TIMEOUT_MS, boundedAwait } from './bounded';
import { logEvent } from './log';

const AFFIRM_TOKENS = new Set([
  'yes',
  'yep',
  'yeah',
  'correct',
  'right',
  'confirm',
  'true',
  'ok',
  'okay',
]);

const NEGATE_TOKENS = new Set([
  'no',
  'nope',
  'wrong',
  'incorrect',
  'false',
  'not',
]);

export type Confirmation = 'affirm' | 'negate' | null;

export function classifyConfirmation(text: string): Confirmation {
  const lowered = text.trim().toLowerCase();
  if (lowered.length === 0) return null;

  const firstWordRaw = lowered.split(/\s+/)[0];
  if (firstWordRaw === undefined) return null;

  const firstWord = firstWordRaw.replace(/[.!,?]+$/, '');
  if (AFFIRM_TOKENS.has(firstWord)) return 'affirm';
  if (NEGATE_TOKENS.has(firstWord)) return 'negate';

  return null;
}

export interface TriggerRow {
  role: 'user' | 'assistant';
  content_json: string;
}

function parseObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(text) as unknown;
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function pendingUpdates(state: Record<string, unknown>): Record<string, unknown> {
  const pending = state['pending_profile_updates'];
  if (pending !== null && typeof pending === 'object' && !Array.isArray(pending)) {
    return pending as Record<string, unknown>;
  }
  return {};
}

export async function maybePromotePending(
  ctx: DurableObjectState,
  env: Env,
  triggerRow: TriggerRow,
  user_id: string,
  chat_id: string,
  timeoutMs = SETUP_CALL_TIMEOUT_MS,
): Promise<void> {
  if (triggerRow.role !== 'user') return;

  let blocks: ContentBlock[];
  try {
    blocks = JSON.parse(triggerRow.content_json) as ContentBlock[];
  } catch {
    return;
  }

  const textBlocks = blocks.filter((block): block is Extract<ContentBlock, { type: 'text' }> => (
    block.type === 'text'
  ));
  if (textBlocks.length === 0) return;

  const db = drizzle(ctx.storage);
  const rows = db
    .select({ state_json: chatMeta.state_json })
    .from(chatMeta)
    .where(eq(chatMeta.id, 1))
    .limit(1)
    .all();
  const state = rows.length > 0 ? parseObject(rows[0]!.state_json) : {};
  const pending = pendingUpdates(state);
  if (Object.keys(pending).length === 0) return;

  const intent = classifyConfirmation(textBlocks.map((block) => block.text).join(' '));
  if (intent === null) return;

  if (intent === 'affirm') {
    const userStub = env.USER_DO.get(env.USER_DO.idFromName(user_id));
    const sent = await boundedAwait(userStub.updateProfile(pending, chat_id), { timeoutMs });
    if (sent.kind === 'timeout') {
      // Node 07 spec 9.2: a hung UserDO call cannot hold the run. The updates stay pending for a later turn.
      logEvent('pending_promoted', { chat_id, user_id, outcome: 'timeout', count: Object.keys(pending).length });
      return;
    }
  }

  state['pending_profile_updates'] = {};
  db
    .update(chatMeta)
    .set({ state_json: JSON.stringify(state) })
    .where(eq(chatMeta.id, 1))
    .run();

  logEvent('pending_promoted', { chat_id, user_id, outcome: intent, count: Object.keys(pending).length });
}
