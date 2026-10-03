// search_products against llm_products. Port of RealDose
// api/src/tools/executors.ts:120-242 (89e2ad46): each PostgREST filter and
// sort maps to the same SQL, with parameters for every value.

import { quoteColumn, selectList, SEARCH_PRODUCT_COLUMNS } from './contract';
import type { SqlQuery } from './db';
import { shapeProductRow } from './shaping';
import type { CatalogToolDeps } from './tool_deps';

export const SORT_OPTIONS = ['score', 'value', 'price_asc', 'price_desc'] as const;
type SortOption = (typeof SORT_OPTIONS)[number];

export interface SearchInput {
  category: string | undefined;
  stated_use: string | undefined;
  max_price: number | undefined;
  min_price: number | undefined;
  min_score: number | undefined;
  third_party_tested: boolean | undefined;
  origin_country: string | undefined;
  form: string | undefined;
  tags: string[] | undefined;
  sort: SortOption;
  limit: number;
}

function isSortOption(value: unknown): value is SortOption {
  return typeof value === 'string' && (SORT_OPTIONS as readonly string[]).includes(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function parseSearchInput(input: Record<string, unknown>): SearchInput {
  const rawLimit = finiteNumber(input.limit) ?? 5;
  return {
    category: nonEmptyString(input.category)?.toLowerCase(),
    stated_use: nonEmptyString(input.stated_use),
    max_price: finiteNumber(input.max_price),
    min_price: finiteNumber(input.min_price),
    min_score: finiteNumber(input.min_score),
    third_party_tested: typeof input.third_party_tested === 'boolean' ? input.third_party_tested : undefined,
    origin_country: nonEmptyString(input.origin_country),
    form: nonEmptyString(input.form),
    tags: Array.isArray(input.tags) ? input.tags.filter((tag): tag is string => typeof tag === 'string') : undefined,
    sort: isSortOption(input.sort) ? input.sort : 'score',
    limit: Math.min(Math.max(Math.round(rawLimit), 1), 20),
  };
}

// Price sorts are recommendation queries in disguise ("cheapest shilajit").
// Without a floor they put the worst product of the pool first. The floor is a
// default: an explicit min_score wins, and the payload reports score_floor.
const DEFAULT_SCORE_FLOOR = 0.6;

export function buildSearchQuery(params: SearchInput): { query: SqlQuery; scoreFloor: number | null } {
  const where: string[] = [];
  const values: unknown[] = [];
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const col = quoteColumn;

  if (params.category !== undefined) where.push(`${col('category_slug')} = ${param(params.category)}`);
  if (params.stated_use !== undefined) where.push(`${col('stated_use')} ILIKE ${param(`%${params.stated_use}%`)}`);
  if (params.max_price !== undefined) where.push(`${col('price_inr')} <= ${param(params.max_price)}`);
  if (params.min_price !== undefined) where.push(`${col('price_inr')} >= ${param(params.min_price)}`);
  if (params.min_score !== undefined) {
    where.push(`${col('listing_score_fraction')} >= ${param(params.min_score / 5)}`);
  }
  if (params.third_party_tested === true) where.push(`(${col('badges')} -> 'third_party_tested') IS NOT NULL`);
  if (params.origin_country !== undefined) {
    where.push(`${col('origin_country')} ILIKE ${param(`%${params.origin_country}%`)}`);
  }
  if (params.form !== undefined) where.push(`${col('form')} ILIKE ${param(`%${params.form}%`)}`);
  // OR semantics: a product matches when ANY requested tag is in its tags.
  if (params.tags !== undefined && params.tags.length > 0) where.push(`${col('tags')} && ${param(params.tags)}::text[]`);

  const priceSort = params.sort === 'price_asc' || params.sort === 'value';
  const scoreFloor = priceSort && params.min_score === undefined ? DEFAULT_SCORE_FLOOR : null;
  if (scoreFloor !== null) where.push(`${col('listing_score_fraction')} >= ${param(scoreFloor)}`);

  const byScore = `${col('listing_score_fraction')} DESC NULLS LAST`;
  const order: string[] = [];
  switch (params.sort) {
    case 'value':
      order.push(`${col('normalized_unit_price')} ASC NULLS LAST`);
      break;
    case 'price_asc':
      order.push(`${col('price_inr')} ASC NULLS LAST`);
      break;
    case 'price_desc':
      order.push(`${col('price_inr')} DESC NULLS LAST`);
      break;
    case 'score':
      break;
  }
  // Ties on a price key resolve by quality, never by arbitrary row order.
  order.push(byScore);

  const text = [
    `SELECT ${selectList(SEARCH_PRODUCT_COLUMNS)} FROM public.llm_products`,
    ...(where.length > 0 ? [`WHERE ${where.join(' AND ')}`] : []),
    `ORDER BY ${order.join(', ')}`,
    `LIMIT ${param(params.limit)}`,
  ].join(' ');

  return { query: { text, values }, scoreFloor };
}

export async function searchProducts(input: Record<string, unknown>, deps: CatalogToolDeps): Promise<object> {
  const { query, scoreFloor } = buildSearchQuery(parseSearchInput(input));
  const rows = await deps.db.query(query);
  const products = rows.map((row) => shapeProductRow(row, deps.shape));
  return {
    products,
    total: products.length,
    // Present only when the default floor narrowed a price-sorted query, so
    // the answer can say "showing well-rated options".
    ...(scoreFloor !== null ? { score_floor: scoreFloor } : {}),
  };
}
