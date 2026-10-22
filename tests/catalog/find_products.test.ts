import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AttributeCode, CollectionId, ConditionId, CriterionCode, FindId, ProductId, toFindProductsResult, UnitCode, type AttributeRow, type Condition, type Constraint,
  type ResolvedRequest,
} from '../../src/answer';
import { CatalogQueryError, type SqlQuery } from '../../src/catalog/db';
import {
  decide, findProducts, FIND_TIMEOUT_MS, fitOf, LEFT_OUT, parseCards, parsePool, type CardProduct, type CardRows, type Pool, type PoolProduct,
} from '../../src/catalog/find_products';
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
const PRICE_PER_PACK = attribute('price_per_pack', 'Price per pack', 'amount', 'paise', 'offer', 'per_size');
const MAGNESIUM_MG = attribute('magnesium_per_serving_mg', 'Magnesium per serving', 'amount', 'mg', 'fact', 'per_serving');
// What the pool statement returns: the request's attributes and every offer attribute.
const POOL_ATTRIBUTES = new Map([PRICE_PER_PACK, attribute('price_per_serving', 'Price per serving', 'amount', 'paise', 'offer', 'per_serving'), MAGNESIUM_MG]
  .map((row) => [row.key, row]));

function request(partial: Partial<ResolvedRequest> = {}): ResolvedRequest {
  return {
    collections: [{ id: MAGNESIUM, need: 'must' }], constraints: [], conditions: [], text: null, objective: { kind: 'best_fit' }, tilts: [],
    mentions: [], unresolved: [], populations: [], ...partial,
  };
}

/** A v3 product of the pool: fit 0.52 by default (dosage 6 at 0.6, form 4 at 0.4). */
function pool(n: number, partial: Partial<PoolProduct> = {}): PoolProduct {
  return {
    product_id: product(n), ords: [1], eval_final: 6, text_hit: null,
    criteria: [{ criterion: crit('dosage'), level: 6, weight: 0.6 }, { criterion: crit('form'), level: 4, weight: 0.4 }],
    quantities: [], must_hits: [], price: null, ...partial,
  };
}

function cardData(n: number, partial: Partial<CardProduct> = {}): CardProduct {
  return { product_id: product(n), name: `Magnesium ${n}`, brand: 'Acme', price: null, listings: [], packs: [], displayed: [], quantities: [], evidence: [], ...partial };
}

const poolOf = (partial: Partial<Pool> = {}): Pool => ({ left: [], rows: [], attributes: POOL_ATTRIBUTES, unfound: [], invalid: 0, dropped: 0, ...partial });

/** The rank and the cards, with card data for each product of the pool unless `cards` gives other data. */
function run(req: ResolvedRequest, partial: Partial<Pool>, cards: CardProduct[] = [], cardRows: Partial<CardRows> = {}) {
  const thePool = poolOf(partial);
  const rows = new Map(thePool.rows.map((row) => [row.product_id, cardData(Number(row.product_id.slice(-12)))]));
  for (const data of cards) rows.set(data.product_id, data);
  return decide({
    find_id: FindId.parse('find_1'), context: [], request: req, names: new Map([[MAGNESIUM, 'Magnesium'], [BRAND, 'Wellbeing Nutrition']]),
    pool: thePool, cards: { rows, attributes: new Map(), invalid: 0, dropped: 0, ...cardRows }, now: NOW,
  });
}

const mg = (num: number) => ({ key: 'magnesium_per_serving_mg', num, unit: 'mg', status: 'ok' });
const atLeast200: Constraint = { attribute: attr('magnesium_per_serving_mg'), op: 'gte', value: { shape: 'amount', num: 200, unit: UnitCode.parse('mg') }, need: 'must' };
const sweetener: Condition = { id: ConditionId.parse('no_artificial_sweetener'), text: 'No artificial sweetener', need: 'must', search: ['sucralose'] };
const vegan: Condition = { id: ConditionId.parse('vegan'), text: 'Vegan', need: 'prefer', search: ['vegan'] };
const hit = (pointer: string, cond = 0) => ({ cond, pointer, criterion: crit('additive_profile'), body: 'No sweetener is named on the label.' });
const okPrice = (inr: number) => ({ price_inr: inr, status: 'ok', is_stale: false, observed_at: '2026-10-21T00:00:00+00:00' });

describe('fitOf', () => {
  it('is the mean of the effective levels weighted by the pack weights, over 10', () => {
    expect(fitOf(pool(1).criteria, [])).toBe(0.52);
  });

  it('moves the weights by the tilts before the mean', () => {
    // dosage 0.6 + 0.2 and form 0.4 - 0.2: 0.8 x 6 + 0.2 x 4 = 5.6.
    expect(fitOf(pool(1).criteria, [{ criterion: crit('dosage'), delta: 0.2, reason: 'request' }, { criterion: crit('form'), delta: -0.2, reason: 'request' }])).toBe(0.56);
  });

  it('is null with no criterion row, or when no weight is above 0', () => {
    expect(fitOf([], [])).toBe(null);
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
    expect(ids(request({ conditions: [sweetener] }), [pool(1, { criteria: fitOfLevel(9) }), pool(2, { criteria: fitOfLevel(2), must_hits: [0] })]))
      .toEqual([product(2), product(1)]);
  });

  it('never counts a prefer condition as a must condition', () => {
    // Condition 1 is a prefer condition. Its row raises nothing, so the fit decides.
    expect(ids(request({ conditions: [sweetener, vegan] }), [pool(1, { criteria: fitOfLevel(9) }), pool(2, { criteria: fitOfLevel(2), must_hits: [1] })]))
      .toEqual([product(1), product(2)]);
  });

  it('then the objective, with no value last: lowest price first, or highest amount first', () => {
    const lowest = request({ objective: { kind: 'lowest', attribute: attr('price_per_pack') } });
    expect(ids(lowest, [pool(1, { price: okPrice(900) }), pool(2), pool(3, { price: okPrice(450) })])).toEqual([product(3), product(1), product(2)]);
    const highest = request({ objective: { kind: 'highest', attribute: attr('magnesium_per_serving_mg') } });
    expect(ids(highest, [pool(1, { quantities: [mg(100)] }), pool(2), pool(3, { quantities: [mg(400)] })])).toEqual([product(3), product(1), product(2)]);
  });

  it('puts the objective before the prefer score', () => {
    const req = request({ collections: [{ id: MAGNESIUM, need: 'must' }, { id: BRAND, need: 'prefer' }], objective: { kind: 'lowest', attribute: attr('price_per_pack') } });
    // Product 2 is in the prefer collection, and product 1 is cheaper. The cheaper one ranks first.
    expect(ids(req, [pool(1, { price: okPrice(450) }), pool(2, { ords: [1, 2], price: okPrice(900) })])).toEqual([product(1), product(2)]);
  });

  it('then the prefer score: prefer collections, a prefer text and prefer constraints that the product meets', () => {
    const req = request({
      collections: [{ id: MAGNESIUM, need: 'must' }, { id: BRAND, need: 'prefer' }],
      text: { query: 'glycinate', need: 'prefer' },
      constraints: [{ ...atLeast200, need: 'prefer' }],
    });
    const rows = [
      pool(1, { criteria: fitOfLevel(9) }),
      pool(2, { criteria: fitOfLevel(2), ords: [1, 2] }),
      pool(3, { criteria: fitOfLevel(2), ords: [1, 2], text_hit: true, quantities: [mg(300)] }),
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
      pool(32, { eval_final: 11 }),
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
    // Product 31 has a v3 eval and no criterion row, so it counts as invalid catalog data, not as not graded.
    expect(result.left_out).toEqual([
      { reason: 'not graded', kind: 'not_checked', count: 28 },
      { reason: 'not in Wellbeing Nutrition', kind: 'checked', count: 5 },
      { reason: 'invalid catalog data', kind: 'not_checked', count: 3 },
      { reason: 'does not match the search words', kind: 'not_checked', count: 2 },
      { reason: 'category not known yet', kind: 'not_checked', count: 1 },
      { reason: 'fails the Magnesium per serving check', kind: 'checked', count: 1 },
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

  it('leaves out a card whose data does not parse as invalid catalog data, and shows the other cards', () => {
    const result = run(request(), { rows: [pool(1), pool(2)] }, [cardData(1, { name: '' })]);
    expect(result.ranked.map(({ card }) => card.product_id)).toEqual([product(2)]);
    expect(result.left_out).toEqual([{ reason: 'invalid catalog data', kind: 'not_checked', count: 1 }]);
  });
});

describe('decide: the card', () => {
  it('shows the price, the pack, the typed facts, the collections and the evidence of each condition', () => {
    const data = cardData(1, {
      price: { price_inr: 1259, status: 'ok', is_stale: false, observed_at: '2026-10-20T16:30:00+00:00' },
      listings: [packId(1)],
      packs: [{ id: packId(1), product_id: product(1), quantity: 60, unit: 'count' }],
      displayed: [attr('magnesium_per_serving_mg'), attr('price_per_pack'), attr('price_per_serving')],
      quantities: [mg(300)],
      evidence: [hit('/criteria/3/facts/1'), { cond: 1, pointer: '/criteria/2/facts/0', criterion: null, body: 'The label says vegan.' }],
    });
    const result = run(request({ conditions: [sweetener, vegan] }), { rows: [pool(1, { must_hits: [0] })] }, [data], { attributes: new Map([[MAGNESIUM_MG.key, MAGNESIUM_MG]]) });
    expect(result.ranked[0]?.card).toEqual({
      product_id: product(1), name: 'Magnesium 1', brand: 'Acme', pack: { id: packId(1), size: '60 count' }, lane: 'match',
      reasons: [{ collection: 'type:magnesium', via: 'type' }], constraints: [], health: [],
      price: { paise: 125900, status: 'ok', age_h: 9.5 }, fit: 0.52, eval_final: 6,
      facts: [
        { attribute: 'magnesium_per_serving_mg', label: 'Magnesium per serving', unit: 'mg', value: { shape: 'amount', num: 300, unit: 'mg' }, comparator: 'eq' },
        { attribute: 'price_per_pack', label: 'Price per pack', unit: 'paise', value: { shape: 'amount', num: 125900, unit: 'paise' }, comparator: 'eq' },
      ],
      evidence: [
        { pointer: '/criteria/3/facts/1', condition: 'no_artificial_sweetener', criterion: 'additive_profile', text: 'No sweetener is named on the label.' },
        { pointer: '/criteria/2/facts/0', condition: 'vegan', criterion: null, text: 'The label says vegan.' },
      ],
    });
  });

  it('keeps the unfound mentions for the outcome, and the count of the dropped rows', () => {
    const result = run(request(), { unfound: [product(9)], dropped: 2 }, [], { dropped: 1 });
    expect(result.unfound_mentions).toEqual([product(9)]);
    expect(result.dropped_rows).toBe(3);
  });
});

describe('parsePool and parseCards', () => {
  const POOL_ROW = {
    id: product(1), ords: [1], final: 6, text: null, crit: { dosage: [6, 0.6], form: [4, 0.4] },
    qty: [['magnesium_per_serving_mg', 250, 'mg', 'ok']], hits: [0], price: null,
  };

  it('reads a row of the pool statement', () => {
    expect(parsePool({ left: [], rows: [POOL_ROW], attributes: [], unfound: [] }).rows).toEqual([{
      product_id: product(1), ords: [1], eval_final: 6, text_hit: null,
      criteria: [{ criterion: 'dosage', level: 6, weight: 0.6 }, { criterion: 'form', level: 4, weight: 0.4 }],
      quantities: [{ key: 'magnesium_per_serving_mg', num: 250, unit: 'mg', status: 'ok' }], must_hits: [0], price: null,
    }]);
  });

  it('keeps a product whose entry does not parse, drops the entry, and counts it', () => {
    // A number past the range of a double reads as Infinity. Its row stays, and its typed value says shape_mismatch.
    const row = { ...POOL_ROW, qty: [['magnesium_per_serving_mg', Infinity, 'mg', 'ok'], [7, 1, null, null]], hits: [0, 'x'] };
    const read = parsePool({ left: [{ reason: 'gone', ord: null, count: 1 }], rows: [row], attributes: [{ key: 'Bad Key' }], unfound: [] });
    expect(read.rows.map((entry) => [entry.criteria.length, entry.quantities, entry.must_hits])).toEqual([
      [2, [{ key: 'magnesium_per_serving_mg', num: Infinity, unit: 'mg', status: 'ok' }], [0]],
    ]);
    // The left row, the quantity row, the hit and the attribute: 4 entries.
    expect(read.dropped).toBe(4);
    expect(read.invalid).toBe(0);
    const result = run(request({ constraints: [atLeast200] }), { ...read, attributes: POOL_ATTRIBUTES });
    expect(result.ranked[0]?.card.constraints).toEqual([{ attribute: 'magnesium_per_serving_mg', outcome: 'unknown', reason: 'shape_mismatch' }]);
    expect(result.dropped_rows).toBe(4);
  });

  it('leaves out a product with a criterion row that does not parse as invalid catalog data, and counts the row', () => {
    // The fit of all 3 rows is 0.56. The fit of the 2 rows that parse would be 0.525, and no card may show it.
    const row = { ...POOL_ROW, crit: { dosage: [6, 0.5], form: [4, 0.3], 'Safety Interactions': [7, 0.2] } };
    const read = parsePool({ left: [], rows: [row], attributes: [], unfound: [] });
    expect([read.rows, read.invalid, read.dropped]).toEqual([[], 1, 1]);
    const result = run(request(), { ...read, attributes: POOL_ATTRIBUTES });
    expect(result.ranked).toEqual([]);
    expect(result.left_out).toEqual([{ reason: 'invalid catalog data', kind: 'not_checked', count: 1 }]);
    expect(result.dropped_rows).toBe(1);
    expect(toFindProductsResult(result).outcome).toBe('unknown');
  });

  it('leaves out a product whose criterion weights do not sum to 1 within 1e-6 as invalid catalog data, and drops no row', () => {
    // Life Extension Neuro-Mag with no safety_interactions row (level 7, weight 0.2): the 5 rows sum to 0.8.
    // Their fit would be 0.856, and the fit of all 6 rows is 0.825.
    const missing = {
      ...POOL_ROW, crit: { additive_profile: [8, 0.05], communication: [8, 0.22], dosage: [9, 0.3], form: [9, 0.15], formulation_cofactors: [8, 0.08] },
    };
    const alone = parsePool({ left: [], rows: [missing], attributes: [], unfound: [] });
    expect([alone.rows, alone.invalid, alone.dropped]).toEqual([[], 1, 0]);
    const result = run(request(), { ...alone, attributes: POOL_ATTRIBUTES });
    expect(result.ranked).toEqual([]);
    expect(result.left_out).toEqual([{ reason: 'invalid catalog data', kind: 'not_checked', count: 1 }]);
    expect(result.dropped_rows).toBe(0);
    expect(toFindProductsResult(result).outcome).toBe('unknown');
    // An extra row, a wrong weight and a sum 1.1e-6 above 1 leave too. A sum 9e-7 above 1 stays, as the
    // pack gate accepts it.
    const rows = [
      { ...POOL_ROW, id: product(2), crit: { ...POOL_ROW.crit, purity: [7, 0.2] } },
      { ...POOL_ROW, id: product(3), crit: { dosage: [6, 0.6], form: [4, 0.39] } },
      { ...POOL_ROW, id: product(4), crit: { dosage: [6, 0.6], form: [4, 0.4000011] } },
      { ...POOL_ROW, id: product(5), crit: { dosage: [6, 0.6], form: [4, 0.4000009] } },
    ];
    const read = parsePool({ left: [], rows, attributes: [], unfound: [] });
    expect([read.rows.map((row) => row.product_id), read.invalid, read.dropped]).toEqual([[product(5)], 3, 0]);
    const mixed = run(request(), { ...read, attributes: POOL_ATTRIBUTES });
    expect(mixed.ranked.map(({ card }) => [card.product_id, card.fit])).toEqual([[product(5), 0.52]]);
    expect(mixed.left_out).toEqual([{ reason: 'invalid catalog data', kind: 'not_checked', count: 3 }]);
  });

  it('leaves out a v3 product with no criterion row as invalid catalog data, and keeps not graded for a product with no v3 eval', () => {
    // The pool statement gives the criterion rows of an eval with none as null. Both products have a v3 eval,
    // so "not graded" would be wrong (#58 verify, verify.fix_round_3.not_graded). The pool statement also
    // counts 3 such products that a must ingredient or combo leaves as invalid (verify.zero_rows).
    const read = parsePool({
      left: [{ reason: 'not_graded', ord: null, count: 2 }, { reason: 'invalid', ord: 1, count: 3 }],
      rows: [{ ...POOL_ROW, crit: null }, { ...POOL_ROW, id: product(2), crit: {} }], attributes: [], unfound: [],
    });
    expect([read.rows, read.invalid, read.dropped]).toEqual([[], 2, 0]);
    const result = run(request(), { ...read, attributes: POOL_ATTRIBUTES });
    expect(result.ranked).toEqual([]);
    expect(result.left_out).toEqual([
      { reason: 'invalid catalog data', kind: 'not_checked', count: 5 },
      { reason: 'not graded', kind: 'not_checked', count: 2 },
    ]);
    expect(toFindProductsResult(result).outcome).toBe('unknown');
  });

  it('leaves out a product with a criterion weight that is not above 0 and at most 1 as invalid catalog data, also when the weights sum to 1', () => {
    // The pack gate needs each weight above 0 and at most 1. A single weight of 1 meets that rule.
    const rows = [
      { ...POOL_ROW, crit: { dosage: [6, 1.2], form: [4, -0.2] } },
      { ...POOL_ROW, id: product(2), crit: { dosage: [6, 1], form: [4, 0] } },
      { ...POOL_ROW, id: product(3), crit: { dosage: [6, 1] } },
    ];
    const read = parsePool({ left: [], rows, attributes: [], unfound: [] });
    expect([read.rows.map((row) => row.product_id), read.invalid, read.dropped]).toEqual([[product(3)], 2, 0]);
    const result = run(request(), { ...read, attributes: POOL_ATTRIBUTES });
    expect(result.ranked.map(({ card }) => [card.product_id, card.fit])).toEqual([[product(3), 0.6]]);
    expect(result.left_out).toEqual([{ reason: 'invalid catalog data', kind: 'not_checked', count: 2 }]);
    expect(result.dropped_rows).toBe(0);
  });

  it('keeps an evidence row whose criterion is no code, with no criterion, and drops an entry with no pointer', () => {
    const read = parseCards({
      rows: [{
        id: product(1), name: 'Magnesium 1', brand: 'Acme', price: null, listings: [], packs: [], displayed: ['magnesium_per_serving_mg', 'Bad Key'], qty: [],
        evidence: [{ cond: 0, pointer: '/criteria/3/facts/1', criterion: 'Additive Profile', body: 'No sweetener.' }, { cond: 0, criterion: null, body: 'x' }],
      }],
      attributes: [],
    });
    expect(read.rows.get(product(1))?.evidence).toEqual([{ cond: 0, pointer: '/criteria/3/facts/1', criterion: null, body: 'No sweetener.' }]);
    expect(read.rows.get(product(1))?.displayed).toEqual(['magnesium_per_serving_mg']);
    expect(read.dropped).toBe(2);
  });

  it('counts a product whose own fields do not parse as invalid', () => {
    expect(parsePool({ left: [], rows: [{ ...POOL_ROW, id: 'nope' }], attributes: [], unfound: [] }).invalid).toBe(1);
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

const PLAN_ROW = {
  collections: [{ id: 'type:magnesium', kind: 'type', name: 'Magnesium', description: 'Magnesium for sleep.' }],
  text_words: null,
  conditions: [{ cond: 0, words: 3, query: "('artifici' <-> 'sweeten') | ('sucralos')" }],
};

const POOL_RESULT = {
  left: [{ reason: 'not_graded', ord: null, count: 25 }],
  rows: [{ id: product(1), ords: [1], final: 6, text: null, crit: { dosage: [6, 0.6], form: [4, 0.4] }, qty: [['magnesium_per_serving_mg', 250, 'mg', 'ok']], hits: [], price: null }],
  attributes: [{ key: 'magnesium_per_serving_mg', label: 'Magnesium per serving', shape: 'amount', unit: 'mg', denominator: 'per_serving', source: 'fact' }],
  unfound: [],
};

const CARDS_RESULT = {
  rows: [{ id: product(1), name: 'Magnesium 1', brand: 'Acme', price: null, listings: [], packs: [], displayed: [], qty: [], evidence: [] }],
  attributes: [],
};

const respond = (answers: { plan?: unknown; context?: unknown[]; pool?: unknown; cards?: unknown } = {}) => (q: SqlQuery) => {
  if (q.text.includes('AS plan')) return [{ plan: answers.plan ?? PLAN_ROW }];
  if (q.text.includes('AS context')) return [{ context: answers.context ?? [CONTEXT_ROW] }];
  if (q.text.startsWith('WITH req AS')) return [{ result: answers.pool ?? POOL_RESULT }];
  if (q.text.startsWith('WITH top AS')) return [{ result: answers.cards ?? CARDS_RESULT }];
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

  it('reads the plan, the context, the pool and the cards in one read-only snapshot, each statement within the time left of 2 s', async () => {
    logLines();
    const clock = clockOf(NOW);
    const answer = respond();
    const { db, queries } = fakeCatalogDb({ respond: (q) => { if (q.values.length > 0) clock.advance(300); return answer(q); } });
    const out = await findProducts(db, ARGS, { findId, now: clock.now });
    expect(FIND_TIMEOUT_MS).toBe(2000);
    expect(queries.map((q) => (q.values.length === 0 ? q.text : q.text.slice(0, 15)))).toEqual([
      "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ; SET LOCAL statement_timeout = '2000ms'",
      'WITH cols AS (S',
      "SET LOCAL statement_timeout = '1700ms'",
      'WITH chosen AS ',
      "SET LOCAL statement_timeout = '1400ms'",
      'WITH req AS (SE',
      "SET LOCAL statement_timeout = '1100ms'",
      'WITH top AS MAT',
      'COMMIT',
    ]);
    expect(queries[1]?.values).toEqual([['type:magnesium'], null, [0, 0], ['artificial sweetener', 'sucralose']]);
    expect(queries[3]?.values).toEqual([['type:magnesium'], ['type'], ['magnesium'], [], 5, []]);
    // The condition is a prefer condition, so the pool statement takes no query.
    expect(queries[5]?.values).toEqual([['type:magnesium'], ['must'], null, null, [], ['magnesium_per_serving_mg']]);
    expect(queries[7]?.values).toEqual([[product(1)], [0], ["('artifici' <-> 'sweeten') | ('sucralos')"]]);
    expect(out.ok && out.result).toMatchObject({
      find_id: 'toolu_1', outcome: 'matches', left_out: [{ reason: 'not graded', kind: 'not_checked', count: 25 }],
    });
    expect(out.ok && out.stored.context.map(({ collection, score, match }) => [collection, score, match])).toEqual([[
      { id: 'type:magnesium', kind: 'type', name: 'Magnesium', description: 'Magnesium for sleep.', parent: 'type:minerals' }, 0,
      { name: null, name_score: 0, product_score: 0, matched_products: 0 },
    ]]);
  });

  it('stores the count of a criterion row that does not parse, and reads no card data for its product', async () => {
    logLines();
    const pool = { ...POOL_RESULT, rows: POOL_RESULT.rows.map((row) => ({ ...row, crit: { ...row.crit, 'Safety Interactions': [7, 0.2] } })) };
    const { db, queries } = fakeCatalogDb({ respond: respond({ pool }) });
    const out = await findProducts(db, ARGS, { findId, now: () => NOW });
    expect(out.ok && out.stored.dropped_rows).toBe(1);
    expect(out.ok && out.result.left_out).toEqual([
      { reason: 'not graded', kind: 'not_checked', count: 25 },
      { reason: 'invalid catalog data', kind: 'not_checked', count: 1 },
    ]);
    expect(queries.some((q) => q.text.startsWith('WITH top AS'))).toBe(false);
  });

  it('reads no card data when no product can become a card', async () => {
    logLines();
    const { db, queries } = fakeCatalogDb({ respond: respond({ pool: { ...POOL_RESULT, rows: [] } }) });
    const out = await findProducts(db, ARGS, { findId, now: () => NOW });
    expect(out.ok && out.result.cards).toEqual([]);
    expect(queries.some((q) => q.text.startsWith('WITH top AS'))).toBe(false);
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
    const { db, queries } = fakeCatalogDb({ respond: respond({ plan: { ...PLAN_ROW, collections: [] } }) });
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

  it('refuses a text or a condition with no word that the search can use, so nothing leaves on an empty query', async () => {
    logLines();
    const plan = { ...PLAN_ROW, text_words: 0, conditions: [{ cond: 0, words: 0, query: null }] };
    const { db, queries } = fakeCatalogDb({ respond: respond({ plan }) });
    const out = await findProducts(db, { ...ARGS, text: { query: 'for the', need: 'must' } }, { findId });
    expect(out).toEqual({
      ok: false,
      errors: [
        { path: '/text/query', message: '"for the" has no word that the search can use. Write product words, such as a name, a form or an ingredient.' },
        {
          path: '/conditions/0/search',
          message: 'The search lines of "no_artificial_sweetener" have no word that the search can use. Write the words that a label states, such as "sucralose" or "lab tested".',
        },
      ],
    });
    expect(queries.some((q) => q.text.startsWith('WITH req AS'))).toBe(false);
  });

  it('returns a result that did not complete when the budget runs out, and rolls back', async () => {
    const lines = logLines();
    const { db, queries } = fakeCatalogDb({
      respond: (q) => {
        if (q.text.startsWith('WITH req AS')) throw new CatalogQueryError('timeout', 'canceling statement due to statement timeout');
        return respond()(q);
      },
    });
    const out = await findProducts(db, ARGS, { findId, now: () => NOW });
    expect(out.ok && out.result).toEqual({ find_id: 'toolu_1', outcome: 'failure', cards: [], left_out: [], related: [{ id: 'type:minerals', name: 'Minerals', relation: 'parent' }] });
    expect(out.ok && out.stored.request.constraints).toEqual([ARGS.constraints[0]]);
    expect(out.ok && out.stored.dropped_rows).toBe(0);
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
    const { db } = fakeCatalogDb({ respond: respond({ plan: { ...PLAN_ROW, text_words: 2 } }) });
    await findProducts(db, { ...ARGS, text: { query: 'my secret goal', need: 'prefer' } }, { findId, now: () => NOW });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      event: 'find_products', outcome: 'matches', count: 1, graded: 1, checked: 0, not_checked: 25, conditions: 1, evidence_rows: 0, failures: 0,
      reason: null, duration_ms: 0,
    });
    expect(lines[0]).not.toMatch(/secret|magnesium|sweetener|1a000000/i);
  });
});
