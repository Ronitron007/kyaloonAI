import { describe, it, expect } from 'vitest';
import parity from './fixtures/realdose-parity.json';
import { fakeCatalogDb } from './fake_db';
import { DETAIL_PRODUCT_COLUMNS, EVALUATION_COLUMNS } from '../../src/catalog/contract';
import { CatalogQueryError } from '../../src/catalog/db';
import { getProductDetail, isUuid } from '../../src/catalog/get_product_detail';
import { compareProducts } from '../../src/catalog/compare_products';

const shape = { affiliateTag: parity.affiliate_tag, stripPrices: false };
const PRODUCT_SELECT = DETAIL_PRODUCT_COLUMNS.map((c) => `"${c}"`).join(', ');
const EVAL_SELECT = EVALUATION_COLUMNS.map((c) => `"${c}"`).join(', ');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('isUuid', () => {
  it('accepts a UUID in either case and rejects anything else', () => {
    expect(isUuid(A)).toBe(true);
    expect(isUuid(A.toUpperCase())).toBe(true);
    expect(isUuid('prod-123')).toBe(false);
    expect(isUuid(`${A} `)).toBe(false);
  });
});

describe('getProductDetail', () => {
  for (const c of parity.cases.filter((x) => x.tool === 'get_product_detail')) {
    it(`matches RealDose output: ${c.name}`, async () => {
      const { db } = fakeCatalogDb({
        products: c.products as Record<string, unknown>[],
        evaluations: c.evaluations as Record<string, unknown>[],
      });
      expect(await getProductDetail(c.input, { db, shape })).toEqual(c.output);
    });
  }

  it('reads one product and its evaluation by id', async () => {
    const { db, queries } = fakeCatalogDb({});
    await getProductDetail({ product_id: A }, { db, shape });
    expect(queries).toEqual([
      { text: `SELECT ${PRODUCT_SELECT} FROM public.llm_products WHERE "id" = $1::uuid LIMIT 1`, values: [A] },
      { text: `SELECT ${EVAL_SELECT} FROM public.llm_evaluations WHERE "product_id" = $1::uuid LIMIT 1`, values: [A] },
    ]);
  });

  it('answers product_id required for a missing id, with no query', async () => {
    const { db, queries } = fakeCatalogDb({});
    expect(await getProductDetail({}, { db, shape })).toEqual({ error: 'product_id required' });
    expect(await getProductDetail({ product_id: '' }, { db, shape })).toEqual({ error: 'product_id required' });
    expect(queries).toHaveLength(0);
  });

  it('answers Product not found for a non-UUID id, with no query (PostgREST did the same)', async () => {
    const { db, queries } = fakeCatalogDb({});
    expect(await getProductDetail({ product_id: 'prod-123' }, { db, shape })).toEqual({ error: 'Product not found' });
    expect(queries).toHaveLength(0);
  });

  it('lets a query error propagate', async () => {
    const { db } = fakeCatalogDb({ error: new CatalogQueryError('db_error', 'permission denied') });
    await expect(getProductDetail({ product_id: A }, { db, shape })).rejects.toBeInstanceOf(CatalogQueryError);
  });
});

describe('compareProducts', () => {
  for (const c of parity.cases.filter((x) => x.tool === 'compare_products')) {
    it(`matches RealDose output: ${c.name}`, async () => {
      const { db } = fakeCatalogDb({
        products: c.products as Record<string, unknown>[],
        evaluations: c.evaluations as Record<string, unknown>[],
      });
      expect(await compareProducts(c.input, { db, shape })).toEqual(c.output);
    });
  }

  it('reads all ids in one query per view', async () => {
    const { db, queries } = fakeCatalogDb({});
    await compareProducts({ product_ids: [A, B] }, { db, shape });
    expect(queries).toEqual([
      { text: `SELECT ${PRODUCT_SELECT} FROM public.llm_products WHERE "id" = ANY($1::uuid[])`, values: [[A, B]] },
      { text: `SELECT ${EVAL_SELECT} FROM public.llm_evaluations WHERE "product_id" = ANY($1::uuid[])`, values: [[A, B]] },
    ]);
  });

  it('keeps the order of the requested ids', async () => {
    const { db } = fakeCatalogDb({ products: [{ id: A, buy_links: [] }, { id: B, buy_links: [] }] });
    const out = await compareProducts({ product_ids: [B, A] }, { db, shape }) as { products: Array<{ product: { id: string } }> };
    expect(out.products.map((p) => p.product.id)).toEqual([B, A]);
  });

  it('keeps the requested order when the model sends an uppercase id', async () => {
    const D = 'abcdef00-1111-4111-8111-111111111111';
    const { db } = fakeCatalogDb({ products: [{ id: D, buy_links: [] }, { id: A, buy_links: [] }, { id: B, buy_links: [] }] });
    const out = await compareProducts({ product_ids: [A, D.toUpperCase(), B] }, { db, shape }) as { products: Array<{ product: { id: string } }> };
    expect(out.products.map((p) => p.product.id)).toEqual([A, D, B]);
  });

  it('asks for 2-5 ids', async () => {
    const { db, queries } = fakeCatalogDb({});
    const ids = [A, B, A, B, A, B];
    expect(await compareProducts({ product_ids: [A] }, { db, shape })).toEqual({ error: 'Provide 2-5 product_ids' });
    expect(await compareProducts({ product_ids: ids }, { db, shape })).toEqual({ error: 'Provide 2-5 product_ids' });
    expect(await compareProducts({}, { db, shape })).toEqual({ error: 'Provide 2-5 product_ids' });
    expect(queries).toHaveLength(0);
  });

  it('names a non-UUID id as not found, with no query', async () => {
    const { db, queries } = fakeCatalogDb({});
    expect(await compareProducts({ product_ids: [A, 'prod-123'] }, { db, shape })).toEqual({ error: 'Product not found: prod-123' });
    expect(queries).toHaveLength(0);
  });

  it('lets a query error propagate', async () => {
    const { db } = fakeCatalogDb({ error: new CatalogQueryError('timeout', 'slow') });
    await expect(compareProducts({ product_ids: [A, B] }, { db, shape })).rejects.toBeInstanceOf(CatalogQueryError);
  });
});
