import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';

describe('ChatDO idempotency', () => {
  it('handleToolResult dedup: second insert with same turn_id is no-op', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('idem-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'idem-1', 'u', '{}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at)
         VALUES (1, 'assistant', ?, ?)`,
        JSON.stringify([{ type: 'tool_use', id: 'tu', name: 'show_multiple_choice_questions', input: {} }]),
        Date.now(),
      );

      const { 0: _client, 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'idem-1' });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'tool_result',
        turn_id: 'tr-1',
        tool_use_id: 'tu',
        content: [{ type: 'text', text: 'first' }],
      }));

      const rowsAfterFirst = ctx.storage.sql.exec(
        'SELECT seq, content_json FROM messages WHERE turn_id = ?',
        'tr-1',
      ).toArray();
      expect(rowsAfterFirst).toHaveLength(1);

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'tool_result',
        turn_id: 'tr-1',
        tool_use_id: 'tu',
        content: [{ type: 'text', text: 'second' }],
      }));

      const rowsAfterSecond = ctx.storage.sql.exec(
        'SELECT seq, content_json FROM messages WHERE turn_id = ?',
        'tr-1',
      ).toArray();
      expect(rowsAfterSecond).toHaveLength(1);

      const stored = JSON.parse(String(rowsAfterSecond[0]!['content_json'])) as Array<{ text?: string }>;
      expect(stored[0]!.text).toBe('first');
    });
  });
});
