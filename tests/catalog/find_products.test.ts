import { describe, it, expect, vi } from 'vitest';
import type { ResolvedRequest } from '../../src/answer';
import { buildFindQuery, decide, findProducts, parseDetail, parseFound, parseVocabulary, type Vocabulary } from '../../src/catalog/find_products';
import { amount, attr, coll, crit, findId, pop, product } from '../answer/fixtures';
import { fakeCatalogDb } from './fake_db';

const WHEY = coll('type:whey-protein');
const ids = { price: 'a0000000-0000-4000-8000-000000000001', protein: 'a0000000-0000-4000-8000-000000000003', vegetarian: 'a0000000-0000-4000-8000-000000000007', vegan: 'a0000000-0000-4000-8000-000000000008' };

const VOCABULARY_ROW = {
  attributes: [
    { id: ids.vegan, key: 'diet_vegan', label: 'Vegan', shape: 'flag', unit: null, many: false, source: 'fact' },
    { id: ids.vegetarian, key: 'diet_vegetarian', label: 'Vegetarian', shape: 'flag', unit: null, many: false, source: 'fact' },
    { id: ids.price, key: 'price_per_pack', label: 'Price per pack', shape: 'amount', unit: 'paise', many: false, source: 'offer' },
    { id: ids.protein, key: 'protein_per_serving_g', label: 'Protein per serving', shape: 'amount', unit: 'g', many: false, source: 'fact' },
  ],
  implies: [{ diet: 'vegan', implies: 'vegetarian' }],
};
const vocabulary: Vocabulary = parseVocabulary(VOCABULARY_ROW);

function request(partial: Partial<ResolvedRequest>): ResolvedRequest {
  return { collections: [], constraints: [], text: null, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [], populations: [], ...partial };
}

const proteinAtLeast25 = { attribute: attr('protein_per_serving_g'), op: 'gte' as const, value: amount(25, 'g'), need: 'must' as const };
const vegetarianPreferred = { attribute: attr('diet_vegetarian'), op: 'eq' as const, value: { shape: 'flag' as const, on: true }, need: 'prefer' as const };

const foundRow = (n: number, lane: 'match' | 'unknown', leaves: (boolean | null)[], extra: Record<string, unknown> = {}) => ({
  product_id: product(n), name: `Product ${n}`, brand: 'Acme', lane, rank: n, price_inr: 1849, price_status: 'ok', fit: 0.8,
  weighted_mean: 8.04, set_key: 'whey-protein', leaves, reasons: [{ collection: WHEY, via: 'type' }], ...extra,
});
const factRow = (n: number, attribute: string, values: Record<string, unknown>) => ({
  product_id: product(n), attribute, state: 'valid', comparator: 'eq', num: null, num_upper: null, bool: null, enum_value: null, set_value: null,
  absent_reason: null, as_of: '2026-09-01T00:00:00Z', ...values,
});

describe('parseVocabulary', () => {
  it('turns each diet relation into an implication between two diet flags', () => {
    expect(vocabulary.implications).toEqual([{ flag: attr('diet_vegan'), implies: attr('diet_vegetarian') }]);
    expect([...vocabulary.attributes.keys()]).toEqual(['diet_vegan', 'diet_vegetarian', 'price_per_pack', 'protein_per_serving_g']);
  });
});

describe('decide', () => {
  it('builds the cards that the evaluator keeps, and counts each product it drops with its reason', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const found = parseFound({
      rows: [
        foundRow(1, 'match', [true, true]),
        foundRow(2, 'unknown', [null, null]),
        foundRow(3, 'match', [true, null]),
        foundRow(4, 'unknown', [null, true], { price_status: 'seed' }),
      ],
      left_out: [{ reason: 'not graded', count: 2 }],
      unfound: [],
    });
    const { detail } = parseDetail({
      facts: [
        factRow(1, 'protein_per_serving_g', { num: 27 }), factRow(1, 'diet_vegetarian', { bool: true }),
        factRow(2, 'protein_per_serving_g', { num: 20, comparator: 'lt' }),
        factRow(3, 'protein_per_serving_g', { num: 30 }),
        factRow(4, 'protein_per_serving_g', { state: 'absent', comparator: null, absent_reason: 'not_reported' }), factRow(4, 'diet_vegan', { bool: true }),
      ],
      attributes: [],
      displayed: [{ product_id: product(1), attribute: 'protein_per_serving_g' }],
      rules: [
        { product_id: product(3), population: 'pregnant-lactating', rule: 'exclude', threshold: false },
        { product_id: product(1), population: 'pregnant-lactating', rule: 'caution', threshold: true },
      ],
    });
    const result = decide({
      find_id: findId('find_1'), context: [], vocabulary, found, detail,
      request: request({ collections: [{ id: WHEY, need: 'must' }], constraints: [proteinAtLeast25, vegetarianPreferred], populations: [pop('pregnant-lactating')] }),
    });
    expect(result.ranked.map(({ card }) => card)).toEqual([
      {
        product_id: product(1), name: 'Product 1', brand: 'Acme', pack: null, lane: 'match', reasons: [{ collection: WHEY, via: 'type' }],
        constraints: [{ attribute: 'protein_per_serving_g', outcome: 'meets' }, { attribute: 'diet_vegetarian', outcome: 'meets' }],
        health: [{ population: 'pregnant-lactating', result: 'caution' }], price: { paise: 184900, status: 'ok', age_h: null }, fit: 0.8, eval_final: 8,
        facts: [
          { attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: amount(27, 'g'), comparator: 'eq' },
          { attribute: 'diet_vegetarian', label: 'Vegetarian', value: { shape: 'flag', on: true }, comparator: 'eq' },
        ],
      },
      {
        product_id: product(4), name: 'Product 4', brand: 'Acme', pack: null, lane: 'unknown', reasons: [{ collection: WHEY, via: 'type' }],
        constraints: [
          { attribute: 'protein_per_serving_g', outcome: 'unknown', reason: 'not_reported' },
          { attribute: 'diet_vegetarian', outcome: 'meets', reason: 'implied_by:diet_vegan' },
        ],
        health: [{ population: 'pregnant-lactating', result: 'not_assessed' }], price: { paise: 184900, status: 'stale', age_h: null }, fit: 0.8, eval_final: 8,
        facts: [],
      },
    ]);
    expect(result.left_out).toEqual([
      { reason: 'not graded', count: 2 }, { reason: 'fails protein_per_serving_g', count: 1 }, { reason: 'held for pregnant-lactating', count: 1 },
    ]);
    expect(log.mock.calls.map(([line]) => String(line))).toEqual([
      '{"event":"find_products_sql_mismatch","code":"protein_per_serving_g","reason":"sql unknown evaluator fails"}',
    ]);
    log.mockRestore();
  });

  it('shows at most 20 cards, the match lane first, and counts the rest', () => {
    const rows = [...Array.from({ length: 18 }, (_, i) => foundRow(i + 1, 'match', [])), ...Array.from({ length: 4 }, (_, i) => foundRow(i + 19, 'unknown', [null], { lane: 'unknown' }))];
    const result = decide({
      find_id: findId('find_1'), context: [], vocabulary, request: request({ collections: [{ id: WHEY, need: 'must' }], constraints: [proteinAtLeast25] }),
      found: parseFound({ rows: rows.map((one) => ({ ...one, leaves: one.lane === 'match' ? [true] : [null] })), left_out: [], unfound: [] }),
      detail: parseDetail({ facts: Array.from({ length: 18 }, (_, i) => factRow(i + 1, 'protein_per_serving_g', { num: 26 })), attributes: [], displayed: [], rules: [] }).detail,
    });
    expect(result.ranked.map(({ card }) => [card.name, card.lane])).toEqual([
      ...Array.from({ length: 18 }, (_, i) => [`Product ${i + 1}`, 'match']), ['Product 19', 'unknown'], ['Product 20', 'unknown'],
    ]);
    expect(result.left_out).toEqual([{ reason: 'ranked below the top 20', count: 2 }]);
  });

  it('counts a row that SQL returned in a shape it cannot read as invalid catalog data', () => {
    const found = parseFound({ rows: [foundRow(1, 'match', []), { ...foundRow(2, 'match', []), fit: 4.2 }], left_out: [], unfound: [] });
    expect(found.rows.map((one) => one.product_id)).toEqual([product(1)]);
    expect(found.left_out).toEqual([{ reason: 'invalid catalog data', count: 1 }]);
  });
});

describe('findProducts', () => {
  it('reads the vocabulary, runs find, then reads the facts of the shown products only', async () => {
    const responses = [
      [{ vocabulary: VOCABULARY_ROW }],
      [{ result: { rows: [foundRow(1, 'match', [true])], left_out: [], unfound: [product(9)] } }],
      [{ detail: { facts: [factRow(1, 'protein_per_serving_g', { num: 27 })], attributes: [], displayed: [], rules: [] } }],
    ];
    const { db, queries } = fakeCatalogDb({ respond: () => responses.shift() ?? [] });
    const result = await findProducts(db, { find_id: findId('find_7'), context: [], request: request({ collections: [{ id: WHEY, need: 'must' }], constraints: [proteinAtLeast25], mentions: [product(9)] }) });
    expect(queries.map((q) => q.text.slice(0, 33))).toEqual([
      "SELECT json_build_object('attribu", 'WITH req AS (SELECT r.id, r.need,', "SELECT json_build_object('facts',",
    ]);
    expect(queries[0]?.values).toEqual([['protein_per_serving_g']]);
    expect(queries[2]?.values).toEqual([[product(1)], ['whey-protein'], []]);
    expect(result.ranked.map(({ card }) => card.constraints)).toEqual([[{ attribute: 'protein_per_serving_g', outcome: 'meets' }]]);
    expect(result.unfound_mentions).toEqual([product(9)]);
  });

  it('skips the facts read when no product is left to show', async () => {
    const responses = [[{ vocabulary: VOCABULARY_ROW }], [{ result: { rows: [], left_out: [{ reason: 'fails price_per_pack', count: 3 }], unfound: [] } }]];
    const { db, queries } = fakeCatalogDb({ respond: () => responses.shift() ?? [] });
    const result = await findProducts(db, { find_id: findId('find_8'), context: [], request: request({ collections: [{ id: WHEY, need: 'must' }] }) });
    expect(queries).toHaveLength(2);
    expect(result.left_out).toEqual([{ reason: 'fails price_per_pack', count: 3 }]);
  });
});

describe('buildFindQuery', () => {
  it('binds each value of the plan as a parameter, in the order the statement uses them', () => {
    const { values } = buildFindQuery(request({
      collections: [{ id: WHEY, need: 'must' }],
      constraints: [{ attribute: attr('price_per_pack'), op: 'lte', value: amount(200000, 'paise'), need: 'must' }],
      tilts: [{ criterion: crit('dosage'), delta: 0.1, reason: 'request' }],
    }), vocabulary);
    expect(values).toEqual([
      [], 'fails price_per_pack', ['type:whey-protein'], ['must'], ['dosage'], [0.1], 200000, [], 'not graded', 'no catalog listing',
      'ranked below the top 20',
    ]);
  });

  it('intersects the must collections and orders each lane by the objective, the preferences, then the fit', () => {
    const { text } = buildFindQuery(request({
      collections: [{ id: WHEY, need: 'must' }, { id: coll('brand:acme'), need: 'must' }, { id: coll('ingredient:whey-protein'), need: 'prefer' }],
      objective: { kind: 'lowest', attribute: attr('price_per_pack') },
    }), vocabulary);
    expect(text).toContain("GROUP BY m.product_id HAVING count(DISTINCT r.id) = 2");
    expect(text).toContain('PARTITION BY k.lane ORDER BY k.objective ASC NULLS LAST, k.soft DESC, k.fit DESC, k.product_id');
    expect(text).toContain('CASE WHEN c.price_ok THEN c.price_paise END AS objective');
  });

  it('holds a product only on a reviewed, active exclusion with no threshold', () => {
    const { text, values } = buildFindQuery(request({ collections: [{ id: WHEY, need: 'must' }], populations: [pop('kidney_disease')] }), vocabulary);
    expect(text).toContain("pr.rule = 'exclude' AND pr.threshold IS NULL AND pr.status = 'active' AND pr.reviewed");
    expect(values).toContainEqual(['held for kidney_disease']);
  });
});

