import { describe, it, expect } from 'vitest';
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
