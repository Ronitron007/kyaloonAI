// get_category_context on a throwaway PostgreSQL 18 cluster, as a login in chat_catalog_read. The
// database catalog is built from RealDose api/src/db/schema.sql at ef430b15 and loads
// fixtures/category_context.sql. Run scripts/catalog-test-db.sh with the locale c and with the
// locale icu, then set CATALOG_TEST_DATABASE_URL. Without the URL, the file skips.
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { CategoryContextResult } from '../../src/answer';
import { getCategoryContext, type CategoryContextInput } from '../../src/catalog/category_context';
import { createCatalogDb } from '../../src/catalog/db';

const raw: unknown = Reflect.get(env, 'CATALOG_TEST_DATABASE_URL');
const DATABASE_URL = typeof raw === 'string' && raw !== '' ? raw : '';

async function context(input: CategoryContextInput): Promise<CategoryContextResult> {
  const db = createCatalogDb(DATABASE_URL);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    return await getCategoryContext(db, input);
  } finally {
    log.mockRestore();
    await db.close();
  }
}

/** Each returned collection as [id, score, name match]. */
const ranked = (result: CategoryContextResult) => result.collections.map(({ collection, score, match }) => [collection.id, score, match.name]);

const WHEY_TYPE = {
  collection: { id: 'type:whey-protein', kind: 'type', name: 'Whey Protein', description: 'Protein powder made from milk whey.', parent: 'type:protein-supplements' },
  score: 1,
  match: { name: 'exact', name_score: 1, product_score: 1, matched_products: 20 },
  catalog: { products: 20, brands: 8, price_inr: { min: 1299, median: 2299, max: 3599 } },
  fields: [
    { code: 'price_per_pack', label: 'Price per pack', kind: 'amount', unit: 'paise', per: 'per_size', filterable: true, comparable: true },
    { code: 'protein_per_serving_g', label: 'Protein per serving', kind: 'amount', unit: 'g', per: 'per_serving', filterable: true, comparable: true },
    { code: 'whey_form', label: 'Whey form', kind: 'choice', values: ['concentrate', 'isolate', 'hydrolyzed'], filterable: true, comparable: false },
  ],
  criteria: [{ code: 'dosage', weight: 0.6 }, { code: 'form', weight: 0.4 }],
  related: [
    { id: 'type:protein-supplements', name: 'Protein Supplements', relation: 'parent' },
    { id: 'type:plant-protein', name: 'Plant Protein', relation: 'sibling' },
    { id: 'ingredient:whey-protein', name: 'Whey protein', relation: 'ingredient' },
    { id: 'ingredient:creatine', name: 'Creatine', relation: 'ingredient' },
  ],
  vocabulary: {
    tags: [{ tag: 'vegetarian', products: 20 }, { tag: 'third-party-tested', products: 9 }, { tag: 'sugar-free', products: 4 }],
    keywords: [
      { group: 'origin', values: [{ keyword: 'origin-country-india', products: 16 }, { keyword: 'origin-country-usa', products: 4 }] },
      { group: 'flavour', values: [
        { keyword: 'flavour-chocolate', products: 9 }, { keyword: 'flavour-unflavoured', products: 3 }, { keyword: 'flavour-vanilla', products: 3 },
        { keyword: 'Flavour-Kesar', products: 1 }, { keyword: 'flavour-coffee', products: 1 },
      ] },
      { group: 'sweetener', values: [{ keyword: 'sweetener-sucralose', products: 15 }, { keyword: 'sweetener-stevia', products: 3 }] },
    ],
    matched_keywords: [],
  },
};

describe.skipIf(DATABASE_URL === '')('get_category_context as chat_catalog_read', () => {
  it('returns the type Whey Protein and no brand for "whey protein"', async () => {
    const result = await context({ message: 'whey protein', rewrite_terms: ['whey protein'] });
    expect(result.outcome).toBe('matches');
    // Plant Protein shares the description word "protein" (0.2) and a trigram similarity of 0.615
    // (0.0375), so it stays under the floor. The parent passes on its products.
    expect(ranked(result)).toEqual([
      ['ingredient:whey-protein', 1, 'exact'],
      ['type:whey-protein', 1, 'exact'],
      ['type:protein-supplements', 0.944, 'word'],
    ]);
    expect(ranked(result).filter(([id]) => String(id).startsWith('brand:'))).toEqual([]);
    expect(result.collections.find(({ collection }) => collection.id === 'type:whey-protein')).toEqual(WHEY_TYPE);
    expect(result.near_misses).toEqual([]);
  });

  it('returns the brand and the type for "MuscleBlaze" with "whey protein"', async () => {
    const result = await context({ message: 'MuscleBlaze whey protein', rewrite_terms: ['MuscleBlaze', 'whey protein'] });
    expect(ranked(result)).toEqual([
      ['brand:muscleblaze', 1, 'exact'],
      ['ingredient:whey-protein', 1, 'exact'],
      ['type:whey-protein', 1, 'exact'],
      ['type:protein-supplements', 0.881, 'word'],
    ]);
    expect(result.collections[0]?.match).toEqual({ name: 'exact', name_score: 1, product_score: 0.452, matched_products: 7 });
    expect(result.collections[0]?.catalog).toEqual({ products: 7, brands: 1, price_inr: { min: 499, median: 899, max: 3499 } });
  });

  it('finds a family by a Devanagari product word that its aliases hold', async () => {
    const result = await context({ message: 'अश्वगंधा चाहिए', rewrite_terms: ['अश्वगंधा'] });
    expect(ranked(result)).toEqual([['ingredient:ashwagandha', 1, 'exact']]);
    expect(result.collections[0]?.catalog.products).toBe(3);
  });

  it('finds a family by a Hinglish product word that its aliases hold', async () => {
    const result = await context({ message: 'mujhe asgandh chahiye', rewrite_terms: ['asgandh'] });
    expect(ranked(result)).toEqual([['ingredient:ashwagandha', 1, 'exact']]);
  });

  it('says no_match with no near miss for a garbage query', async () => {
    expect(await context({ message: 'qwzx vblorp', rewrite_terms: [] })).toEqual({ outcome: 'no_match', collections: [], near_misses: [] });
  });

  it('never returns a draft family or a retired node', async () => {
    expect(await context({ message: 'शिलाजीत', rewrite_terms: ['शिलाजीत'] })).toEqual({ outcome: 'no_match', collections: [], near_misses: [] });
    const casein = await context({ message: 'casein protein', rewrite_terms: ['casein protein'] });
    expect(ranked(casein).map(([id]) => id)).not.toContain('type:casein-protein');
  });

  it('lists the near misses of a product word that no collection holds well', async () => {
    expect(await context({ message: 'vanilla', rewrite_terms: ['vanilla'] })).toEqual({
      outcome: 'no_match',
      collections: [],
      near_misses: [
        { id: 'brand:cobalt', kind: 'brand', name: 'Cobalt Labs', score: 0.333 },
        { id: 'brand:acme', kind: 'brand', name: 'Acme', score: 0.286 },
        { id: 'ingredient:whey-protein', kind: 'ingredient', name: 'Whey protein', score: 0.261 },
      ],
    });
  });

  // The Zeta product is not in llm_products, so no member has a price that chat can read.
  it('counts a brand product that has no legacy score, through products.brand_id, with a null price', async () => {
    const result = await context({ message: 'zeta', rewrite_terms: ['Zeta'] });
    expect(ranked(result)).toEqual([['brand:zeta', 1, 'exact']]);
    expect(result.collections[0]?.catalog).toEqual({ products: 1, brands: 1, price_inr: null });
  });

  // The review of #53 probe: one whey product holds a NULL and an empty tag and keyword.
  it('keeps the context of a collection whose products hold a NULL or empty tag or keyword', async () => {
    const result = await context({ message: 'whey protein', rewrite_terms: ['whey protein'] });
    const whey = result.collections.find(({ collection }) => collection.id === 'type:whey-protein');
    expect(whey?.catalog).toEqual({ products: 20, brands: 8, price_inr: { min: 1299, median: 2299, max: 3599 } });
    expect(whey?.vocabulary.tags.map(({ tag }) => tag)).toEqual(['vegetarian', 'third-party-tested', 'sugar-free']);
  });

  it('puts a matching tag first, and lists a matching rare keyword in matched_keywords', async () => {
    const result = await context({ message: 'sugar free mango whey protein', rewrite_terms: ['whey protein'] });
    const whey = result.collections.find(({ collection }) => collection.id === 'type:whey-protein');
    expect(whey?.vocabulary.tags[0]).toEqual({ tag: 'sugar-free', products: 4 });
    expect(whey?.vocabulary.keywords.map(({ group }) => group)).toEqual(['origin', 'flavour', 'sweetener']);
    expect(whey?.vocabulary.matched_keywords).toEqual([{ keyword: 'flavour-mango', products: 1 }]);
  });

  it('matches a keyword by the last word of its slug', async () => {
    const result = await context({ message: 'magnesium for sleep', rewrite_terms: ['magnesium'] });
    const magnesium = result.collections.find(({ collection }) => collection.id === 'type:magnesium');
    expect(magnesium?.vocabulary).toEqual({
      tags: [{ tag: 'vegan', products: 2 }],
      keywords: [
        { group: 'form', values: [{ keyword: 'form-tablet', products: 2 }] },
        { group: 'use', values: [{ keyword: 'use-case-stated-sleep', products: 2 }] },
      ],
      matched_keywords: [{ keyword: 'use-case-stated-sleep', products: 2 }],
    });
  });

  // The fuzzy match reads letters by the database ctype: a C database finds no trigram in
  // Devanagari, an ICU database does. The text rule and the exact match do not depend on it.
  it('finds a Devanagari typo of an alias as a near miss on ICU only', async () => {
    const db = createCatalogDb(DATABASE_URL);
    const [locale] = await db.query<{ provider: string }>({ text: 'SELECT datlocprovider AS provider FROM pg_database WHERE datname = current_database()', values: [] })
      .finally(() => db.close());
    const result = await context({ message: 'अश्वगन्धा चाहिए', rewrite_terms: ['अश्वगन्धा'] });
    expect(result).toEqual(locale?.provider === 'i'
      ? { outcome: 'no_match', collections: [], near_misses: [{ id: 'ingredient:ashwagandha', kind: 'ingredient', name: 'Ashwagandha', score: 0.25 }] }
      : { outcome: 'no_match', collections: [], near_misses: [] });
  });

  it('matches a name with punctuation as whole words', async () => {
    const result = await context({ message: 'Whey+Creatine stack?', rewrite_terms: [] });
    expect(result.collections.find(({ collection }) => collection.id === 'combo:creatine+whey-protein')?.match.name).toBe('exact');
  });
});
