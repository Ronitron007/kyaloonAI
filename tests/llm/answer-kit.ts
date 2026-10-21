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

const pool = (product_id: string, name: string, evidence: unknown[]) => ({
  product_id, name, brand: 'Acme', eval_final: 7.4, collections: ['type:magnesium'], text_hit: null, price: null, listings: [], packs: [],
  criteria: [{ criterion: 'dosage', level: 7, weight: 0.6 }, { criterion: 'form', level: 6, weight: 0.4 }],
  displayed: ['magnesium_per_serving_mg'],
  quantities: [{ key: 'magnesium_per_serving_mg', num: 250, unit: 'mg', status: 'ok' }],
  evidence,
});

const FOUND_ROW = {
  left: [{ reason: 'not_graded', ord: null, count: 25 }],
  rows: [
    pool(GLYCINATE, 'Magnesium Glycinate', [{ cond: 0, pointer: SWEETENER_ROW, criterion: 'additive_profile', body: 'The label names no sweetener.' }]),
    pool(CITRATE, 'Magnesium Citrate', []),
  ],
  attributes: [{ key: 'magnesium_per_serving_mg', label: 'Magnesium per serving', shape: 'amount', unit: 'mg', denominator: 'per_serving', source: 'fact' }],
  unfound: [],
};

function respond(q: SqlQuery): Record<string, unknown>[] {
  // The channel statement of get_category_context also names a column collections, so it comes first.
  if (q.text.includes('AS query_matches')) return [{ query_matches: 0, collections: [] }];
  if (q.text.includes('AS collections')) return [{ collections: [{ id: 'type:magnesium', kind: 'type', name: 'Magnesium', description: 'Magnesium for sleep.' }] }];
  if (q.text.includes('AS context')) return [{ context: [CONTEXT_ROW] }];
  if (q.text.includes('AS result')) return [{ result: FOUND_ROW }];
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
