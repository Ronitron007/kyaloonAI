import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';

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
