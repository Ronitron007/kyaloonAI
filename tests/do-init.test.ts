import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';

describe('DO constructor migrations', () => {
  it('ChatDO has all expected tables on cold start', async () => {
    const id = env.CHAT_DO.idFromName('init-test-chat');
    const stub = env.CHAT_DO.get(id);
    await stub.fetch(new Request('http://x/')); // force materialization

    await runInDurableObject(stub, async (_, ctx) => {
      const tables = ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .toArray()
        .map((r) => r.name);
      expect(tables).toEqual(expect.arrayContaining([
        '_sql_schema_migrations', 'chat_meta', 'messages',
      ]));
    });
  });

  it('ChatDO messages table has all expected columns including seq', async () => {
    const id = env.CHAT_DO.idFromName('init-cols-chat');
    const stub = env.CHAT_DO.get(id);
    await stub.fetch(new Request('http://x/'));

    await runInDurableObject(stub, async (_, ctx) => {
      const cols = ctx.storage.sql
        .exec("PRAGMA table_info('messages')")
        .toArray()
        .map((r) => r.name);
      expect(cols).toEqual(expect.arrayContaining([
        'id', 'seq', 'role', 'content_json', 'created_at', 'turn_id',
      ]));
    });
  });

  it('UserDO has all expected tables on cold start', async () => {
    const id = env.USER_DO.idFromName('init-test-user');
    const stub = env.USER_DO.get(id);
    await stub.fetch(new Request('http://x/'));

    await runInDurableObject(stub, async (_, ctx) => {
      const tables = ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .toArray()
        .map((r) => r.name);
      expect(tables).toEqual(expect.arrayContaining([
        '_sql_schema_migrations', 'profile', 'throttle_events', 'user_chats',
      ]));
    });
  });
});
