// The answer-engine SQL on a throwaway PostgreSQL 18 cluster, as a login in chat_catalog_read. The
// cluster is built from RealDose api/src/db/schema.sql (both answer-engine migrations) and loads
// fixtures/answer_engine.sql. Run scripts/catalog-test-db.sh, then set CATALOG_TEST_DATABASE_URL.
import { env } from 'cloudflare:test';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Constraint, outcomeOf, parseFindResult, ProductId, type FindResult, type Price, type ResolvedRequest } from '../../src/answer';
import { getCategoryContext } from '../../src/catalog/category_context';
import { createCatalogDb, type CatalogDb } from '../../src/catalog/db';
import {
  buildDetailQuery, buildLeafProbe, buildVocabularyQuery, findProducts, parseDetail, parseVocabulary, type Vocabulary,
} from '../../src/catalog/find_products';
import { constraintResult, factStateOf } from '../../src/catalog/narrow';
import { amount, attr, coll, crit, findId, paise, pop, product } from '../answer/fixtures';

const raw: unknown = Reflect.get(env, 'CATALOG_TEST_DATABASE_URL');
const DATABASE_URL = typeof raw === 'string' && raw !== '' ? raw : '';

async function withDb<T>(run: (db: CatalogDb) => Promise<T>): Promise<T> {
  const db = createCatalogDb(DATABASE_URL);
  try {
    return await run(db);
  } finally {
    await db.close();
  }
}

function request(partial: Partial<ResolvedRequest>): ResolvedRequest {
  return { collections: [], constraints: [], text: null, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [], populations: [], ...partial };
}

const find = (partial: Partial<ResolvedRequest>) => withDb((db) => findProducts(db, { find_id: findId('find_1'), context: [], request: request(partial) }));

/** Each card as [name, lane, its constraint outcomes], and the counts left out. */
function summary(result: FindResult) {
  return {
    cards: result.ranked.map(({ card }) => [
      card.name, card.lane, card.constraints.map((c) => ('reason' in c && c.reason !== undefined ? `${c.outcome}:${c.reason}` : c.outcome)).join(' '),
    ]),
    left_out: result.left_out,
  };
}

const shown = (result: FindResult) => result.ranked.length + result.left_out.reduce((sum, { count }) => sum + count, 0);

const WHEY = coll('type:whey-protein');
const vegetarian = (need: 'must' | 'prefer') => ({ attribute: attr('diet_vegetarian'), op: 'eq' as const, value: { shape: 'flag' as const, on: true }, need });
const priceAtMost = (paise: number) => ({ attribute: attr('price_per_pack'), op: 'lte' as const, value: amount(paise, 'paise'), need: 'must' as const });

describe.skipIf(DATABASE_URL === '')('answer-engine SQL as chat_catalog_read', () => {
  describe('get_category_context', () => {
    it('puts an exact seed alias first, then trigram matches by score, then full-text matches', async () => {
      const context = await withDb((db) => getCategoryContext(db, { message: 'Wehy under ₹2000', rewrite_terms: ['whey protein'] }));
      expect(context.map(({ collection }) => collection.id)).toEqual([
        'type:whey-protein', 'ingredient:whey-protein', 'type:plant-protein', 'type:protein-supplements', 'type:yeast-protein',
        'combo:creatine+whey-protein',
      ]);
      expect(context[0]).toEqual({
        collection: { id: 'type:whey-protein', kind: 'type', name: 'Whey Protein', description: 'Protein powder made from milk whey.', parent: 'type:protein-supplements' },
        catalog: { products: 9, brands: 5, price_inr: { min: 1299, median: 1849, max: 2999 } },
        fields: [
          { code: 'allergen_milk', label: 'Contains milk', kind: 'flag', filterable: true, comparable: false },
          { code: 'diet_vegan', label: 'Vegan', kind: 'flag', filterable: true, comparable: false },
          { code: 'diet_vegetarian', label: 'Vegetarian', kind: 'flag', filterable: true, comparable: false },
          { code: 'evidence_grade', label: 'Evidence grade', kind: 'step', values: ['a', 'b', 'c'], filterable: true, comparable: false },
          { code: 'price_per_pack', label: 'Price per pack', kind: 'amount', unit: 'paise', per: 'per_size', filterable: true, comparable: true },
          { code: 'price_per_serving', label: 'Price per serving', kind: 'amount', unit: 'paise', per: 'per_serving', filterable: true, comparable: true },
          { code: 'protein_per_serving_g', label: 'Protein per serving', kind: 'amount', unit: 'g', per: 'per_serving', filterable: true, comparable: true },
          { code: 'protein_share_of_powder', label: 'Protein share of the powder', kind: 'ratio', unit: '%', per: 'none', filterable: false, comparable: true },
          { code: 'protein_sources', label: 'Protein sources', kind: 'choice', values: ['whey', 'casein', 'soy', 'pea'], filterable: true, comparable: false },
          { code: 'shelf_life_after_opening', label: 'Shelf life after opening', kind: 'span', unit: 'd', filterable: true, comparable: true },
          { code: 'whey_form', label: 'Whey form', kind: 'choice', values: ['concentrate', 'isolate', 'hydrolyzed', 'native'], filterable: true, comparable: false },
        ],
        criteria: [
          { code: 'dosage', weight: 0.32 }, { code: 'form', weight: 0.2 }, { code: 'safety_interactions', weight: 0.16 },
          { code: 'formulation_cofactors', weight: 0.12 }, { code: 'additive_profile', weight: 0.1 }, { code: 'communication', weight: 0.1 },
        ],
        related: [
          { id: 'type:protein-supplements', name: 'Protein Supplements', relation: 'parent' },
          { id: 'type:yeast-protein', name: 'Yeast Protein', relation: 'sibling' },
          { id: 'ingredient:whey-protein', name: 'Whey protein', relation: 'ingredient' },
          { id: 'ingredient:creatine', name: 'Creatine', relation: 'ingredient' },
        ],
        variants: ['flavour', 'pack size'],
      });
    });

    it('lists the fields that all leaves of a parent share, filterable or comparable only where every leaf says so', async () => {
      const context = await withDb((db) => getCategoryContext(db, { message: 'protein supplements', rewrite_terms: [] }));
      const parent = context.find(({ collection }) => collection.id === 'type:protein-supplements');
      expect(parent?.fields).toEqual([
        { code: 'diet_vegan', label: 'Vegan', kind: 'flag', filterable: true, comparable: false },
        { code: 'diet_vegetarian', label: 'Vegetarian', kind: 'flag', filterable: true, comparable: false },
        { code: 'price_per_pack', label: 'Price per pack', kind: 'amount', unit: 'paise', per: 'per_size', filterable: true, comparable: true },
        { code: 'protein_per_serving_g', label: 'Protein per serving', kind: 'amount', unit: 'g', per: 'per_serving', filterable: true, comparable: false },
      ]);
      expect(parent?.catalog).toEqual({ products: 10, brands: 5, price_inr: { min: 1299, median: 1824, max: 2999 } });
    });

    it('describes a brand by the products and the shared fields of its homes', async () => {
      const [brand] = await withDb((db) => getCategoryContext(db, { message: 'acme', rewrite_terms: [] }));
      expect(brand).toEqual({
        collection: { id: 'brand:acme', kind: 'brand', name: 'Acme', description: '' },
        catalog: { products: 15, brands: 1, price_inr: { min: 510, median: 650, max: 1999 } },
        fields: [
          { code: 'diet_vegetarian', label: 'Vegetarian', kind: 'flag', filterable: true, comparable: false },
          { code: 'price_per_pack', label: 'Price per pack', kind: 'amount', unit: 'paise', per: 'per_size', filterable: true, comparable: true },
        ],
        criteria: [
          { code: 'dosage', weight: 0.32 }, { code: 'form', weight: 0.2 }, { code: 'safety_interactions', weight: 0.16 },
          { code: 'formulation_cofactors', weight: 0.12 }, { code: 'additive_profile', weight: 0.1 }, { code: 'communication', weight: 0.1 },
        ],
        related: [],
        variants: ['flavour', 'pack size'],
      });
    });

    it('never reads an alias that waits for review', async () => {
      expect(await withDb((db) => getCategoryContext(db, { message: 'zzq', rewrite_terms: [] }))).toEqual([]);
    });
  });

  describe('find_products', () => {
    it('finds the members of a must collection, and counts the ungraded and the unlisted ones', async () => {
      const result = await find({ collections: [{ id: WHEY, need: 'must' }] });
      expect(summary(result)).toEqual({
        cards: [
          ['Acme Raw Whey Isolate', 'match', ''], ['Acme Whey Chocolate', 'match', ''], ['Bolt Whey Delisted', 'match', ''],
          ['Cobalt Whey Blend', 'match', ''], ['Bolt Whey Gold', 'match', ''], ['Bolt Whey Creatine Stack', 'match', ''],
          ['Delta Whey Lite', 'match', ''],
        ],
        left_out: [{ reason: 'no catalog listing', count: 1 }, { reason: 'not graded', count: 1 }],
      });
      expect(shown(result)).toBe(9);
      expect(parseFindResult(JSON.parse(JSON.stringify(result)))).toEqual({ ok: true, value: result });
    });

    it('checks a price bound on the stored price: an ok price decides, a seed price is stale, a delisted one is unknown', async () => {
      const result = await find({ collections: [{ id: WHEY, need: 'must' }], constraints: [priceAtMost(200000)] });
      expect(summary(result)).toEqual({
        cards: [
          ['Acme Raw Whey Isolate', 'match', 'meets'], ['Acme Whey Chocolate', 'match', 'meets'], ['Delta Whey Lite', 'match', 'meets'],
          ['Bolt Whey Delisted', 'unknown', 'unknown:no_fact'], ['Cobalt Whey Blend', 'unknown', 'unknown:stale'],
        ],
        left_out: [{ reason: 'fails price_per_pack', count: 2 }, { reason: 'no catalog listing', count: 1 }, { reason: 'not graded', count: 1 }],
      });
      expect(result.ranked[0]?.card).toEqual({
        product_id: product(1), name: 'Acme Raw Whey Isolate', brand: 'Acme', pack: null, lane: 'match',
        reasons: [{ collection: WHEY, via: 'type' }],
        constraints: [{ attribute: attr('price_per_pack'), outcome: 'meets' }],
        health: [], price: { paise: 184900, status: 'ok', age_h: null }, fit: 0.84, eval_final: 8.4,
        facts: [
          { attribute: 'price_per_pack', label: 'Price per pack', unit: 'paise', value: amount(184900, 'paise'), comparator: 'eq' },
          { attribute: 'diet_vegetarian', label: 'Vegetarian', value: { shape: 'flag', on: true }, comparator: 'eq' },
          { attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: amount(27, 'g'), comparator: 'eq' },
          { attribute: 'protein_share_of_powder', label: 'Protein share of the powder', unit: '%', value: { shape: 'ratio', a: 80, b: 100 }, comparator: 'eq' },
          { attribute: 'whey_form', label: 'Whey form', value: { shape: 'choice', code: 'isolate', of: 'whey_form' }, comparator: 'eq' },
        ],
      });
      expect(outcomeOf(result)).toBe('matches');
      expect(shown(result)).toBe(9);
    });

    it('keeps a product with an unknown fact in the unknown lane, and an implied flag meets', async () => {
      const result = await find({ collections: [{ id: WHEY, need: 'must' }], constraints: [vegetarian('must')] });
      expect(summary(result)).toEqual({
        cards: [
          ['Acme Raw Whey Isolate', 'match', 'meets'], ['Bolt Whey Gold', 'match', 'meets'], ['Delta Whey Lite', 'match', 'meets:implied_by:diet_vegan'],
          ['Acme Whey Chocolate', 'unknown', 'unknown:stale'], ['Bolt Whey Delisted', 'unknown', 'unknown:no_fact'],
          ['Cobalt Whey Blend', 'unknown', 'unknown:not_reported'], ['Bolt Whey Creatine Stack', 'unknown', 'unknown:no_fact'],
        ],
        left_out: [{ reason: 'no catalog listing', count: 1 }, { reason: 'not graded', count: 1 }],
      });
    });

    it('ranks the members of a prefer collection first, inside the must collection', async () => {
      const parent = coll('type:protein-supplements');
      const plain = await find({ collections: [{ id: parent, need: 'must' }] });
      const preferred = await find({ collections: [{ id: parent, need: 'must' }, { id: coll('ingredient:whey-protein'), need: 'prefer' }] });
      expect(plain.ranked.map(({ card }) => card.name)[0]).toBe('Cobalt Yeast Protein');
      expect(preferred.ranked.map(({ card }) => card.name)).toEqual([
        'Acme Raw Whey Isolate', 'Acme Whey Chocolate', 'Bolt Whey Delisted', 'Cobalt Whey Blend', 'Bolt Whey Gold', 'Bolt Whey Creatine Stack',
        'Delta Whey Lite', 'Cobalt Yeast Protein',
      ]);
      expect(preferred.ranked[0]?.card.reasons).toEqual([
        { collection: coll('ingredient:whey-protein'), via: 'defining' }, { collection: parent, via: 'type' },
      ]);
    });

    it('narrows a collection by must text, and finds by text alone when no collection is named', async () => {
      const flavour = await find({ collections: [{ id: WHEY, need: 'must' }], text: { query: 'chocolate', need: 'must' } });
      const words = await find({ text: { query: 'magnesium glycinate', need: 'must' } });
      expect(summary(flavour)).toEqual({ cards: [['Acme Whey Chocolate', 'match', '']], left_out: [] });
      expect(summary(words)).toEqual({ cards: [['Acme Magnesium Glycinate', 'match', '']], left_out: [] });
      expect(words.ranked[0]?.card.reasons).toEqual([]);
    });

    it('raises prefer text without dropping the rest', async () => {
      const result = await find({ collections: [{ id: WHEY, need: 'must' }], text: { query: 'chocolate', need: 'prefer' } });
      expect(result.ranked.map(({ card }) => card.name).slice(0, 2)).toEqual(['Acme Whey Chocolate', 'Acme Raw Whey Isolate']);
      expect(result.ranked).toHaveLength(7);
    });

    it('intersects a brand with a type for a brand-of-category request', async () => {
      const result = await find({ collections: [{ id: WHEY, need: 'must' }, { id: coll('brand:acme'), need: 'must' }] });
      expect(summary(result)).toEqual({ cards: [['Acme Raw Whey Isolate', 'match', ''], ['Acme Whey Chocolate', 'match', '']], left_out: [] });
      expect(result.ranked[0]?.card.reasons).toEqual([{ collection: coll('brand:acme'), via: 'brand' }, { collection: WHEY, via: 'type' }]);
    });

    it('finds an ingredient through the grading set, and counts the products below the top 20', async () => {
      const result = await find({ collections: [{ id: coll('ingredient:creatine'), need: 'must' }] });
      expect(result.ranked).toHaveLength(20);
      expect(result.ranked.map(({ card }) => card.name).slice(0, 3)).toEqual(['Creatine Monohydrate 23', 'Creatine Monohydrate 22', 'Creatine Monohydrate 21']);
      expect(result.ranked.some(({ card }) => card.name === 'Bolt Whey Creatine Stack')).toBe(true);
      expect(result.left_out).toEqual([{ reason: 'ranked below the top 20', count: 4 }]);
    });

    it('holds a product that a reviewed exclusion names, and warns on a rule it cannot evaluate yet', async () => {
      const magnesium = coll('type:magnesium');
      const held = await find({ collections: [{ id: magnesium, need: 'must' }], populations: [pop('kidney_disease')] });
      const warned = await find({ collections: [{ id: magnesium, need: 'must' }], populations: [pop('blood_thinners'), pop('pregnant-lactating')] });
      expect(summary(held)).toEqual({ cards: [], left_out: [{ reason: 'held for kidney_disease', count: 2 }] });
      expect(outcomeOf(held)).toBe('no_fit');
      expect(warned.ranked.map(({ card }) => card.health)).toEqual([
        [{ population: 'blood_thinners', result: 'caution' }, { population: 'pregnant-lactating', result: 'not_assessed' }],
        [{ population: 'blood_thinners', result: 'caution' }, { population: 'pregnant-lactating', result: 'not_assessed' }],
      ]);
    });

    it('fails a choice that the fact rules out, and leaves a conflict unknown', async () => {
      const isolate = { attribute: attr('whey_form'), op: 'in' as const, value: { shape: 'choice' as const, codes: ['isolate'] }, need: 'must' as const };
      const result = await find({ collections: [{ id: WHEY, need: 'must' }], constraints: [isolate], populations: [pop('older-adults')] });
      expect(summary(result)).toEqual({
        cards: [
          ['Acme Raw Whey Isolate', 'match', 'meets'], ['Acme Whey Chocolate', 'match', 'meets'], ['Bolt Whey Delisted', 'unknown', 'unknown:no_fact'],
          ['Bolt Whey Creatine Stack', 'unknown', 'unknown:no_fact'], ['Delta Whey Lite', 'unknown', 'unknown:conflict'],
        ],
        left_out: [{ reason: 'fails whey_form', count: 2 }, { reason: 'no catalog listing', count: 1 }, { reason: 'not graded', count: 1 }],
      });
      expect(result.ranked[0]?.card.health).toEqual([{ population: 'older-adults', result: 'passes' }]);
    });

    it('orders by the objective, with unknown values last', async () => {
      const result = await find({ collections: [{ id: WHEY, need: 'must' }], objective: { kind: 'lowest', attribute: attr('price_per_pack') } });
      expect(result.ranked.map(({ card }) => card.name)).toEqual([
        'Delta Whey Lite', 'Acme Raw Whey Isolate', 'Acme Whey Chocolate', 'Bolt Whey Creatine Stack', 'Bolt Whey Gold', 'Bolt Whey Delisted',
        'Cobalt Whey Blend',
      ]);
    });

    it('tilts the pack weights before it ranks', async () => {
      const tilted = await find({ collections: [{ id: WHEY, need: 'must' }, { id: coll('brand:acme'), need: 'must' }], tilts: [{ criterion: crit('dosage'), delta: 0.2, reason: 'request' }] });
      expect(tilted.ranked.map(({ card }) => [card.name, card.fit, card.eval_final])).toEqual([
        ['Acme Raw Whey Isolate', 0.85, 8.4], ['Acme Whey Chocolate', 0.8, 8],
      ]);
    });

    it('shows a mentioned product, and names the mention it cannot find', async () => {
      const missing = product(999);
      const result = await find({ mentions: [product(2), missing] });
      expect(summary(result)).toEqual({ cards: [['Bolt Whey Gold', 'match', '']], left_out: [] });
      expect(result.unfound_mentions).toEqual([missing]);
      expect(outcomeOf(result)).toBe('unresolved_identity');
    });
  });

  describe('narrowing rule', () => {
    const ATTRIBUTES = [
      'price_per_pack', 'price_per_serving', 'servings_per_pack', 'protein_per_serving_g', 'protein_share_of_powder', 'whey_form', 'protein_sources',
      'diet_vegetarian', 'diet_vegan', 'allergen_milk', 'shelf_life_after_opening', 'evidence_grade', 'dose_g_per_day', 'magnesium_per_day_mg',
      'label_claims',
    ].map(attr);
    const PRODUCTS = [...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(product), ...Array.from({ length: 23 }, (_, i) => product(101 + i))];
    // Bounds land on the fixture's own values, and on each side of them, in the attribute's unit most
    // of the time: the open and closed ends of an interval differ only there.
    const NUMERIC: readonly { key: string; unit: string; values: readonly number[] }[] = [
      { key: 'protein_per_serving_g', unit: 'g', values: [20, 22, 24, 25.5, 27, 28, 30] },
      { key: 'magnesium_per_day_mg', unit: 'mg', values: [200, 350] },
      { key: 'shelf_life_after_opening', unit: 'd', values: [30, 60, 90, 120] },
      { key: 'dose_g_per_day', unit: 'g', values: [2, 3, 4, 5, 6, 7] },
      { key: 'price_per_pack', unit: 'paise', values: [49900, 51000, 129900, 179900, 184900, 199900, 249900, 299900] },
      { key: 'price_per_serving', unit: 'paise', values: [5000] },
      { key: 'servings_per_pack', unit: '1', values: [30] },
    ];
    const anyUnit = fc.constantFrom('g', 'mg', 'paise', 'd', '%', '1', 'wk');
    const numeric = fc.constantFrom(...NUMERIC).chain(({ key, unit, values }) => {
      const num = fc.oneof(
        { weight: 4, arbitrary: fc.constantFrom(...values) },
        { weight: 2, arbitrary: fc.constantFrom(...values).chain((v) => fc.constantFrom(v - 0.5, v + 0.5, v - 1, v + 1)) },
        { weight: 1, arbitrary: fc.integer({ min: -5, max: 400 }) },
      );
      const inUnit = fc.oneof({ weight: 5, arbitrary: fc.constant(unit) }, { weight: 1, arbitrary: anyUnit });
      return fc.oneof(
        fc.record({ attribute: fc.constant(key), op: fc.constantFrom('eq', 'gte', 'lte'), value: fc.record({ shape: fc.constant(key === 'shelf_life_after_opening' ? 'span' : 'amount'), num, unit: inUnit }) }),
        fc.record({ attribute: fc.constant(key), op: fc.constant('between'), value: fc.record({ shape: fc.constant('range'), low: num, high: num, unit: inUnit }, { requiredKeys: ['shape', 'unit'] }) }),
      );
    });
    const share = fc.constantFrom(70, 75, 80, 85).chain((a) => fc.oneof(
      fc.record({ attribute: fc.constant('protein_share_of_powder'), op: fc.constantFrom('eq', 'gte', 'lte'), value: fc.record({ shape: fc.constant('ratio'), a: fc.constantFrom(a, a + 1, a - 1), b: fc.constant(100) }) }),
      fc.record({ attribute: fc.constant('protein_share_of_powder'), op: fc.constantFrom('eq', 'gte', 'lte'), value: fc.record({ shape: fc.constant('ratio'), a: fc.constant(a / 100), b: fc.constant(1) }) }),
      fc.record({ attribute: fc.constant('protein_share_of_powder'), op: fc.constant('between'), value: fc.record({ shape: fc.constant('range'), low: fc.constantFrom(a, a - 5), high: fc.constantFrom(a, a + 5), unit: fc.constantFrom('%', '1', 'g') }, { requiredKeys: ['shape', 'unit'] }) }),
    ));
    const flag = fc.record({ attribute: fc.constantFrom('diet_vegetarian', 'diet_vegan', 'allergen_milk'), op: fc.constant('eq'), value: fc.record({ shape: fc.constant('flag'), on: fc.boolean() }) });
    const code = fc.oneof(
      fc.record({ attribute: fc.constant('evidence_grade'), op: fc.constant('eq'), value: fc.record({ shape: fc.constant('step'), step: fc.constantFrom('a', 'b', 'c', 'd') }) }),
      fc.record({ attribute: fc.constantFrom('whey_form', 'protein_sources'), op: fc.constantFrom('eq', 'contains'), value: fc.record({ shape: fc.constant('choice'), code: fc.constantFrom('isolate', 'concentrate', 'whey', 'casein', 'soy', 'other') }) }),
      fc.record({ attribute: fc.constantFrom('whey_form', 'protein_sources'), op: fc.constant('in'), value: fc.record({ shape: fc.constant('choice'), codes: fc.uniqueArray(fc.constantFrom('isolate', 'hydrolyzed', 'whey', 'casein', 'pea'), { minLength: 1, maxLength: 3 }) }) }),
    );
    // A bound of the wrong shape for its attribute: the evaluator gives unknown, so SQL must too.
    const mismatched = fc.record({
      attribute: fc.constantFrom(...ATTRIBUTES),
      op: fc.constant('eq'),
      value: fc.oneof(fc.record({ shape: fc.constant('flag'), on: fc.boolean() }), fc.record({ shape: fc.constant('choice'), code: fc.constant('isolate') }), fc.record({ shape: fc.constant('amount'), num: fc.constant(24), unit: anyUnit })),
    });
    const constraint = fc.record({
      rule: fc.oneof({ weight: 5, arbitrary: numeric }, { weight: 2, arbitrary: share }, { weight: 2, arbitrary: flag }, { weight: 2, arbitrary: code }, { weight: 1, arbitrary: mismatched }),
      need: fc.constantFrom('must', 'prefer'),
    })
      .map(({ rule, need }) => Constraint.safeParse({ ...rule, need }))
      .filter((parsed) => parsed.success)
      .map((parsed) => (parsed.success ? parsed.data : null))
      .filter((parsed): parsed is Constraint => parsed !== null);

    it('never fails in SQL where the evaluator meets, and agrees with it on every product', async () => {
      await withDb(async (db) => {
        const [vocabularyRow] = await db.query<{ vocabulary: unknown }>(buildVocabularyQuery(ATTRIBUTES));
        const vocabulary: Vocabulary = parseVocabulary(vocabularyRow?.vocabulary);
        const [detailRow] = await db.query<{ detail: unknown }>(buildDetailQuery(PRODUCTS.map((id) => ({ product_id: id, set_key: '' })), []));
        const { detail } = parseDetail(detailRow?.detail);
        let checks = 0;
        await fc.assert(fc.asyncProperty(fc.array(constraint, { minLength: 1, maxLength: 6 }), async (constraints) => {
          const probe = await db.query<{ product_id: string; price_inr: number | null; price_status: string | null; leaves: (boolean | null)[] }>(
            buildLeafProbe(PRODUCTS, request({ constraints }), vocabulary));
          for (const row of probe) {
            const facts = new Map((detail.facts.get(ProductId.parse(row.product_id)) ?? []).flatMap((fact) => {
              const attribute = vocabulary.attributes.get(fact.attribute);
              return attribute?.source === 'fact' ? [[fact.attribute, factStateOf(fact, attribute)] as const] : [];
            }));
            const price: Price | null = row.price_inr === null ? null : { paise: paise(row.price_inr * 100), status: row.price_status === 'ok' ? 'ok' : 'stale', age_h: null };
            constraints.forEach((each, i) => {
              const evaluator = constraintResult({ constraint: each, attribute: vocabulary.attributes.get(each.attribute), facts, price, implications: vocabulary.implications }).outcome;
              const sql = row.leaves[i] === true ? 'meets' : row.leaves[i] === false ? 'fails' : 'unknown';
              checks += 1;
              expect(sql === 'fails' && evaluator === 'meets', `${row.product_id} ${JSON.stringify(each)}`).toBe(false);
              expect(sql, `${row.product_id} ${JSON.stringify(each)}`).toBe(evaluator);
            });
          }
        }), { numRuns: 300, seed: 20261016 });
        expect(checks).toBeGreaterThan(300 * PRODUCTS.length);
      });
    });
  });
});

