import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { dispatchInternalTool, runTurn, type DispatchCtx } from '../../src/llm/tool_loop';
import type { ToolUseBlock } from '../../src/llm/translator';
import type { ServerFrame } from '../../src/wire/frames';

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

describe('runTurn — error envelope', () => {
  it('emits error{internal_error} + turn_end when the trigger row is missing', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('rt-missing-trigger'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'rt-missing-trigger', 'u', '{}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'rt-missing-trigger' });

      const out: ServerFrame[] = [];
      const orig = server.send.bind(server);
      server.send = ((msg: string | ArrayBuffer | ArrayBufferView) => {
        if (typeof msg === 'string') out.push(JSON.parse(msg) as ServerFrame);
        return orig(msg);
      }) as typeof server.send;

      await runTurn(ctx, env, 'nonexistent-turn-id', 'u', 'rt-missing-trigger', 'turn');

      expect(out.map((frame) => frame.type)).toEqual(['error', 'turn_end']);
      const errFrame = out.find((frame) => frame.type === 'error');
      expect(errFrame).toMatchObject({
        type: 'error',
        code: 'internal_error',
        turn_id: 'nonexistent-turn-id',
      });
      const endFrame = out.find((frame) => frame.type === 'turn_end');
      expect(endFrame).toMatchObject({
        type: 'turn_end',
        turn_id: 'nonexistent-turn-id',
        seq: 0,
      });
    });
  });

  it('emits turn_begin + turn_end for an existing trigger when the loop stub succeeds', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('rt-existing-trigger'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'rt-existing-trigger', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 'trigger-1')`,
        JSON.stringify([{ type: 'text', text: 'hello' }]),
        now,
      );
      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'rt-existing-trigger' });

      const out: ServerFrame[] = [];
      const orig = server.send.bind(server);
      server.send = ((msg: string | ArrayBuffer | ArrayBufferView) => {
        if (typeof msg === 'string') out.push(JSON.parse(msg) as ServerFrame);
        return orig(msg);
      }) as typeof server.send;

      await runTurn(ctx, env, 'trigger-1', 'u', 'rt-existing-trigger', 'turn');

      expect(out).toEqual([
        { type: 'turn_begin', turn_id: 'trigger-1', seq: 1 },
        { type: 'turn_end', turn_id: 'trigger-1', seq: 1 },
      ]);
    });
  });
});
