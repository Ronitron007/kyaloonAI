// Internal tools: get_user_profile and update_user_profile.
// User facts live in UserDO; agent-inferred updates stage in chat state first.

import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import type { Profile } from '../database/schemas/user';
import { chatMeta } from '../database/schemas/chat';
import { applyChatStateUpdate, EMPTY_CHAT_STATE, type ChatStateRecord } from './chat_state';

type GetProfileResult =
  | { ok: true; profile: Profile }
  | { ok: false; reason: string };

type UserStub = {
  getProfile(user_id?: string): Promise<GetProfileResult>;
  updateProfile(patch: Record<string, unknown>, by_chat_id?: string): Promise<Profile>;
};

export type UserProfileRecord = Record<string, unknown>;

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(text) as unknown;
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function unwrapProfile(profile: Profile): UserProfileRecord {
  return {
    ...parseJsonObject(profile.data_json),
    last_updated_at: profile.last_updated_at,
    last_updated_by: profile.last_updated_by,
  };
}

export async function getUserProfile(
  stub: UserStub,
  user_id: string,
): Promise<UserProfileRecord> {
  const result = await stub.getProfile(user_id);
  if (!result.ok) {
    throw new Error(`getUserProfile failed: ${result.reason}`);
  }
  return unwrapProfile(result.profile);
}

export async function updateUserProfile(
  ctx: {
    userStub: UserStub;
    chat_id: string;
    storage?: DurableObjectStorage;
  },
  input: { updates: Record<string, unknown>; source: 'user' | 'agent_inferred' },
): Promise<{ profile: UserProfileRecord; chat_state_changed: boolean }> {
  if (input.source === 'user') {
    const profile = await ctx.userStub.updateProfile(input.updates, ctx.chat_id);
    return { profile: unwrapProfile(profile), chat_state_changed: false };
  }

  if (ctx.storage === undefined) {
    throw new Error('updateUserProfile source=agent_inferred requires DurableObjectStorage');
  }

  const db = drizzle(ctx.storage);
  const rows = db
    .select({ state_json: chatMeta.state_json })
    .from(chatMeta)
    .where(eq(chatMeta.id, 1))
    .limit(1)
    .all();

  const current: ChatStateRecord = rows.length > 0
    ? { ...EMPTY_CHAT_STATE, ...parseJsonObject(rows[0]!.state_json) }
    : { ...EMPTY_CHAT_STATE };

  const merged = applyChatStateUpdate(current, {
    pending_profile_updates: input.updates,
  });

  db
    .update(chatMeta)
    .set({ state_json: JSON.stringify(merged) })
    .where(eq(chatMeta.id, 1))
    .run();

  const profileResult = await ctx.userStub.getProfile();
  if (!profileResult.ok) {
    throw new Error(`getUserProfile after pending stage failed: ${profileResult.reason}`);
  }

  return { profile: unwrapProfile(profileResult.profile), chat_state_changed: true };
}
