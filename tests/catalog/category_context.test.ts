import { describe, it, expect, vi } from 'vitest';
import { buildCategoryContextQuery, getCategoryContext, lookupTexts, searchWords } from '../../src/catalog/category_context';
import { CatalogQueryError } from '../../src/catalog/db';
import { wheyContext } from '../answer/fixtures';
import { fakeCatalogDb } from './fake_db';

describe('lookupTexts', () => {
  it('lowercases each text, turns each run of spaces, punctuation and symbols into one space, and keeps each text once', () => {
    expect(lookupTexts({ message: 'Wehy,  under ₹2,000!', rewrite_terms: ['Whey Protein', 'whey protein', '  ', 'B-12'] }))
      .toEqual(['wehy under 2 000', 'whey protein', 'b 12']);
  });
});

describe('searchWords', () => {
  it('joins every word once into an OR query', () => {
    expect(searchWords(['wehy under 2 000', 'whey protein', 'whey'])).toBe('wehy | under | 2 | 000 | whey | protein');
  });
});

describe('getCategoryContext', () => {
  it('sends the texts, the words and the limit of 10 collections, and returns each entry that parses', async () => {
    const [whey] = wheyContext();
    const broken = whey === undefined ? {} : { ...whey, collection: { ...whey.collection, id: 'Type:Whey' } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { db, queries } = fakeCatalogDb({ respond: () => [{ context: [whey, broken] }] });
    expect(await getCategoryContext(db, { message: 'Whey under 2000', rewrite_terms: ['whey protein'] })).toEqual([whey]);
    expect(queries.map((q) => q.values)).toEqual([[['whey under 2000', 'whey protein'], 'whey | under | 2000 | protein', 10]]);
    expect(String(log.mock.calls[0]?.[0])).toBe('{"event":"category_context_invalid","count":1}');
    log.mockRestore();
  });

  it('reads nothing for a message with no words', async () => {
    const { db, queries } = fakeCatalogDb({ respond: () => [] });
    expect(await getCategoryContext(db, { message: ' ?! ', rewrite_terms: ['…'] })).toEqual([]);
    expect(queries).toEqual([]);
  });

  it('lets a query error propagate for the dispatcher to map', async () => {
    const { db } = fakeCatalogDb({ error: new CatalogQueryError('timeout', 'Query read timeout') });
    await expect(getCategoryContext(db, { message: 'whey', rewrite_terms: [] })).rejects.toBeInstanceOf(CatalogQueryError);
  });
});

describe('buildCategoryContextQuery', () => {
  const { text } = buildCategoryContextQuery(['whey']);

  it('reads only the active aliases that a person reviewed or wrote', () => {
    expect(text).toContain("FROM public.search_aliases sa WHERE sa.status = 'active' AND (sa.reviewed OR sa.source <> 'ai_proposed')");
  });

  it('ranks by tier first, so a trigram score never competes with a full-text score', () => {
    expect(text).toContain('ORDER BY h.tier DESC, h.score DESC, h.id LIMIT $3');
  });

  it('names the ltree operator by its schema, because a chat login has no extensions schema on its search path', () => {
    expect(text.match(/<@/g)).toHaveLength(text.match(/OPERATOR\(extensions\.<@\)/g)?.length ?? -1);
  });
});
