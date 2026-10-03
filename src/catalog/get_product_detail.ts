// get_product_detail against llm_products + llm_evaluations. Port of RealDose
// api/src/tools/executors.ts:246-277 (89e2ad46).

import { DETAIL_PRODUCT_COLUMNS, EVALUATION_COLUMNS, quoteColumn, selectList } from './contract';
import { asLegacyEvaluation, shapeProductRow } from './shaping';
import type { CatalogToolDeps } from './tool_deps';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Product ids are uuid. A malformed id makes Postgres throw, which would turn a
// "not found" data answer into a tool error, so callers check first.
export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export async function getProductDetail(input: Record<string, unknown>, deps: CatalogToolDeps): Promise<object> {
  const productId = typeof input.product_id === 'string' ? input.product_id : '';
  if (productId === '') return { error: 'product_id required' };
  if (!isUuid(productId)) return { error: 'Product not found' };

  const [products, evaluations] = await Promise.all([
    deps.db.query({
      text: `SELECT ${selectList(DETAIL_PRODUCT_COLUMNS)} FROM public.llm_products WHERE ${quoteColumn('id')} = $1::uuid LIMIT 1`,
      values: [productId],
    }),
    deps.db.query({
      text: `SELECT ${selectList(EVALUATION_COLUMNS)} FROM public.llm_evaluations WHERE ${quoteColumn('product_id')} = $1::uuid LIMIT 1`,
      values: [productId],
    }),
  ]);

  const product = products[0];
  if (product === undefined) return { error: 'Product not found' };
  return {
    product: shapeProductRow(product, deps.shape),
    evaluation: asLegacyEvaluation(evaluations[0]),
  };
}
