import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AttributeCode, CollectionId, ConditionId, CriterionCode, FindId, ProductId, toFindProductsResult, UnitCode, type AttributeRow, type Condition, type Constraint,
  type ResolvedRequest,
} from '../../src/answer';
import { CatalogQueryError, type SqlQuery } from '../../src/catalog/db';
import { decide, findProducts, FIND_TIMEOUT_MS, fitOf, LEFT_OUT, type Found, type PoolProduct } from '../../src/catalog/find_products';
import { fakeCatalogDb } from './fake_db';

afterEach(() => vi.restoreAllMocks());

const logLines = () => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
};

const NOW = Date.parse('2026-10-21T02:00:00Z');
const attr = (code: string) => AttributeCode.parse(code);
const coll = (id: string) => CollectionId.parse(id);
const crit = (code: string) => CriterionCode.parse(code);
const product = (n: number) => ProductId.parse(`1a000000-0000-4000-8000-${String(n).padStart(12, '0')}`);
const packId = (n: number) => `2b000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const MAGNESIUM = coll('type:magnesium');
const BRAND = coll('brand:wellbeing');

const attribute = (key: string, label: string, shape: AttributeRow['shape'], unit: string | null, source: AttributeRow['source'], denominator: string | null): AttributeRow => ({
  key: attr(key), label, shape, unit: unit === null ? null : UnitCode.parse(unit), denominator, source,
});
const ATTRIBUTES = new Map([
  attribute('price_per_pack', 'Price per pack', 'amount', 'paise', 'offer', 'per_size'),
  attribute('price_per_serving', 'Price per serving', 'amount', 'paise', 'computed', 'per_serving'),
  attribute('magnesium_per_serving_mg', 'Magnesium per serving', 'amount', 'mg', 'fact', 'per_serving'),
].map((row) => [row.key, row]));

function request(partial: Partial<ResolvedRequest> = {}): ResolvedRequest {
  return {
    collections: [{ id: MAGNESIUM, need: 'must' }], constraints: [], conditions: [], text: null, objective: { kind: 'best_fit' }, tilts: [],
    mentions: [], unresolved: [], populations: [], ...partial,
  };
}

/** A v3 product of the pool: fit 0.52 by default (dosage 6 at 0.6, form 4 at 0.4). */
function pool(n: number, partial: Partial<PoolProduct> = {}): PoolProduct {
  return {
    product_id: product(n), name: `Magnesium ${n}`, brand: 'Acme', eval_final: 6, collections: [MAGNESIUM], text_hit: null, price: null,
    listings: [], packs: [], criteria: [{ criterion: crit('dosage'), level: 6, weight: 0.6 }, { criterion: crit('form'), level: 4, weight: 0.4 }],
    displayed: [], quantities: [], evidence: [], ...partial,
  };
}

const found = (partial: Partial<Found> = {}): Found => ({ left: [], rows: [], attributes: ATTRIBUTES, unfound: [], invalid: 0, dropped: 0, ...partial });

const run = (req: ResolvedRequest, rows: Partial<Found>) => decide({
  find_id: FindId.parse('find_1'), context: [], request: req, names: new Map([[MAGNESIUM, 'Magnesium'], [BRAND, 'Wellbeing Nutrition']]), found: found(rows), now: NOW,
}).result;

const mg = (num: number) => ({ key: 'magnesium_per_serving_mg', num, unit: 'mg', status: 'ok' });
const atLeast200: Constraint = { attribute: attr('magnesium_per_serving_mg'), op: 'gte', value: { shape: 'amount', num: 200, unit: UnitCode.parse('mg') }, need: 'must' };
const sweetener: Condition = { id: ConditionId.parse('no_artificial_sweetener'), text: 'No artificial sweetener', need: 'must', search: ['sucralose'] };
const hit = (pointer: string) => ({ cond: 0, pointer, criterion: crit('additive_profile'), body: 'No sweetener is named on the label.' });

describe('fitOf', () => {
  it('is the mean of the effective levels weighted by the pack weights, over 10', () => {
    expect(fitOf(pool(1).criteria, [])).toBe(0.52);
  });

  it('moves the weights by the tilts before the mean', () => {
    // dosage 0.6 + 0.2 and form 0.4 - 0.2: 0.8 x 6 + 0.2 x 4 = 5.6.
    expect(fitOf(pool(1).criteria, [{ criterion: crit('dosage'), delta: 0.2, reason: 'request' }, { criterion: crit('form'), delta: -0.2, reason: 'request' }])).toBe(0.56);
  });

  it('is null when no weight is above 0', () => {
    expect(fitOf([{ criterion: crit('dosage'), level: 6, weight: 0 }], [])).toBe(null);
  });
});

describe('decide: the lanes', () => {
  it('puts a product that meets every must constraint in match, one with an unknown in unknown, and leaves one that fails out as checked', () => {
    const result = run(request({ constraints: [atLeast200] }), { rows: [pool(1, { quantities: [mg(250)] }), pool(2), pool(3, { quantities: [mg(150)] })] });
    expect(result.ranked.map(({ card }) => [card.product_id, card.lane, card.constraints])).toEqual([
      [product(1), 'match', [{ attribute: 'magnesium_per_serving_mg', outcome: 'meets' }]],
      [product(2), 'unknown', [{ attribute: 'magnesium_per_serving_mg', outcome: 'unknown', reason: 'no_fact' }]],
    ]);
    expect(result.left_out).toEqual([{ reason: 'fails the Magnesium per serving check', kind: 'checked', count: 1 }]);
  });

  it('keeps a product whose prefer constraint fails, and never moves a product by a condition', () => {
    const prefer = { ...atLeast200, need: 'prefer' as const };
    const result = run(request({ constraints: [prefer], conditions: [sweetener] }), { rows: [pool(1, { quantities: [mg(150)] })] });
    expect(result.ranked.map(({ card }) => [card.lane, card.constraints[0]?.outcome])).toEqual([['match', 'fails']]);
    expect(result.left_out).toEqual([]);
  });
});

describe('decide: the rank order', () => {
  const ids = (req: ResolvedRequest, rows: PoolProduct[]) => run(req, { rows }).ranked.map(({ card }) => card.product_id);
  const fitOfLevel = (level: number) => [{ criterion: crit('dosage'), level, weight: 1 }];

  it('ranks the lane first: match before unknown, also with a lower fit', () => {
    expect(ids(request({ constraints: [atLeast200] }), [pool(1, { criteria: fitOfLevel(9) }), pool(2, { quantities: [mg(300)], criteria: fitOfLevel(2) })]))
      .toEqual([product(2), product(1)]);
  });

  it('then the count of must conditions with at least one evidence row', () => {
    expect(ids(request({ conditions: [sweetener] }), [pool(1, { criteria: fitOfLevel(9) }), pool(2, { criteria: fitOfLevel(2), evidence: [hit('/criteria/3/facts/1')] })]))
      .toEqual([product(2), product(1)]);
  });

  it('then the objective, with no value last: lowest price first, or highest amount first', () => {
    const price = (inr: number) => ({ price_inr: inr, status: 'ok', is_stale: false, observed_at: '2026-10-21T00:00:00+00:00' });
    const lowest = request({ objective: { kind: 'lowest', attribute: attr('price_per_pack') } });
    expect(ids(lowest, [pool(1, { price: price(900) }), pool(2), pool(3, { price: price(450) })])).toEqual([product(3), product(1), product(2)]);
    const highest = request({ objective: { kind: 'highest', attribute: attr('magnesium_per_serving_mg') } });
    expect(ids(highest, [pool(1, { quantities: [mg(100)] }), pool(2), pool(3, { quantities: [mg(400)] })])).toEqual([product(3), product(1), product(2)]);
  });

  it('then the prefer score: prefer collections, a prefer text and prefer constraints that the product meets', () => {
    const req = request({
      collections: [{ id: MAGNESIUM, need: 'must' }, { id: BRAND, need: 'prefer' }],
      text: { query: 'glycinate', need: 'prefer' },
      constraints: [{ ...atLeast200, need: 'prefer' }],
    });
    const rows = [
      pool(1, { criteria: fitOfLevel(9) }),
      pool(2, { criteria: fitOfLevel(2), collections: [MAGNESIUM, BRAND] }),
      pool(3, { criteria: fitOfLevel(2), collections: [MAGNESIUM, BRAND], text_hit: true, quantities: [mg(300)] }),
      pool(4, { criteria: fitOfLevel(2), text_hit: true }),
    ];
    expect(ids(req, rows)).toEqual([product(3), product(2), product(4), product(1)]);
  });

  it('then the fit, and the product id on a tie', () => {
    expect(ids(request(), [pool(3), pool(1, { criteria: fitOfLevel(5) }), pool(2)])).toEqual([product(2), product(3), product(1)]);
  });
});

describe('decide: the left-out reasons', () => {
  it('counts each reason with its kind, so no product leaves in silence', () => {
    const req = request({ collections: [{ id: MAGNESIUM, need: 'must' }, { id: BRAND, need: 'must' }], text: { query: 'glycinate', need: 'must' }, constraints: [atLeast200] });
    const rows = [
      ...Array.from({ length: 21 }, (_, i) => pool(i + 1, { quantities: [mg(300)] })),
      pool(30, { quantities: [mg(100)] }),
      pool(31, { criteria: [] }),
    ];
    const left = [
      { reason: 'not_in' as const, ord: 2, count: 5 },
      { reason: 'no_home' as const, ord: 1, count: 1 },
      { reason: 'not_graded' as const, ord: 2, count: 3 },
      { reason: 'no_text' as const, ord: null, count: 2 },
      { reason: 'not_graded' as const, ord: null, count: 25 },
    ];
    const result = run(req, { rows, left, invalid: 1 });
    expect(result.ranked).toHaveLength(20);
    expect(result.left_out).toEqual([
      { reason: 'not graded', kind: 'not_checked', count: 29 },
      { reason: 'not in Wellbeing Nutrition', kind: 'checked', count: 5 },
      { reason: 'does not match the search words', kind: 'not_checked', count: 2 },
      { reason: 'category not known yet', kind: 'not_checked', count: 1 },
      { reason: 'fails the Magnesium per serving check', kind: 'checked', count: 1 },
      { reason: 'invalid catalog data', kind: 'not_checked', count: 1 },
      { reason: 'ranked below the top 20', kind: 'not_checked', count: 1 },
    ]);
  });

  it('names a reason by the label of the attribute and the name of the collection', () => {
    expect(LEFT_OUT.fails('Price per pack')).toEqual({ reason: 'fails the Price per pack check', kind: 'checked' });
    expect(LEFT_OUT.notIn('Magnesium')).toEqual({ reason: 'not in Magnesium', kind: 'checked' });
  });

  // RealDose invariant 11: "KSM66" does not match "KSM-66" by the words, but code cannot verify that
  // the product lacks it. So the miss is not_checked, and with no card the outcome stays unknown.
  it('counts a word miss of a must text as not_checked, so the outcome stays unknown', () => {
    expect(LEFT_OUT.noTextMatch).toEqual({ reason: 'does not match the search words', kind: 'not_checked' });
    const result = run(request({ text: { query: 'KSM66', need: 'must' } }), { left: [{ reason: 'no_text', ord: null, count: 4 }] });
    expect(result.left_out).toEqual([{ reason: 'does not match the search words', kind: 'not_checked', count: 4 }]);
    expect(toFindProductsResult(result).outcome).toBe('unknown');
  });

  it('leaves out a card that does not parse as invalid catalog data', () => {
    const result = run(request(), { rows: [pool(1, { eval_final: 11 }), pool(2)] });
    expect(result.ranked.map(({ card }) => card.product_id)).toEqual([product(2)]);
    expect(result.left_out).toEqual([{ reason: 'invalid catalog data', kind: 'not_checked', count: 1 }]);
  });
});

describe('decide: the card', () => {
  it('shows the price, the pack, the typed facts, the collections and the evidence of the conditions', () => {
    const row = pool(1, {
      price: { price_inr: 1259, status: 'ok', is_stale: false, observed_at: '2026-10-20T16:30:00+00:00' },
      listings: [packId(1)],
      packs: [{ id: packId(1), product_id: product(1), quantity: 60, unit: 'count' }],
      displayed: [attr('magnesium_per_serving_mg'), attr('price_per_pack'), attr('price_per_serving')],
      quantities: [mg(300)],
      evidence: [hit('/criteria/3/facts/1')],
    });
    const [entry] = run(request({ conditions: [sweetener] }), { rows: [row] }).ranked;
    expect(entry?.card).toEqual({
      product_id: product(1), name: 'Magnesium 1', brand: 'Acme', pack: { id: packId(1), size: '60 count' }, lane: 'match',
      reasons: [{ collection: 'type:magnesium', via: 'type' }], constraints: [], health: [],
      price: { paise: 125900, status: 'ok', age_h: 9.5 }, fit: 0.52, eval_final: 6,
      facts: [
        { attribute: 'magnesium_per_serving_mg', label: 'Magnesium per serving', unit: 'mg', value: { shape: 'amount', num: 300, unit: 'mg' }, comparator: 'eq' },
        { attribute: 'price_per_pack', label: 'Price per pack', unit: 'paise', value: { shape: 'amount', num: 125900, unit: 'paise' }, comparator: 'eq' },
      ],
      evidence: [{ pointer: '/criteria/3/facts/1', condition: 'no_artificial_sweetener', criterion: 'additive_profile', text: 'No sweetener is named on the label.' }],
    });
  });

  it('keeps the unfound mentions for the outcome', () => {
    expect(run(request(), { unfound: [product(9)] }).unfound_mentions).toEqual([product(9)]);
  });
});

// ── The tool with a fake database ──

const CONTEXT_ROW = {
  id: 'type:magnesium', parent: 'type:minerals', catalog: { products: 41, brands: 30, price_inr: { min: 300, median: 700, max: 4500 } },
  fields: [
    { code: 'magnesium_per_serving_mg', label: 'Magnesium per serving', kind: 'amount', unit: 'mg', per: 'per_serving', filterable: true, comparable: true },
    { code: 'price_per_pack', label: 'Price per pack', kind: 'amount', unit: 'paise', per: 'per_size', filterable: true, comparable: true },
  ],
  criteria: [{ code: 'dosage', weight: 0.6 }, { code: 'form', weight: 0.4 }],
  related: [{ id: 'type:minerals', name: 'Minerals', relation: 'parent' }],
  tags: [], groups: [], keywords: [],
};

const FOUND_ROW = {
  left: [{ reason: 'not_graded', ord: null, count: 25 }],
  rows: [{ ...pool(1, { quantities: [mg(250)] }), product_id: product(1) }],
  attributes: [...ATTRIBUTES.values()],
  unfound: [],
};

const respond = (answers: { collections?: unknown[]; context?: unknown[]; result?: unknown } = {}) => (q: SqlQuery) => {
  if (q.text.includes('AS collections')) return [{ collections: answers.collections ?? [{ id: 'type:magnesium', kind: 'type', name: 'Magnesium', description: 'Magnesium for sleep.' }] }];
  if (q.text.includes('AS context')) return [{ context: answers.context ?? [CONTEXT_ROW] }];
  if (q.text.includes('AS result')) return [{ result: answers.result ?? FOUND_ROW }];
  return [];
};

const ARGS = {
  collections: [{ id: 'type:magnesium', need: 'must' }],
  constraints: [{ attribute: 'magnesium_per_serving_mg', op: 'gte', value: { shape: 'amount', num: 200, unit: 'mg' }, need: 'must' }],
  conditions: [{ id: 'no_artificial_sweetener', text: 'No artificial sweetener', need: 'prefer', search: ['artificial sweetener', 'sucralose'] }],
  text: null, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [],
};

describe('findProducts', () => {
  const clockOf = (start: number) => {
    let time = start;
    return { now: () => time, advance: (ms: number) => { time += ms; } };
  };
  const findId = FindId.parse('toolu_1');

  it('reads the collections, the context and the pool in one read-only transaction, each statement within the time left of 2 s', async () => {
    logLines();
    const clock = clockOf(NOW);
    const answer = respond();
    const { db, queries } = fakeCatalogDb({ respond: (q) => { if (q.values.length > 0) clock.advance(400); return answer(q); } });
    const out = await findProducts(db, ARGS, { findId, now: clock.now });
    expect(FIND_TIMEOUT_MS).toBe(2000);
    expect(queries.map((q) => (q.values.length === 0 ? q.text : q.text.slice(0, 15)))).toEqual([
      "BEGIN READ ONLY; SET LOCAL statement_timeout = '2000ms'",
      'WITH cols AS (S',
      "SET LOCAL statement_timeout = '1600ms'",
      'WITH chosen AS ',
      "SET LOCAL statement_timeout = '1200ms'",
      'WITH req AS (SE',
      'COMMIT',
    ]);
    expect(queries[1]?.values).toEqual([['type:magnesium']]);
    expect(queries[3]?.values).toEqual([['type:magnesium'], ['type'], ['magnesium'], [], 5, []]);
    expect(queries[5]?.values).toEqual([
      ['type:magnesium'], ['must'], null, null, [], ['magnesium_per_serving_mg'], [0, 0], ['artificial sweetener', 'sucralose'],
    ]);
    expect(out.ok && out.result).toMatchObject({
      find_id: 'toolu_1', outcome: 'matches', left_out: [{ reason: 'not graded', kind: 'not_checked', count: 25 }],
    });
    expect(out.ok && out.stored.context.map(({ collection, score, match }) => [collection, score, match])).toEqual([[
      { id: 'type:magnesium', kind: 'type', name: 'Magnesium', description: 'Magnesium for sleep.', parent: 'type:minerals' }, 0,
      { name: null, name_score: 0, product_score: 0, matched_products: 0 },
    ]]);
  });

  it('returns the parse errors, and reads nothing', async () => {
    logLines();
    const { db, queries } = fakeCatalogDb({ respond: respond() });
    expect(await findProducts(db, { ...ARGS, conditions: 'none' }, { findId })).toEqual({
      ok: false, errors: [{ path: '/conditions', message: 'Invalid input: expected array, received string' }],
    });
    expect(queries).toEqual([]);
  });

  it('returns the plan errors of a collection that is not active, and reads no pool', async () => {
    logLines();
    const { db, queries } = fakeCatalogDb({ respond: respond({ collections: [] }) });
    const out = await findProducts(db, ARGS, { findId });
    expect(out).toEqual({
      ok: false,
      errors: [
        { path: '/collections/0/id', message: '"type:magnesium" is not in the category context. Use one of these collections: .' },
        { path: '/constraints/0/attribute', message: '"magnesium_per_serving_mg" is not a field of the category context. Use one of these fields: .' },
      ],
    });
    expect(queries.map((q) => q.text.slice(0, 15))).toEqual(['BEGIN READ ONLY', 'WITH cols AS (S', 'COMMIT']);
  });

  it('returns a result that did not complete when the budget runs out, and rolls back', async () => {
    const lines = logLines();
    const { db, queries } = fakeCatalogDb({
      respond: (q) => {
        if (q.text.includes('AS result')) throw new CatalogQueryError('timeout', 'canceling statement due to statement timeout');
        return respond()(q);
      },
    });
    const out = await findProducts(db, ARGS, { findId, now: () => NOW });
    expect(out.ok && out.result).toEqual({ find_id: 'toolu_1', outcome: 'failure', cards: [], left_out: [], related: [{ id: 'type:minerals', name: 'Minerals', relation: 'parent' }] });
    expect(out.ok && out.stored.request.constraints).toEqual([ARGS.constraints[0]]);
    expect(queries.at(-1)?.text).toBe('ROLLBACK');
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ event: 'find_products', outcome: 'failure', reason: 'timeout' });
  });

  it('stops before a statement when no time is left', async () => {
    logLines();
    const clock = clockOf(NOW);
    const answer = respond();
    const { db, queries } = fakeCatalogDb({ respond: (q) => { if (q.values.length > 0) clock.advance(FIND_TIMEOUT_MS); return answer(q); } });
    const out = await findProducts(db, ARGS, { findId, now: clock.now });
    expect(out.ok && out.result.outcome).toBe('failure');
    expect(queries.map((q) => q.text.slice(0, 15))).toEqual(['BEGIN READ ONLY', 'WITH cols AS (S', 'ROLLBACK']);
  });

  it('lets any other query error propagate for the dispatcher to map', async () => {
    logLines();
    const { db } = fakeCatalogDb({ error: new CatalogQueryError('db_error', 'permission denied for table evidence') });
    await expect(findProducts(db, ARGS, { findId })).rejects.toThrow('permission denied for table evidence');
  });

  it('logs one find_products event with numbers and fixed codes only', async () => {
    const lines = logLines();
    const { db } = fakeCatalogDb({ respond: respond() });
    await findProducts(db, { ...ARGS, text: { query: 'my secret goal', need: 'prefer' } }, { findId, now: () => NOW });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      event: 'find_products', outcome: 'matches', count: 1, graded: 1, checked: 0, not_checked: 25, conditions: 1, evidence_rows: 0, failures: 0,
      reason: null, duration_ms: 0,
    });
    expect(lines[0]).not.toMatch(/secret|magnesium|sweetener|1a000000/i);
  });
});
