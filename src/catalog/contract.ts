// Every column the Worker selects, filters, or sorts on in the catalog. The
// consumer owns this contract (spec 2026-10-03 §7): a RealDose migration that
// drops, renames, or retypes one of these columns, or re-creates a view, must
// read this file first. A query cannot use a column that the contract does
// not name: the view builders quote each column through quoteColumn, and a
// test reads each alias.column of the answer-engine SQL.
// scripts/check-catalog-contract.ts checks the contract live.

// = RealDose api/src/tools/executors.ts SEARCH_PRODUCTS_SELECT (89e2ad46).
export const SEARCH_PRODUCT_COLUMNS = [
  'id',
  'product_name',
  'brand_name',
  'brand_slug',
  'category_slug',
  'price_inr',
  'final_score',
  'rubric_version',
  'tier',
  'safety_status',
  'stated_use',
  'form',
  'normalized_unit_price',
  'image_url',
  // Variant identity: lets chat group line siblings and flag derived scores.
  'line_id',
  'line_name',
  'strength_per_serving',
  'strength_unit',
  'score_provenance',
  'buy_links',
] as const;

// = RealDose DETAIL_PRODUCT_SELECT. Used by get_product_detail and compare_products.
export const DETAIL_PRODUCT_COLUMNS = [
  'id',
  'product_name',
  'brand_name',
  'brand_slug',
  'category_slug',
  'category_name',
  'is_combo',
  'combo_display_name',
  'form',
  'price_inr',
  'final_score',
  'rubric_version',
  'tier',
  'stated_use',
  'safety_status',
  'quality_verification_status',
  'origin_country',
  'has_safety_flags',
  'normalized_unit_price',
  'price_unit',
  'servings_per_pack',
  'active_ingredients',
  'badges',
  'certifications',
  'image_url',
  'pack_size',
  'category_specs',
  'tags',
  'line_id',
  'line_name',
  'variant_axes',
  'strength_per_serving',
  'strength_unit',
  'score_provenance',
  'median_unit_price',
  'p25_unit_price',
  'p75_unit_price',
  'buy_links',
] as const;

// = RealDose EVALUATION_SELECT. No final_score: on llm_evaluations that column
// is the listing total, while rubric_version beside it is the legacy
// evaluation's version. The product total comes from llm_products.
export const EVALUATION_COLUMNS = [
  'product_id',
  'evaluated_at',
  'rubric_version',
  'tier',
  'overall_confidence',
  'safety_status',
  'quality_verification_status',
  'what_we_like',
  'concerns',
  'product_name',
  'brand_name',
  'category_slug',
  'is_combo_eval',
  'parent_categories_at_eval',
  'combo_context',
] as const;

// Filter and sort columns of llm_products (executors.ts:180-221, plus the id lookups).
export const PRODUCT_FILTER_COLUMNS = [
  'id',
  'category_slug',
  'stated_use',
  'price_inr',
  'listing_score_fraction',
  'badges',
  'origin_country',
  'form',
  'tags',
  'normalized_unit_price',
] as const;

export const EVALUATION_FILTER_COLUMNS = ['product_id'] as const;

// The stored price and the brand of an answer-engine card (retrieval.rulings, prices).
export const ANSWER_PRODUCT_COLUMNS = ['id', 'brand_name', 'brand_slug', 'price_inr', 'price_status', 'variant_axes'] as const;

// The answer-engine reads of get_category_context and find_products, on the tables of RealDose
// migrations 20261015120000 (vocabulary) and 20261015130000 (facts). chat_catalog_read reads
// products through column grants only.
export const ANSWER_CONTRACT = {
  products: ['id', 'product_name', 'home_node_id', 'current_eval_id', 'brand_id', 'search_vector'],
  category_nodes: ['id', 'parent_id', 'slug', 'path', 'name', 'description', 'status'],
  collections: ['id', 'kind', 'name', 'description'],
  search_aliases: ['normalized', 'node_slug', 'family_slug', 'set_key', 'brand_slug', 'source', 'reviewed', 'status'],
  attributes: ['id', 'key', 'label', 'shape', 'canonical_unit', 'denominator', 'enum_values', 'many', 'source', 'status'],
  node_attributes: ['node_id', 'attribute_id', 'filterable', 'comparable', 'displayed', 'status'],
  diet_implies: ['diet', 'implies', 'status'],
  facts: [
    'product_id', 'attribute_id', 'state', 'comparator', 'num', 'num_upper', 'bool', 'enum_value', 'set_value',
    'absent_reason', 'claims', 'updated_at',
  ],
  criterion_scores: ['eval_id', 'product_id', 'set_key', 'criterion_id', 'effective_level', 'pack_weight'],
  population_rules: ['population_key', 'node_id', 'active_slug', 'rule', 'threshold', 'reviewed', 'status'],
} as const satisfies Record<string, readonly string[]>;

function unique(columns: readonly string[]): readonly string[] {
  return [...new Set(columns)];
}

export const CATALOG_CONTRACT = {
  llm_products: unique([...SEARCH_PRODUCT_COLUMNS, ...DETAIL_PRODUCT_COLUMNS, ...PRODUCT_FILTER_COLUMNS, ...ANSWER_PRODUCT_COLUMNS]),
  llm_evaluations: unique([...EVALUATION_COLUMNS, ...EVALUATION_FILTER_COLUMNS]),
  ...ANSWER_CONTRACT,
} satisfies Record<string, readonly string[]>;

export type CatalogRelation = keyof typeof CATALOG_CONTRACT;

const CONTRACT_COLUMNS: ReadonlySet<string> = new Set(Object.values(CATALOG_CONTRACT).flat());

// The only way a column name reaches the SQL text of the view builders.
export function quoteColumn(column: string): string {
  if (!CONTRACT_COLUMNS.has(column)) {
    throw new Error(`column ${JSON.stringify(column)} is not in the catalog contract`);
  }
  return `"${column}"`;
}

export function selectList(columns: readonly string[]): string {
  return columns.map(quoteColumn).join(', ');
}
