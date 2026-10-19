import { describe, expect, it } from 'vitest';
import {
  CONTEXT_THRESHOLDS, cutCollections, joinScores, keywordGroup, keywordHit, nameScore, normalizeText, phraseIn, productScore, rankVocabulary, round3,
  scoreCollection, type ChannelCounts,
} from '../../src/answer';

const counts = (id: string, partial: Partial<ChannelCounts> = {}): ChannelCounts => ({
  id, kind: 'brand', name: id, description: '', exact: false, fuzzy: 0, word: false, members: 0, matched: 0, ...partial,
});
const scored = (id: string, score: number) => ({ id, score });

describe('the thresholds', () => {
  it('hold the values of context.cut, context.score and context.vocabulary', () => {
    expect(CONTEXT_THRESHOLDS).toEqual({
      name_exact: 1, name_fuzzy_min: 0.6, name_word: 0.2, floor: 0.35, share_of_best: 0.5, max_collections: 8,
      near_miss_floor: 0.2, max_near_misses: 3, max_tags: 20, max_keyword_groups: 5, max_keyword_values: 5, max_keyword_hits: 10,
    });
  });
});

describe('normalizeText', () => {
  it('lowercases, and turns each run of spaces, punctuation and symbols into one space', () => {
    expect(normalizeText('  Nature’s ₹999 D3+K2, B-12!! ')).toBe('nature s 999 d3 k2 b 12');
  });

  it('turns control characters into a space, so a NUL never reaches the database', () => {
    expect(normalizeText('whey\u0000protein\u0007')).toBe('whey protein');
  });

  it('removes a zero-width joiner with no space, so a Devanagari word stays one word', () => {
    expect(normalizeText('अश्व‍गंधा। चाहिए')).toBe('अश्वगंधा चाहिए');
  });

  it('keeps letters and marks of every script, and µ, and drops emoji', () => {
    expect(normalizeText('Shilajit 500µg 💪 MÜSCLE')).toBe('shilajit 500µg müscle');
  });
});

describe('phraseIn', () => {
  it('finds a phrase as whole words only', () => {
    expect(phraseIn(['mb whey', 'muscleblaze'], 'muscleblaze')).toBe(true);
    expect(phraseIn(['whey protein isolate'], 'whey protein')).toBe(true);
    expect(phraseIn(['wheyprotein'], 'whey')).toBe(false);
    expect(phraseIn(['whey'], '')).toBe(false);
  });
});

describe('nameScore', () => {
  it('scores exact 1, a description word 0.2, and fuzzy (similarity − 0.6) / 0.4 from a similarity of 0.6', () => {
    expect(nameScore({ exact: true, fuzzy: 0, word: false })).toEqual({ match: 'exact', score: 1 });
    expect(nameScore({ exact: false, fuzzy: 0, word: true })).toEqual({ match: 'word', score: 0.2 });
    const fuzzy = (similarity: number) => {
      const { match, score } = nameScore({ exact: false, fuzzy: similarity, word: false });
      return [match, round3(score)];
    };
    expect(fuzzy(1)).toEqual(['fuzzy', 1]);
    expect(fuzzy(0.8)).toEqual(['fuzzy', 0.5]);
    expect(nameScore({ exact: false, fuzzy: 0.615, word: false }).score).toBeCloseTo(0.0375, 10);
    expect(fuzzy(0.6)).toEqual([null, 0]);
    expect(fuzzy(0.59)).toEqual([null, 0]);
  });

  it('takes the best match, and exact on a tie with fuzzy', () => {
    expect(nameScore({ exact: false, fuzzy: 0.615, word: true })).toEqual({ match: 'word', score: 0.2 });
    expect(nameScore({ exact: false, fuzzy: 0.9, word: true }).match).toBe('fuzzy');
    expect(nameScore({ exact: true, fuzzy: 1, word: true })).toEqual({ match: 'exact', score: 1 });
  });
});

describe('productScore', () => {
  // context.example, as corrected on live: "whey protein" matches 96 products. MuscleBlaze has 18
  // products by products.brand_id, and 7 of them match.
  it('gives MuscleBlaze of the worked example precision 0.389, recall 0.073 and F1 0.123', () => {
    expect([round3(7 / 18), round3(7 / 96)]).toEqual([0.389, 0.073]);
    expect(round3(productScore(7, 18, 96))).toBe(0.123);
  });

  it('equals 2 × precision × recall / (precision + recall)', () => {
    const precision = 7 / 18;
    const recall = 7 / 96;
    expect(productScore(7, 18, 96)).toBeCloseTo((2 * precision * recall) / (precision + recall), 12);
  });

  it('gives a child that holds only the matches more than its parent that holds them and others', () => {
    expect(round3(productScore(20, 20, 20))).toBe(1);
    expect(round3(productScore(20, 23, 20))).toBe(0.93);
    expect(round3(productScore(20, 80, 20))).toBe(0.4);
  });

  it('gives 0 with no match, no member or no matched product', () => {
    expect(productScore(0, 12, 45)).toBe(0);
    expect(productScore(0, 0, 0)).toBe(0);
  });
});

describe('joinScores', () => {
  it('is 1 − (1 − s_name) × (1 − s_product)', () => {
    expect(joinScores(0.5, 0)).toBe(0.5);
    expect(joinScores(0.2, 0)).toBe(0.2);
    expect(joinScores(0, 0.25)).toBe(0.25);
    expect(round3(joinScores(0.2, 0.93))).toBe(0.944);
    expect(joinScores(1, 0.123)).toBe(1);
  });
});

describe('scoreCollection', () => {
  it('scores MuscleBlaze of the worked example at 0.123 on the product channel alone', () => {
    const s = scoreCollection(counts('brand:muscleblaze', { members: 18, matched: 7 }), 96);
    expect([s.name_match, s.name_score, round3(s.product_score), round3(s.score)]).toEqual([null, 0, 0.123, 0.123]);
  });

  it('scores the brand at 1 when a lookup text holds its name', () => {
    const s = scoreCollection(counts('brand:muscleblaze', { exact: true, members: 18, matched: 7 }), 96);
    expect([s.name_match, s.name_score, round3(s.product_score), s.score]).toEqual(['exact', 1, 0.123, 1]);
  });
});

describe('cutCollections', () => {
  it('fails MuscleBlaze of the worked example, also as a near miss, and keeps the type that holds the matches', () => {
    const brand = scoreCollection(counts('brand:muscleblaze', { members: 18, matched: 7 }), 96);
    expect(cutCollections([brand])).toEqual({ passed: [], near_misses: [] });
    const type = scoreCollection(counts('type:whey-protein', { kind: 'type', exact: true, members: 95, matched: 94 }), 96);
    expect(cutCollections([brand, type]).passed.map(({ id }) => id)).toEqual(['type:whey-protein']);
  });

  it('drops a collection under the floor of 0.35, also when it is the best', () => {
    expect(cutCollections([scored('type:a', 0.349)])).toEqual({ passed: [], near_misses: [scored('type:a', 0.349)] });
    expect(cutCollections([scored('type:a', 0.35)])).toEqual({ passed: [scored('type:a', 0.35)], near_misses: [] });
  });

  it('drops a collection under half of the best score', () => {
    const { passed } = cutCollections([scored('type:c', 0.49), scored('type:a', 1), scored('type:b', 0.5)]);
    expect(passed).toEqual([scored('type:a', 1), scored('type:b', 0.5)]);
  });

  it('returns at most 8, best first', () => {
    const many = Array.from({ length: 10 }, (_, i) => scored(`type:t${i}`, 0.5 + i / 100));
    expect(cutCollections(many).passed.map(({ id }) => id)).toEqual(['type:t9', 'type:t8', 'type:t7', 'type:t6', 'type:t5', 'type:t4', 'type:t3', 'type:t2']);
  });

  it('orders ties by id', () => {
    const { passed } = cutCollections([scored('type:b', 0.7), scored('brand:z', 0.7), scored('ingredient:a', 0.7)]);
    expect(passed.map(({ id }) => id)).toEqual(['brand:z', 'ingredient:a', 'type:b']);
  });

  it('lists at most 3 near misses of 0.2 or more when nothing passes, and none when something passes', () => {
    const weak = [scored('type:a', 0.3), scored('type:e', 0.19), scored('type:b', 0.25), scored('type:d', 0.2), scored('type:c', 0.2)];
    expect(cutCollections(weak)).toEqual({ passed: [], near_misses: [scored('type:a', 0.3), scored('type:b', 0.25), scored('type:c', 0.2)] });
    expect(cutCollections([scored('type:e', 0.19)])).toEqual({ passed: [], near_misses: [] });
    expect(cutCollections([...weak, scored('type:f', 0.6)]).near_misses).toEqual([]);
  });
});

describe('rankVocabulary', () => {
  const none = { tags: [], groups: [], keywords: [] };
  const flavours = ['chocolate', 'unflavoured', 'vanilla', 'coffee', 'kulfi', 'malai-kulfi', 'mango']
    .map((flavour, i) => ({ keyword: `flavour-${flavour}`, products: 9 - i }));

  it('puts the tags that match a lookup text first, then the rest by member count, at most 20', () => {
    const tags = [
      { tag: 'vegetarian', products: 20 }, { tag: 'sugar-free', products: 4 }, { tag: 'third-party-tested', products: 9 },
      ...Array.from({ length: 30 }, (_, i) => ({ tag: `tag-${String(i).padStart(2, '0')}`, products: 1 })),
    ];
    const ranked = rankVocabulary({ ...none, tags }, ['sugar free whey']).tags;
    expect(ranked).toHaveLength(20);
    expect(ranked.slice(0, 5)).toEqual([
      { tag: 'sugar-free', products: 4 }, { tag: 'vegetarian', products: 20 }, { tag: 'third-party-tested', products: 9 },
      { tag: 'tag-00', products: 1 }, { tag: 'tag-01', products: 1 },
    ]);
    expect(ranked[19]).toEqual({ tag: 'tag-16', products: 1 });
  });

  it('groups keywords by the first part of the slug, groups by member count, 5 values by member count', () => {
    const keywords = [
      { keyword: 'sweetener-sucralose', products: 15 }, { keyword: 'sweetener-stevia', products: 3 },
      { keyword: 'origin-country-india', products: 16 }, { keyword: 'origin-country-usa', products: 4 },
      ...flavours,
    ];
    const groups = [{ group: 'sweetener', products: 18 }, { group: 'origin', products: 20 }, { group: 'flavour', products: 19 }];
    expect(rankVocabulary({ ...none, groups, keywords }, ['whey protein']).matched_keywords).toEqual([]);
    expect(rankVocabulary({ ...none, groups, keywords }, ['whey protein']).keywords).toEqual([
      { group: 'origin', values: [{ keyword: 'origin-country-india', products: 16 }, { keyword: 'origin-country-usa', products: 4 }] },
      { group: 'flavour', values: [
        { keyword: 'flavour-chocolate', products: 9 }, { keyword: 'flavour-unflavoured', products: 8 }, { keyword: 'flavour-vanilla', products: 7 },
        { keyword: 'flavour-coffee', products: 6 }, { keyword: 'flavour-kulfi', products: 5 },
      ] },
      { group: 'sweetener', values: [{ keyword: 'sweetener-sucralose', products: 15 }, { keyword: 'sweetener-stevia', products: 3 }] },
    ]);
  });

  it('lists the matching keywords on their own, and leaves the groups in member count order', () => {
    const groups = [{ group: 'flavour', products: 19 }, { group: 'origin', products: 20 }];
    const ranked = rankVocabulary({ ...none, groups, keywords: [...flavours, { keyword: 'origin-country-india', products: 16 }] }, ['mango whey']);
    expect(ranked.keywords.map(({ group }) => group)).toEqual(['origin', 'flavour']);
    expect(ranked.keywords[1]?.values.map(({ keyword }) => keyword)).toEqual([
      'flavour-chocolate', 'flavour-unflavoured', 'flavour-vanilla', 'flavour-coffee', 'flavour-kulfi',
    ]);
    expect(ranked.matched_keywords).toEqual([{ keyword: 'flavour-mango', products: 3 }]);
  });

  it('shows a matching keyword also when its group is not one of the 5 largest', () => {
    const keywords = [...Array.from({ length: 9 }, (_, i) => ({ keyword: `g${i}-value${i}`, products: 10 - i })), { keyword: '-orphan', products: 50 }];
    const groups = Array.from({ length: 9 }, (_, i) => ({ group: `g${i}`, products: 10 - i }));
    const ranked = rankVocabulary({ ...none, groups, keywords }, ['value8 orphan']);
    expect(ranked.keywords.map(({ group }) => group)).toEqual(['g0', 'g1', 'g2', 'g3', 'g4']);
    expect(ranked.matched_keywords).toEqual([{ keyword: 'g8-value8', products: 2 }]);
  });

  it('shows at most 10 matching keywords, the most used first', () => {
    const keywords = Array.from({ length: 12 }, (_, i) => ({ keyword: `herb-h${String(i).padStart(2, '0')}`, products: 20 - i }));
    const texts = [keywords.map(({ keyword }) => keyword.slice(5)).join(' ')];
    const ranked = rankVocabulary({ ...none, groups: [{ group: 'herb', products: 30 }], keywords }, texts);
    expect(ranked.matched_keywords.map(({ keyword }) => keyword)).toEqual(keywords.slice(0, 10).map(({ keyword }) => keyword));
    expect(ranked.keywords[0]?.values).toHaveLength(5);
  });

  it('matches a keyword by the last part of its slug, as whole words', () => {
    expect(keywordHit(['whey for sleep'], 'use-case-stated-sleep')).toBe(true);
    expect(keywordHit(['made in india'], 'origin-country-india')).toBe(true);
    expect(keywordHit(['country of origin'], 'origin-country-india')).toBe(false);
    expect(keywordHit(['sleepy'], 'use-case-stated-sleep')).toBe(false);
    expect(keywordHit(['b 12'], 'vitamin-b_12')).toBe(true);
  });

  it('groups keywords without regard to case', () => {
    const keywords = [{ keyword: 'Flavour-Kesar', products: 2 }, { keyword: 'flavour-mango', products: 1 }];
    expect(keywordGroup('Flavour-Kesar')).toBe('flavour');
    expect(rankVocabulary({ ...none, groups: [{ group: 'flavour', products: 3 }], keywords }, ['x']).keywords).toEqual([
      { group: 'flavour', values: [{ keyword: 'Flavour-Kesar', products: 2 }, { keyword: 'flavour-mango', products: 1 }] },
    ]);
  });
});
