import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';

describe('UserDO.getProfile', () => {
  it('lazy-materializes the profile on first call', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-1'));
    const r = await stub.getProfile('user-getp-1');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(1);
    expect(r.profile.user_id).toBe('user-getp-1');
    expect(JSON.parse(r.profile.data_json)).toEqual({});
    expect(r.profile.last_updated_at).toBeGreaterThan(0);
  });

  it('returns the same row on subsequent calls without a user_id arg', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-2'));
    const first = await stub.getProfile('user-getp-2');
    const second = await stub.getProfile();
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.profile.user_id).toBe(first.profile.user_id);
    expect(second.profile.last_updated_at).toBe(first.profile.last_updated_at);
  });

  it('returns ok:false reason=mismatched_user when user_id disagrees with stored row', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-3'));
    await stub.getProfile('user-getp-3');
    const r = await stub.getProfile('different-user');
    expect(r).toEqual({ ok: false, reason: 'mismatched_user' });
  });

  it('returns ok:false reason=user_id_required when called with no row and no user_id arg', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-4'));
    const r = await stub.getProfile();
    expect(r).toEqual({ ok: false, reason: 'user_id_required' });
  });
});

describe('UserDO.updateProfile', () => {
  it('shallow-merges patch into data_json', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('up-1'));
    await stub.getProfile('user-up-1');
    const r1 = await stub.updateProfile({ age: 30, gender: 'male' }, 'chat-A');
    expect(JSON.parse(r1.data_json)).toEqual({ age: 30, gender: 'male' });
    expect(r1.last_updated_by).toBe('chat-A');

    const r2 = await stub.updateProfile({ age: 31 });
    expect(JSON.parse(r2.data_json)).toEqual({ age: 31, gender: 'male' });
  });

  it('removes a key when set to null per RFC 7396', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('up-2'));
    await stub.getProfile('user-up-2');
    await stub.updateProfile({ age: 40, gender: 'female' });
    const r = await stub.updateProfile({ gender: null });
    expect(JSON.parse(r.data_json)).toEqual({ age: 40 });
  });

  it('two parallel updates with disjoint keys both land', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('up-3'));
    await stub.getProfile('user-up-3');
    await Promise.all([
      stub.updateProfile({ a: 1 }),
      stub.updateProfile({ b: 2 }),
    ]);
    const r = await stub.getProfile();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(JSON.parse(r.profile.data_json)).toEqual({ a: 1, b: 2 });
  });

  it('bumps last_updated_at on each call', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('up-4'));
    const p0 = await stub.getProfile('user-up-4');
    expect(p0.ok).toBe(true);
    if (!p0.ok) return;
    await new Promise((r) => setTimeout(r, 5));
    const p1 = await stub.updateProfile({ x: 1 });
    expect(p1.last_updated_at).toBeGreaterThan(p0.profile.last_updated_at);
  });
});

describe('UserDO.addChat + listChats', () => {
  it('addChat inserts and listChats returns the row', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('chats-1'));
    await stub.addChat('c-1', { title: 'first', last_msg_at: 1000 });
    const list = await stub.listChats();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ chat_id: 'c-1', title: 'first', last_msg_at: 1000 });
    expect(list[0]!.created_at).toBeGreaterThan(0);
  });

  it('addChat is idempotent on chat_id and refreshes last_msg_at', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('chats-2'));
    await stub.addChat('c-1', { title: 'first', last_msg_at: 1000 });
    await stub.addChat('c-1', { title: 'IGNORED-on-conflict', last_msg_at: 2000 });
    const list = await stub.listChats();
    expect(list).toHaveLength(1);
    expect(list[0]!.title).toBe('first');     // title only set on first insert
    expect(list[0]!.last_msg_at).toBe(2000);  // last_msg_at refreshed by upsert
  });

  it('listChats orders by last_msg_at desc', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('chats-3'));
    await stub.addChat('older', { last_msg_at: 100 });
    await stub.addChat('newer', { last_msg_at: 200 });
    await stub.addChat('newest', { last_msg_at: 300 });
    const list = await stub.listChats();
    expect(list.map((c) => c.chat_id)).toEqual(['newest', 'newer', 'older']);
  });
});

describe('UserDO.checkThrottle', () => {
  it('returns ok:true and INSERTs a throttle event for normal traffic', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('thr-1'));
    const r = await stub.checkThrottle();
    expect(r).toEqual({ ok: true });

    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one();
      expect(Number(rows['c'])).toBe(1);
    });
  });

  it('returns ok:false on the 101st call within 10 minutes', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('thr-2'));
    for (let i = 0; i < 100; i++) {
      const r = await stub.checkThrottle();
      expect(r.ok).toBe(true);
    }
    const blocked = await stub.checkThrottle();
    expect(blocked).toEqual({ ok: false, reason: 'rate_limited' });
  });

  it('does NOT INSERT a throttle event when blocked', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('thr-3'));
    for (let i = 0; i < 100; i++) await stub.checkThrottle();
    const before = await runInDurableObject(stub, async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one()['c']),
    );
    await stub.checkThrottle();  // expected blocked
    const after = await runInDurableObject(stub, async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one()['c']),
    );
    expect(after).toBe(before);
  });

  it('blocks on the 1001st call within 24h (day window)', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('thr-4'));
    // Seed 1000 historical events spread across the last 24h, all outside the 10-min window:
    await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      const start = now - 86_300_000;  // ~23h 58m ago
      const step = 86_000_000 / 1000;  // ~23.9h spread
      for (let i = 0; i < 1000; i++) {
        const ts = Math.floor(start + i * step);
        ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', ts);
      }
    });
    const r = await stub.checkThrottle();
    expect(r).toEqual({ ok: false, reason: 'rate_limited' });
  });
});

describe('UserDO daily prune alarm', () => {
  it('alarm() deletes throttle_events older than 24h and re-arms', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('alarm-1'));
    // Seed: 5 events, 3 of them older than 24h.
    await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 100);
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 200);
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 90_000_000);
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 90_000_001);
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 90_000_002);
    });
    // Fire alarm by calling the method directly.
    await runInDurableObject(stub, async (instance, _ctx) => instance.alarm());
    // Only the 2 fresh events remain.
    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one();
      expect(Number(rows['c'])).toBe(2);
    });
  });

  it('constructor sets an alarm only when none is pending', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('alarm-2'));
    // Force materialize.
    await stub.fetch(new Request('http://x/'));
    await runInDurableObject(stub, async (_, ctx) => {
      const a1 = await ctx.storage.getAlarm();
      expect(a1).not.toBeNull();
    });
  });
});

describe('UserDO SQLite preconditions', () => {
  it('json_patch is available and behaves per RFC 7396', async () => {
    const id = env.USER_DO.idFromName('precond-json-patch');
    const stub = env.USER_DO.get(id);

    await runInDurableObject(stub, async (_, ctx) => {
      // Patch a key:
      const r1 = ctx.storage.sql
        .exec(`SELECT json_patch('{"a":1,"b":2}', '{"b":3}') AS r`).one();
      expect(JSON.parse(String(r1['r']))).toEqual({ a: 1, b: 3 });

      // Add a key:
      const r2 = ctx.storage.sql
        .exec(`SELECT json_patch('{"a":1}', '{"c":4}') AS r`).one();
      expect(JSON.parse(String(r2['r']))).toEqual({ a: 1, c: 4 });

      // Remove a key (RFC 7396: null removes):
      const r3 = ctx.storage.sql
        .exec(`SELECT json_patch('{"a":1,"b":2}', '{"b":null}') AS r`).one();
      expect(JSON.parse(String(r3['r']))).toEqual({ a: 1 });
    });
  });
});

describe('UserDO.chargeTurnOnce (spec 1 section 10)', () => {
  async function throttleCount(stub: DurableObjectStub<import('../src/durable-objects/user').UserDO>): Promise<number> {
    return runInDurableObject(stub, async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one()['c']),
    );
  }

  it('charges a new turn once, and a retry of the same turn is free', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('charge-1'));
    expect(await stub.chargeTurnOnce('chat-1:turn-1')).toEqual({ ok: true, charged: true });
    expect(await stub.chargeTurnOnce('chat-1:turn-1')).toEqual({ ok: true, charged: false });
    expect(await stub.chargeTurnOnce('chat-1:turn-2')).toEqual({ ok: true, charged: true });
    expect(await throttleCount(stub)).toBe(2);
  });

  it('shares the 100 in 10 minutes budget with the legacy throttle and stores no charge when blocked', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('charge-2'));
    for (let i = 0; i < 100; i++) await stub.checkThrottle();
    expect(await stub.chargeTurnOnce('chat-1:turn-1')).toEqual({ ok: false, reason: 'rate_limited' });
    const stored = await runInDurableObject(stub, async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_charges').one()['c']),
    );
    expect(stored).toBe(0);
  });
});
