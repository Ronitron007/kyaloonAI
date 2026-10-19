import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildChannelQuery, buildContextQuery, getCategoryContext, lookupTexts, productTerms, searchWords, sqlNormalize, STATEMENT_TIMEOUT_MS,
} from '../../src/catalog/category_context';
import { CatalogQueryError, type SqlQuery } from '../../src/catalog/db';
import { fakeCatalogDb } from './fake_db';

afterEach(() => vi.restoreAllMocks());

const logLines = () => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
};

const channel = (id: string, kind: string, name: string, partial: Record<string, unknown> = {}) => ({
  id, kind, name, description: '', exact: false, fuzzy: 0, word: false, members: 0, matched: 0, ...partial,
});

// The channel counts of "MuscleBlaze whey" with the product words "MuscleBlaze" and "whey protein":
// Q holds 24 products, 20 whey products and 4 more of MuscleBlaze.
const MB_WHEY = {
  query_matches: 24,
  collections: [
    channel('brand:muscleblaze', 'brand', 'MuscleBlaze', { exact: true, members: 7, matched: 7 }),
    channel('type:whey-protein', 'type', 'Whey Protein', { description: 'Protein powder made from milk whey.', exact: true, members: 20, matched: 20 }),
    channel('brand:acme', 'brand', 'Acme', { members: 4, matched: 4 }),
    channel('type:supplements', 'type', 'Vitamins & Supplements', { description: 'Dietary supplements.', members: 80, matched: 24 }),
  ],
};

const contextRow = (id: string, partial: Record<string, unknown> = {}) => ({
  id, parent: null, catalog: { products: 7, brands: 1, price_inr: { min: 499, median: 1999, max: 3499 } },
  fields: [], criteria: [], related: [], tags: [], groups: [], keywords: [], ...partial,
});

const respond = (rows: { channel: unknown; context?: unknown[] }) => (q: SqlQuery) => {
  if (q.text.includes('AS query_matches')) return [rows.channel as Record<string, unknown>];
  if (q.text.includes('AS context')) return [{ context: rows.context ?? [] }];
  return [];
};

describe('lookupTexts, productTerms and searchWords', () => {
  it('normalize the message and each product word, each once', () => {
    expect(lookupTexts({ message: 'MuscleBlaze whey, under ₹2,000!', rewrite_terms: ['MuscleBlaze', 'muscleblaze', ' ', 'Whey-Protein'] }))
      .toEqual(['muscleblaze whey under 2 000', 'muscleblaze', 'whey protein']);
  });

  it('take each product word as one term of Q, and the whole message as one term when the model sends none', () => {
    expect(productTerms({ message: 'MuscleBlaze whey', rewrite_terms: ['MuscleBlaze', 'whey protein', 'Whey Protein'] })).toEqual(['muscleblaze', 'whey protein']);
    expect(productTerms({ message: 'Asgandh, for sleep', rewrite_terms: [] })).toEqual(['asgandh for sleep']);
    expect(productTerms({ message: '?!', rewrite_terms: [' '] })).toEqual([]);
  });

  it('join every word once into an OR query', () => {
    expect(searchWords(['muscleblaze whey', 'whey protein'])).toBe('muscleblaze | whey | protein');
  });
});

describe('getCategoryContext', () => {
  /** A clock that the fake database moves forward by `step` ms on each statement. */
  const clockOf = (start: number) => {
    let time = start;
    return { now: () => time, advance: (ms: number) => { time += ms; } };
  };

  it('reads the channels and the context in one read-only transaction, and gives the context statement only the time that is left', async () => {
    logLines();
    const clock = clockOf(1000);
    const answer = respond({ channel: MB_WHEY, context: [contextRow('brand:muscleblaze'), contextRow('type:whey-protein')] });
    const { db, queries } = fakeCatalogDb({ respond: (q) => { if (q.text.includes('AS query_matches')) clock.advance(300); return answer(q); } });
    await getCategoryContext(db, { message: 'MuscleBlaze whey', rewrite_terms: ['MuscleBlaze', 'whey protein'] }, clock.now);
    expect(STATEMENT_TIMEOUT_MS).toBe(750);
    expect(queries.map((q) => (q.values.length === 0 ? q.text : q.values))).toEqual([
      "BEGIN READ ONLY; SET LOCAL statement_timeout = '750ms'",
      [['muscleblaze whey', 'muscleblaze', 'whey protein'], 'muscleblaze | whey | protein', ['muscleblaze', 'whey protein'], 0.6],
      "SET LOCAL statement_timeout = '450ms'",
      [['brand:muscleblaze', 'type:whey-protein'], ['brand', 'type'], ['muscleblaze', 'whey-protein'], ['muscleblaze whey', 'muscleblaze', 'whey protein'], 5,
        ['muscleblaze', 'whey', 'protein']],
      'COMMIT',
    ]);
  });

  it('returns degraded with no context statement when the channel statement used the whole budget', async () => {
    const lines = logLines();
    const clock = clockOf(0);
    const answer = respond({ channel: MB_WHEY });
    const { db, queries } = fakeCatalogDb({ respond: (q) => { if (q.text.includes('AS query_matches')) clock.advance(750); return answer(q); } });
    expect(await getCategoryContext(db, { message: 'MuscleBlaze whey', rewrite_terms: [] }, clock.now)).toEqual({ outcome: 'degraded', collections: [], near_misses: [] });
    expect(queries.map((q) => (q.values.length === 0 ? q.text : 'statement'))).toEqual(["BEGIN READ ONLY; SET LOCAL statement_timeout = '750ms'", 'statement', 'ROLLBACK']);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ outcome: 'degraded', reason: 'timeout' });
  });

  it('returns each collection that passes the cut, best first, with its scores and its context', async () => {
    logLines();
    const brand = contextRow('brand:muscleblaze', { catalog: { products: 7, brands: 1, price_inr: null } });
    const whey = contextRow('type:whey-protein', {
      parent: 'type:protein-supplements',
      catalog: { products: 20, brands: 8, price_inr: { min: 1299, median: 2299, max: 3599 } },
      fields: [{ code: 'protein_per_serving_g', label: 'Protein per serving', kind: 'amount', unit: 'g', per: 'per_serving', filterable: true, comparable: true }],
      criteria: [{ code: 'dosage', weight: 0.6 }],
      related: [{ id: 'type:protein-supplements', name: 'Protein Supplements', relation: 'parent' }],
      tags: [{ tag: 'vegetarian', products: 20 }],
      groups: [{ group: 'sweetener', products: 18 }],
      keywords: [{ keyword: 'sweetener-sucralose', products: 15 }, { keyword: 'flavour-mango', products: 1 }],
    });
    const { db } = fakeCatalogDb({ respond: respond({ channel: MB_WHEY, context: [brand, whey] }) });
    expect(await getCategoryContext(db, { message: 'MuscleBlaze whey, mango', rewrite_terms: ['MuscleBlaze', 'whey protein'] })).toEqual({
      outcome: 'matches',
      collections: [
        {
          collection: { id: 'brand:muscleblaze', kind: 'brand', name: 'MuscleBlaze', description: '' },
          score: 1,
          match: { name: 'exact', name_score: 1, product_score: 0.452, matched_products: 7 },
          catalog: { products: 7, brands: 1, price_inr: null },
          fields: [], criteria: [], related: [], vocabulary: { tags: [], keywords: [], matched_keywords: [] },
        },
        {
          collection: { id: 'type:whey-protein', kind: 'type', name: 'Whey Protein', description: 'Protein powder made from milk whey.', parent: 'type:protein-supplements' },
          score: 1,
          match: { name: 'exact', name_score: 1, product_score: 0.909, matched_products: 20 },
          catalog: { products: 20, brands: 8, price_inr: { min: 1299, median: 2299, max: 3599 } },
          fields: [{ code: 'protein_per_serving_g', label: 'Protein per serving', kind: 'amount', unit: 'g', per: 'per_serving', filterable: true, comparable: true }],
          criteria: [{ code: 'dosage', weight: 0.6 }],
          related: [{ id: 'type:protein-supplements', name: 'Protein Supplements', relation: 'parent' }],
          vocabulary: {
            tags: [{ tag: 'vegetarian', products: 20 }],
            keywords: [{ group: 'sweetener', values: [{ keyword: 'sweetener-sucralose', products: 15 }] }],
            matched_keywords: [{ keyword: 'flavour-mango', products: 1 }],
          },
        },
      ],
      near_misses: [],
    });
  });

  it('drops a malformed field, not its collection', async () => {
    logLines();
    const channelRow = { query_matches: 3, collections: [channel('type:magnesium', 'type', 'Magnesium', { exact: true, members: 3, matched: 3 })] };
    const fields = [
      { code: 'B+ grade', label: 'Grade', kind: 'step', filterable: true, comparable: false },
      { code: 'magnesium_per_day_mg', label: 'Magnesium per day', kind: 'amount', unit: 'mg', filterable: true, comparable: true },
    ];
    const { db } = fakeCatalogDb({ respond: respond({ channel: channelRow, context: [contextRow('type:magnesium', { fields })] }) });
    const result = await getCategoryContext(db, { message: 'magnesium', rewrite_terms: [] });
    expect(result.collections.map(({ fields: kept }) => kept)).toEqual([[fields[1]]]);
  });

  // The review of #46 and #53 probe: a tag array that holds NULL emptied the whole context.
  it('skips a NULL or empty tag or keyword, and keeps the collection with its catalog', async () => {
    logLines();
    const channelRow = { query_matches: 20, collections: [channel('type:whey-protein', 'type', 'Whey Protein', { exact: true, members: 20, matched: 20 })] };
    const row = contextRow('type:whey-protein', {
      catalog: { products: 20, brands: 8, price_inr: { min: 1299, median: 2299, max: 3599 } },
      tags: [{ tag: 'vegetarian', products: 20 }, { tag: null, products: 1 }, { tag: '', products: 1 }],
      groups: [{ group: null, products: 1 }, { group: 'sweetener', products: 18 }],
      keywords: [{ keyword: null, products: 1 }, { keyword: 'sweetener-sucralose', products: 15 }],
    });
    const { db } = fakeCatalogDb({ respond: respond({ channel: channelRow, context: [row] }) });
    const [whey] = (await getCategoryContext(db, { message: 'whey protein', rewrite_terms: [] })).collections;
    expect([whey?.catalog, whey?.vocabulary]).toEqual([
      { products: 20, brands: 8, price_inr: { min: 1299, median: 2299, max: 3599 } },
      { tags: [{ tag: 'vegetarian', products: 20 }], keywords: [{ group: 'sweetener', values: [{ keyword: 'sweetener-sucralose', products: 15 }] }], matched_keywords: [] },
    ]);
  });

  it('drops a collection with no readable context row and counts it, and says degraded when none is left', async () => {
    const lines = logLines();
    const channelRow = {
      query_matches: 20,
      collections: [
        channel('type:whey-protein', 'type', 'Whey Protein', { exact: true, members: 20, matched: 20 }),
        channel('ingredient:whey-protein', 'ingredient', 'Whey protein', { exact: true, members: 20, matched: 20 }),
      ],
    };
    const broken = contextRow('ingredient:whey-protein', { catalog: { products: 'many' } });
    const first = fakeCatalogDb({ respond: respond({ channel: channelRow, context: [broken, contextRow('type:whey-protein')] }) });
    expect((await getCategoryContext(first.db, { message: 'whey protein', rewrite_terms: [] })).collections.map(({ collection }) => collection.id))
      .toEqual(['type:whey-protein']);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ outcome: 'matches', count: 1, failures: 1, reason: null });
    const second = fakeCatalogDb({ respond: respond({ channel: channelRow, context: [broken] }) });
    expect(await getCategoryContext(second.db, { message: 'whey protein', rewrite_terms: [] })).toEqual({ outcome: 'degraded', collections: [], near_misses: [] });
    expect(JSON.parse(lines[1] ?? '{}')).toMatchObject({ outcome: 'degraded', count: 0, failures: 2, reason: 'invalid_rows' });
  });

  it('says no_match with up to 3 near misses when nothing passes the cut, and reads no context', async () => {
    logLines();
    // MuscleBlaze of the corrected worked example: 7 of its 18 products among the 96 matches.
    const channelRow = {
      query_matches: 96,
      collections: [
        channel('brand:nutrabay', 'brand', 'Nutrabay', { members: 20, matched: 12 }),
        channel('brand:muscleblaze', 'brand', 'MuscleBlaze', { members: 18, matched: 7 }),
        channel('brand:nakpro', 'brand', 'Nakpro', { members: 5, matched: 4 }),
        channel('type:plant-protein', 'type', 'Plant Protein', { word: true, members: 3 }),
        channel('type:minerals', 'type', 'Minerals', { members: 40, matched: 15 }),
      ],
    };
    const { db, queries } = fakeCatalogDb({ respond: respond({ channel: channelRow }) });
    expect(await getCategoryContext(db, { message: 'whey protein', rewrite_terms: [] })).toEqual({
      outcome: 'no_match',
      collections: [],
      near_misses: [
        { id: 'type:minerals', kind: 'type', name: 'Minerals', score: 0.221 },
        { id: 'brand:nutrabay', kind: 'brand', name: 'Nutrabay', score: 0.207 },
        { id: 'type:plant-protein', kind: 'type', name: 'Plant Protein', score: 0.2 },
      ],
    });
    expect(queries.map((q) => (q.values.length === 0 ? q.text : 'statement'))).toEqual([
      "BEGIN READ ONLY; SET LOCAL statement_timeout = '750ms'", 'statement', 'COMMIT',
    ]);
  });

  it('returns degraded with no collections when a statement times out, and rolls back', async () => {
    const lines = logLines();
    const queries: string[] = [];
    const { db } = fakeCatalogDb({
      respond: (q) => {
        queries.push(q.text.split('\n')[0] ?? '');
        if (q.text.includes('AS query_matches')) throw new CatalogQueryError('timeout', 'canceling statement due to statement timeout');
        return [];
      },
    });
    expect(await getCategoryContext(db, { message: 'whey', rewrite_terms: [] })).toEqual({ outcome: 'degraded', collections: [], near_misses: [] });
    expect(queries).toEqual(["BEGIN READ ONLY; SET LOCAL statement_timeout = '750ms'", 'WITH texts AS (SELECT x.t FROM unnest($1::text[]) AS x(t))', 'ROLLBACK']);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ event: 'category_context', outcome: 'degraded', count: 0, reason: 'timeout' });
  });

  it('lets any other query error propagate for the dispatcher to map', async () => {
    logLines();
    const { db } = fakeCatalogDb({ error: new CatalogQueryError('db_error', 'permission denied for table products') });
    await expect(getCategoryContext(db, { message: 'whey', rewrite_terms: [] })).rejects.toThrow('permission denied for table products');
  });

  it('reads nothing for a message with no words', async () => {
    logLines();
    const { db, queries } = fakeCatalogDb({ respond: () => [] });
    expect(await getCategoryContext(db, { message: ' ?! ', rewrite_terms: ['…'] })).toEqual({ outcome: 'no_match', collections: [], near_misses: [] });
    expect(queries).toEqual([]);
  });

  it('logs one category_context event with numbers only: no message text and no collection id', async () => {
    const lines = logLines();
    const clock = clockOf(0);
    const answer = respond({ channel: MB_WHEY, context: [contextRow('brand:muscleblaze'), contextRow('type:whey-protein')] });
    const { db } = fakeCatalogDb({ respond: (q) => { clock.advance(10); return answer(q); } });
    await getCategoryContext(db, { message: 'MuscleBlaze whey for my secret goal', rewrite_terms: ['MuscleBlaze', 'whey protein'] }, clock.now);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      event: 'category_context', outcome: 'matches', count: 2, best_score: 1, cut_score: 0.5, name_top_score: 1, product_top_score: 0.909,
      failures: 0, reason: null, duration_ms: 50,
    });
    expect(lines[0]).not.toMatch(/secret|muscleblaze|whey/i);
  });
});

describe('the SQL', () => {
  const channelSql = buildChannelQuery(['whey'], ['whey']).text;
  const contextSql = buildContextQuery([{ id: 'type:whey-protein', kind: 'type' }], ['whey']).text;

  it('reads the family aliases, and no search alias table', () => {
    expect(channelSql).toContain('CROSS JOIN LATERAL unnest(fam.aliases) AS al(alias)');
    expect(`${channelSql}\n${contextSql}`).not.toMatch(/search_aliases/);
  });

  it('takes brand members from products.brand_id, not from llm_products', () => {
    expect(channelSql).toContain('JOIN public.products p ON p.brand_id = br.id');
    expect(channelSql).not.toContain('llm_products');
  });

  it('names the ltree operator by its schema, because a chat login has no extensions schema on its search path', () => {
    for (const sql of [channelSql, contextSql]) expect(sql.match(/<@/g)).toHaveLength(sql.match(/OPERATOR\(extensions\.<@\)/g)?.length ?? -1);
  });

  it('writes the text rule with code-point ranges and the builtin Unicode collation only', () => {
    const rule = sqlNormalize('x.name');
    expect(rule).toContain('lower((x.name) COLLATE pg_c_utf8)');
    expect(rule).toContain('\\u0001-\\u002f');
    expect(rule).toContain('\\U0001f000-\\U0001faff');
    expect(rule).not.toMatch(/\[\[:|\\[swd]/);
  });
});
