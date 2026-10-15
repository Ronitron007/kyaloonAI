import { describe, it, expect } from 'vitest';
import { AttributeCode, CollectionId, CriterionCode, Population, ProductId, UnitCode, type ResolvedRequest } from '../../src/answer';
import { buildCategoryContextQuery } from '../../src/catalog/category_context';
import { buildDetailQuery, buildFindQuery, buildLeafProbe, buildVocabularyQuery, parseVocabulary } from '../../src/catalog/find_products';
import {
  CATALOG_CONTRACT,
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
    const products = new Set([...SEARCH_PRODUCT_COLUMNS, ...DETAIL_PRODUCT_COLUMNS, ...PRODUCT_FILTER_COLUMNS, 'price_status']);
    expect(new Set(CATALOG_CONTRACT.llm_products)).toEqual(products);
    expect(CATALOG_CONTRACT.llm_products).toHaveLength(products.size);
    expect(new Set(CATALOG_CONTRACT.llm_evaluations)).toEqual(new Set([...EVALUATION_COLUMNS, 'product_id']));
  });

  it('quotes contract columns and rejects any other name', () => {
    expect(quoteColumn('final_score')).toBe('"final_score"');
    expect(quoteColumn('product_id')).toBe('"product_id"');
    expect(quoteColumn('home_node_id')).toBe('"home_node_id"');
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

describe('answer-engine SQL', () => {
  const vocabulary = parseVocabulary({
    attributes: [
      ['a0000000-0000-4000-8000-000000000001', 'price_per_pack', 'amount', 'paise', 'offer'],
      ['a0000000-0000-4000-8000-000000000003', 'protein_per_serving_g', 'amount', 'g', 'fact'],
      ['a0000000-0000-4000-8000-000000000004', 'protein_share_of_powder', 'ratio', '%', 'fact'],
      ['a0000000-0000-4000-8000-000000000005', 'whey_form', 'choice', null, 'fact'],
      ['a0000000-0000-4000-8000-000000000007', 'diet_vegetarian', 'flag', null, 'fact'],
      ['a0000000-0000-4000-8000-000000000008', 'diet_vegan', 'flag', null, 'fact'],
      ['a0000000-0000-4000-8000-000000000011', 'evidence_grade', 'step', null, 'fact'],
    ].map(([id, key, shape, unit, source]) => ({ id, key, label: key, shape, unit, many: false, source })),
    implies: [{ diet: 'vegan', implies: 'vegetarian' }],
  });
  const request: ResolvedRequest = {
    collections: ['type:whey-protein', 'ingredient:whey-protein', 'combo:creatine+whey-protein', 'brand:acme']
      .map((id, i) => ({ id: CollectionId.parse(id), need: i === 0 ? 'must' : 'prefer' })),
    constraints: [
      { attribute: AttributeCode.parse('price_per_pack'), op: 'lte', value: { shape: 'amount', num: 200000, unit: UnitCode.parse('paise') }, need: 'must' },
      { attribute: AttributeCode.parse('protein_share_of_powder'), op: 'between', value: { shape: 'range', low: 70, unit: UnitCode.parse('%') }, need: 'must' },
      { attribute: AttributeCode.parse('whey_form'), op: 'in', value: { shape: 'choice', codes: ['isolate'] }, need: 'prefer' },
      { attribute: AttributeCode.parse('diet_vegetarian'), op: 'eq', value: { shape: 'flag', on: true }, need: 'must' },
      { attribute: AttributeCode.parse('evidence_grade'), op: 'eq', value: { shape: 'step', step: 'a' }, need: 'prefer' },
    ],
    text: { query: 'chocolate', need: 'prefer' },
    objective: { kind: 'highest', attribute: AttributeCode.parse('protein_per_serving_g') },
    tilts: [{ criterion: CriterionCode.parse('dosage'), delta: 0.1, reason: 'request' }],
    mentions: [ProductId.parse('1a000000-0000-4000-8000-000000000001')],
    unresolved: [],
    populations: [Population.parse('kidney_disease')],
  };
  const statements = {
    category_context: buildCategoryContextQuery(['whey']).text,
    vocabulary: buildVocabularyQuery([]).text,
    find: buildFindQuery(request, vocabulary).text,
    detail: buildDetailQuery([], []).text,
    probe: buildLeafProbe([], request, vocabulary).text,
  };

  it.each(Object.entries(statements))('%s reads only relations and columns that the contract names', (_name, sql) => {
    const { relations, columns } = reads(sql);
    expect(relations.length).toBeGreaterThan(0);
    for (const relation of relations) expect(Object.keys(CATALOG_CONTRACT)).toContain(relation);
    const outside = columns.filter(({ table, column }) => !(CATALOG_CONTRACT[table as keyof typeof CATALOG_CONTRACT] as readonly string[]).includes(column));
    expect(outside).toEqual([]);
  });

  it('refuses a column that the contract does not name', () => {
    const { columns } = reads('SELECT f.raw_value FROM public.facts f');
    expect(columns.filter(({ table, column }) => !(CATALOG_CONTRACT[table as keyof typeof CATALOG_CONTRACT] as readonly string[]).includes(column)))
      .toEqual([{ table: 'facts', column: 'raw_value' }]);
  });
});
