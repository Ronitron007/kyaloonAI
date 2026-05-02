import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';

describe('UserDO.getProfile', () => {
  it('lazy-materializes the profile on first call', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-1'));
    const p = await stub.getProfile('user-getp-1');
    expect(p.id).toBe(1);
    expect(p.user_id).toBe('user-getp-1');
    expect(JSON.parse(p.data_json)).toEqual({});
    expect(p.last_updated_at).toBeGreaterThan(0);
  });

  it('returns the same row on subsequent calls without a user_id arg', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-2'));
    const first = await stub.getProfile('user-getp-2');
    const second = await stub.getProfile();
    expect(second.user_id).toBe(first.user_id);
    expect(second.last_updated_at).toBe(first.last_updated_at);
  });

  it('throws when user_id arg disagrees with stored row', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-3'));
    await stub.getProfile('user-getp-3');
    // Call via runInDurableObject so the throw lands in the test process
    // directly (RPC-bridge throws leak as unhandled rejections in workerd).
    await runInDurableObject(stub, async (instance, _ctx) => {
      await expect(instance.getProfile('different-user')).rejects.toThrow(/mismatched user_id/);
    });
  });

  it('throws when called with no row and no user_id arg', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-4'));
    await runInDurableObject(stub, async (instance, _ctx) => {
      await expect(instance.getProfile()).rejects.toThrow(/user_id required/);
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
