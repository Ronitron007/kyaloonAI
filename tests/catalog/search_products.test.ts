import { describe, it, expect } from 'vitest';
import parity from './fixtures/realdose-parity.json';
import { fakeCatalogDb } from './fake_db';
import { CATALOG_CONTRACT, SEARCH_PRODUCT_COLUMNS } from '../../src/catalog/contract';
import { CatalogQueryError } from '../../src/catalog/db';
import { buildSearchQuery, parseSearchInput, searchProducts } from '../../src/catalog/search_products';

const SELECT = SEARCH_PRODUCT_COLUMNS.map((c) => `"${c}"`).join(', ');
const FROM = `SELECT ${SELECT} FROM public.llm_products`;
const BY_SCORE = '"listing_score_fraction" DESC NULLS LAST';
const shape = { affiliateTag: parity.affiliate_tag, stripPrices: false };

function build(input: Record<string, unknown>) {
  return buildSearchQuery(parseSearchInput(input));
}

describe('buildSearchQuery (T-K1)', () => {
  it('orders by score with no filter, limit 5 by default', () => {
    const { query, scoreFloor } = build({});
    expect(query.text).toBe(`${FROM} ORDER BY ${BY_SCORE} LIMIT $1`);
    expect(query.values).toEqual([5]);
    expect(scoreFloor).toBeNull();
  });

  it('maps every filter to the PostgREST operator it replaces, in order', () => {
    const { query } = build({
      category: 'Creatine', stated_use: 'sleep', max_price: 1500, min_price: 200, min_score: 4,
      third_party_tested: true, origin_country: 'India', form: 'powder', tags: ['vegan', 7, 'keto'],
    });
    expect(query.text).toBe(
      `${FROM} WHERE "category_slug" = $1 AND "stated_use" ILIKE $2 AND "price_inr" <= $3`
      + ` AND "price_inr" >= $4 AND "listing_score_fraction" >= $5`
      + ` AND ("badges" -> 'third_party_tested') IS NOT NULL AND "origin_country" ILIKE $6`
      + ` AND "form" ILIKE $7 AND "tags" && $8::text[] ORDER BY ${BY_SCORE} LIMIT $9`,
    );
    expect(query.values).toEqual(['creatine', '%sleep%', 1500, 200, 0.8, '%India%', '%powder%', ['vegan', 'keto'], 5]);
  });

  it('skips third_party_tested when it is false', () => {
    expect(build({ third_party_tested: false }).query.text).not.toContain('badges');
  });

  it('applies the 0.6 floor to price_asc without min_score, with the score tiebreak', () => {
    const { query, scoreFloor } = build({ sort: 'price_asc', max_price: 1500 });
    expect(query.text).toBe(
      `${FROM} WHERE "price_inr" <= $1 AND "listing_score_fraction" >= $2`
      + ` ORDER BY "price_inr" ASC NULLS LAST, ${BY_SCORE} LIMIT $3`,
    );
    expect(query.values).toEqual([1500, 0.6, 5]);
    expect(scoreFloor).toBe(0.6);
  });

  it('applies the floor to value, ordered by unit price', () => {
    const { query, scoreFloor } = build({ sort: 'value' });
    expect(query.text).toBe(
      `${FROM} WHERE "listing_score_fraction" >= $1`
      + ` ORDER BY "normalized_unit_price" ASC NULLS LAST, ${BY_SCORE} LIMIT $2`,
    );
    expect(scoreFloor).toBe(0.6);
  });

  it('lets an explicit min_score replace the floor', () => {
    const { query, scoreFloor } = build({ sort: 'price_asc', min_score: 2 });
    expect(query.values).toEqual([0.4, 5]);
    expect(scoreFloor).toBeNull();
  });

  it('sorts price_desc with no floor and the score tiebreak', () => {
    const { query, scoreFloor } = build({ sort: 'price_desc' });
    expect(query.text).toBe(`${FROM} ORDER BY "price_inr" DESC NULLS LAST, ${BY_SCORE} LIMIT $1`);
    expect(scoreFloor).toBeNull();
  });

  it('falls back to score for an unknown sort, and clamps the limit to 1-20', () => {
    expect(build({ sort: 'random' }).query.text).toContain(`ORDER BY ${BY_SCORE} LIMIT`);
    expect(build({ limit: 0 }).query.values).toEqual([1]);
    expect(build({ limit: 99 }).query.values).toEqual([20]);
    expect(build({ limit: 3.6 }).query.values).toEqual([4]);
    expect(build({ limit: '7' }).query.values).toEqual([5]);
  });

  it('names only contract columns (T-K2)', () => {
    const { query } = build({
      category: 'c', stated_use: 's', max_price: 1, min_price: 1, min_score: 1, third_party_tested: true,
      origin_country: 'o', form: 'f', tags: ['t'], sort: 'value',
    });
    const quoted = [...query.text.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
    for (const column of quoted) expect(CATALOG_CONTRACT.llm_products).toContain(column);
  });
});

describe('searchProducts', () => {
  for (const c of parity.cases.filter((x) => x.tool === 'search_products')) {
    it(`matches RealDose output: ${c.name}`, async () => {
      const { db } = fakeCatalogDb({ products: c.products as Record<string, unknown>[] });
      expect(await searchProducts(c.input, { db, shape })).toEqual(c.output);
    });
  }

  it('lets a query error propagate for the dispatcher to map', async () => {
    const { db } = fakeCatalogDb({ error: new CatalogQueryError('timeout', 'Query read timeout') });
    await expect(searchProducts({}, { db, shape })).rejects.toBeInstanceOf(CatalogQueryError);
  });
});
