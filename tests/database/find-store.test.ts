import { describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { FindId, MAX_STORED_FINDS, type FindResult } from '../../src/answer';
import { FindStore, parseStorableFind, type StorableFind } from '../../src/database/find-store';
import { migrations } from '../../src/database/migrations-list';
import { wheyResult } from '../answer/fixtures';

// RealDose design 2026-10-21-find-products-mvp, `mvp.wiring` (the store): migration 9 and the
// table find_results of each chat.

async function inChat<T>(name: string, work: (ctx: DurableObjectState) => T | Promise<T>): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => work(ctx));
}

function resultOf(id: string): StorableFind {
  const parsed = parseStorableFind({ ...wheyResult(), find_id: FindId.parse(id) });
  if (!parsed.ok) throw new Error('the fixture does not parse');
  return parsed.value;
}

describe('migration 9: find_results', () => {
  it('registers 0008_find_results as migration 9', () => {
    expect(migrations.find((migration) => migration.id === 9)).toMatchObject({ id: 9, name: '0008_find_results' });
  });

  it('creates the table with the find id, the time, the result and the refusal count', async () => {
    const columns = await inChat('mig9-columns', (ctx) => ctx.storage.sql.exec(`PRAGMA table_info('find_results')`).toArray().map((row) => [row['name'], row['notnull'], row['dflt_value']]));
    expect(columns).toEqual([['find_id', 1, null], ['created_at', 1, null], ['result_json', 1, null], ['refusals', 1, '0'], ['fallback_sent', 1, 'false']]);
  });
});

describe('FindStore', () => {
  it('stores a result under its find id with no refusal, and reads it back parsed', async () => {
    const read = await inChat('finds-roundtrip', (ctx) => {
      const finds = new FindStore(ctx.storage);
      finds.insert(resultOf('tu_2_0'), 1_000);
      return [finds.get('tu_2_0'), finds.get('tu_9_0')];
    });
    expect(read).toEqual([{ result: resultOf('tu_2_0'), refusals: 0, fallback_sent: false }, undefined]);
  });

  it(`keeps the newest ${MAX_STORED_FINDS} rows of the chat`, async () => {
    const kept = await inChat('finds-prune', (ctx) => {
      const finds = new FindStore(ctx.storage);
      for (let n = 1; n <= MAX_STORED_FINDS + 2; n += 1) finds.insert(resultOf(`tu_${n}_0`), 1_000 + n);
      return ctx.storage.sql.exec('SELECT find_id FROM find_results ORDER BY created_at').toArray().map((row) => row['find_id']);
    });
    expect(kept).toEqual(Array.from({ length: MAX_STORED_FINDS }, (_, i) => `tu_${i + 3}_0`));
  });

  it('keeps the later insert of two in the same millisecond', async () => {
    const kept = await inChat('finds-same-ms', (ctx) => {
      const finds = new FindStore(ctx.storage);
      for (let n = 1; n <= MAX_STORED_FINDS + 1; n += 1) finds.insert(resultOf(`tu_${n}_0`), 5_000);
      return [finds.get('tu_1_0'), finds.get(`tu_${MAX_STORED_FINDS + 1}_0`)?.refusals];
    });
    expect(kept).toEqual([undefined, 0]);
  });

  it('takes only a result that parses with FindResult, so publish_answer can read each stored row back', () => {
    const tooMany: FindResult = { ...wheyResult(), context: Array.from({ length: 11 }, () => wheyResult().context[0]).flatMap((entry) => (entry === undefined ? [] : [entry])) };
    expect(parseStorableFind(tooMany)).toEqual({ ok: false, issues: 1 });
    expect(parseStorableFind(wheyResult()).ok).toBe(true);
  });

  it('sets the publish state only from the state that it expects', async () => {
    const state = (refusals: number, fallback_sent = false) => ({ refusals, fallback_sent });
    const counts = await inChat('finds-refusals', (ctx) => {
      const finds = new FindStore(ctx.storage);
      finds.insert(resultOf('tu_2_0'), 1_000);
      return [
        finds.setState('tu_2_0', state(0), state(1)), finds.setState('tu_2_0', state(0), state(1)), finds.get('tu_2_0')?.refusals,
        finds.setState('tu_2_0', state(1, true), state(2, true)), finds.setState('tu_2_0', state(1), state(2, true)), finds.get('tu_2_0')?.fallback_sent,
        finds.setState('tu_7_0', state(0), state(1)),
      ];
    });
    expect(counts).toEqual([true, false, 1, false, true, true, false]);
  });

  it('reads a row that does not parse as absent, and logs a fixed code', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const read = await inChat('finds-unreadable', (ctx) => {
      ctx.storage.sql.exec(`INSERT INTO find_results (find_id, created_at, result_json) VALUES ('tu_2_0', 1, '{"find_id":"tu_2_0"}'), ('tu_3_0', 1, 'not json')`);
      const finds = new FindStore(ctx.storage);
      return [finds.get('tu_2_0'), finds.get('tu_3_0')];
    });
    expect(read).toEqual([undefined, undefined]);
    expect(log.mock.calls.map((call) => String(call[0]))).toEqual(Array(2).fill('{"event":"find_result_unreadable","code":"invalid_row"}'));
    log.mockRestore();
  });
});
