import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { dispatchInternalTool, type DispatchCtx } from '../../src/llm/tool_loop';
import type { ToolUseBlock } from '../../src/llm/translator';

describe('dispatchInternalTool', () => {
  it('routes get_chat_state to local SQL', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-1'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'tool-loop-chat-1', 'u1', '{"primary_goal":"energy"}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      const block: ToolUseBlock = { type: 'tool_use', id: 'tu1', name: 'get_chat_state', input: {} };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: ctx.storage,
        user_id: 'u1',
        chat_id: 'tool-loop-chat-1',
        turn_id: 'turn-1',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.result).toMatchObject({ primary_goal: 'energy' });
      }
    });
  });

  it('routes update_chat_state to local SQL with merge', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-2'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'tool-loop-chat-2', 'u2', '{}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      const block: ToolUseBlock = {
        type: 'tool_use',
        id: 'tu2',
        name: 'update_chat_state',
        input: { updates: { primary_goal: 'sleep', category_in_focus: 'magnesium' } },
      };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: ctx.storage,
        user_id: 'u2',
        chat_id: 'tool-loop-chat-2',
        turn_id: 'turn-2',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);
      const row = ctx.storage.sql.exec('SELECT state_json FROM chat_meta WHERE id=1').one();
      const state = JSON.parse(String(row['state_json'])) as Record<string, unknown>;

      expect(result.ok).toBe(true);
      expect(state.primary_goal).toBe('sleep');
      expect(state.category_in_focus).toBe('magnesium');
    });
  });

  it('soft-error wraps unknown internal tool names', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-3'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const block: ToolUseBlock = { type: 'tool_use', id: 'tu3', name: 'not_a_real_tool', input: {} };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: ctx.storage,
        user_id: 'u3',
        chat_id: 'tool-loop-chat-3',
        turn_id: 'turn-3',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/unknown.*tool/i);
      }
    });
  });

  it('routes lookup_supplement_facts to RAG stub', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-4'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const block: ToolUseBlock = {
        type: 'tool_use',
        id: 'tu4',
        name: 'lookup_supplement_facts',
        input: { query: 'is creatine safe?' },
      };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: ctx.storage,
        user_id: 'u4',
        chat_id: 'tool-loop-chat-4',
        turn_id: 'turn-4',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.result).toMatchObject({ text: expect.stringMatching(/Plan 4/) });
      }
    });
  });
});
