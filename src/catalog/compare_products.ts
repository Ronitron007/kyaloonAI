// compare_products against llm_products + llm_evaluations. Port of RealDose
// api/src/tools/executors.ts:281-313 (89e2ad46). Rows come back in the order
// of the requested ids (RealDose returned database order).

import { DETAIL_PRODUCT_COLUMNS, EVALUATION_COLUMNS, quoteColumn, selectList } from './contract';
import { isUuid } from './get_product_detail';
import { asLegacyEvaluation, shapeProductRow } from './shaping';
import type { CatalogToolDeps } from './tool_deps';

export async function compareProducts(input: Record<string, unknown>, deps: CatalogToolDeps): Promise<object> {
  const ids = Array.isArray(input.product_ids)
    ? input.product_ids.filter((id): id is string => typeof id === 'string')
    : [];
  if (ids.length < 2 || ids.length > 5) return { error: 'Provide 2-5 product_ids' };
  const malformed = ids.find((id) => !isUuid(id));
  if (malformed !== undefined) return { error: `Product not found: ${malformed}` };

  const [products, evaluations] = await Promise.all([
    deps.db.query({
      text: `SELECT ${selectList(DETAIL_PRODUCT_COLUMNS)} FROM public.llm_products WHERE ${quoteColumn('id')} = ANY($1::uuid[])`,
      values: [ids],
    }),
    deps.db.query({
      text: `SELECT ${selectList(EVALUATION_COLUMNS)} FROM public.llm_evaluations WHERE ${quoteColumn('product_id')} = ANY($1::uuid[])`,
      values: [ids],
    }),
  ]);

  const evaluationById = new Map(evaluations.map((row) => [String(row.product_id), row]));
  // Postgres returns lowercase uuids. The model may send uppercase.
  const requested = ids.map((id) => id.toLowerCase());
  const position = (row: Record<string, unknown>): number => requested.indexOf(String(row.id).toLowerCase());
  const ordered = [...products].sort((a, b) => position(a) - position(b));

  return {
    products: ordered.map((row) => ({
      product: shapeProductRow(row, deps.shape),
      evaluation: asLegacyEvaluation(evaluationById.get(String(row.id))),
    })),
  };
}
