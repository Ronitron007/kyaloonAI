// The pure half of get_category_context (RealDose design 2026-10-19-category-context, `context`):
// the text rule, the score of `context.score`, the cut of `context.cut` and the vocabulary order of
// `context.vocabulary`. The SQL in src/catalog/category_context.ts returns counts and match
// signals. These functions turn them into scores and a shortlist. They never pick one collection:
// the model picks from the shortlist (RealDose invariant 11).
import type { CollectionKind } from './stored';

/** Every number of the score and the cut. The call log records each score, so a change is a data decision. */
export const CONTEXT_THRESHOLDS = {
  /** A name or an alias appears in a lookup text as whole words. */
  name_exact: 1,
  /**
   * The least trigram word similarity of a name or an alias that counts. The score rises from 0 at
   * this similarity to 1 at a similarity of 1: (similarity − 0.6) / 0.4.
   */
  name_fuzzy_min: 0.6,
  /** A word of a lookup text appears in a type description. */
  name_word: 0.2,
  /** A collection passes only at this score or more: garbage queries return nothing. */
  floor: 0.35,
  /** A collection passes only at this share of the best score or more: weak matches drop when a strong match exists. */
  share_of_best: 0.5,
  max_collections: 8,
  /** A near miss of a no_match has this score or more. */
  near_miss_floor: 0.2,
  max_near_misses: 3,
  max_tags: 20,
  /** The groups and values that the member counts choose. The matching keywords come on top of them. */
  max_keyword_groups: 5,
  max_keyword_values: 5,
  /** The keywords that match a lookup text always appear, at most this many. */
  max_keyword_hits: 10,
} as const;

// ── The text rule ──
// One rule for the Worker and for SQL. Both renderings come from these code-point ranges, so the
// rule does not depend on the database locale (the live database is ICU en-US, the test clusters
// are C and ICU). Format characters go first, with no space: a zero-width joiner sits inside
// Devanagari words. Then each run of separators becomes one space.

type CodeRange = readonly [number, number];

/** Zero-width and direction marks, the soft hyphen, variation selectors and the byte order mark. */
export const STRIP_RANGES: readonly CodeRange[] = [
  [0x00ad, 0x00ad], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0xfe00, 0xfe0f], [0xfeff, 0xfeff],
];

/** Controls, spaces, punctuation and symbols. Letters, marks and digits of every script stay, and so does µ. */
export const SEPARATOR_RANGES: readonly CodeRange[] = [
  [0x0000, 0x002f], [0x003a, 0x0040], [0x005b, 0x0060], [0x007b, 0x00b4], [0x00b6, 0x00bf], [0x00d7, 0x00d7], [0x00f7, 0x00f7],
  [0x0964, 0x0965], // Devanagari danda
  [0x1680, 0x1680],
  [0x2000, 0x206f], // general punctuation and spaces
  [0x20a0, 0x20cf], // currency signs, such as ₹
  [0x2100, 0x214f], // letterlike symbols, such as ™
  [0x2190, 0x2bff], // arrows, math, technical, shapes and dingbats
  [0x3000, 0x303f],
  [0xfe10, 0xfe1f], [0xfe30, 0xfe6f],
  [0xff00, 0xff0f], [0xff1a, 0xff20], [0xff3b, 0xff40], [0xff5b, 0xff65], // fullwidth punctuation
  [0x1f000, 0x1faff], // emoji and pictographs
];

const jsClass = (ranges: readonly CodeRange[]) =>
  ranges.map(([from, to]) => `\\u{${from.toString(16)}}-\\u{${to.toString(16)}}`).join('');
const STRIP = new RegExp(`[${jsClass(STRIP_RANGES)}]`, 'gu');
const SEPARATORS = new RegExp(`[${jsClass(SEPARATOR_RANGES)}]+`, 'gu');

/** Lowercase, drop format characters, and turn each run of separators into one space. */
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(STRIP, '').replace(SEPARATORS, ' ').trim();
}

/** True when the phrase appears in one of the texts as whole words. Both sides are normalized. */
export function phraseIn(texts: readonly string[], phrase: string): boolean {
  return phrase !== '' && texts.some((text) => ` ${text} `.includes(` ${phrase} `));
}

// ── The score ──

export type NameMatch = 'exact' | 'fuzzy' | 'word';

/** What the SQL found for one collection: the name signals and the counts of the product channel. */
export type ChannelCounts = {
  id: string;
  kind: CollectionKind;
  name: string;
  description: string;
  /** A name or an alias appears in a lookup text as whole words. */
  exact: boolean;
  /** The best trigram word similarity of a name or an alias, 0 when none reaches the threshold. */
  fuzzy: number;
  /** A word of a lookup text appears in the description of this type. */
  word: boolean;
  /** |M|: the products of the collection. */
  members: number;
  /** |M ∩ Q|: the members that match the product words. */
  matched: number;
};

export type Scored = ChannelCounts & { name_match: NameMatch | null; name_score: number; product_score: number; score: number };

/**
 * s_name: the best of the three name matches. A fuzzy match scores (similarity − 0.6) / 0.4. On a
 * tie, exact wins over fuzzy, and fuzzy over word. A score of 0 is no match.
 */
export function nameScore(counts: Pick<ChannelCounts, 'exact' | 'fuzzy' | 'word'>): { match: NameMatch | null; score: number } {
  const t = CONTEXT_THRESHOLDS;
  const candidates: [NameMatch, number][] = [];
  if (counts.exact) candidates.push(['exact', t.name_exact]);
  if (counts.fuzzy >= t.name_fuzzy_min) candidates.push(['fuzzy', (Math.min(counts.fuzzy, 1) - t.name_fuzzy_min) / (1 - t.name_fuzzy_min)]);
  if (counts.word) candidates.push(['word', t.name_word]);
  let best: { match: NameMatch | null; score: number } = { match: null, score: 0 };
  for (const [match, score] of candidates) if (score > best.score) best = { match, score };
  return best;
}

/**
 * s_product: the F1 of precision |M∩Q|/|M| and recall |M∩Q|/|Q|. The F1 of the two equals
 * 2|M∩Q| / (|M| + |Q|), so an empty collection or an empty Q gives 0.
 */
export function productScore(matched: number, members: number, queryMatches: number): number {
  const total = members + queryMatches;
  return total === 0 ? 0 : (2 * matched) / total;
}

/**
 * score = 1 − (1 − s_name) × (1 − s_product): either channel alone can pass, and agreement raises
 * it. The equal form s_name + s_product − s_name × s_product keeps one channel exact when the other
 * is 0. In floating point, 1 − (1 − 0.2) gives 0.19999999999999996, which fails a floor of 0.2.
 */
export function joinScores(name: number, product: number): number {
  return name + product - name * product;
}

export function scoreCollection(counts: ChannelCounts, queryMatches: number): Scored {
  const name = nameScore(counts);
  const product = productScore(counts.matched, counts.members, queryMatches);
  return { ...counts, name_match: name.match, name_score: name.score, product_score: product, score: joinScores(name.score, product) };
}

const byScore = (a: { id: string; score: number }, b: { id: string; score: number }) =>
  b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The cut: keep a collection at `floor` or more and at `share_of_best` × the best score or more,
 * best first, ties by id, at most `max_collections`. With none kept, list the near misses.
 */
export function cutCollections<T extends { id: string; score: number }>(scored: readonly T[]): { passed: T[]; near_misses: T[] } {
  const t = CONTEXT_THRESHOLDS;
  const ordered = [...scored].sort(byScore);
  const best = ordered[0]?.score ?? 0;
  const passed = ordered.filter((s) => s.score >= t.floor && s.score >= t.share_of_best * best).slice(0, t.max_collections);
  const near_misses = passed.length > 0 ? [] : ordered.filter((s) => s.score >= t.near_miss_floor).slice(0, t.max_near_misses);
  return { passed, near_misses };
}

/** Scores reach the model with 3 decimals. The cut uses the exact values. */
export const round3 = (value: number) => Math.round(value * 1000) / 1000;

// ── The vocabulary ──

export type VocabularyCounts = {
  tags: readonly { tag: string; products: number }[];
  /** Each keyword group (the first part of the slug) with the members that hold a keyword of it. */
  groups: readonly { group: string; products: number }[];
  keywords: readonly { keyword: string; products: number }[];
};

export type RankedVocabulary = {
  tags: { tag: string; products: number }[];
  keywords: { group: string; values: { keyword: string; products: number }[] }[];
};

/** The group of a keyword is the first part of its slug: `sweetener-sucralose` is in `sweetener`. */
export const keywordGroup = (keyword: string) => keyword.split('-')[0] ?? '';

/** A keyword matches when the whole slug, or the slug after its group, appears in a lookup text. */
function keywordHit(texts: readonly string[], keyword: string): boolean {
  return phraseIn(texts, normalizeText(keyword)) || phraseIn(texts, normalizeText(keyword.slice(keyword.indexOf('-') + 1)));
}

type Ranked = { key: string; products: number; hit: boolean };
const byCount = (a: Ranked, b: Ranked) => b.products - a.products || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const byHitThenCount = (a: Ranked, b: Ranked) => Number(b.hit) - Number(a.hit) || byCount(a, b);

/**
 * Tags: those that match a lookup text first, then by member count, at most `max_tags`.
 *
 * Keywords, grouped by the first part of the slug: the `max_keyword_groups` groups with the most
 * members, each with its `max_keyword_values` most used values. The keywords that match a lookup
 * text always appear on top of these, at most `max_keyword_hits` of them, with their groups. A
 * group or a value that holds a match comes first, then the rest by member count.
 */
export function rankVocabulary(counts: VocabularyCounts, texts: readonly string[]): RankedVocabulary {
  const t = CONTEXT_THRESHOLDS;
  const tags = counts.tags
    .filter(({ tag }) => normalizeText(tag) !== '')
    .map(({ tag, products }) => ({ key: tag, products, hit: phraseIn(texts, normalizeText(tag)) }))
    .sort(byHitThenCount)
    .slice(0, t.max_tags)
    .map(({ key, products }) => ({ tag: key, products }));

  const usable = counts.keywords.filter(({ keyword }) => keywordGroup(keyword) !== '' && normalizeText(keyword) !== '');
  const hits = new Set(usable.filter(({ keyword }) => keywordHit(texts, keyword))
    .map(({ keyword, products }) => ({ key: keyword, products, hit: true })).sort(byCount).slice(0, t.max_keyword_hits).map(({ key }) => key));
  const values = new Map<string, Ranked[]>();
  for (const { keyword, products } of usable) {
    const group = keywordGroup(keyword);
    const list = values.get(group) ?? [];
    list.push({ key: keyword, products, hit: hits.has(keyword) });
    values.set(group, list);
  }
  const groupSize = new Map(counts.groups.map(({ group, products }) => [group, products]));
  const groups = [...values.entries()].map(([group, list]) => ({ key: group, products: groupSize.get(group) ?? 0, hit: list.some(({ hit }) => hit), list }));
  const largest = new Set([...groups].sort(byCount).slice(0, t.max_keyword_groups).map(({ key }) => key));
  const keywords = groups
    .filter(({ key, hit }) => hit || largest.has(key))
    .sort(byHitThenCount)
    .map(({ key, list }) => {
      const used = new Set([...list].sort(byCount).slice(0, t.max_keyword_values).map(({ key: keyword }) => keyword));
      return {
        group: key,
        values: list.filter(({ key: keyword, hit }) => hit || used.has(keyword)).sort(byHitThenCount).map(({ key: keyword, products }) => ({ keyword, products })),
      };
    });
  return { tags, keywords };
}
