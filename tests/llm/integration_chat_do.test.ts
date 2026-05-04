import { describe, it, expect, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { ServerFrame } from '../../src/wire/frames';

function fakeKimiStream(text: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${JSON.stringify({
        choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }],
      })}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

function captureSend(server: WebSocket, out: ServerFrame[]): void {
  const orig = server.send.bind(server);
  server.send = ((msg: string | ArrayBuffer | ArrayBufferView) => {
    if (typeof msg === 'string') out.push(JSON.parse(msg) as ServerFrame);
    return orig(msg);
  }) as typeof server.send;
}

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
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => (
        fakeKimiStream('ok') as unknown as Awaited<ReturnType<typeof env.AI.run>>
      ));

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
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(aiSpy).toHaveBeenCalledTimes(1);
      aiSpy.mockRestore();
    });
  });
});

function attachmentRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

describe('ws attachment thinking_strategy', () => {
  it('reads ?thinking_strategy=last from URL into attachment', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('attach-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const req = new Request(
        'http://chat-do/ws?user_id=u&chat_id=attach-1&thinking_strategy=last',
        { headers: { Upgrade: 'websocket' } },
      );

      const resp = await instance.fetch(req);

      expect(resp.status).toBe(101);
      const att = attachmentRecord(ctx.getWebSockets()[0]!.deserializeAttachment());
      expect(att.user_id).toBe('u');
      expect(att.chat_id).toBe('attach-1');
      expect(att.thinking_strategy).toBe('last');
    });
  });

  it('omits thinking_strategy from attachment when not in URL', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('attach-2'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const req = new Request(
        'http://chat-do/ws?user_id=u&chat_id=attach-2',
        { headers: { Upgrade: 'websocket' } },
      );

      const resp = await instance.fetch(req);

      expect(resp.status).toBe(101);
      const att = attachmentRecord(ctx.getWebSockets()[0]!.deserializeAttachment());
      expect(att.thinking_strategy).toBeUndefined();
    });
  });

  it('drops invalid thinking_strategy values', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('attach-3'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const req = new Request(
        'http://chat-do/ws?user_id=u&chat_id=attach-3&thinking_strategy=garbage',
        { headers: { Upgrade: 'websocket' } },
      );

      const resp = await instance.fetch(req);

      expect(resp.status).toBe(101);
      const att = attachmentRecord(ctx.getWebSockets()[0]!.deserializeAttachment());
      expect(att.thinking_strategy).toBeUndefined();
    });
  });
});

describe('ChatDO wires runTurn into handlers (Plan 3 dispatch)', () => {
  it('handleUserMsg dispatches runTurn on real insert', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wire-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'wire-1', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => (
        fakeKimiStream('pong') as unknown as Awaited<ReturnType<typeof env.AI.run>>
      ));

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'wire-1' });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'tw1',
        content: [{ type: 'text', text: 'ping' }],
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(aiSpy).toHaveBeenCalled();
      const rows = ctx.storage.sql.exec(
        "SELECT seq, role FROM messages WHERE role='assistant'",
      ).toArray();
      expect(rows).toHaveLength(1);

      aiSpy.mockRestore();
    });
  });

  it('handleUserMsg dedup-hit does NOT call env.AI.run', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wire-2'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'wire-2', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 'tw2')`,
        JSON.stringify([{ type: 'text', text: 'first' }]),
        now,
      );
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        throw new Error('should not be called on dedup');
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'wire-2' });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'tw2',
        content: [{ type: 'text', text: 'retry' }],
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(aiSpy).not.toHaveBeenCalled();
      aiSpy.mockRestore();
    });
  });

  it('handleToolResult dispatches runTurn on real insert', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wire-3'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'wire-3', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-orig')`,
        JSON.stringify([{ type: 'text', text: 'show me MCQ' }]),
        now,
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at)
         VALUES (2, 'assistant', ?, ?)`,
        JSON.stringify([{
          type: 'tool_use',
          id: 'tu1',
          name: 'show_multiple_choice_questions',
          input: { questions: [] },
        }]),
        now,
      );
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => (
        fakeKimiStream('thanks') as unknown as Awaited<ReturnType<typeof env.AI.run>>
      ));

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'wire-3' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'tool_result',
        turn_id: 'tr-1',
        tool_use_id: 'tu1',
        content: [{ type: 'text', text: 'user picked option A' }],
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(aiSpy).toHaveBeenCalled();
      expect(frames.some((frame) => frame.type === 'turn_end')).toBe(true);
      aiSpy.mockRestore();
    });
  });
});

describe('Mid-stream disconnect — resume replay matches dropped frames', () => {
  it('emits all frames at iterSeq after WS closes; resume replays at same seq', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('disconnect-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'disconnect-1', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');

      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        const enc = new TextEncoder();
        const chunks = [
          JSON.stringify({ choices: [{ delta: { role: 'assistant', reasoning_content: 'r1' }, finish_reason: null, index: 0 }] }),
          JSON.stringify({ choices: [{ delta: { reasoning_content: ' r2' }, finish_reason: null, index: 0 }] }),
          JSON.stringify({ choices: [{ delta: { content: 'hello' }, finish_reason: null, index: 0 }] }),
          JSON.stringify({ choices: [{ delta: { content: ' world' }, finish_reason: null, index: 0 }] }),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] }),
        ];
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(enc.encode(`data: ${chunk}\n\n`));
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }) as unknown as Awaited<ReturnType<typeof env.AI.run>>;
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'disconnect-1' });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'td1',
        content: [{ type: 'text', text: 'ping' }],
      }));

      await new Promise((resolve) => setTimeout(resolve, 10));
      server.close(1000, 'test disconnect');
      await new Promise((resolve) => setTimeout(resolve, 200));

      const asstRow = ctx.storage.sql.exec(
        "SELECT seq, content_json FROM messages WHERE role='assistant' ORDER BY seq DESC LIMIT 1",
      ).one();
      const blocks = JSON.parse(String(asstRow['content_json'])) as Array<Record<string, unknown>>;
      expect(blocks).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'thinking', thinking: 'r1 r2' }),
        expect.objectContaining({ type: 'text', text: 'hello world' }),
      ]));
      expect(Number(asstRow['seq'])).toBe(2);

      const { 1: server2 } = new WebSocketPair();
      ctx.acceptWebSocket(server2);
      server2.serializeAttachment({ user_id: 'u', chat_id: 'disconnect-1' });
      const replayed: ServerFrame[] = [];
      captureSend(server2, replayed);

      await instance.webSocketMessage(server2, JSON.stringify({ type: 'resume', last_seq: 1 }));

      const replayedBlockEnds = replayed.filter((frame) => frame.type === 'block_end');
      expect(replayedBlockEnds.length).toBeGreaterThan(0);
      for (const frame of replayedBlockEnds) {
        expect(frame.seq).toBe(2);
      }

      aiSpy.mockRestore();
    });
  });
});
