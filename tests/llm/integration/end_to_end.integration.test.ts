import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../../src/database/chat-store';
import { runTurn, type ClaimedRun } from '../../../src/llm/tool_loop';
import type { ServerFrame } from '../../../src/wire/frames';

function captureSend(server: WebSocket, out: ServerFrame[]): void {
  const orig = server.send.bind(server);
  server.send = ((msg: string | ArrayBuffer | ArrayBufferView) => {
    if (typeof msg === 'string') out.push(JSON.parse(msg) as ServerFrame);
    return orig(msg);
  }) as typeof server.send;
}

function textFromAssistantContent(contentJson: string): string {
  const blocks = JSON.parse(contentJson) as Array<{ type: string; text?: string }>;
  return blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text!)
    .join('');
}


/** Node 07: runTurn takes a claimed run. */
function claimRun(ctx: DurableObjectState, turnId: string, userId: string, chatId: string): ClaimedRun {
  const store = new ChatStore(ctx.storage);
  store.createPendingTurnRun({ turn_id: turnId, user_id: userId, chat_id: chatId, now: Date.now() });
  const run = store.claimNextRunnable(Date.now());
  if (run === undefined) throw new Error('no claim');
  return { turn_id: run.turn_id, user_id: run.user_id, chat_id: run.chat_id, lease_generation: run.lease_generation };
}

describe('Kimi K2.6 end-to-end (real binding)', () => {
  it('hello -> assistant text response', async () => {
    const now = Date.now();
    const chatId = `int-hello-${now}`;
    const userId = `int-user-${now}`;
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId));

    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, ?, ?, '{}', ?, ?)`,
        chatId,
        userId,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName(userId)).getProfile(userId);
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 'int-t1')`,
        JSON.stringify([{ type: 'text', text: 'Just say "hello" - one word.' }]),
        now,
      );

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: userId, chat_id: chatId });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await runTurn(ctx, env, claimRun(ctx, 'int-t1', userId, chatId));

      const types = frames.map((frame) => frame.type);
      expect(types).toContain('turn_begin');
      // Node 07: ChatDO sends turn_end after it stores the outcome. runTurn sends block_end.
      expect(types).toContain('block_end');
      expect(types.some((type) => type === 'delta' || type === 'block_end')).toBe(true);

      const asst = ctx.storage.sql.exec(
        "SELECT content_json FROM messages WHERE role='assistant' ORDER BY seq DESC LIMIT 1",
      ).one();
      expect(textFromAssistantContent(String(asst['content_json'])).toLowerCase()).toMatch(/hello/);
    });
  }, 60_000);

  it('product search -> frontend tool_use frame emitted', async () => {
    const now = Date.now();
    const chatId = `int-search-${now}`;
    const userId = `int-user-search-${now}`;
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId));

    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
        chatId,
        userId,
        JSON.stringify({
          primary_goal: 'energy',
          category_in_focus: 'creatine',
          constraints: { form: 'powder', third_party_tested: true, vegetarian: true },
          budget_max: 2000,
        }),
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName(userId)).getProfile(userId);
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 'int-search-t1')`,
        JSON.stringify([{ type: 'text', text: 'Show me top creatine options.' }]),
        now,
      );

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: userId, chat_id: chatId });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await runTurn(ctx, env, claimRun(ctx, 'int-search-t1', userId, chatId));

      expect(frames.filter((frame) => frame.type === 'tool_use').length).toBeGreaterThan(0);
    });
  }, 90_000);

  it('reasoning_content usually streams before content', async () => {
    const now = Date.now();
    const chatId = `int-order-${now}`;
    const userId = `int-order-user-${now}`;
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId));

    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, ?, ?, '{}', ?, ?)`,
        chatId,
        userId,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName(userId)).getProfile(userId);
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 'int-order-t')`,
        JSON.stringify([{ type: 'text', text: 'Briefly explain: is creatine safe?' }]),
        now,
      );

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: userId, chat_id: chatId });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await runTurn(ctx, env, claimRun(ctx, 'int-order-t', userId, chatId));

      const firstDelta = frames.find((frame) => frame.type === 'delta');
      if (firstDelta?.type === 'delta') {
        expect(firstDelta.block.type).toBe('thinking');
      }
    });
  }, 60_000);
});
