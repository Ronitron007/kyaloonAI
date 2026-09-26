import { describe, it, expect } from 'vitest';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { PROXY_SECRET_HEADER } from '../src/auth';

type JsonRecord = Record<string, unknown>;

// Every /chat* route requires the RealDose proxy shared secret, and every
// /rag/* route requires the RAG admin token. The test values come from the
// miniflare bindings in vitest.config.ts.
function proxyFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set(PROXY_SECRET_HEADER, env.PROXY_SHARED_SECRET);
  return SELF.fetch(input, { ...init, headers });
}

function ragAdminFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${env.RAG_ADMIN_TOKEN}`);
  return SELF.fetch(input, { ...init, headers });
}

async function seedChatHistory(
  chatId: string,
  ownerUserId: string,
  rows: Array<{ seq: number; role: 'user' | 'assistant'; content: unknown[]; turn_id?: string | null }>,
): Promise<void> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId));
  await runInDurableObject(stub, async (_instance, ctx) => {
    const now = Date.now();
    ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
       VALUES (1, ?, ?, '{}', ?, ?)`,
      chatId,
      ownerUserId,
      now,
      now,
    );
    for (const row of rows) {
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (?, ?, ?, ?, ?)`,
        row.seq,
        row.role,
        JSON.stringify(row.content),
        now + row.seq,
        row.turn_id ?? null,
      );
    }
  });
}

function messageDataToString(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  return String(data);
}

async function firstServerFrame(ws: WebSocket): Promise<JsonRecord> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for WS frame')), 1_000);
    ws.accept();
    ws.addEventListener('message', (event) => {
      clearTimeout(timer);
      resolve(JSON.parse(messageDataToString(event.data)) as JsonRecord);
    });
  });
}

describe('HTTP routing', () => {
  it('GET / returns 200', async () => {
    const res = await SELF.fetch('http://x/');
    expect(res.status).toBe(200);
  });

  it('GET /chat/list rejects missing user_id with 400', async () => {
    const res = await proxyFetch('http://x/chat/list');
    expect(res.status).toBe(400);
  });

  it('GET /chat/list with user_id returns 200 and an array', async () => {
    const res = await proxyFetch('http://x/chat/list?user_id=u-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
  });

  it('GET /chat/get rejects missing chat_id with 400', async () => {
    const res = await proxyFetch('http://x/chat/get?user_id=u-1');
    expect(res.status).toBe(400);
  });

  it('GET /chat/get returns the full Worker history envelope', async () => {
    await seedChatHistory('route-history-1', 'u-history-1', [
      { seq: 1, role: 'user', turn_id: 'turn-u', content: [{ type: 'text', text: 'hello' }] },
      { seq: 2, role: 'assistant', content: [{ type: 'text', text: 'hi back' }] },
    ]);

    const res = await proxyFetch('http://x/chat/get?chat_id=route-history-1&user_id=u-history-1');

    expect(res.status).toBe(200);
    const body = await res.json() as {
      version: number;
      messages: Array<{ seq: number; role: string; content: unknown[] }>;
    };
    expect(body.version).toBe(2);
    expect(body.messages).toEqual([
      { seq: 1, role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { seq: 2, role: 'assistant', content: [{ type: 'text', text: 'hi back' }] },
    ]);
  });

  it('GET /chat/get returns agent activity but hides raw internal tool payloads', async () => {
    await seedChatHistory('route-history-activity', 'u-history-activity', [
      { seq: 1, role: 'user', turn_id: 'turn-activity', content: [{ type: 'text', text: 'check context' }] },
      {
        seq: 2,
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_internal', name: 'get_chat_state', input: { secret: 'state input' } },
          { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'running' },
          { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'complete' },
          { type: 'tool_use', id: 'tu_frontend', name: 'show_multiple_choice_questions', input: { title: 'Pick', questions: [] } },
        ],
      },
      {
        seq: 3,
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'tu_internal',
          content: [{ type: 'text', text: '{"state":"private"}' }],
        }],
      },
    ]);

    const res = await proxyFetch('http://x/chat/get?chat_id=route-history-activity&user_id=u-history-activity');

    expect(res.status).toBe(200);
    const body = await res.json() as {
      messages: Array<{ seq: number; role: string; content: Array<Record<string, unknown>> }>;
    };
    const blocks = body.messages.flatMap((message) => message.content);
    const toolUseNames = blocks
      .filter((block) => block['type'] === 'tool_use')
      .map((block) => block['name']);
    const activityBlocks = blocks.filter((block) => block['type'] === 'agent_activity');
    const toolResultIds = blocks
      .filter((block) => block['type'] === 'tool_result')
      .map((block) => block['tool_use_id']);

    expect(activityBlocks).toEqual([
      { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'running' },
      { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'complete' },
    ]);
    expect(toolUseNames).toEqual(['show_multiple_choice_questions']);
    expect(toolResultIds).not.toContain('tu_internal');
    expect(JSON.stringify(body)).not.toContain('state input');
    expect(JSON.stringify(body)).not.toContain('private');
  });

  it('POST /chat/get accepts the proxy body shape', async () => {
    await seedChatHistory('route-history-post', 'u-history-post', [
      { seq: 1, role: 'user', turn_id: 'turn-post', content: [{ type: 'text', text: 'from post' }] },
    ]);

    const res = await proxyFetch('http://x/chat/get', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: 'route-history-post', user_id: 'u-history-post' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as {
      version: number;
      messages: Array<{ seq: number; role: string; content: unknown[] }>;
    };
    expect(body.version).toBe(1);
    expect(body.messages).toEqual([
      { seq: 1, role: 'user', content: [{ type: 'text', text: 'from post' }] },
    ]);
  });

  it('GET /chat/get returns 404 for an unknown chat', async () => {
    const res = await proxyFetch('http://x/chat/get?chat_id=route-missing&user_id=u-missing');
    expect(res.status).toBe(404);
  });

  it('GET /chat/get returns 403 for private non-owners', async () => {
    await seedChatHistory('route-owned', 'u-owner', [
      { seq: 1, role: 'user', turn_id: 'turn-owned', content: [{ type: 'text', text: 'private' }] },
    ]);

    const res = await proxyFetch('http://x/chat/get?chat_id=route-owned&user_id=u-not-owner');

    expect(res.status).toBe(403);
  });

  it('GET /chat/get lets signed-in viewers read temp-owned chats without adopting them', async () => {
    await seedChatHistory('route-temp-read', 'temp-route-owner', [
      { seq: 1, role: 'user', turn_id: 'turn-temp-read', content: [{ type: 'text', text: 'guest question' }] },
      { seq: 2, role: 'assistant', content: [{ type: 'text', text: 'guest answer' }] },
    ]);
    await env.KV_SHARES.put('route-temp-read', 'temp-route-owner');

    const res = await proxyFetch('http://x/chat/get?chat_id=route-temp-read&user_id=u-route-viewer');

    expect(res.status).toBe(200);
    const body = await res.json() as {
      version: number;
      messages: Array<{ seq: number; role: string; content: unknown[] }>;
    };
    expect(body.version).toBe(2);
    expect(body.messages).toEqual([
      { seq: 1, role: 'user', content: [{ type: 'text', text: 'guest question' }] },
      { seq: 2, role: 'assistant', content: [{ type: 'text', text: 'guest answer' }] },
    ]);
    await expect(env.USER_DO.get(env.USER_DO.idFromName('u-route-viewer')).listChats())
      .resolves.toEqual([]);
  });

  it('GET /chat forks a temp-owned websocket into the signed-in viewer history', async () => {
    await seedChatHistory('route-temp-ws', 'temp-route-ws-owner', [
      { seq: 1, role: 'user', turn_id: 'turn-temp-ws', content: [{ type: 'text', text: 'adopt me' }] },
    ]);
    await env.KV_SHARES.put('route-temp-ws', 'temp-route-ws-owner');

    const res = await proxyFetch('http://x/chat?chat_id=route-temp-ws&user_id=u-route-adopter', {
      headers: { Upgrade: 'websocket' },
    });

    expect(res.status).toBe(101);
    expect(res.webSocket).toBeDefined();
    const frame = await firstServerFrame(res.webSocket!);
    expect(frame['type']).toBe('chat_meta');
    expect(typeof frame['chat_id']).toBe('string');
    expect(frame['chat_id']).not.toBe('route-temp-ws');

    const newChatId = String(frame['chat_id']);
    await expect(env.USER_DO.get(env.USER_DO.idFromName('u-route-adopter')).listChats())
      .resolves.toEqual([
        expect.objectContaining({
          chat_id: newChatId,
          title: 'adopt me',
        }),
      ]);

    const forkedHistory = await proxyFetch(`http://x/chat/get?chat_id=${newChatId}&user_id=u-route-adopter`);
    expect(forkedHistory.status).toBe(200);
    await expect(forkedHistory.json()).resolves.toMatchObject({
      version: 1,
      messages: [
        { seq: 1, role: 'user', content: [{ type: 'text', text: 'adopt me' }] },
      ],
    });
  });

  it('POST /chat/associate clones temp-owned chats into the signed-in user history', async () => {
    await seedChatHistory('route-temp-associate', 'temp-route-associate-owner', [
      { seq: 1, role: 'user', turn_id: 'turn-temp-associate', content: [{ type: 'text', text: 'move me' }] },
      { seq: 2, role: 'assistant', content: [{ type: 'text', text: 'moved' }] },
    ]);
    await env.KV_SHARES.put('route-temp-associate', 'temp-route-associate-owner');
    await env.USER_DO.get(env.USER_DO.idFromName('temp-route-associate-owner'))
      .addChat('route-temp-associate', { title: 'move me', last_msg_at: 2_000 });

    const res = await proxyFetch('http://x/chat/associate', {
      method: 'POST',
      body: JSON.stringify({
        old_user_id: 'temp-route-associate-owner',
        new_user_id: 'u-route-associate-viewer',
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as {
      migrated: number;
      chats: Array<{ old_chat_id: string; new_chat_id: string }>;
    };
    expect(body.migrated).toBe(1);
    expect(body.chats).toHaveLength(1);
    expect(body.chats[0]!.old_chat_id).toBe('route-temp-associate');
    expect(body.chats[0]!.new_chat_id).not.toBe('route-temp-associate');

    await expect(env.USER_DO.get(env.USER_DO.idFromName('u-route-associate-viewer')).listChats())
      .resolves.toEqual([
        expect.objectContaining({
          chat_id: body.chats[0]!.new_chat_id,
          title: 'move me',
        }),
      ]);

    const forkedHistory = await proxyFetch(
      `http://x/chat/get?chat_id=${body.chats[0]!.new_chat_id}&user_id=u-route-associate-viewer`,
    );
    expect(forkedHistory.status).toBe(200);
    await expect(forkedHistory.json()).resolves.toMatchObject({
      version: 2,
      messages: [
        { seq: 1, role: 'user', content: [{ type: 'text', text: 'move me' }] },
        { seq: 2, role: 'assistant', content: [{ type: 'text', text: 'moved' }] },
      ],
    });
  });

  it('POST /chat/associate is idempotent: repeated calls reuse one fork', async () => {
    await seedChatHistory('route-assoc-idem', 'temp-assoc-idem-owner', [
      { seq: 1, role: 'user', turn_id: 'turn-assoc-idem', content: [{ type: 'text', text: 'dedupe me' }] },
      { seq: 2, role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]);
    await env.KV_SHARES.put('route-assoc-idem', 'temp-assoc-idem-owner');
    await env.USER_DO.get(env.USER_DO.idFromName('temp-assoc-idem-owner'))
      .addChat('route-assoc-idem', { title: 'dedupe me', last_msg_at: 2_000 });

    const associate = async () => {
      const res = await proxyFetch('http://x/chat/associate', {
        method: 'POST',
        body: JSON.stringify({
          old_user_id: 'temp-assoc-idem-owner',
          new_user_id: 'u-assoc-idem-viewer',
        }),
      });
      expect(res.status).toBe(200);
      return res.json() as Promise<{
        migrated: number;
        chats: Array<{ old_chat_id: string; new_chat_id: string }>;
      }>;
    };

    const first = await associate();
    const second = await associate();

    expect(first.chats).toHaveLength(1);
    expect(second.chats).toHaveLength(1);
    expect(second.chats[0]!.new_chat_id).toBe(first.chats[0]!.new_chat_id);

    await expect(env.USER_DO.get(env.USER_DO.idFromName('u-assoc-idem-viewer')).listChats())
      .resolves.toEqual([
        expect.objectContaining({
          chat_id: first.chats[0]!.new_chat_id,
          title: 'dedupe me',
        }),
      ]);
  });

  it('GET /chat fork is idempotent: reconnects reuse one fork', async () => {
    await seedChatHistory('route-ws-idem', 'temp-ws-idem-owner', [
      { seq: 1, role: 'user', turn_id: 'turn-ws-idem', content: [{ type: 'text', text: 'reconnect me' }] },
    ]);
    await env.KV_SHARES.put('route-ws-idem', 'temp-ws-idem-owner');

    const connectFork = async () => {
      const res = await proxyFetch('http://x/chat?chat_id=route-ws-idem&user_id=u-ws-idem-viewer', {
        headers: { Upgrade: 'websocket' },
      });
      expect(res.status).toBe(101);
      expect(res.webSocket).toBeDefined();
      const frame = await firstServerFrame(res.webSocket!);
      expect(frame['type']).toBe('chat_meta');
      return String(frame['chat_id']);
    };

    const firstChatId = await connectFork();
    const secondChatId = await connectFork();

    expect(firstChatId).not.toBe('route-ws-idem');
    expect(secondChatId).toBe(firstChatId);

    await expect(env.USER_DO.get(env.USER_DO.idFromName('u-ws-idem-viewer')).listChats())
      .resolves.toEqual([
        expect.objectContaining({ chat_id: firstChatId }),
      ]);
  });

  it('GET /chat/history returns proxy-friendly conversation metadata', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('u-history-list'));
    await stub.addChat('route-list-a', { title: 'Older', last_msg_at: 1_000 });
    await stub.addChat('route-list-b', { title: 'Newer', last_msg_at: 2_000 });

    const res = await proxyFetch('http://x/chat/history?user_id=u-history-list');

    expect(res.status).toBe(200);
    const body = await res.json() as {
      conversations: Array<{
        chat_id: string;
        user_id: string;
        version: number;
        title: string | null;
        created_at: string;
        updated_at: string;
      }>;
    };
    expect(body.conversations.map((chat) => chat.chat_id)).toEqual(['route-list-b', 'route-list-a']);
    expect(body.conversations[0]).toMatchObject({
      chat_id: 'route-list-b',
      user_id: 'u-history-list',
      version: 0,
      title: 'Newer',
      updated_at: new Date(2_000).toISOString(),
    });
  });

  it('GET /chat/history backfills missing titles from existing chat messages', async () => {
    await seedChatHistory('route-title-backfill', 'u-title-backfill', [
      { seq: 1, role: 'user', turn_id: 'turn-backfill', content: [{ type: 'text', text: 'Backfill this old chat title' }] },
      { seq: 2, role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]);
    const stub = env.USER_DO.get(env.USER_DO.idFromName('u-title-backfill'));
    await stub.addChat('route-title-backfill', { last_msg_at: 2_000 });

    const res = await proxyFetch('http://x/chat/history?user_id=u-title-backfill');

    expect(res.status).toBe(200);
    const body = await res.json() as {
      conversations: Array<{ chat_id: string; title: string | null }>;
    };
    expect(body.conversations).toHaveLength(1);
    expect(body.conversations[0]).toMatchObject({
      chat_id: 'route-title-backfill',
      title: 'Backfill this old chat title',
    });
    await expect(stub.listChats()).resolves.toEqual([
      {
        chat_id: 'route-title-backfill',
        title: 'Backfill this old chat title',
        last_msg_at: 2_000,
        created_at: expect.any(Number) as number,
      },
    ]);
  });

  it('GET /chat without user_id returns 400', async () => {
    const res = await proxyFetch('http://x/chat?chat_id=c-1', {
      headers: { Upgrade: 'websocket' },
    });
    expect(res.status).toBe(400);
  });

  it('GET /chat without Upgrade header returns 426', async () => {
    const res = await proxyFetch('http://x/chat?user_id=u-1&chat_id=c-1');
    expect(res.status).toBe(426);
  });

  it('GET /unknown returns 404', async () => {
    const res = await SELF.fetch('http://x/unknown');
    expect(res.status).toBe(404);
  });

  it('GET /rag/query rejects missing q with 400', async () => {
    const res = await ragAdminFetch('http://x/rag/query?index=facts');
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'missing_q' });
  });
});

// Static-source regression: the routing layer in src/index.ts must not clone
// the request to add x-user-id. ChatDO reads user_id from the URL. `?raw`
// inlines the source file contents at build time (vitest-pool-workers can't
// read from the host filesystem at runtime).
import indexSrc from '../src/index.ts?raw';

describe('WS upgrade forwarding (regression)', () => {
  it('does not contain any x-user-id literal', () => {
    expect(indexSrc).not.toMatch(/x-user-id/i);
  });
});

describe('WS upgrade handshake survival', () => {
  it('GET /chat with Upgrade returns 101 and a webSocket', async () => {
    const res = await proxyFetch('http://x/chat?user_id=u-h&chat_id=c-h', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeDefined();
  });
});

describe('Worker throttle middleware', () => {
  it('returns 429 on /chat/list when throttle is hit', async () => {
    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-rt-throttle'));
    for (let i = 0; i < 100; i++) await userStub.checkThrottle();
    const res = await proxyFetch('http://x/chat/list?user_id=u-rt-throttle');
    expect(res.status).toBe(429);
  });

  it('throttles the WS upgrade too (per master spec §10)', async () => {
    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-rt-ws'));
    for (let i = 0; i < 100; i++) await userStub.checkThrottle();
    const res = await proxyFetch('http://x/chat?user_id=u-rt-ws&chat_id=c', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
    });
    expect(res.status).toBe(429);
  });
});

describe('Worker shared-secret auth', () => {
  it('rejects /chat/list without the proxy secret with 401', async () => {
    const res = await SELF.fetch('http://x/chat/list?user_id=u-1');
    expect(res.status).toBe(401);
  });

  it('rejects /chat/list with a wrong proxy secret with 401', async () => {
    const res = await SELF.fetch('http://x/chat/list?user_id=u-1', {
      headers: { [PROXY_SECRET_HEADER]: 'not-the-secret' },
    });
    expect(res.status).toBe(401);
  });

  it('rejects POST /chat/associate without the proxy secret with 401', async () => {
    const res = await SELF.fetch('http://x/chat/associate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ old_user_id: 'temp-a', new_user_id: 'u-b' }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects the /chat WS upgrade without the proxy secret with 401', async () => {
    const res = await SELF.fetch('http://x/chat?user_id=u-auth-ws&chat_id=c-auth-ws', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
    });
    expect(res.status).toBe(401);
    expect(res.webSocket).toBeNull();
  });

  it('checks the secret before the throttle, so a caller without it cannot spend a user quota', async () => {
    const res = await SELF.fetch('http://x/chat/list?user_id=u-auth-no-quota');
    expect(res.status).toBe(401);

    const stub = env.USER_DO.get(env.USER_DO.idFromName('u-auth-no-quota'));
    const rows = await runInDurableObject(stub, async (_instance, ctx) =>
      ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM throttle_events').one());
    expect(rows['n']).toBe(0);
  });

  it('does not accept the RAG admin token on /chat routes', async () => {
    const res = await SELF.fetch('http://x/chat/list?user_id=u-1', {
      headers: {
        [PROXY_SECRET_HEADER]: env.RAG_ADMIN_TOKEN,
        authorization: `Bearer ${env.RAG_ADMIN_TOKEN}`,
      },
    });
    expect(res.status).toBe(401);
  });

  it('rejects GET /rag/query without the admin token with 401', async () => {
    const res = await SELF.fetch('http://x/rag/query?index=facts&q=melatonin');
    expect(res.status).toBe(401);
  });

  it('rejects POST /rag/upload without the admin token with 401', async () => {
    const res = await SELF.fetch('http://x/rag/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ index: 'facts', key: 'facts/poison.md', content: 'poison' }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects POST /rag/upload with a wrong admin token with 401', async () => {
    const res = await SELF.fetch('http://x/rag/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify({ index: 'facts', key: 'facts/poison.md', content: 'poison' }),
    });
    expect(res.status).toBe(401);
  });

  it('does not accept the proxy secret on /rag routes', async () => {
    const res = await SELF.fetch('http://x/rag/upload', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PROXY_SECRET_HEADER]: env.PROXY_SHARED_SECRET,
        authorization: `Bearer ${env.PROXY_SHARED_SECRET}`,
      },
      body: JSON.stringify({ index: 'facts', key: 'facts/poison.md', content: 'poison' }),
    });
    expect(res.status).toBe(401);
  });

  it('passes /rag/upload with the admin token through to body validation', async () => {
    const res = await ragAdminFetch('http://x/rag/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ index: 'facts' }),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'missing_key' });
  });

  it('keeps GET / public for health checks', async () => {
    const res = await SELF.fetch('http://x/');
    expect(res.status).toBe(200);
  });
});
