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
import { createCatalogDb, type CatalogDb, type SqlQuery } from '../../src/catalog/db';
import { buildCardsQuery, buildPlanQuery, buildPoolQuery, FIND_TIMEOUT_MS, findProducts, type FindProductsOutput } from '../../src/catalog/find_products';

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

// Life Extension Neuro-Mag Magnesium L-Threonate, the first card of type:magnesium, and its eval.
const LIFE_EXTENSION = '6f94d797-e21c-431d-bfbf-eb2ddcafc772';
const LIFE_EXTENSION_EVAL = '3eacdf20-5b3d-4d8a-b367-d9502ec7af9e';

/**
 * Runs `work` while criterion rows of an eval are not in the database, then puts the rows back from
 * their own text. With no criterion, every row of the eval goes. The login of the tests reads only,
 * so the change runs as the superuser postgres, which scripts/catalog-test-db.sh makes with trust
 * auth on 127.0.0.1. The tool still runs as the login. A database on another host gets no change.
 */
async function withoutCriterionRows<T>(evalId: string, criterion: string | null, work: () => Promise<T>): Promise<T> {
  const url = new URL(DATABASE_URL);
  if (url.hostname !== '127.0.0.1') throw new Error('this test changes fixture rows, so it runs only on the cluster of scripts/catalog-test-db.sh');
  url.username = 'postgres';
  const admin = createCatalogDb(url.toString());
  try {
    const [gone] = await admin.query<{ rows: string | null }>({
      text: 'WITH gone AS (DELETE FROM public.criterion_scores cs WHERE cs.eval_id = $1 AND ($2::text IS NULL OR cs.criterion_id = $2) RETURNING cs.*)'
        + ' SELECT jsonb_agg(to_jsonb(g))::text AS rows FROM gone g',
      values: [evalId, criterion],
    });
    const rows = gone?.rows ?? null;
    if (rows === null) throw new Error(`the eval ${evalId} has no criterion row${criterion === null ? '' : ` ${criterion}`} to delete`);
    try {
      return await work();
    } finally {
      await admin.query({
        text: 'INSERT INTO public.criterion_scores SELECT * FROM jsonb_populate_recordset(NULL::public.criterion_scores, $1::jsonb)',
        values: [rows],
      });
    }
  } finally {
    await admin.close();
  }
}

const firstPart = (name: string) => name.split(' | ')[0];

/** The pool statement of a plan, with the condition queries that the plan statement gives, as the tool builds it. */
async function poolQueryOf(url: string, args: unknown): Promise<SqlQuery> {
  const parsed = parseFindProductsArgs(args);
  if (!parsed.ok) throw new Error('the plan does not parse');
  const db = createCatalogDb(url);
  try {
    const [row] = await db.query<{ plan: { conditions: { cond: number; query: string | null }[] } }>(buildPlanQuery(parsed.value));
    const queries = new Map((row?.plan.conditions ?? []).flatMap(({ cond, query }) => (query === null ? [] : [[cond, query] as const])));
    return buildPoolQuery({ ...parsed.value, populations: [] }, queries);
  } finally {
    await db.close();
  }
}

/** The server time of one run of a statement, in ms, from EXPLAIN ANALYZE. */
async function executionTime(url: string, query: SqlQuery): Promise<number> {
  const db = createCatalogDb(url);
  try {
    const rows = await db.query<{ 'QUERY PLAN': string }>({ text: `EXPLAIN (ANALYZE, TIMING OFF, SUMMARY ON) ${query.text}`, values: query.values });
    return Number(rows.map((row) => row['QUERY PLAN']).find((line) => line.startsWith('Execution Time'))?.match(/[\d.]+/)?.[0]);
  } finally {
    await db.close();
  }
}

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

  it('counts a must combo that a product without a grading set misses as not graded, so the outcome stays unknown', async () => {
    // No v3 magnesium product has the set of ZMA. The 16 with a grading set leave as checked, and the 25 with none as not_checked.
    const { result } = await find(plan({ collections: [{ id: 'type:magnesium', need: 'must' }, { id: 'combo:magnesium+pyridoxine+zinc', need: 'must' }] }));
    expect(result.cards).toEqual([]);
    expect(result.left_out).toEqual([
      { reason: 'not graded', kind: 'not_checked', count: 25 },
      { reason: 'not in ZMA', kind: 'checked', count: 16 },
    ]);
    expect(result.outcome).toBe('unknown');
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

  it('matches a must condition through the GIN index evidence_search, with the query as a constant', async () => {
    const query = await poolQueryOf(DATABASE_URL, plan({ collections: FOUR_TYPES, conditions: [SWEETENER] }));
    const rows = await sql<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${query.text}`, query.values);
    expect(rows.map((row) => row['QUERY PLAN']).join('\n')).toMatch(
      /Bitmap Index Scan on evidence_search\n\s+Index Cond: \(to_tsvector\('english'::regconfig, body\) @@ '''artifici'' <-> ''sweeten'' \| ''sucralos'' \| ''aspartam'' \| ''sweeten'''::tsquery\)/,
    );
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

  it('prints the time of the pool statement and of the card statement on the fixture', async () => {
    const args = plan({ collections: FOUR_TYPES, conditions: [SWEETENER] });
    const pool = await poolQueryOf(DATABASE_URL, args);
    const poolTime = await executionTime(DATABASE_URL, pool);
    const { stored } = await find(args);
    const cards = buildCardsQuery(stored.ranked.map(({ card }) => card.product_id), new Map([[0, "('artifici' <-> 'sweeten') | 'sucralos' | 'aspartam' | 'sweeten'"]]));
    const cardsTime = await executionTime(DATABASE_URL, cards);
    console.info(`pool statement on the fixture, 4 types and 1 condition: ${poolTime} ms; card statement: ${cardsTime} ms`);
    expect(Math.max(poolTime, cardsTime)).toBeLessThan(FIND_TIMEOUT_MS);
  });

  // The verify of #58 (find.criterion_row_absent_rescales_fit): with no safety_interactions row
  // (level 7, weight 0.2), Life Extension Neuro-Mag stayed the first card, with the fit 0.856 of its
  // other 5 rows. Its 6 rows give 0.825.
  it('leaves out a product whose criterion rows do not sum to 1 as invalid catalog data, also when the plan mentions it', async () => {
    const [byType, byMention] = await withoutCriterionRows(LIFE_EXTENSION_EVAL, 'safety_interactions', async () => [
      await find(plan({ collections: [{ id: 'type:magnesium', need: 'must' }] })),
      await find(plan({ mentions: [LIFE_EXTENSION] })),
    ] as const);
    expect(byType.result.cards).toHaveLength(15);
    expect(byType.result.cards.map((card) => card.product_id)).not.toContain(LIFE_EXTENSION);
    expect(byType.result.cards[0]?.brand).toBe('Wellbeing Nutrition');
    expect(byType.result.left_out).toEqual([
      { reason: 'not graded', kind: 'not_checked', count: 25 },
      { reason: 'invalid catalog data', kind: 'not_checked', count: 1 },
    ]);
    expect([byMention.result.outcome, byMention.result.cards, byMention.result.left_out]).toEqual([
      'unknown', [], [{ reason: 'invalid catalog data', kind: 'not_checked', count: 1 }],
    ]);
    // No parse dropped a row: the row is not in the database.
    expect([byType.stored.dropped_rows, byMention.stored.dropped_rows]).toEqual([0, 0]);
    // The row is back, so the other tests read the fixture as it loads.
    expect(await sql('SELECT count(*)::int AS n FROM public.criterion_scores WHERE eval_id = $1', [LIFE_EXTENSION_EVAL])).toEqual([{ n: 6 }]);
  });

  // The verify of fix round 3 (verify.fix_round_3.not_graded): with no criterion row, Life Extension
  // Neuro-Mag counted as not graded, which the design keeps for a product with no v3 eval.
  it('leaves out a v3 product with no criterion row as invalid catalog data, not as not graded', async () => {
    const [byType, byMention] = await withoutCriterionRows(LIFE_EXTENSION_EVAL, null, async () => [
      await find(plan({ collections: [{ id: 'type:magnesium', need: 'must' }] })),
      await find(plan({ mentions: [LIFE_EXTENSION] })),
    ] as const);
    expect(byType.result.cards).toHaveLength(15);
    expect(byType.result.left_out).toEqual([
      { reason: 'not graded', kind: 'not_checked', count: 25 },
      { reason: 'invalid catalog data', kind: 'not_checked', count: 1 },
    ]);
    expect([byMention.result.outcome, byMention.result.cards, byMention.result.left_out]).toEqual([
      'unknown', [], [{ reason: 'invalid catalog data', kind: 'not_checked', count: 1 }],
    ]);
    expect(await sql('SELECT count(*)::int AS n FROM public.criterion_scores WHERE eval_id = $1', [LIFE_EXTENSION_EVAL])).toEqual([{ n: 6 }]);
  });

  // The verify of the zero-rows fix (verify.zero_rows): the grading set comes from the criterion rows,
  // so a must ingredient or a must combo left Life Extension Neuro-Mag with no criterion row as not graded.
  it.each([
    ['a must ingredient', [{ id: 'type:magnesium', need: 'must' }, { id: 'ingredient:magnesium', need: 'must' }], 15, 'matches', [
      { reason: 'not graded', kind: 'not_checked', count: 25 },
      { reason: 'invalid catalog data', kind: 'not_checked', count: 1 },
    ]],
    ['a must combo', [{ id: 'type:magnesium', need: 'must' }, { id: 'combo:magnesium+pyridoxine+zinc', need: 'must' }], 0, 'unknown', [
      { reason: 'not graded', kind: 'not_checked', count: 25 },
      { reason: 'not in ZMA', kind: 'checked', count: 15 },
      { reason: 'invalid catalog data', kind: 'not_checked', count: 1 },
    ]],
    ['a must brand and a must ingredient', [{ id: 'brand:life-extension', need: 'must' }, { id: 'ingredient:magnesium', need: 'must' }], 0, 'unknown', [
      { reason: 'not in Life Extension', kind: 'checked', count: 15 },
      { reason: 'invalid catalog data', kind: 'not_checked', count: 1 },
    ]],
  ])('%s: a v3 product with no criterion row leaves as invalid catalog data, not as not graded', async (_name, collections, cards, outcome, leftOut) => {
    const { result } = await withoutCriterionRows(LIFE_EXTENSION_EVAL, null, () => find(plan({ collections })));
    expect(result.cards).toHaveLength(cards);
    expect(result.cards.map((card) => card.product_id)).not.toContain(LIFE_EXTENSION);
    expect(result.outcome).toBe(outcome);
    expect(result.left_out).toEqual(leftOut);
    expect(await sql('SELECT count(*)::int AS n FROM public.criterion_scores WHERE eval_id = $1', [LIFE_EXTENSION_EVAL])).toEqual([{ n: 6 }]);
  });
});

const rawScale: unknown = Reflect.get(env, 'FIND_PRODUCTS_SCALE_DATABASE_URL');
const SCALE_URL = typeof rawScale === 'string' && rawScale !== '' ? rawScale : '';

/** A warm run of the tool on the scale copy: the second of two runs, with its time and the size of the rows of the pool statement. */
async function warm(args: unknown): Promise<{ ms: number; poolBytes: number; out: Extract<FindProductsOutput, { ok: true }> }> {
  let last: { ms: number; poolBytes: number; out: Extract<FindProductsOutput, { ok: true }> } | undefined;
  for (let run = 0; run < 2; run += 1) {
    const inner = createCatalogDb(SCALE_URL);
    let poolBytes = 0;
    const db: CatalogDb = {
      async query<R extends Record<string, unknown>>(q: SqlQuery): Promise<R[]> {
        const rows = await inner.query<R>(q);
        if (q.text.startsWith('WITH req AS')) poolBytes = new TextEncoder().encode(JSON.stringify(rows)).length;
        return rows;
      },
      close: () => inner.close(),
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const started = performance.now();
    try {
      const out = await findProducts(db, args, { findId: FindId.parse('toolu_scale_1') });
      if (!out.ok) throw new Error(JSON.stringify(out.errors));
      last = { ms: performance.now() - started, poolBytes, out };
    } finally {
      log.mockRestore();
      await db.close();
    }
  }
  if (last === undefined) throw new Error('no run');
  return last;
}

// The time check at the scale of the design (`mvp.find_products`, limits): 6,834 v3 products and
// 573,831 evidence rows (CATALOG_TEST_SCALE=200). The inputs are the ones of the review of #58, and
// one bound on a typed value. Each one must complete within the budget of 2 s, so its outcome is
// never failure. The rows of its pool statement must stay at most POOL_ROOM times their size after
// the fix round of #58 (find.pool_payload). A larger pool needs a deliberate new size here.
const POOL_ROOM = 1.25;

describe.skipIf(SCALE_URL === '')('find_products at the scale of the design', () => {
  const magnesium = plan({
    collections: [{ id: 'type:magnesium', need: 'must' }],
    conditions: [
      { id: 'glycinate', text: 'Magnesium glycinate', need: 'must', search: ['magnesium glycinate', 'glycinate', 'magnesium'] },
      { id: 'label_dose', text: 'The label states the dose', need: 'prefer', search: ['label', 'dose'] },
    ],
  });
  const oneMention = plan({ conditions: [{ id: 'magnesium', text: 'Magnesium', need: 'must', search: ['magnesium'] }], mentions: ['d35aa921-73f1-4c58-b8d4-255ef48632fc'] });
  const fourTypes = plan({ collections: FOUR_TYPES, conditions: [SWEETENER] });
  const factBound = plan({
    collections: [{ id: 'type:ashwagandha', need: 'must' }],
    constraints: [{ attribute: 'withanolide_percent', op: 'gte', value: { shape: 'ratio', a: 4, b: 100 }, need: 'must' }],
    objective: { kind: 'highest', attribute: 'withanolide_percent' },
  });

  // The last number of each input is the size of its pool rows after the fix round, in bytes.
  it.each([
    ['magnesium with common words', magnesium, 881_615],
    ['one mention', oneMention, 458],
    ['4 types with a rare word', fourTypes, 1_760_388],
    ['a fact bound with an objective', factBound, 819_373],
  ])(
    'completes %s within the budget of 2 s, with pool rows near their size after the fix round',
    async (name, args, fixRoundBytes) => {
      const { ms, poolBytes, out } = await warm(args);
      console.info(`scale, ${name}: ${Math.round(ms)} ms warm, pool statement ${poolBytes} bytes, ${out.result.cards.length} cards, ${out.result.outcome}`);
      expect(out.result.outcome).not.toBe('failure');
      expect(ms).toBeLessThan(FIND_TIMEOUT_MS);
      expect(poolBytes).toBeLessThanOrEqual(fixRoundBytes * POOL_ROOM);
    },
  );
});

