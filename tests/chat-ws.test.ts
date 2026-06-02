import { describe, it, expect, vi } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';
import type { ChatDO } from '../src/durable-objects/chat';

function upgradeReq(chatId: string, userId: string): Request {
  return new Request(`http://x/?chat_id=${chatId}&user_id=${userId}`, {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
  });
}

// Setup chat_meta directly without going through the WS upgrade (which would attach
// an extra anonymous WS we have no reference to). Tests in this block want exactly
// the WSes they explicitly attach below.
async function setupChat(stub: DurableObjectStub<ChatDO>, chat_id: string, owner_user_id: string): Promise<void> {
  await runInDurableObject(stub, async (_, ctx) => {
    const now = Date.now();
    ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at)
       VALUES (1, ?, ?, ?, ?)`,
      chat_id, owner_user_id, now, now,
    );
  });
}

async function attach(stub: DurableObjectStub<ChatDO>, attachment: { user_id: string; chat_id: string }): Promise<WebSocket> {
  let server: WebSocket | undefined;
  await runInDurableObject(stub, async (_, ctx) => {
    const { 0: _client, 1: s } = new WebSocketPair();
    ctx.acceptWebSocket(s);
    s.serializeAttachment(attachment);
    server = s;
  });
  return server!;
}

function mockAIUnavailable() {
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => {
    throw new Error('synthetic test AI unavailable');
  });
}

function mockAIText(text: string) {
  const enc = new TextEncoder();
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${JSON.stringify({
        choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }],
      })}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }) as unknown as Awaited<ReturnType<typeof env.AI.run>>);
}

async function settleScheduledTurn(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe('ChatDO WS lifecycle handlers (hibernation contract)', () => {
  it('webSocketClose runs cleanly (no throw) — required by spec §5.4', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('lifecycle-1'));
    await setupChat(stub, 'lifecycle-1', 'u-lc');
    const w = await attach(stub, { user_id: 'u-lc', chat_id: 'lifecycle-1' });
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketClose(w, 1000, 'normal closure', true);
    });
  });

  it('webSocketError runs cleanly (no throw) — required by spec §5.4', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('lifecycle-2'));
    await setupChat(stub, 'lifecycle-2', 'u-lc');
    const w = await attach(stub, { user_id: 'u-lc', chat_id: 'lifecycle-2' });
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketError(w, new Error('synthetic test error'));
    });
  });
});

describe('ChatDO WS upgrade + lazy chat_meta init', () => {
  it('returns 101 with a webSocket on upgrade and accepts via hibernation API', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-1'));
    const res = await stub.fetch(upgradeReq('upg-1', 'u-1'));
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeDefined();
  });

  it('lazy-creates chat_meta with chat_id + owner_user_id from the URL', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-2'));
    await stub.fetch(upgradeReq('upg-2', 'u-2'));
    await runInDurableObject(stub, async (_, ctx) => {
      const row = ctx.storage.sql.exec('SELECT * FROM chat_meta WHERE id=1').one();
      expect(row['chat_id']).toBe('upg-2');
      expect(row['owner_user_id']).toBe('u-2');
      expect(Number(row['created_at'])).toBeGreaterThan(0);
    });
  });

  it('a second connect to the same chat does not create a duplicate chat_meta', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-3'));
    await stub.fetch(upgradeReq('upg-3', 'u-3'));
    await stub.fetch(upgradeReq('upg-3', 'u-3-different'));
    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT * FROM chat_meta').toArray();
      expect(rows).toHaveLength(1);
      // Owner is from the FIRST connect (INSERT OR IGNORE).
      expect(rows[0]!['owner_user_id']).toBe('u-3');
    });
  });

  it('mirrors the chat into the user_chats index via UserDO.addChat', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-4'));
    await stub.fetch(upgradeReq('upg-4', 'u-4'));
    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-4'));
    const list = await userStub.listChats();
    expect(list.map((c) => c.chat_id)).toContain('upg-4');
  });

  it('rejects non-upgrade requests with 426', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-5'));
    const res = await stub.fetch(new Request('http://x/?chat_id=upg-5&user_id=u-5'));
    expect(res.status).toBe(426);
  });

  it('rejects upgrade with missing user_id with 400', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-6'));
    const res = await stub.fetch(new Request('http://x/?chat_id=upg-6', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
    }));
    expect(res.status).toBe(400);
  });
});

describe('ChatDO.handleUserMsg', () => {
  it('persists a user message with seq=1 and broadcasts block_end to all attached WSes', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-1'));
    await setupChat(stub, 'um-1', 'u-1');
    const w1 = await attach(stub, { user_id: 'u-1', chat_id: 'um-1' });
    const w2 = await attach(stub, { user_id: 'u-1', chat_id: 'um-1' });

    const sent1: string[] = [];
    const sent2: string[] = [];
    const orig1 = w1.send.bind(w1); w1.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent1.push(String(d)); return orig1(d); }) as typeof w1.send;
    const orig2 = w2.send.bind(w2); w2.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent2.push(String(d)); return orig2(d); }) as typeof w2.send;
    const aiSpy = mockAIUnavailable();

    await runInDurableObject(stub, async (instance, _ctx) => {
      await instance.webSocketMessage(w1, JSON.stringify({
        type: 'user_msg', turn_id: 't-1',
        content: [{ type: 'text', text: 'hello' }],
      }));
    });
    await settleScheduledTurn();

    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec("SELECT * FROM messages WHERE role='user'").toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]!['seq']).toBe(1);
      expect(rows[0]!['role']).toBe('user');
      expect(rows[0]!['turn_id']).toBe('t-1');
      expect(JSON.parse(String(rows[0]!['content_json']))).toEqual([{ type: 'text', text: 'hello' }]);
    });

    // Both WSes (including sender) saw block_end seq=1.
    const parsed1 = sent1.map((s) => JSON.parse(s));
    const parsed2 = sent2.map((s) => JSON.parse(s));
    expect(parsed1.find((f) => f.type === 'block_end' && f.seq === 1)).toBeDefined();
    expect(parsed2.find((f) => f.type === 'block_end' && f.seq === 1)).toBeDefined();
    aiSpy.mockRestore();
  });

  it('assigns monotonic seq across two messages', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-2'));
    await setupChat(stub, 'um-2', 'u-2');
    const w = await attach(stub, { user_id: 'u-2', chat_id: 'um-2' });
    const aiSpy = mockAIUnavailable();
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({ type: 'user_msg', turn_id: 't-a', content: [{type:'text', text:'a'}] }));
      await instance.webSocketMessage(w, JSON.stringify({ type: 'user_msg', turn_id: 't-b', content: [{type:'text', text:'b'}] }));
    });
    await settleScheduledTurn();
    await runInDurableObject(stub, async (_, ctx) => {
      const seqs = ctx.storage.sql.exec("SELECT seq FROM messages WHERE role='user' ORDER BY seq").toArray()
        .map((r) => Number(r['seq']));
      expect(seqs).toHaveLength(2);
      expect(seqs[0]!).toBeLessThan(seqs[1]!);
    });
    aiSpy.mockRestore();
  });

  it('dedupes user_msg with the same turn_id (idempotent)', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-3'));
    await setupChat(stub, 'um-3', 'u-3');
    const w = await attach(stub, { user_id: 'u-3', chat_id: 'um-3' });
    const same = JSON.stringify({ type: 'user_msg', turn_id: 'dup', content: [{type:'text', text:'x'}] });
    const aiSpy = mockAIUnavailable();
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, same);
      await instance.webSocketMessage(w, same);
    });
    await settleScheduledTurn();
    await runInDurableObject(stub, async (_, ctx) => {
      const count = Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM messages WHERE turn_id=?', 'dup').one()['c']);
      expect(count).toBe(1);
    });
    aiSpy.mockRestore();
  });

  it('stores a chat title from the first user text when the chat index has none', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-title-1'));
    await setupChat(stub, 'um-title-1', 'u-title-1');
    const w = await attach(stub, { user_id: 'u-title-1', chat_id: 'um-title-1' });
    const aiSpy = mockAIUnavailable();

    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'user_msg',
        turn_id: 'title-turn-1',
        content: [{ type: 'text', text: '  What magnesium should I take before bed?  ' }],
      }));
    });
    await settleScheduledTurn();

    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-title-1'));
    const list = await userStub.listChats();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      chat_id: 'um-title-1',
      title: 'What magnesium should I take before bed?',
    });
    aiSpy.mockRestore();
  });

  it('stores a chat title from legacy Bedrock-style text blocks', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-title-legacy'));
    await setupChat(stub, 'um-title-legacy', 'u-title-legacy');
    const w = await attach(stub, { user_id: 'u-title-legacy', chat_id: 'um-title-legacy' });
    const aiSpy = mockAIUnavailable();

    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'user_msg',
        turn_id: 'title-turn-legacy',
        content: [{ text: 'Legacy text block still names the chat' }],
      }));
    });
    await settleScheduledTurn();

    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-title-legacy'));
    const list = await userStub.listChats();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      chat_id: 'um-title-legacy',
      title: 'Legacy text block still names the chat',
    });
    aiSpy.mockRestore();
  });

  it('replies with error frame on invalid frame', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-4'));
    await setupChat(stub, 'um-4', 'u-4');
    const w = await attach(stub, { user_id: 'u-4', chat_id: 'um-4' });
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent.push(String(d)); return orig(d); }) as typeof w.send;
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, 'not-json');
    });
    expect(sent.length).toBe(1);
    const f = JSON.parse(sent[0]!);
    expect(f.type).toBe('error');
    expect(f.code).toBe('invalid_frame');
  });
});

describe('ChatDO.handleResume', () => {
  it('replays messages with seq > last_seq in order then emits turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('rs-1'));
    await setupChat(stub, 'rs-1', 'u-r');
    const w = await attach(stub, { user_id: 'u-r', chat_id: 'rs-1' });
    await runInDurableObject(stub, async (_, ctx) => {
      for (const [index, t] of ['a', 'b', 'c'].entries()) {
        ctx.storage.sql.exec(
          `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
           VALUES (?, 'user', ?, ?, ?)`,
          index + 1,
          JSON.stringify([{ type: 'text', text: t }]),
          Date.now(),
          t,
        );
      }
    });
    // Resume from seq=1; should replay 2 + 3 + turn_end with seq=3.
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent.push(String(d)); return orig(d); }) as typeof w.send;
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({ type: 'resume', last_seq: 1 }));
    });
    const frames = sent.map((s) => JSON.parse(s));
    const blockEnds = frames.filter((f) => f.type === 'block_end');
    expect(blockEnds.map((f) => f.seq)).toEqual([2, 3]);
    const turnEnd = frames.find((f) => f.type === 'turn_end');
    expect(turnEnd).toBeDefined();
    expect(turnEnd.seq).toBe(3);
  });

  it('resume with last_seq >= max emits only turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('rs-2'));
    await setupChat(stub, 'rs-2', 'u-r');
    const w = await attach(stub, { user_id: 'u-r', chat_id: 'rs-2' });
    const aiSpy = mockAIUnavailable();
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'user_msg', turn_id: 'only', content: [{type:'text', text:'x'}],
      }));
    });
    await settleScheduledTurn();
    aiSpy.mockRestore();
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent.push(String(d)); return orig(d); }) as typeof w.send;
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({ type: 'resume', last_seq: 5 }));
    });
    const frames = sent.map((s) => JSON.parse(s));
    expect(frames.filter((f) => f.type === 'block_end')).toHaveLength(0);
    const turnEnd = frames.find((f) => f.type === 'turn_end');
    expect(turnEnd).toBeDefined();
  });
});

describe('ChatDO.handleRenderAck', () => {
  it('does not persist model-visible history when no run is waiting for the ack', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('ra-1'));
    await setupChat(stub, 'ra-1', 'u-ra');
    const w = await attach(stub, { user_id: 'u-ra', chat_id: 'ra-1' });
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent.push(String(d)); return orig(d); }) as typeof w.send;

    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({ type: 'render_ack', tool_use_id: 'tu-42' }));
    });

    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT * FROM messages WHERE role=?', 'user').toArray();
      expect(rows).toHaveLength(0);
    });

    // No broadcast; display ack is runtime bookkeeping.
    expect(sent).toEqual([]);
  });
});

describe('ChatDO throttle integration', () => {
  it('emits error frame and skips persist when throttle is hit on user_msg', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('thr-cd-1'));
    await setupChat(stub, 'thr-cd-1', 'u-thr');
    const w = await attach(stub, { user_id: 'u-thr', chat_id: 'thr-cd-1' });
    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-thr'));
    for (let i = 0; i < 100; i++) await userStub.checkThrottle();
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent.push(String(d)); return orig(d); }) as typeof w.send;

    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'user_msg', turn_id: 't-blocked', content: [{type:'text', text:'nope'}],
      }));
    });

    const frames = sent.map((s) => JSON.parse(s));
    const err = frames.find((f) => f.type === 'error');
    expect(err).toBeDefined();
    expect(err.code).toBe('rate_limited');

    // Nothing persisted with this turn_id.
    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT * FROM messages WHERE turn_id=?', 't-blocked').toArray();
      expect(rows).toHaveLength(0);
    });
  });
});

describe('ChatDO.handleToolResult', () => {
  it('treats proxy data tool_result as same-run data and requeues the original turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tr-proxy-data'));
    await setupChat(stub, 'tr-proxy-data', 'u-tr-proxy');
    const w = await attach(stub, { user_id: 'u-tr-proxy', chat_id: 'tr-proxy-data' });
    const aiSpy = mockAIText('done');

    await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, ?)`,
        JSON.stringify([{ type: 'text', text: 'find creatine' }]),
        now,
        'original-turn',
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at)
         VALUES (2, 'assistant', ?, ?)`,
        JSON.stringify([{
          type: 'tool_use',
          id: 'functions.search_products:0',
          name: 'search_products',
          input: { category: 'creatine' },
        }]),
        now,
      );
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (
          turn_id, user_id, chat_id, status, thinking_strategy,
          pending_tool_use_id, attempt_count, created_at, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        'original-turn',
        'u-tr-proxy',
        'tr-proxy-data',
        'waiting_frontend_tool',
        'turn',
        'functions.search_products:0',
        1,
        now,
        now,
        now,
      );
    });

    const content = [{
      type: 'tool_result', tool_use_id: 'functions.search_products:0',
      content: [{ type: 'text', text: '{"products":[],"total":0}' }],
    }];
    await runInDurableObject(stub, async (instance, ctx) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'tool_result',
        turn_id: 'original-turn',
        tool_use_id: 'functions.search_products:0',
        content,
      }));

      // Assert the requeue synchronously, within this callback: the input gate
      // holds here, so the alarm scheduled by handleToolResult cannot run (and
      // complete) the requeued turn before we read it. Splitting this into a
      // second runInDurableObject block races the alarm and flakes.
      const rows = ctx.storage.sql.exec(
        "SELECT role, turn_id, content_json FROM messages WHERE seq = 3",
      ).toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]!['role']).toBe('user');
      expect(rows[0]!['turn_id']).toBeNull();
      expect(JSON.parse(String(rows[0]!['content_json']))).toEqual(content);

      expect(ctx.storage.sql.exec(
        "SELECT status, pending_tool_use_id FROM turn_runs WHERE turn_id = 'original-turn'",
      ).one()).toMatchObject({
        status: 'pending',
        pending_tool_use_id: null,
      });
    });

    aiSpy.mockRestore();
  });

  it('persists a user-role row with the frame turn_id, content verbatim, then starts a turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tr-1'));
    await setupChat(stub, 'tr-1', 'u-tr');
    const w = await attach(stub, { user_id: 'u-tr', chat_id: 'tr-1' });
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent.push(String(d)); return orig(d); }) as typeof w.send;
    const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      throw new Error('synthetic test AI unavailable');
    });
    await runInDurableObject(stub, async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (
          turn_id, user_id, chat_id, status, thinking_strategy,
          pending_tool_use_id, attempt_count, created_at, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        'waiting-original',
        'u-tr',
        'tr-1',
        'waiting_frontend_tool',
        'turn',
        'tu-7',
        1,
        Date.now(),
        Date.now(),
        Date.now(),
      );
    });

    const content = [{
      type: 'tool_result', tool_use_id: 'tu-7',
      content: [{ type: 'text', text: 'product fetched' }],
    }];
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'tool_result', turn_id: 'tr-turn-1', tool_use_id: 'tu-7', content,
      }));
      await instance.alarm();
    });

    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec("SELECT * FROM messages WHERE turn_id=?", 'tr-turn-1').toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]!['role']).toBe('user');
      expect(JSON.parse(String(rows[0]!['content_json']))).toEqual(content);
    });

    const frames = sent.map((s) => JSON.parse(s));
    expect(frames.map((frame) => frame.type)).toEqual(['turn_begin', 'error', 'turn_end']);
    expect(frames[1]!.code).toBe('internal_error');
    await settleScheduledTurn();
    aiSpy.mockRestore();
  });
});
