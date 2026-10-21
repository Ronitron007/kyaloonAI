import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { parseContract, utf8ByteLength } from '../../src/agent-contracts';
import { FindId, gateFallback, toFindProductsResult, type FindResult } from '../../src/answer';
import { CallLedger } from '../../src/database/call-ledger';
import { FindStore, parseStorableFind } from '../../src/database/find-store';
import { applyAnswerCommit, findOutput, MAX_REFUSALS, runAnswerTool, type AnswerToolDeps } from '../../src/llm/answer_tools';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import { ToolCallError } from '../../src/realdose_api/client';
import type { ToolUseBlock } from '../../src/wire/frames';
import { fakeCatalogDb } from '../catalog/fake_db';
import { wheyResult } from '../answer/fixtures';
import { fullAnswer, largest } from '../answer/large-card';
import { ANSWER_ROUTES_ON, badAnswer, CITRATE, FIND_ARGS, findCatalog, GLYCINATE, goodAnswer, SWEETENER_ROW } from './answer-kit';

afterEach(() => vi.restoreAllMocks());

const quiet = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const state = (refusals: number, fallback_sent = false) => ({ refusals, fallback_sent });
const call = (name: string, input: unknown, id = 'tu_2_0'): ToolUseBlock => ({ type: 'tool_use', id, name, input: input as object });

// The notes of a refusal when one more refusal publishes no fallback card.
const NO_NEW_CARD = 'Fix each failure, then call publish_answer again with the same find_id. After one more refusal, no new card shows.';
const FALLBACK_SHOWN = 'The fallback card of this find_id is already published. Fix each failure and call publish_answer again, or answer the shopper in text.';

async function inChat<T>(name: string, work: (ctx: DurableObjectState) => T | Promise<T>): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => work(ctx));
}

function deps(ctx: DurableObjectState, over: Partial<AnswerToolDeps> = {}): AnswerToolDeps {
  return { storage: ctx.storage, routes: { ...DEFAULT_TOOL_ROUTES, ...ANSWER_ROUTES_ON }, openCatalogDb: () => findCatalog().db, ...over };
}

/** Runs find_products as call tu_2_0 and stores its result, as the closing transaction does. */
async function storedFind(ctx: DurableObjectState): Promise<FindResult> {
  const out = await runAnswerTool(call('find_products', FIND_ARGS), deps(ctx));
  const find = out.commit?.find;
  if (find === undefined) throw new Error('find_products stored nothing');
  new FindStore(ctx.storage).insert(find, 1_000);
  return find;
}

describe('runAnswerTool: the routes', () => {
  it('refuses each tool unless all three routes are worker, as with the default routes, and reads nothing', async () => {
    quiet();
    await inChat('answer-tools-disabled', async (ctx) => {
      const catalog = findCatalog();
      const partial = { ...DEFAULT_TOOL_ROUTES, ...ANSWER_ROUTES_ON, publish_answer: 'disabled' as const };
      for (const routes of [DEFAULT_TOOL_ROUTES, partial]) {
        for (const name of ['get_category_context', 'find_products', 'publish_answer']) {
          const out = runAnswerTool(call(name, {}), deps(ctx, { routes, openCatalogDb: () => catalog.db }));
          await expect(out).rejects.toBeInstanceOf(ToolCallError);
          await expect(out).rejects.toMatchObject({ outcome: 'disabled', modelText: 'Tool temporarily unavailable' });
        }
      }
      expect(catalog.queries).toEqual([]);
    });
  });
});

describe('runAnswerTool: get_category_context and find_products', () => {
  it('get_category_context reads the catalog through the adapter, and returns parse errors to the model', async () => {
    quiet();
    await inChat('answer-tools-context', async (ctx) => {
      expect(await runAnswerTool(call('get_category_context', { message: 'magnesium for sleep', rewrite_terms: ['magnesium'] }), deps(ctx))).toEqual({
        result: { outcome: 'no_match', collections: [], near_misses: [] },
      });
      const catalog = findCatalog();
      expect(await runAnswerTool(call('get_category_context', { message: 'magnesium', rewrite_terms: 'magnesium' }), deps(ctx, { openCatalogDb: () => catalog.db }))).toEqual({
        result: { errors: [{ path: '/rewrite_terms', message: 'Invalid input: expected array, received string' }] },
      });
      expect(catalog.queries).toEqual([]);
      expect(catalog.isClosed()).toBe(true);
    });
  });

  it('find_products stores its result under the tool_use_id of the call, and returns the model result', async () => {
    quiet();
    await inChat('answer-tools-find', async (ctx) => {
      const out = await runAnswerTool(call('find_products', FIND_ARGS, 'tu_6_1'), deps(ctx));
      expect(out.commit?.find?.find_id).toBe('tu_6_1');
      expect(out.result).toMatchObject({ find_id: 'tu_6_1', outcome: 'unknown', cards: [{ product_id: GLYCINATE }, { product_id: CITRATE }] });
    });
  });

  it('find_products returns parse errors with nothing to store', async () => {
    quiet();
    await inChat('answer-tools-find-bad', async (ctx) => {
      expect(await runAnswerTool(call('find_products', { ...FIND_ARGS, conditions: 'none' }), deps(ctx))).toEqual({
        result: { errors: [{ path: '/conditions', message: 'Invalid input: expected array, received string' }] },
      });
    });
  });

  it('refuses a result that the store could not read back, with a tool error and nothing to store (review.find_unreadable)', () => {
    const log = quiet();
    const tooMany: FindResult = { ...wheyResult(), context: Array.from({ length: 11 }, () => wheyResult().context).flat() };
    const thrown = (() => {
      try {
        return findOutput({ ok: true, stored: tooMany, result: toFindProductsResult(tooMany) });
      } catch (err) {
        return err;
      }
    })();
    expect(thrown).toBeInstanceOf(ToolCallError);
    expect(thrown).toMatchObject({
      outcome: 'internal_error',
      modelText: 'The result of this search could not be stored, so no answer can use it. Search again, or answer the shopper in text.',
    });
    expect(log.mock.calls.map((line) => String(line[0]))).toContain('{"event":"find_result_unstorable","failures":1}');
    expect(findOutput({ ok: true, stored: wheyResult(), result: toFindProductsResult(wheyResult()) }).commit?.find?.find_id).toBe('find_1');
  });

  it('maps a catalog failure to friendly text and closes the connection', async () => {
    quiet();
    await inChat('answer-tools-db-error', async (ctx) => {
      const broken = fakeCatalogDb({ error: new Error('permission denied for table evidence') });
      await expect(runAnswerTool(call('find_products', FIND_ARGS), deps(ctx, { openCatalogDb: () => broken.db })))
        .rejects.toMatchObject({ outcome: 'internal_error', modelText: 'Tool temporarily unavailable' });
      expect(broken.isClosed()).toBe(true);
    });
  });
});

describe('runAnswerTool: publish_answer', () => {
  it('publishes a card that passes the gate, with no refusal', async () => {
    quiet();
    await inChat('publish-pass', async (ctx) => {
      await storedFind(ctx);
      const out = await runAnswerTool(call('publish_answer', goodAnswer('tu_2_0'), 'tu_4_0'), deps(ctx));
      expect(out.result).toEqual({ published: true, outcome: 'matches', items: 1 });
      expect(out.commit?.state).toBeUndefined();
      expect(out.commit?.card?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(parseContract('RenderAnswerCardInput', out.commit?.card?.input).ok).toBe(true);
      expect(out.commit?.card?.input.items[0]?.conditions).toEqual([
        { id: 'no_artificial_sweetener', label: 'No artificial sweetener', need: 'must', verdict: 'meets', evidence: [{ criterion: 'additive_profile', text: 'The label names no sweetener.' }] },
      ]);
    });
  });

  it('counts the first refusal of an answer to a stored find, and returns each failure with its fix', async () => {
    quiet();
    await inChat('publish-refused', async (ctx) => {
      await storedFind(ctx);
      expect(await runAnswerTool(call('publish_answer', badAnswer('tu_2_0'), 'tu_4_0'), deps(ctx))).toEqual({
        result: {
          published: false,
          refusals: 1,
          failures: [{
            rule: 'verdict_evidence',
            detail: 'Item 1 cites "/criteria/9/facts/9" on "no_artificial_sweetener", which is not an evidence pointer on the card of Magnesium Glycinate. Cite only pointers from the evidence of its card.',
          }],
          note: 'Fix each failure, then call publish_answer again with the same find_id. After one more refusal, the card shows the top cards with their facts and no verdicts.',
        },
        commit: { state: { find_id: 'tu_2_0', from: state(0), to: state(1) } },
      });
    });
  });

  it(`publishes the fallback card at refusal ${MAX_REFUSALS}`, async () => {
    quiet();
    await inChat('publish-fallback', async (ctx) => {
      const find = await storedFind(ctx);
      new FindStore(ctx.storage).setState('tu_2_0', state(0), state(1));
      const out = await runAnswerTool(call('publish_answer', badAnswer('tu_2_0'), 'tu_6_0'), deps(ctx));
      expect(out.result).toEqual({
        published: true, outcome: 'unknown', items: 2, fallback: true,
        note: 'The answer was refused twice. The card shows the top cards with their facts and no verdicts.',
      });
      expect(out.commit?.state).toEqual({ find_id: 'tu_2_0', from: state(1), to: state(2, true) });
      const fallback = gateFallback(find);
      expect(out.commit?.card?.input).toEqual(fallback === null ? null : { ...fallback.answer, items: fallback.answer.items.map((item) => ({ ...item, block: null })) });
      expect(out.commit?.card?.input.headline).toBe('These products might fit, but some facts are not confirmed.');
    });
  });

  it('counts an input that does not parse when it names a stored find', async () => {
    quiet();
    await inChat('publish-parse', async (ctx) => {
      await storedFind(ctx);
      const out = await runAnswerTool(call('publish_answer', { ...goodAnswer('tu_2_0'), items: [{ product_id: GLYCINATE, claims: [] }] }, 'tu_4_0'), deps(ctx));
      expect(out).toMatchObject({
        result: { published: false, refusals: 1, failures: [{ rule: 'input', detail: '/items/0/verdicts: Invalid input: expected array, received undefined' }] },
        commit: { state: { find_id: 'tu_2_0', from: state(0), to: state(1) } },
      });
    });
  });

  it('counts nothing when the find id names no stored find', async () => {
    quiet();
    await inChat('publish-no-find', async (ctx) => {
      expect(await runAnswerTool(call('publish_answer', goodAnswer('tu_9_0'), 'tu_4_0'), deps(ctx))).toEqual({
        result: {
          published: false,
          failures: [{
            rule: 'find_id',
            detail: 'No stored result has find_id "tu_9_0" in this chat. A chat keeps only its newest 20 results. Call find_products again, and publish the find_id that it returns.',
          }],
        },
      });
    });
  });

  it('tells the model to call find_products again for a find that the store no longer keeps (review.find_id_detail)', async () => {
    quiet();
    await inChat('publish-pruned', async (ctx) => {
      await storedFind(ctx);
      const finds = new FindStore(ctx.storage);
      const newer = parseStorableFind(wheyResult());
      if (!newer.ok) throw new Error('the fixture does not parse');
      for (let n = 3; n <= 22; n += 1) finds.insert({ ...newer.value, find_id: FindId.parse(`tu_${n}_0`) }, 2_000 + n);
      const out = await runAnswerTool(call('publish_answer', goodAnswer('tu_2_0'), 'tu_30_0'), deps(ctx));
      expect(out.result).toMatchObject({ published: false, failures: [{ rule: 'find_id', detail: expect.stringContaining('Call find_products again') }] });
      expect(out.commit).toBeUndefined();
    });
  });

  it('sets the count of a find to 0 when a publish of it passes (review.count_never_resets)', async () => {
    quiet();
    await inChat('publish-reset', async (ctx) => {
      await storedFind(ctx);
      new FindStore(ctx.storage).setState('tu_2_0', state(0), state(1));
      const out = await runAnswerTool(call('publish_answer', goodAnswer('tu_2_0'), 'tu_6_0'), deps(ctx));
      expect(out.result).toEqual({ published: true, outcome: 'matches', items: 1 });
      expect(out.commit?.state).toEqual({ find_id: 'tu_2_0', from: state(1), to: state(0) });
      ctx.storage.transactionSync(() => applyAnswerCommit(out.commit ?? {}, { storage: ctx.storage, run_id: 'turn-1', seq: 6, now: 5 }));
      expect(new FindStore(ctx.storage).get('tu_2_0')?.refusals).toBe(0);
    });
  });

  it('publishes the fallback card once: a third refusal in a row returns its failures and no second card', async () => {
    quiet();
    await inChat('publish-third', async (ctx) => {
      await storedFind(ctx);
      new FindStore(ctx.storage).setState('tu_2_0', state(0), state(2, true));
      const out = await runAnswerTool(call('publish_answer', badAnswer('tu_2_0'), 'tu_8_0'), deps(ctx));
      expect(out).toMatchObject({
        result: {
          published: false,
          refusals: 3,
          note: 'The fallback card of this find_id is already published. Fix each failure and call publish_answer again, or answer the shopper in text.',
        },
        commit: { state: { find_id: 'tu_2_0', from: state(2, true), to: state(3, true) } },
      });
      expect(out.commit?.card).toBeUndefined();
    });
  });

  it('records the fallback that an oversized answer causes, and sends no second fallback for it (verify.fallback_twice)', async () => {
    quiet();
    await inChat('publish-fallback-once', async (ctx) => {
      const large = parseStorableFind(largest({ char: '₹', need: 'prefer', leftOut: 40 }));
      if (!large.ok) throw new Error('the large fixture does not parse');
      new FindStore(ctx.storage).insert(large.value, 1_000);
      const id = large.value.find_id;
      const oversized = await runAnswerTool(call('publish_answer', fullAnswer(large.value, '₹'), 'tu_4_0'), deps(ctx));
      expect(oversized.result).toMatchObject({ published: true, fallback: true });
      expect(oversized.commit?.state).toEqual({ find_id: id, from: state(0), to: state(0, true) });
      ctx.storage.transactionSync(() => applyAnswerCommit(oversized.commit ?? {}, { storage: ctx.storage, run_id: 'turn-1', seq: 4, now: 5 }));

      // Two refusals in a row, then the same oversized answer again: no call sends a second fallback card.
      const outs = [];
      for (const [n, args] of [[6, badAnswer(id)], [8, badAnswer(id)], [10, fullAnswer(large.value, '₹')]] as const) {
        const out = await runAnswerTool(call('publish_answer', args, `tu_${n}_0`), deps(ctx));
        ctx.storage.transactionSync(() => applyAnswerCommit(out.commit ?? {}, { storage: ctx.storage, run_id: 'turn-1', seq: n, now: 5 }));
        outs.push(out);
      }
      expect(outs.map((out) => [out.result, out.commit?.card === undefined])).toEqual([
        // The first refusal promises no fallback card, as none comes (verify.refused_note_after_fallback).
        [expect.objectContaining({ published: false, refusals: 1, note: NO_NEW_CARD }), true],
        [expect.objectContaining({ published: false, refusals: 2, note: FALLBACK_SHOWN }), true],
        [{
          published: false, refusals: 0,
          note: 'The answer did not fit the limits of a card, and the fallback card of this find_id is already published. Publish a shorter answer, or answer the shopper in text.',
        }, true],
      ]);
      expect(new FindStore(ctx.storage).get(id)).toMatchObject({ refusals: 0, fallback_sent: true });
    });
  });

  it('keeps the fallback flag at a pass: an oversized answer, a pass and two refusals send one fallback card (verify.flag_after_pass_untested)', async () => {
    quiet();
    await inChat('publish-flag-after-pass', async (ctx) => {
      const large = parseStorableFind(largest({ char: '₹', need: 'prefer', leftOut: 40 }));
      if (!large.ok) throw new Error('the large fixture does not parse');
      new FindStore(ctx.storage).insert(large.value, 1_000);
      const id = large.value.find_id;
      const pass = { find_id: id, headline: 'One pick.', items: [{ product_id: large.value.ranked[0]?.card.product_id, claims: [], verdicts: [] }], notes: [] };
      const outs = [];
      for (const [n, args] of [[4, fullAnswer(large.value, '₹')], [6, pass], [8, badAnswer(id)], [10, badAnswer(id)]] as const) {
        const out = await runAnswerTool(call('publish_answer', args, `tu_${n}_0`), deps(ctx));
        ctx.storage.transactionSync(() => applyAnswerCommit(out.commit ?? {}, { storage: ctx.storage, run_id: 'turn-1', seq: n, now: 5 }));
        outs.push(out);
      }
      expect(outs.map((out) => [out.result, out.commit?.card === undefined])).toEqual([
        [expect.objectContaining({ published: true, fallback: true }), false],
        [{ published: true, outcome: 'matches', items: 1 }, false],
        [expect.objectContaining({ published: false, refusals: 1, note: NO_NEW_CARD }), true],
        [expect.objectContaining({ published: false, refusals: 2, note: FALLBACK_SHOWN }), true],
      ]);
      expect(new FindStore(ctx.storage).get(id)).toMatchObject({ refusals: 2, fallback_sent: true });
    });
  });

  it('promises no fallback card when none fits the result: two refusals give no card (verify.refused_note_after_fallback)', async () => {
    quiet();
    await inChat('publish-no-fallback', async (ctx) => {
      // 60 long reasons left out keep even the fallback card over the cap.
      const large = parseStorableFind(largest({ char: '₹', need: 'prefer', leftOut: 60 }));
      if (!large.ok) throw new Error('the large fixture does not parse');
      expect(gateFallback(large.value)).toBeNull();
      new FindStore(ctx.storage).insert(large.value, 1_000);
      const outs = [];
      for (const n of [4, 6]) {
        const out = await runAnswerTool(call('publish_answer', badAnswer(large.value.find_id), `tu_${n}_0`), deps(ctx));
        ctx.storage.transactionSync(() => applyAnswerCommit(out.commit ?? {}, { storage: ctx.storage, run_id: 'turn-1', seq: n, now: 5 }));
        outs.push(out);
      }
      expect(outs.map((out) => [out.result, out.commit?.card === undefined])).toEqual([
        [expect.objectContaining({ published: false, refusals: 1, note: NO_NEW_CARD }), true],
        [expect.objectContaining({ published: false, refusals: 2, note: 'No card can show this result. Answer the shopper in text.' }), true],
      ]);
    });
  });

  it('says what the trim took off a published card, as counts (review.trim_not_told)', async () => {
    quiet();
    await inChat('publish-trimmed', async (ctx) => {
      const large = parseStorableFind(largest({ char: 'x', need: 'must', leftOut: 2 }));
      if (!large.ok) throw new Error('the large fixture does not parse');
      new FindStore(ctx.storage).insert(large.value, 1_000);
      const out = await runAnswerTool(call('publish_answer', fullAnswer(large.value, 'x'), 'tu_4_0'), deps(ctx));
      expect(out.result).toEqual({
        published: true, outcome: 'matches', items: 5,
        trimmed: { evidence: 25, cut_texts: 0, claims: 6, notes: 0 },
        trim_note: 'To fit the size limit, the card left out the counted evidence entries, claims and notes, and it cut the counted evidence texts to 100 characters.',
      });
    });
  });

  it('logs one publish_answer event with counts and fixed codes only', async () => {
    const log = quiet();
    await inChat('publish-log', async (ctx) => {
      await storedFind(ctx);
      log.mockClear();
      await runAnswerTool(call('publish_answer', badAnswer('tu_2_0'), 'tu_4_0'), deps(ctx));
    });
    const lines = log.mock.calls.map((line) => String(line[0]));
    expect(lines).toEqual(['{"event":"publish_answer","outcome":"refused","count":0,"failures":1,"refusals":1,"reason":null}']);
  });
});

describe('the errors that go back to the model (verify.error_list_unbounded)', () => {
  /** The input with `field` filled with zeros, as long as the whole input stays within the 32 KiB of a tool input. */
  const zeros = (base: Record<string, unknown>, field: string) => {
    const empty = JSON.stringify({ ...base, [field]: [] }).length;
    return { ...base, [field]: Array<number>(Math.floor((32_768 - empty) / 2)).fill(0) };
  };

  it('each tool gives at most 20 errors within 4 KiB, and the count of the others', async () => {
    quiet();
    await inChat('errors-capped', async (ctx) => {
      const catalog = findCatalog();
      const inputs: Array<[string, Record<string, unknown>, string]> = [
        ['get_category_context', zeros({ message: 'magnesium' }, 'rewrite_terms'), 'more_errors'],
        ['find_products', zeros(FIND_ARGS, 'unresolved'), 'more_errors'],
        ['publish_answer', zeros({ find_id: 'tu_9_0', headline: 'One pick.', notes: [] }, 'items'), 'more_failures'],
      ];
      for (const [name, input, moreKey] of inputs) {
        expect(JSON.stringify(input).length).toBeLessThanOrEqual(32_768);
        const out = await runAnswerTool(call(name, input), deps(ctx, { openCatalogDb: () => catalog.db }));
        const result = out.result as Record<string, unknown>;
        const list = (result['errors'] ?? result['failures']) as unknown[];
        expect(list).toHaveLength(20);
        expect(JSON.stringify(result).length).toBeLessThan(4_096 + 200);
        expect(result[moreKey]).toBeGreaterThan(16_000);
      }
      expect(catalog.queries).toEqual([]);
    });
  });

  it('keeps the errors within 4 KiB of JSON when each text needs escapes (verify.byte_cap_untested)', async () => {
    quiet();
    await inChat('errors-bytes', async (ctx) => {
      // Each item has an unknown key of control characters, and JSON writes each one as \u0001, in 6 bytes.
      // The three failures take 1,368 + 1,368 + 1,361 = 4,097 bytes of JSON, 1 byte more than 4 KiB. So the result keeps two.
      const keys = ['\u0001'.repeat(218), '\u0001'.repeat(218), `${'\u0001'.repeat(216)}abcde`];
      const failure = (i: number) => ({ rule: 'input', detail: `/items/${i}: Unrecognized key: "${keys[i]}"` });
      expect([0, 1, 2].map((i) => utf8ByteLength(JSON.stringify(failure(i))))).toEqual([1_368, 1_368, 1_361]);
      const items = keys.map((key) => ({ product_id: GLYCINATE, claims: [], verdicts: [], [key]: 1 }));
      const out = await runAnswerTool(call('publish_answer', { find_id: 'tu_9_0', headline: 'One pick.', items, notes: [] }), deps(ctx));
      expect(out.result).toEqual({ published: false, failures: [failure(0), failure(1)], more_failures: 1 });
    });
  });

  it('cuts a long error text, such as a long unknown key in the zod message', async () => {
    quiet();
    await inChat('errors-cut', async (ctx) => {
      const out = await runAnswerTool(call('get_category_context', { message: 'magnesium', rewrite_terms: [], ['k'.repeat(20_000)]: 1 }), deps(ctx));
      const errors = (out.result as { errors: Array<{ path: string; message: string }> }).errors;
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message.length).toBeLessThanOrEqual(300);
      expect(errors[0]?.message.endsWith('…')).toBe(true);
    });
  });
});

describe('applyAnswerCommit: the writes in the closing transaction', () => {
  const NEW_CALL = {
    run_id: 'turn-1', assistant_seq: 4, tool_name: 'publish_answer', capability_kind: 'server' as const, continuation: 'continue_loop' as const,
    input_digest: 'sha256:x', input_valid: true, contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null,
  };

  it('stores a card as one display call after the calls of its row, closed as ack_only', async () => {
    quiet();
    await inChat('commit-card', async (ctx) => {
      await storedFind(ctx);
      const ledger = new CallLedger(ctx.storage);
      ledger.insertCalls([{ ...NEW_CALL, tool_use_id: 'tu_4_0', tool_index: 0 }], 1);
      const out = await runAnswerTool(call('publish_answer', goodAnswer('tu_2_0'), 'tu_4_0'), deps(ctx));
      const card = out.commit?.card;
      const delivered = ctx.storage.transactionSync(() => applyAnswerCommit(out.commit ?? {}, { storage: ctx.storage, run_id: 'turn-1', seq: 4, now: 5 }));
      expect(delivered).toEqual([{ type: 'tool_use', id: 'tu_4_1', name: 'render_answer_card', input: card?.input }]);
      expect(ledger.get('tu_4_1')).toMatchObject({
        run_id: 'turn-1', assistant_seq: 4, tool_index: 1, tool_name: 'render_answer_card', capability_kind: 'display', continuation: 'ack_only',
        input_digest: card?.digest, input_valid: true, status: 'closed', outcome_kind: 'ack_only', result_seq: null,
      });
    });
  });

  it('writes nothing when the refusal count moved since the tool read it', async () => {
    quiet();
    await inChat('commit-moved', async (ctx) => {
      await storedFind(ctx);
      const out = await runAnswerTool(call('publish_answer', badAnswer('tu_2_0'), 'tu_4_0'), deps(ctx));
      new FindStore(ctx.storage).setState('tu_2_0', state(0), state(1));
      const moved = ctx.storage.transactionSync(() => applyAnswerCommit(out.commit ?? {}, { storage: ctx.storage, run_id: 'turn-1', seq: 4, now: 5 }));
      expect(moved).toBe('moved');
      expect(new FindStore(ctx.storage).get('tu_2_0')?.refusals).toBe(1);
    });
  });

  it('stores a find result', async () => {
    quiet();
    await inChat('commit-find', async (ctx) => {
      const find = (await runAnswerTool(call('find_products', FIND_ARGS, 'tu_2_0'), deps(ctx))).commit?.find;
      ctx.storage.transactionSync(() => applyAnswerCommit({ ...(find === undefined ? {} : { find }) }, { storage: ctx.storage, run_id: 'turn-1', seq: 2, now: 5 }));
      expect(new FindStore(ctx.storage).get('tu_2_0')?.result.find_id).toBe(FindId.parse('tu_2_0'));
    });
  });

  it('the card cites the stored evidence row by its text, never the pointer', async () => {
    quiet();
    await inChat('commit-text', async (ctx) => {
      await storedFind(ctx);
      const out = await runAnswerTool(call('publish_answer', goodAnswer('tu_2_0'), 'tu_4_0'), deps(ctx));
      expect(JSON.stringify(out.commit?.card?.input)).not.toContain(SWEETENER_ROW);
    });
  });
});
