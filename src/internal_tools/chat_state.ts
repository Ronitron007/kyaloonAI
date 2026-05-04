// Internal tools: get_chat_state and update_chat_state.
// applyChatStateUpdate is the canonical merge algorithm from the Lambda path.

import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { chatMeta } from '../database/schemas/chat';

export interface ChatStateRecord extends Record<string, unknown> {
  primary_goal: string | null;
  secondary_goals: string[];
  category_in_focus: string | null;
  budget_min: number | null;
  budget_max: number | null;
  constraints: Record<string, unknown>;
  asked_questions: string[];
  shown_product_ids: string[];
  pending_profile_updates: Record<string, unknown>;
  scratch_notes: string;
}

export const EMPTY_CHAT_STATE: ChatStateRecord = {
  primary_goal: null,
  secondary_goals: [],
  category_in_focus: null,
  budget_min: null,
  budget_max: null,
  constraints: {},
  asked_questions: [],
  shown_product_ids: [],
  pending_profile_updates: {},
  scratch_notes: '',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * Canonical chat-state merge algorithm:
 * unknown keys skip; list+list dedup-append-cap-20; object+object shallow-merge;
 * everything else replaces.
 */
export function applyChatStateUpdate(
  current: ChatStateRecord,
  updates: Record<string, unknown>,
): ChatStateRecord {
  const merged: ChatStateRecord = { ...current };

  for (const [key, value] of Object.entries(updates)) {
    if (!(key in current)) continue;

    const cur = current[key];
    if (Array.isArray(cur) && Array.isArray(value)) {
      const seen = [...cur];
      for (const item of value) {
        const idx = seen.indexOf(item);
        if (idx !== -1) seen.splice(idx, 1);
        seen.push(item);
      }
      merged[key] = seen.slice(-20);
      continue;
    }

    if (isPlainObject(cur) && isPlainObject(value)) {
      merged[key] = { ...cur, ...value };
      continue;
    }

    merged[key] = value;
  }

  return merged;
}

export function getChatState(ctx: { storage: DurableObjectStorage }): ChatStateRecord {
  const db = drizzle(ctx.storage);
  const rows = db
    .select({ state_json: chatMeta.state_json })
    .from(chatMeta)
    .where(eq(chatMeta.id, 1))
    .limit(1)
    .all();

  if (rows.length === 0) return { ...EMPTY_CHAT_STATE };

  const parsed = JSON.parse(rows[0]!.state_json) as Partial<ChatStateRecord>;
  return { ...EMPTY_CHAT_STATE, ...parsed };
}

export function updateChatState(
  ctx: { storage: DurableObjectStorage },
  updates: Record<string, unknown>,
): ChatStateRecord {
  const current = getChatState(ctx);
  const merged = applyChatStateUpdate(current, updates);
  const db = drizzle(ctx.storage);

  db
    .update(chatMeta)
    .set({ state_json: JSON.stringify(merged) })
    .where(eq(chatMeta.id, 1))
    .run();

  return merged;
}
