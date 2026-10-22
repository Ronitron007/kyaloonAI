// Every column the Worker selects, filters, or sorts on in the two catalog
// views. The consumer owns this contract (spec 2026-10-03 §7): a RealDose
// migration that drops, renames, or retypes one of these columns, or
// re-creates either view, must read this file first. The SQL builders take
// their column names from here only, so a query cannot use a column that the
// contract does not name. scripts/check-catalog-contract.ts checks it live.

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

function unique(columns: readonly string[]): readonly string[] {
  return [...new Set(columns)];
}

// The reads of get_category_context (RealDose design 2026-10-19-category-context) on the tables of
// RealDose migrations 20261015120000, 20261015130000 and 20261016120000. chat_catalog_read reads
// products, active_families, active_sets and brands through column grants only. From
// llm_products the context reads id and price_inr, which the lists above already name.
export const CONTEXT_CONTRACT = {
  products: ['id', 'brand_id', 'home_node_id', 'current_eval_id', 'search_vector', 'tags', 'keywords'],
  brands: ['id', 'slug', 'name', 'status'],
  category_nodes: ['id', 'parent_id', 'slug', 'path', 'name', 'description', 'status'],
  active_families: ['slug', 'display_name', 'aliases', 'status'],
  active_sets: ['key', 'name', 'status'],
  criterion_scores: ['eval_id', 'set_key', 'criterion_id', 'pack_weight'],
  node_attributes: ['node_id', 'attribute_id', 'filterable', 'comparable', 'status'],
  attributes: ['id', 'key', 'label', 'shape', 'canonical_unit', 'denominator', 'enum_values', 'status'],
} as const satisfies Record<string, readonly string[]>;

// The reads that find_products adds (RealDose design 2026-10-21-find-products-mvp, `mvp.find_products`
// and `mvp.price`) on the table evidence of RealDose migration 20261021120000, which also grants
// chat_catalog_read these columns. find_products also reads the context tables above.
export const FIND_CONTRACT = {
  products: ['product_name'],
  criterion_scores: ['effective_level'],
  node_attributes: ['displayed'],
  attributes: ['source'],
  product_evals: ['id', 'final_score'],
  current_prices: ['product_id', 'retailer_key', 'is_primary', 'price_inr', 'status', 'observed_at', 'is_stale'],
  buy_links: ['product_id', 'retailer_key', 'pack_id'],
  packs: ['id', 'product_id', 'pack_quantity', 'pack_unit'],
  evidence: ['eval_id', 'pointer', 'criterion', 'body', 'key', 'num', 'unit', 'status'],
} as const satisfies Record<string, readonly string[]>;

type CatalogRelation = 'llm_products' | 'llm_evaluations' | keyof typeof CONTEXT_CONTRACT | keyof typeof FIND_CONTRACT;

export const CATALOG_CONTRACT: Record<CatalogRelation, readonly string[]> = {
  llm_products: unique([...SEARCH_PRODUCT_COLUMNS, ...DETAIL_PRODUCT_COLUMNS, ...PRODUCT_FILTER_COLUMNS]),
  llm_evaluations: unique([...EVALUATION_COLUMNS, ...EVALUATION_FILTER_COLUMNS]),
  products: unique([...CONTEXT_CONTRACT.products, ...FIND_CONTRACT.products]),
  brands: CONTEXT_CONTRACT.brands,
  category_nodes: CONTEXT_CONTRACT.category_nodes,
  active_families: CONTEXT_CONTRACT.active_families,
  active_sets: CONTEXT_CONTRACT.active_sets,
  criterion_scores: unique([...CONTEXT_CONTRACT.criterion_scores, ...FIND_CONTRACT.criterion_scores]),
  node_attributes: unique([...CONTEXT_CONTRACT.node_attributes, ...FIND_CONTRACT.node_attributes]),
  attributes: unique([...CONTEXT_CONTRACT.attributes, ...FIND_CONTRACT.attributes]),
  product_evals: FIND_CONTRACT.product_evals,
  current_prices: FIND_CONTRACT.current_prices,
  buy_links: FIND_CONTRACT.buy_links,
  packs: FIND_CONTRACT.packs,
  evidence: FIND_CONTRACT.evidence,
};

const CONTRACT_COLUMNS: ReadonlySet<string> = new Set(Object.values(CATALOG_CONTRACT).flat());

// The only way a column name reaches SQL text.
export function quoteColumn(column: string): string {
  if (!CONTRACT_COLUMNS.has(column)) {
    throw new Error(`column ${JSON.stringify(column)} is not in the catalog contract`);
  }
  return `"${column}"`;
}

export function selectList(columns: readonly string[]): string {
  return columns.map(quoteColumn).join(', ');
}
