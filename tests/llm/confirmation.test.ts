import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { classifyConfirmation, maybePromotePending, type TriggerRow } from '../../src/llm/confirmation';

describe('classifyConfirmation', () => {
  it('classifies "yes" as affirm', () => {
    expect(classifyConfirmation('yes')).toBe('affirm');
  });

  it('classifies "yep, that is right" as affirm', () => {
    expect(classifyConfirmation('yep, that is right')).toBe('affirm');
  });

  it('classifies "Yeah." as affirm (capitalization + punctuation)', () => {
    expect(classifyConfirmation('Yeah.')).toBe('affirm');
  });

  it('classifies "no" as negate', () => {
    expect(classifyConfirmation('no')).toBe('negate');
  });

  it('classifies "Nope!" as negate', () => {
    expect(classifyConfirmation('Nope!')).toBe('negate');
  });

  it('returns null for non-affirm/negate text', () => {
    expect(classifyConfirmation('I want creatine please')).toBe(null);
  });

  it('returns null for empty string', () => {
    expect(classifyConfirmation('')).toBe(null);
  });

  it('returns null for whitespace only', () => {
    expect(classifyConfirmation('   ')).toBe(null);
  });

  it('only checks the first word (not "yes" buried mid-sentence)', () => {
    expect(classifyConfirmation('I think yes maybe')).toBe(null);
  });

  it('supports the full Lambda affirm token set', () => {
    for (const token of ['yes', 'yep', 'yeah', 'correct', 'right', 'confirm', 'true', 'ok', 'okay']) {
      expect(classifyConfirmation(token)).toBe('affirm');
    }
  });

  it('supports the full Lambda negate token set', () => {
    for (const token of ['no', 'nope', 'wrong', 'incorrect', 'false', 'not']) {
      expect(classifyConfirmation(token)).toBe('negate');
    }
  });
});

function userTextTrigger(text: string): TriggerRow {
  return {
    role: 'user',
    content_json: JSON.stringify([{ type: 'text', text }]),
  };
}

function pendingStateFromRow(row: Record<string, unknown>): unknown {
  return JSON.parse(String(row['state_json'])).pending_profile_updates;
}

describe('maybePromotePending', () => {
  it('skips when trigger is not user role', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('mpp-1'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'mpp-1', 'u', '{"pending_profile_updates":{"age":30}}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      const triggerRow: TriggerRow = {
        role: 'assistant',
        content_json: JSON.stringify([{ type: 'text', text: 'yes' }]),
      };

      await maybePromotePending(ctx, env, triggerRow, 'u', 'mpp-1');

      const row = ctx.storage.sql.exec('SELECT state_json FROM chat_meta WHERE id=1').one();
      expect(pendingStateFromRow(row)).toEqual({ age: 30 });
    });
  });

  it('skips when trigger has no text blocks', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('mpp-2'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'mpp-2', 'u', '{"pending_profile_updates":{"age":30}}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      const triggerRow: TriggerRow = {
        role: 'user',
        content_json: JSON.stringify([{
          type: 'tool_result',
          tool_use_id: 'tu',
          content: [{ type: 'text', text: 'OK' }],
        }]),
      };

      await maybePromotePending(ctx, env, triggerRow, 'u', 'mpp-2');

      const row = ctx.storage.sql.exec('SELECT state_json FROM chat_meta WHERE id=1').one();
      expect(pendingStateFromRow(row)).toEqual({ age: 30 });
    });
  });

  it('skips when pending is empty', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('mpp-3'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'mpp-3', 'u', '{}', ?, ?)`,
        Date.now(),
        Date.now(),
      );

      await maybePromotePending(ctx, env, userTextTrigger('yes'), 'u', 'mpp-3');
    });
  });

  it('on affirm: commits pending to profile and clears pending', async () => {
    const userId = 'mpp-affirm';
    const chatId = 'chat-affirm';
    const userStub = env.USER_DO.get(env.USER_DO.idFromName(userId));
    await userStub.getProfile(userId);

    const chatStub = env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId));
    await runInDurableObject(chatStub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
        chatId,
        userId,
        JSON.stringify({ pending_profile_updates: { age: 28, gender: 'male' } }),
        Date.now(),
        Date.now(),
      );

      await maybePromotePending(ctx, env, userTextTrigger('yes'), userId, chatId);

      const row = ctx.storage.sql.exec('SELECT state_json FROM chat_meta WHERE id=1').one();
      expect(pendingStateFromRow(row)).toEqual({});
    });

    const profileResult = await userStub.getProfile(userId);
    expect(profileResult.ok).toBe(true);
    if (profileResult.ok) {
      const data = JSON.parse(profileResult.profile.data_json) as Record<string, unknown>;
      expect(data.age).toBe(28);
      expect(data.gender).toBe('male');
    }
  });

  it('on negate: clears pending and leaves profile unchanged', async () => {
    const userId = 'mpp-negate';
    const chatId = 'chat-negate';
    const userStub = env.USER_DO.get(env.USER_DO.idFromName(userId));
    await userStub.getProfile(userId);

    const chatStub = env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId));
    await runInDurableObject(chatStub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
        chatId,
        userId,
        JSON.stringify({ pending_profile_updates: { age: 28 } }),
        Date.now(),
        Date.now(),
      );

      await maybePromotePending(ctx, env, userTextTrigger('no'), userId, chatId);

      const row = ctx.storage.sql.exec('SELECT state_json FROM chat_meta WHERE id=1').one();
      expect(pendingStateFromRow(row)).toEqual({});
    });

    const profileResult = await userStub.getProfile(userId);
    expect(profileResult.ok).toBe(true);
    if (profileResult.ok) {
      const data = JSON.parse(profileResult.profile.data_json) as Record<string, unknown>;
      expect(data.age).toBeUndefined();
    }
  });

  it('on neither: leaves pending unchanged', async () => {
    const userId = 'mpp-noop';
    const chatId = 'chat-noop';
    await env.USER_DO.get(env.USER_DO.idFromName(userId)).getProfile(userId);

    const chatStub = env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId));
    await runInDurableObject(chatStub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
        chatId,
        userId,
        JSON.stringify({ pending_profile_updates: { age: 28 } }),
        Date.now(),
        Date.now(),
      );

      await maybePromotePending(ctx, env, userTextTrigger('maybe'), userId, chatId);

      const row = ctx.storage.sql.exec('SELECT state_json FROM chat_meta WHERE id=1').one();
      expect(pendingStateFromRow(row)).toEqual({ age: 28 });
    });
  });
});
