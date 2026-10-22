import { describe, it, expect } from 'vitest';
import { CollectionId, ConditionId, type ResolvedRequest } from '../../src/answer';
import { buildChannelQuery, buildContextQuery } from '../../src/catalog/category_context';
import { buildCardsQuery, buildPlanQuery, buildPoolQuery } from '../../src/catalog/find_products';
import {
  CATALOG_CONTRACT,
  CONTEXT_CONTRACT,
  FIND_CONTRACT,
  DETAIL_PRODUCT_COLUMNS,
  EVALUATION_COLUMNS,
  EVALUATION_FILTER_COLUMNS,
  PRODUCT_FILTER_COLUMNS,
  SEARCH_PRODUCT_COLUMNS,
  quoteColumn,
} from '../../src/catalog/contract';

// Column lists copied from RealDose api/src/tools/executors.ts:13-100 at 89e2ad46.
const REALDOSE_SEARCH_SELECT = [
  'id', 'product_name', 'brand_name', 'brand_slug', 'category_slug', 'price_inr', 'final_score',
  'rubric_version', 'tier', 'safety_status', 'stated_use', 'form', 'normalized_unit_price',
  'image_url', 'line_id', 'line_name', 'strength_per_serving', 'strength_unit',
  'score_provenance', 'buy_links',
];
const REALDOSE_DETAIL_SELECT = [
  'id', 'product_name', 'brand_name', 'brand_slug', 'category_slug', 'category_name', 'is_combo',
  'combo_display_name', 'form', 'price_inr', 'final_score', 'rubric_version', 'tier', 'stated_use',
  'safety_status', 'quality_verification_status', 'origin_country', 'has_safety_flags',
  'normalized_unit_price', 'price_unit', 'servings_per_pack', 'active_ingredients', 'badges',
  'certifications', 'image_url', 'pack_size', 'category_specs', 'tags', 'line_id', 'line_name',
  'variant_axes', 'strength_per_serving', 'strength_unit', 'score_provenance', 'median_unit_price',
  'p25_unit_price', 'p75_unit_price', 'buy_links',
];
const REALDOSE_EVALUATION_SELECT = [
  'product_id', 'evaluated_at', 'rubric_version', 'tier', 'overall_confidence', 'safety_status',
  'quality_verification_status', 'what_we_like', 'concerns', 'product_name', 'brand_name',
  'category_slug', 'is_combo_eval', 'parent_categories_at_eval', 'combo_context',
];

describe('catalog contract', () => {
  it('selects the same columns, in the same order, as the RealDose executors', () => {
    expect([...SEARCH_PRODUCT_COLUMNS]).toEqual(REALDOSE_SEARCH_SELECT);
    expect([...DETAIL_PRODUCT_COLUMNS]).toEqual(REALDOSE_DETAIL_SELECT);
    expect([...EVALUATION_COLUMNS]).toEqual(REALDOSE_EVALUATION_SELECT);
  });

  it('names the filter and sort columns of executors.ts:180-221', () => {
    expect([...PRODUCT_FILTER_COLUMNS].sort()).toEqual([
      'badges', 'category_slug', 'form', 'id', 'listing_score_fraction', 'normalized_unit_price',
      'origin_country', 'price_inr', 'stated_use', 'tags',
    ]);
    expect([...EVALUATION_FILTER_COLUMNS]).toEqual(['product_id']);
  });

  it('builds one deduplicated column list per view', () => {
    const products = new Set([...SEARCH_PRODUCT_COLUMNS, ...DETAIL_PRODUCT_COLUMNS, ...PRODUCT_FILTER_COLUMNS]);
    expect(new Set(CATALOG_CONTRACT.llm_products)).toEqual(products);
    expect(CATALOG_CONTRACT.llm_products).toHaveLength(products.size);
    expect(new Set(CATALOG_CONTRACT.llm_evaluations)).toEqual(new Set([...EVALUATION_COLUMNS, 'product_id']));
  });

  it('quotes contract columns and rejects any other name', () => {
    expect(quoteColumn('final_score')).toBe('"final_score"');
    expect(quoteColumn('product_id')).toBe('"product_id"');
    expect(() => quoteColumn('raw_eval')).toThrow(/not in the catalog contract/);
    expect(() => quoteColumn('id"; DROP TABLE x; --')).toThrow(/not in the catalog contract/);
  });
});

/** Each table that the SQL names as `public.<table> <alias>`, and each `alias.column` that it reads. */
function reads(sql: string): { relations: string[]; columns: { table: string; column: string }[] } {
  const aliases = new Map<string, string>();
  for (const [, table, alias] of sql.matchAll(/\bpublic\.([a-z_]+)\s+(?:AS\s+)?([a-z_]+)/g)) {
    if (table === undefined || alias === undefined) continue;
    const other = aliases.get(alias);
    if (other !== undefined && other !== table) throw new Error(`alias ${alias} names ${other} and ${table}`);
    aliases.set(alias, table);
  }
  const columns = [...sql.matchAll(/\b([a-z_]+)\.([a-z_]+)\b/g)].flatMap(([, alias, column]) => {
    const table = alias === undefined ? undefined : aliases.get(alias);
    return table === undefined || column === undefined ? [] : [{ table, column }];
  });
  return { relations: [...new Set(aliases.values())], columns };
}

const outside = (columns: { table: string; column: string }[]) =>
  columns.filter(({ table, column }) => !(CATALOG_CONTRACT[table as keyof typeof CATALOG_CONTRACT] ?? []).includes(column));

describe('get_category_context SQL', () => {
  const channelSql = buildChannelQuery(['whey'], ['whey']).text;
  const contextSql = buildContextQuery([{ id: 'type:whey-protein', kind: 'type' }], ['whey']).text;

  it.each([['channel', channelSql], ['context', contextSql]])('the %s statement reads only relations and columns that the contract names', (_name, sql) => {
    const { relations, columns } = reads(sql);
    expect(relations.length).toBeGreaterThan(0);
    for (const relation of relations) expect(Object.keys(CATALOG_CONTRACT)).toContain(relation);
    expect(outside(columns)).toEqual([]);
  });

  it('reads every relation and column that CONTEXT_CONTRACT names, so the contract holds no stale entry', () => {
    const read = [...reads(channelSql).columns, ...reads(contextSql).columns].map(({ table, column }) => `${table}.${column}`);
    const named = Object.entries(CONTEXT_CONTRACT).flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`));
    expect(named.filter((entry) => !read.includes(entry))).toEqual([]);
  });

  it('refuses a column that the contract does not name, and accepts one that it names', () => {
    expect(outside(reads('SELECT p.tags, p.price_inr, br.slug, br.logo_url FROM public.products p JOIN public.brands br ON true').columns)).toEqual([
      { table: 'products', column: 'price_inr' }, { table: 'brands', column: 'logo_url' },
    ]);
  });
});

describe('find_products SQL', () => {
  const request: ResolvedRequest = {
    collections: [{ id: CollectionId.parse('type:magnesium'), need: 'must' }], constraints: [],
    conditions: [
      { id: ConditionId.parse('no_soy'), text: 'No soy', need: 'must', search: ['soy'] },
      { id: ConditionId.parse('vegan'), text: 'Vegan', need: 'prefer', search: ['vegan'] },
    ],
    text: { query: 'glycinate', need: 'must' }, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [], populations: [],
  };
  const queries = new Map([[0, "'soy'"], [1, "'vegan'"]]);
  const planSql = buildPlanQuery(request).text;
  const contextSql = buildContextQuery([{ id: 'type:magnesium', kind: 'type' }], []).text;
  const poolSql = buildPoolQuery(request, queries).text;
  const cardsSql = buildCardsQuery([], queries).text;

  it.each([['plan', planSql], ['pool', poolSql], ['cards', cardsSql]])('the %s statement reads only relations and columns that the contract names', (_name, sql) => {
    const { relations, columns } = reads(sql);
    expect(relations.length).toBeGreaterThan(0);
    for (const relation of relations) expect(Object.keys(CATALOG_CONTRACT)).toContain(relation);
    expect(outside(columns)).toEqual([]);
  });

  it('reads every relation and column that FIND_CONTRACT names, so the contract holds no stale entry', () => {
    const read = [planSql, contextSql, poolSql, cardsSql].flatMap((sql) => reads(sql).columns).map(({ table, column }) => `${table}.${column}`);
    const named = Object.entries(FIND_CONTRACT).flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`));
    expect(named.filter((entry) => !read.includes(entry))).toEqual([]);
  });

  it('matches a must condition with the expression of the GIN index evidence_search and the query as a constant', () => {
    expect(poolSql).toContain("hit0 AS MATERIALIZED (SELECT DISTINCT e.eval_id FROM public.evidence e WHERE to_tsvector('english', e.body) @@ $8::tsquery)");
    // Only the must condition takes part in the rank, so the pool statement names no second query.
    expect(poolSql).not.toContain('$9');
    expect(buildPoolQuery(request, queries).values.slice(6)).toEqual([[0], "'soy'"]);
  });

  it('ranks the evidence rows of the shown products only, each row with one tsvector', () => {
    expect(cardsSql).toContain("FROM top t JOIN public.evidence e ON e.eval_id = t.eval_id CROSS JOIN LATERAL (SELECT to_tsvector('english', e.body) AS doc OFFSET 0) v");
    expect(cardsSql).toContain('ORDER BY ts_rank_cd(v.doc, cq.tq) DESC, e.pointer COLLATE "C"');
    expect(buildCardsQuery([], queries).values).toEqual([[], [0, 1], ["'soy'", "'vegan'"]]);
  });

  it('makes one condition query of all the search lines', () => {
    expect(planSql).toContain("string_agg(CASE WHEN numnode(l.tq) > 0 THEN '(' || l.tq::text || ')' END, ' | ' ORDER BY l.n) AS query");
    expect(planSql).toContain("phraseto_tsquery('english', u.line)");
  });
});
