// find_products on a throwaway PostgreSQL 18 cluster, as a login in chat_catalog_read. The database
// find_products is built from RealDose api/src/db/schema.sql at ef430b15 and loads the export
// fixtures/find_products, as scripts/find-products-fixture.py writes it: the real rows of the 6 types
// that hold v3 products, exported read-only from live on 2026-10-21, and the rows of a few cases
// that live does not hold. Run scripts/catalog-test-db.sh with the locale c and with the locale icu,
// then set FIND_PRODUCTS_TEST_DATABASE_URL. Without the URL, the file skips. Add --silent=false
// --reporter=verbose to see the printed size of the model result and the statement time.
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { checkContract } from '../../scripts/check-catalog-contract';
import { FindId, parseFindProductsArgs } from '../../src/answer';
import { createCatalogDb } from '../../src/catalog/db';
import { buildFindQuery, findProducts, type FindProductsOutput } from '../../src/catalog/find_products';

const raw: unknown = Reflect.get(env, 'FIND_PRODUCTS_TEST_DATABASE_URL');
const DATABASE_URL = typeof raw === 'string' && raw !== '' ? raw : '';

// Most prices of the export were observed on 2026-10-20 after 15:30 UTC, so they are ok at this time.
const NOW = Date.parse('2026-10-21T02:00:00Z');

const plan = (partial: Record<string, unknown>) => ({
  collections: [], constraints: [], conditions: [], text: null, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [], ...partial,
});

async function find(args: unknown, now = NOW): Promise<Extract<FindProductsOutput, { ok: true }>> {
  const db = createCatalogDb(DATABASE_URL);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const out = await findProducts(db, args, { findId: FindId.parse('toolu_db_1'), now: () => now });
    if (!out.ok) throw new Error(JSON.stringify(out.errors));
    return out;
  } finally {
    log.mockRestore();
    await db.close();
  }
}

async function sql<Row extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<Row[]> {
  const db = createCatalogDb(DATABASE_URL);
  try {
    return await db.query<Row>({ text, values });
  } finally {
    await db.close();
  }
}

const firstPart = (name: string) => name.split(' | ')[0];

const SWEETENER = {
  id: 'no_artificial_sweetener', text: 'No artificial sweetener', need: 'must', search: ['artificial sweetener', 'sucralose', 'aspartame', 'sweetener'],
};
const FOUR_TYPES = ['ashwagandha', 'magnesium', 'glycine', 'whey-protein'].map((slug) => ({ id: `type:${slug}`, need: 'prefer' }));
const atMostRupees = (inr: number) => ({ attribute: 'price_per_pack', op: 'lte', value: { shape: 'amount', num: inr, unit: 'INR' }, need: 'must' });

describe.skipIf(DATABASE_URL === '')('find_products as chat_catalog_read, on the real rows of 2026-10-21', () => {
  it('gives 16 cards for type:magnesium, and counts the other 25 magnesium products as not graded', async () => {
    const { result } = await find(plan({ collections: [{ id: 'type:magnesium', need: 'must' }] }));
    expect(result.outcome).toBe('matches');
    expect(result.left_out).toEqual([{ reason: 'not graded', kind: 'not_checked', count: 25 }]);
    expect(result.cards.map((card) => [card.brand, card.fit, card.eval_final])).toEqual([
      ['Life Extension', 0.825, 8.3],
      ['Wellbeing Nutrition', 0.601, 6],
      ["Doctor's Best", 0.599, 7],
      ['INLIFE', 0.584, 5.8],
      ['Pure Encapsulations', 0.539, 5.9],
      ['FCN', 0.526, 6.3],
      ['Himalayan Organics (Vlado Sky Enterprise Pvt Ltd)', 0.525, 5.3],
      ['Nature Made', 0.505, 5.6],
      ['Unived', 0.505, 6.1],
      ['Biotrex', 0.504, 6],
      ['Simply Earth', 0.496, 6],
      ['Carbamide Forte', 0.451, 4.5],
      ['Carbamide Forte', 0.446, 4.5],
      ['Carbamide Forte', 0.444, 4.4],
      ['NOW Foods', 0.422, 5.2],
      ['Carbamide Forte', 0.409, 5.1],
    ]);
    // 11 cards bind a pack, and 12 have a price row: Himalayan Organics has two amazon_in listings.
    // 8 of the 11 also have a listing of another store, which the pack binding does not count.
    expect(result.cards.filter((card) => card.pack !== null)).toHaveLength(11);
    expect(result.cards.filter((card) => card.price !== null)).toHaveLength(12);
    // A card shows the displayed attributes of the home node only. NOW Foods states servings_per_day,
    // which magnesium does not display, and Triple Magnesium Complex has rows of two displayed
    // attributes that are not active.
    expect(result.cards.flatMap((card) => card.facts.map((fact) => fact.attribute)).filter((code) => code !== 'price_per_pack')).toEqual([]);
    expect(result.cards.filter((card) => ['NOW Foods', 'Wellbeing Nutrition'].includes(card.brand)).map((card) => card.facts.map((fact) => fact.attribute)))
      .toEqual([['price_per_pack'], ['price_per_pack']]);
    console.info(`magnesium model result: ${new TextEncoder().encode(JSON.stringify(result)).length} bytes`);
  });

  it('finds the 5 sweetener rows of 4 products for a must condition, and no other row', async () => {
    const { result } = await find(plan({ collections: FOUR_TYPES, conditions: [SWEETENER] }));
    // Only the model judges a condition, so a must condition gives no matches before its verdicts.
    expect(result.outcome).toBe('unknown');
    expect(result.cards).toHaveLength(20);
    expect(result.cards.flatMap((card) => card.evidence.map((entry) => [firstPart(card.name), entry.pointer, entry.criterion]))).toEqual([
      ['Triple Magnesium Complex (Slow)', '/criteria/3/facts/1', 'additive_profile'],
      ['Pure Nutrition L Glycine Supplement (500mg) 120 veg Capsules', '/criteria/3/facts/1', 'additive_profile'],
      ['Koshaveda Ashwagandha 500mg (60 Tablets)', '/criteria/3/facts/1', 'additive_profile'],
      ['MYPROTEIN Impact Whey Protein Powder Post-Workout (2.5 KG, Unflavoured)', '/criteria/3/facts/0', 'additive_profile'],
      ['MYPROTEIN Impact Whey Protein Powder Post-Workout (2.5 KG, Unflavoured)', '/criteria/3/one_liner', 'additive_profile'],
    ]);
    // A product with a row for the must condition ranks first. The other 16 of the top 20 have no row and stay.
    expect(result.cards.slice(0, 4).map((card) => card.evidence.length)).toEqual([1, 1, 1, 2]);
    expect(result.left_out).toEqual([
      { reason: 'not graded', kind: 'not_checked', count: 134 },
      { reason: 'ranked below the top 20', kind: 'not_checked', count: 12 },
    ]);
  });

  it('gives the 5 rows the same ts_rank_cd, so the pointer orders the 2 rows of one product', async () => {
    const ranks = await sql<{ pointer: string; rank: number }>(
      `SELECT e.pointer, round(ts_rank_cd(to_tsvector('english', e.body), q.tq)::numeric, 4) AS rank`
      + ` FROM (SELECT (string_agg('(' || phraseto_tsquery('english', s.line)::text || ')', ' | '))::tsquery AS tq FROM unnest($1::text[]) AS s(line)) q`
      + ` JOIN public.evidence e ON to_tsvector('english', e.body) @@ q.tq JOIN public.products p ON p.current_eval_id = e.eval_id`
      + ` JOIN public.category_nodes n ON n.id = p.home_node_id WHERE n.slug = ANY ($2::text[]) ORDER BY e.pointer COLLATE "C", p.id`,
      [SWEETENER.search, ['ashwagandha', 'magnesium', 'glycine', 'whey-protein']],
    );
    expect(ranks).toEqual([
      { pointer: '/criteria/3/facts/0', rank: 0.1 },
      { pointer: '/criteria/3/facts/1', rank: 0.1 },
      { pointer: '/criteria/3/facts/1', rank: 0.1 },
      { pointer: '/criteria/3/facts/1', rank: 0.1 },
      { pointer: '/criteria/3/one_liner', rank: 0.1 },
    ]);
  });

  it('counts each product that two must collections and a must text leave out, and names a mention that no product has', async () => {
    const { result } = await find(plan({
      collections: [{ id: 'type:magnesium', need: 'must' }, { id: 'brand:carbamide-forte', need: 'must' }],
      text: { query: 'glycinate', need: 'must' },
      mentions: ['00000000-0000-4000-8000-000000000000'],
    }));
    expect(result.outcome).toBe('unresolved_identity');
    expect(result.cards.map((card) => [card.brand, card.fit])).toEqual([['Carbamide Forte', 0.451], ['Carbamide Forte', 0.446], ['Carbamide Forte', 0.409]]);
    // The fixture case of Carbamide Forte with no home node: the brand holds it, and the type cannot check it.
    expect(result.left_out).toEqual([
      { reason: 'not in Carbamide Forte', kind: 'checked', count: 37 },
      { reason: 'not in Magnesium', kind: 'checked', count: 9 },
      { reason: 'category not known yet', kind: 'not_checked', count: 1 },
      { reason: 'does not match the search words', kind: 'not_checked', count: 1 },
    ]);
  });

  it('keeps a mentioned product that the must text does not match, with no left-out reason', async () => {
    const { result } = await find(plan({
      collections: [{ id: 'type:magnesium', need: 'must' }, { id: 'brand:carbamide-forte', need: 'must' }],
      text: { query: 'glycinate', need: 'must' },
      mentions: ['ed90dde3-69b7-4add-ac9a-9388f09cf575'],
    }));
    expect(result.cards.map((card) => [card.product_id, card.fit])).toContainEqual(['ed90dde3-69b7-4add-ac9a-9388f09cf575', 0.444]);
    expect(result.cards).toHaveLength(4);
    expect(result.left_out).toEqual([
      { reason: 'not in Carbamide Forte', kind: 'checked', count: 37 },
      { reason: 'not in Magnesium', kind: 'checked', count: 9 },
      { reason: 'category not known yet', kind: 'not_checked', count: 1 },
    ]);
  });

  it('counts a must ingredient that a product without a grading set misses as not graded, not as not in', async () => {
    const { result } = await find(plan({ collections: [{ id: 'type:magnesium', need: 'must' }, { id: 'ingredient:magnesium', need: 'must' }] }));
    expect(result.cards).toHaveLength(16);
    expect(result.left_out).toEqual([{ reason: 'not graded', kind: 'not_checked', count: 25 }]);
  });

  it('puts the evidence rows of a condition best first by ts_rank_cd, and the products with a row first', async () => {
    const chelated = { id: 'chelated_glycinate', text: 'A chelated glycinate', need: 'must', search: ['glycinate', 'bisglycinate', 'chelated'] };
    const { result } = await find(plan({ collections: [{ id: 'type:magnesium', need: 'must' }], conditions: [chelated] }));
    // The ranks of the rows of Doctor's Best are 0.3, 0.3, 0.3, 0.3, 0.2, 0.2, 0.2 and 0.1 (5 rows).
    expect(result.cards.find((card) => card.brand === "Doctor's Best")?.evidence.map((entry) => entry.pointer))
      .toEqual(['/criteria/0/quantities/1', '/criteria/1/facts/0', '/criteria/1/facts/1']);
    // 14 products have a row and rank first. Life Extension and Nature Made have none, so they rank last.
    expect(result.cards.slice(-2).map((card) => [card.brand, card.evidence.length])).toEqual([['Life Extension', 0], ['Nature Made', 0]]);
  });

  it('fails a must price bound only on a fresh ok price above it, and keeps a stale price as unknown', async () => {
    const atNow = await find(plan({ collections: [{ id: 'type:ashwagandha', need: 'must' }], constraints: [atMostRupees(100)] }));
    expect(atNow.result.cards.map((card) => [card.brand, card.lane, card.price?.status ?? null, card.constraints])).toEqual([
      ['Kerala Ayurveda', 'unknown', null, [{ attribute: 'price_per_pack', outcome: 'unknown', reason: 'no_fact' }]],
      ['Man Matters', 'unknown', null, [{ attribute: 'price_per_pack', outcome: 'unknown', reason: 'no_fact' }]],
      ['Organic India', 'unknown', 'stale', [{ attribute: 'price_per_pack', outcome: 'unknown', reason: 'stale' }]],
    ]);
    expect(atNow.result.left_out).toEqual([
      { reason: 'not graded', kind: 'not_checked', count: 15 },
      { reason: 'fails the Price per pack check', kind: 'checked', count: 10 },
    ]);
    // On 2026-10-14 the Organic India price of ₹128 was fresh, so it fails the bound. The other
    // prices were observed after that time, so none of them is ok, and they stay unknown.
    const earlier = await find(plan({ collections: [{ id: 'type:ashwagandha', need: 'must' }], constraints: [atMostRupees(100)] }), Date.parse('2026-10-14T20:00:00Z'));
    expect(earlier.result.cards.map((card) => card.brand)).not.toContain('Organic India');
    expect(earlier.result.cards).toHaveLength(12);
    expect(earlier.result.cards.filter((card) => card.price?.status === 'stale')).toHaveLength(10);
    expect(earlier.result.cards.filter((card) => card.price === null)).toHaveLength(2);
    expect(earlier.result.left_out).toContainEqual({ reason: 'fails the Price per pack check', kind: 'checked', count: 1 });
  });

  it('serves the evidence search from the GIN index evidence_search', async () => {
    const parsed = parseFindProductsArgs(plan({ collections: FOUR_TYPES, conditions: [SWEETENER] }));
    if (!parsed.ok) throw new Error('the plan does not parse');
    const query = buildFindQuery({ ...parsed.value, populations: [] });
    const rows = await sql<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${query.text}`, query.values);
    expect(rows.map((row) => row['QUERY PLAN']).join('\n')).toMatch(/Bitmap Index Scan on evidence_search\n\s+Index Cond: \(to_tsvector\('english'::regconfig, body\) @@ cq\.tq\)/);
  });

  it('runs every statement as the chat login, which reads every contract column and is no superuser', async () => {
    const [who] = await sql<{ name: string; superuser: boolean }>('SELECT current_user AS name, usesuper AS superuser FROM pg_user WHERE usename = current_user');
    expect(who).toEqual({ name: 'chat_test', superuser: false });
    const db = createCatalogDb(DATABASE_URL);
    try {
      expect(await checkContract(async (text) => { await db.query({ text, values: [] }); })).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it('prints the time of the find statement on the fixture', async () => {
    const parsed = parseFindProductsArgs(plan({ collections: FOUR_TYPES, conditions: [SWEETENER] }));
    if (!parsed.ok) throw new Error('the plan does not parse');
    const query = buildFindQuery({ ...parsed.value, populations: [] });
    const rows = await sql<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, TIMING OFF, SUMMARY ON) ${query.text}`, query.values);
    const time = rows.map((row) => row['QUERY PLAN']).find((line) => line.startsWith('Execution Time'));
    console.info(`find statement on the fixture, 4 types and 1 condition: ${time ?? 'no time'}`);
    expect(Number(time?.match(/[\d.]+/)?.[0])).toBeLessThan(2000);
  });
});
