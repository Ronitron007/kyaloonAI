import type { SqlQuery } from '../../src/catalog/db';
import { fakeCatalogDb } from '../catalog/fake_db';

// A fake catalog that answers the three statements of find_products for one magnesium request
// with a must condition. Two v3 products come back. The first has one evidence row for the
// condition, so the model can cite it.

export const GLYCINATE = '1a000000-0000-4000-8000-000000000001';
export const CITRATE = '1a000000-0000-4000-8000-000000000002';
export const SWEETENER = 'no_artificial_sweetener';
export const SWEETENER_ROW = '/criteria/4/facts/0';

export const FIND_ARGS = {
  collections: [{ id: 'type:magnesium', need: 'must' }],
  constraints: [],
  conditions: [{ id: SWEETENER, text: 'No artificial sweetener', need: 'must', search: ['sucralose', 'artificial sweetener'] }],
  text: null,
  objective: { kind: 'best_fit' },
  tilts: [],
  mentions: [],
  unresolved: [],
};

const CONTEXT_ROW = {
  id: 'type:magnesium', parent: 'type:minerals', catalog: { products: 41, brands: 30, price_inr: { min: 300, median: 700, max: 4500 } },
  fields: [{ code: 'magnesium_per_serving_mg', label: 'Magnesium per serving', kind: 'amount', unit: 'mg', per: 'per_serving', filterable: true, comparable: true }],
  criteria: [{ code: 'dosage', weight: 0.6 }, { code: 'form', weight: 0.4 }],
  related: [{ id: 'type:minerals', name: 'Minerals', relation: 'parent' }],
  tags: [], groups: [], keywords: [],
};

const MG = { key: 'magnesium_per_serving_mg', label: 'Magnesium per serving', shape: 'amount', unit: 'mg', denominator: 'per_serving', source: 'fact' };

// The four statements of find_products: the plan, the context, the pool and the cards.
const PLAN_ROW = {
  collections: [{ id: 'type:magnesium', kind: 'type', name: 'Magnesium', description: 'Magnesium for sleep.' }],
  text_words: null,
  conditions: [{ cond: 0, words: 3, query: "('artifici' <-> 'sweeten') | ('sucralos')" }],
};

const poolRow = (id: string, hits: number[]) => ({
  id, ords: [1], final: 7.4, text: null, crit: { dosage: [7, 0.6], form: [6, 0.4] }, qty: [['magnesium_per_serving_mg', 250, 'mg', 'ok']], hits, price: null,
});

const POOL_RESULT = {
  left: [{ reason: 'not_graded', ord: null, count: 25 }],
  rows: [poolRow(GLYCINATE, [0]), poolRow(CITRATE, [])],
  attributes: [MG],
  unfound: [],
};

const cardRow = (id: string, name: string, evidence: unknown[]) => ({
  id, name, brand: 'Acme', price: null, listings: [], packs: [], displayed: ['magnesium_per_serving_mg'], qty: [['magnesium_per_serving_mg', 250, 'mg', 'ok']], evidence,
});

const CARDS_RESULT = {
  rows: [
    cardRow(GLYCINATE, 'Magnesium Glycinate', [{ cond: 0, pointer: SWEETENER_ROW, criterion: 'additive_profile', body: 'The label names no sweetener.' }]),
    cardRow(CITRATE, 'Magnesium Citrate', []),
  ],
  attributes: [MG],
};

function respond(q: SqlQuery): Record<string, unknown>[] {
  // get_category_context: its channel statement finds no collection.
  if (q.text.includes('AS query_matches')) return [{ query_matches: 0, collections: [] }];
  if (q.text.includes('AS plan')) return [{ plan: PLAN_ROW }];
  if (q.text.includes('AS context')) return [{ context: [CONTEXT_ROW] }];
  if (q.text.startsWith('WITH req AS')) return [{ result: POOL_RESULT }];
  if (q.text.startsWith('WITH top AS')) return [{ result: CARDS_RESULT }];
  return [];
}

export function findCatalog() {
  return fakeCatalogDb({ respond });
}

/** An answer that passes the gate for the stored find `find_id`. */
export function goodAnswer(find_id: string) {
  return {
    find_id,
    headline: 'Magnesium Glycinate names no sweetener on its label.',
    items: [{ product_id: GLYCINATE, claims: ['magnesium_per_serving_mg'], verdicts: [{ condition: SWEETENER, verdict: 'meets', evidence: [SWEETENER_ROW] }] }],
    notes: [],
  };
}

/** An answer that the gate refuses: its verdict cites a row that is not on the card. */
export function badAnswer(find_id: string) {
  return {
    ...goodAnswer(find_id),
    items: [{ product_id: GLYCINATE, claims: [], verdicts: [{ condition: SWEETENER, verdict: 'meets', evidence: ['/criteria/9/facts/9'] }] }],
  };
}

export const ANSWER_ROUTES_ON = { get_category_context: 'worker', find_products: 'worker', publish_answer: 'worker' } as const;
