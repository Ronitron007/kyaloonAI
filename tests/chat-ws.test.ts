import { describe, it, expect } from 'vitest';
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
