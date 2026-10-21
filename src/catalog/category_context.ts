// get_category_context (RealDose design 2026-10-19-category-context, `context`). The message and
// the model's product words find every collection that probably holds what the shopper wants. Two
// channels score each collection: its names (`context.sources`) and the products that it holds
// (`context.score`). The cut keeps the strong ones, best first (`context.cut`). Each kept
// collection carries the context that the product search needs. The model picks from the list:
// this code ranks and shortlists, it never picks one collection (RealDose invariant 11).
//
// Two statements in one read-only transaction share one budget of 750 ms: the channel counts,
// then the context of the collections that passed. The score and the cut run in TypeScript
// between them.
//
// Locale. The text rule and every sort and tie order do not depend on the database locale. The
// fuzzy match does: pg_trgm reads letters by the database ctype, so a C database finds no trigram
// in Devanagari text and an ICU database does. The database tests run on both C and ICU.

import { z } from 'zod/v4';
import {
  CONTEXT_THRESHOLDS, cutCollections, normalizeText, rankVocabulary, round3, scoreCollection, SEPARATOR_RANGES, STRIP_RANGES,
  type ChannelCounts, type Scored,
} from '../answer/context_rank';
import { parseCategoryContextArgs, type ArgError } from '../answer/schema';
import { CollectionContext, CollectionKind, ContextCriterion, ContextField, NearMiss, Related, type CategoryContextResult } from '../answer/stored';
import { logEvent } from '../llm/log';
import { CatalogQueryError, inReadOnlyTransaction, statementTimeout, type CatalogDb, type SqlQuery } from './db';
import { membersCtes } from './members';

export type CategoryContextInput = { message: string; rewrite_terms: readonly string[] };

/** Both statements together get this time (`context.failures`). After it, the outcome is degraded. */
export const STATEMENT_TIMEOUT_MS = 750;
const MAX_SIBLINGS = 10;
const MAX_INGREDIENTS = 5;

const unique = (values: readonly string[]) => [...new Set(values.filter((value) => value !== ''))];

/** The lookup texts: the message and each product word, normalized, each once. */
export function lookupTexts(input: CategoryContextInput): string[] {
  return unique([input.message, ...input.rewrite_terms].map(normalizeText));
}

/**
 * The terms of Q: each product word of the model is one term, or the whole message when there is
 * none. The SQL matches a term as an AND of its words (plainto_tsquery), and Q is the union.
 */
export function productTerms(input: CategoryContextInput): string[] {
  const terms = unique(input.rewrite_terms.map(normalizeText));
  return terms.length > 0 ? terms : unique([normalizeText(input.message)]);
}

/** Every word of the texts once, as an OR query for to_tsquery. The text rule leaves no operator character. */
export function searchWords(texts: readonly string[]): string {
  return unique(texts.flatMap((text) => text.split(' '))).join(' | ');
}

// The text rule in SQL, from the same code-point ranges as normalizeText. PostgreSQL compares a
// bracket range by code point, and the builtin collation pg_c_utf8 lowercases by Unicode, so the
// result does not depend on the database locale. A text never holds NUL, so ranges start at 1.
// JavaScript lowercases with full case mapping and pg_c_utf8 with simple case mapping, so İ and a
// final Σ differ between the two.
const pgChar = (code: number) => (code > 0xffff ? `\\U${code.toString(16).padStart(8, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`);
const pgClass = (ranges: readonly (readonly [number, number])[]) => ranges.map(([from, to]) => `${pgChar(Math.max(from, 1))}-${pgChar(to)}`).join('');

export function sqlNormalize(expression: string): string {
  return `btrim(regexp_replace(regexp_replace(lower((${expression}) COLLATE pg_c_utf8),`
    + ` '[${pgClass(STRIP_RANGES)}]', '', 'g'), '[${pgClass(SEPARATOR_RANGES)}]+', ' ', 'g'), ' ')`;
}

/** True in SQL when the normalized phrase appears in one of the lookup texts as whole words. */
const sqlPhraseIn = (phrase: string) => `EXISTS (SELECT 1 FROM texts x WHERE position(' ' || ${phrase} || ' ' IN ' ' || x.t || ' ') > 0)`;

/** The keyword group in SQL, as keywordGroup: the first part of the slug, in lowercase. */
const sqlKeywordGroup = (keyword: string) => `lower(split_part(${keyword}, '-', 1) COLLATE pg_c_utf8)`;

/**
 * keywordHit in SQL, with $6 the words of the lookup texts. A last part of ASCII letters and
 * digits is one word after the text rule, so a word comparison decides it with no regex. Any other
 * last part goes through the whole text rule.
 */
const sqlKeywordHit = (keyword: string) => {
  const last = `split_part(${keyword}, '-', -1)`;
  return `CASE WHEN ${last} ~ '^[0-9A-Za-z]+$' THEN lower(${last}) = ANY ($6::text[]) ELSE ${sqlPhraseIn(sqlNormalize(last))} END`;
};

/** Every active collection, with the columns id, kind, code, name and description. find_products reads the names here too. */
export const COLLECTIONS_SQL = `SELECT 'type:' || n.slug AS id, 'type' AS kind, n.slug AS code, n.name, n.description`
  + ` FROM public.category_nodes n WHERE n.status = 'active'`
  + ` UNION ALL SELECT 'ingredient:' || fam.slug, 'ingredient', fam.slug, fam.display_name, ''`
  + ` FROM public.active_families fam WHERE fam.status = 'active'`
  + ` UNION ALL SELECT 'combo:' || aset.key, 'combo', aset.key, aset.name, ''`
  + ` FROM public.active_sets aset WHERE aset.status = 'active' AND aset.name IS NOT NULL`
  + ` UNION ALL SELECT 'brand:' || br.slug, 'brand', br.slug, br.name, '' FROM public.brands br WHERE br.status = 'active'`;

const CHANNEL_SQL = [
  `WITH texts AS (SELECT x.t FROM unnest($1::text[]) AS x(t))`,
  `, terms AS (SELECT plainto_tsquery('english', pt.term) AS tq FROM unnest($3::text[]) AS pt(term))`,
  `, q AS MATERIALIZED (SELECT DISTINCT p.id FROM terms JOIN public.products p ON p.search_vector @@ terms.tq WHERE numnode(terms.tq) > 0)`,
  `, cols AS MATERIALIZED (${COLLECTIONS_SQL})`,
  `, labels AS (SELECT c.id, ${sqlNormalize('c.name')} AS label FROM cols c`
  + ` UNION SELECT 'ingredient:' || fam.slug, ${sqlNormalize('al.alias')} FROM public.active_families fam`
  + ` CROSS JOIN LATERAL unnest(fam.aliases) AS al(alias) WHERE fam.status = 'active')`,
  `, names AS (SELECT l.id, bool_or(position(' ' || l.label || ' ' IN ' ' || x.t || ' ') > 0) AS exact,`
  + ` max(public.word_similarity(l.label, x.t)) AS fuzzy FROM labels l CROSS JOIN texts x WHERE l.label <> '' GROUP BY l.id)`,
  `, words AS (SELECT c.id FROM cols c WHERE c.kind = 'type' AND $2 <> ''`
  + ` AND to_tsvector('english', c.description) @@ to_tsquery('english', $2))`,
  `, ${membersCtes('cols').join(', ')}`,
  `, counts AS (SELECT m.id, count(*) AS members, count(q.id) AS matched FROM members m LEFT JOIN q ON q.id = m.product_id GROUP BY m.id)`,
  `SELECT (SELECT count(*) FROM q)::int AS query_matches, coalesce(json_agg(json_build_object(`
  + `'id', c.id, 'kind', c.kind, 'name', c.name, 'description', coalesce(c.description, ''),`
  + ` 'exact', coalesce(nm.exact, false), 'fuzzy', CASE WHEN nm.fuzzy >= $4 THEN nm.fuzzy ELSE 0 END,`
  + ` 'word', w.id IS NOT NULL, 'members', coalesce(ct.members, 0), 'matched', coalesce(ct.matched, 0)) ORDER BY c.id COLLATE "C"), '[]') AS collections`
  + ` FROM cols c LEFT JOIN names nm ON nm.id = c.id LEFT JOIN words w ON w.id = c.id LEFT JOIN counts ct ON ct.id = c.id`
  + ` WHERE nm.exact OR nm.fuzzy >= $4 OR w.id IS NOT NULL OR ct.matched > 0`,
].join('\n');

/** The channel statement: the signals and the counts of every collection that either channel finds. */
export function buildChannelQuery(texts: readonly string[], terms: readonly string[]): SqlQuery {
  return { text: CHANNEL_SQL, values: [texts, searchWords(texts), terms, CONTEXT_THRESHOLDS.name_fuzzy_min] };
}

// Each part of the context is aggregated once per collection and then joined, so no part scans
// the members again for each collection.
const CONTEXT_SQL = [
  `WITH chosen AS (SELECT ch.id, ch.kind, ch.code FROM unnest($1::text[], $2::text[], $3::text[]) AS ch(id, kind, code))`,
  `, texts AS (SELECT x.t FROM unnest($4::text[]) AS x(t))`,
  `, ${membersCtes('chosen').join(', ')}`,
  `, mp AS MATERIALIZED (SELECT m.id, p.id AS product_id, p.brand_id, p.home_node_id, p.current_eval_id, p.tags, p.keywords`
  + ` FROM members m JOIN public.products p ON p.id = m.product_id)`,
  `, stats AS (SELECT mp.id, count(*) AS products, count(DISTINCT mp.brand_id) AS brands, min(lp.price_inr) AS price_min,`
  + ` percentile_cont(0.5) WITHIN GROUP (ORDER BY lp.price_inr) AS price_median, max(lp.price_inr) AS price_max`
  + ` FROM mp LEFT JOIN public.llm_products lp ON lp.id = mp.product_id GROUP BY mp.id)`,
  // A type lists the fields that all leaves of its subtree share. Any other kind lists the fields
  // that all home nodes of its members share.
  `, leaves AS MATERIALIZED (SELECT ch.id, leaf.id AS node_id FROM chosen ch`
  + ` JOIN public.category_nodes root ON ch.kind = 'type' AND root.slug = ch.code`
  + ` JOIN public.category_nodes leaf ON leaf.path OPERATOR(extensions.<@) root.path AND leaf.status = 'active'`
  + ` WHERE NOT EXISTS (SELECT 1 FROM public.category_nodes child WHERE child.parent_id = leaf.id)`
  + ` UNION SELECT mp.id, mp.home_node_id FROM mp JOIN chosen ch ON ch.id = mp.id AND ch.kind <> 'type' WHERE mp.home_node_id IS NOT NULL)`,
  `, leaf_counts AS (SELECT l.id, count(*) AS leaves FROM leaves l GROUP BY l.id)`,
  `, fields AS (SELECT l.id, a.key, a.label, a.shape, a.canonical_unit, a.denominator, a.enum_values,`
  + ` bool_and(na.filterable) AS filterable, bool_and(na.comparable) AS comparable FROM leaves l`
  + ` JOIN public.node_attributes na ON na.node_id = l.node_id AND na.status = 'active' AND (na.filterable OR na.comparable)`
  + ` JOIN public.attributes a ON a.id = na.attribute_id AND a.status = 'active'`
  + ` JOIN leaf_counts lc ON lc.id = l.id GROUP BY l.id, a.id, lc.leaves HAVING count(*) = lc.leaves)`,
  `, field_json AS (SELECT fl.id, json_agg(jsonb_strip_nulls(jsonb_build_object('code', fl.key, 'label', fl.label,`
  + ` 'kind', fl.shape, 'unit', fl.canonical_unit, 'per', fl.denominator, 'values', to_jsonb(fl.enum_values),`
  + ` 'filterable', fl.filterable, 'comparable', fl.comparable)) ORDER BY fl.key COLLATE "C") AS fields FROM fields fl GROUP BY fl.id)`,
  `, criteria_json AS (SELECT cr.id, json_agg(json_build_object('code', cr.code, 'weight', cr.weight) ORDER BY cr.weight DESC, cr.code COLLATE "C") AS criteria`
  + ` FROM (SELECT mp.id, cs.criterion_id AS code, round(avg(cs.pack_weight), 4) AS weight FROM mp`
  + ` JOIN public.criterion_scores cs ON cs.eval_id = mp.current_eval_id GROUP BY mp.id, cs.criterion_id) cr GROUP BY cr.id)`,
  `, related AS (SELECT ch.id, 'type:' || parent.slug AS related_id, parent.name, 'parent' AS relation, 0 AS ord, 0::bigint AS rank`
  + ` FROM chosen ch JOIN public.category_nodes node ON ch.kind = 'type' AND node.slug = ch.code`
  + ` JOIN public.category_nodes parent ON parent.id = node.parent_id AND parent.status = 'active'`
  + ` UNION ALL SELECT ch.id, 'type:' || nearby.slug, nearby.name, 'sibling', 1, nearby.rank`
  + ` FROM chosen ch JOIN public.category_nodes node ON ch.kind = 'type' AND node.slug = ch.code`
  + ` CROSS JOIN LATERAL (SELECT sib.slug, sib.name, row_number() OVER (ORDER BY sib.name COLLATE "C", sib.slug COLLATE "C") AS rank`
  + ` FROM public.category_nodes sib WHERE sib.parent_id = node.parent_id AND sib.id <> node.id AND sib.status = 'active'`
  + ` AND EXISTS (SELECT 1 FROM public.category_nodes below JOIN public.products p ON p.home_node_id = below.id`
  + ` WHERE below.path OPERATOR(extensions.<@) sib.path) ORDER BY sib.name COLLATE "C", sib.slug COLLATE "C" LIMIT ${MAX_SIBLINGS}) nearby`
  + ` UNION ALL SELECT top.id, top.related_id, top.name, 'ingredient', 2, top.rank FROM (`
  + `SELECT mp.id, 'ingredient:' || fam.slug AS related_id, fam.display_name AS name,`
  + ` row_number() OVER (PARTITION BY mp.id ORDER BY count(*) DESC, fam.slug COLLATE "C") AS rank`
  + ` FROM mp JOIN chosen ch ON ch.id = mp.id AND ch.kind = 'type' JOIN set_parts sp ON sp.product_id = mp.product_id`
  + ` JOIN public.active_families fam ON fam.slug = sp.slug AND fam.status = 'active'`
  + ` GROUP BY mp.id, fam.slug, fam.display_name) top WHERE top.rank <= ${MAX_INGREDIENTS})`,
  `, related_json AS (SELECT r.id, (array_agg(r.related_id) FILTER (WHERE r.relation = 'parent'))[1] AS parent,`
  + ` json_agg(json_build_object('id', r.related_id, 'name', r.name, 'relation', r.relation) ORDER BY r.ord, r.rank, r.name COLLATE "C") AS related`
  + ` FROM related r GROUP BY r.id)`,
  // A NULL or empty element of a tag or keyword array is skipped. It never fails the collection.
  // Each product gives each tag, keyword and group once, so count(*) counts products, and the
  // counts need no sort.
  `, tag_json AS (SELECT tc.id, json_agg(json_build_object('tag', tc.tag, 'products', tc.products)) AS tags FROM (`
  + `SELECT mp.id, tg.tag, count(*) AS products FROM mp CROSS JOIN LATERAL (SELECT DISTINCT t.tag FROM unnest(mp.tags) AS t(tag)`
  + ` WHERE t.tag IS NOT NULL AND t.tag <> '') AS tg GROUP BY mp.id, tg.tag) tc GROUP BY tc.id)`,
  `, group_ranks AS MATERIALIZED (SELECT gc.id, gc.grp, gc.products,`
  + ` row_number() OVER (PARTITION BY gc.id ORDER BY gc.products DESC, gc.grp COLLATE "C") AS rank FROM (`
  + `SELECT mp.id, g.grp, count(*) AS products FROM mp CROSS JOIN LATERAL (SELECT DISTINCT ${sqlKeywordGroup('k.keyword')} AS grp`
  + ` FROM unnest(mp.keywords) AS k(keyword) WHERE k.keyword IS NOT NULL AND k.keyword <> '') AS g`
  + ` WHERE g.grp <> '' GROUP BY mp.id, g.grp) gc)`,
  // The Worker ranks the vocabulary (rankVocabulary). This statement sends only what the ranking
  // can keep: the most used values of the largest groups, and every value that matches a text.
  `, kept_keywords AS (SELECT r.id, r.keyword, r.products FROM (SELECT kc.id, kc.keyword, kc.grp, kc.products,`
  + ` row_number() OVER (PARTITION BY kc.id, kc.grp ORDER BY kc.products DESC, kc.keyword COLLATE "C") AS rank FROM (`
  + `SELECT mp.id, kw.keyword, ${sqlKeywordGroup('kw.keyword')} AS grp, count(*) AS products FROM mp`
  + ` CROSS JOIN LATERAL (SELECT DISTINCT k.keyword FROM unnest(mp.keywords) AS k(keyword) WHERE k.keyword IS NOT NULL AND k.keyword <> '') AS kw`
  + ` GROUP BY mp.id, kw.keyword) kc) r`
  + ` LEFT JOIN group_ranks gr ON gr.id = r.id AND gr.grp = r.grp AND gr.rank <= $5`
  + ` WHERE (gr.id IS NOT NULL AND r.rank <= $5) OR ${sqlKeywordHit('r.keyword')})`,
  `, group_json AS (SELECT gr.id, json_agg(json_build_object('group', gr.grp, 'products', gr.products)) AS groups`
  + ` FROM group_ranks gr WHERE gr.rank <= $5 GROUP BY gr.id)`,
  `, keyword_json AS (SELECT kk.id, json_agg(json_build_object('keyword', kk.keyword, 'products', kk.products)) AS keywords`
  + ` FROM kept_keywords kk GROUP BY kk.id)`,
  `SELECT coalesce(json_agg(json_build_object(`
  + `'id', ch.id, 'parent', rj.parent,`
  + ` 'catalog', json_build_object('products', coalesce(st.products, 0), 'brands', coalesce(st.brands, 0),`
  + ` 'price_inr', CASE WHEN st.price_min IS NULL THEN NULL`
  + ` ELSE json_build_object('min', st.price_min, 'median', st.price_median, 'max', st.price_max) END),`
  + ` 'fields', coalesce(fj.fields, '[]'), 'criteria', coalesce(cj.criteria, '[]'), 'related', coalesce(rj.related, '[]'),`
  + ` 'tags', coalesce(tj.tags, '[]'), 'groups', coalesce(gj.groups, '[]'), 'keywords', coalesce(kj.keywords, '[]'))), '[]') AS context`
  + ` FROM chosen ch LEFT JOIN stats st ON st.id = ch.id LEFT JOIN field_json fj ON fj.id = ch.id LEFT JOIN criteria_json cj ON cj.id = ch.id`
  + ` LEFT JOIN related_json rj ON rj.id = ch.id LEFT JOIN tag_json tj ON tj.id = ch.id LEFT JOIN group_json gj ON gj.id = ch.id`
  + ` LEFT JOIN keyword_json kj ON kj.id = ch.id`,
].join('\n');

/** The context statement: catalog, fields, criteria, related and vocabulary counts of the collections that passed. */
export function buildContextQuery(passed: readonly Pick<ChannelCounts, 'id' | 'kind'>[], texts: readonly string[]): SqlQuery {
  const codes = passed.map(({ id }) => id.slice(id.indexOf(':') + 1));
  const words = unique(texts.flatMap((text) => text.split(' ')));
  return {
    text: CONTEXT_SQL,
    values: [passed.map(({ id }) => id), passed.map(({ kind }) => kind), codes, texts, CONTEXT_THRESHOLDS.max_keyword_values, words],
  };
}

// ── Parsing the rows ──

const Count = z.coerce.number().int().min(0);
const ChannelRow = z.object({
  query_matches: Count,
  collections: z.array(z.object({
    id: z.string(), kind: CollectionKind, name: z.string(), description: z.string(),
    exact: z.boolean(), fuzzy: z.number().min(0).max(1), word: z.boolean(), members: Count, matched: Count,
  })),
});
const ContextRow = z.object({
  id: z.string(),
  parent: z.string().nullable(),
  catalog: CollectionContext.shape.catalog,
  fields: z.array(z.unknown()),
  criteria: z.array(z.unknown()),
  related: z.array(z.unknown()),
  tags: z.array(z.unknown()),
  groups: z.array(z.unknown()),
  keywords: z.array(z.unknown()),
});
export type ContextRow = z.infer<typeof ContextRow>;
const TagCount = z.object({ tag: z.string().min(1), products: Count });
const GroupCount = z.object({ group: z.string().min(1), products: Count });
const KeywordCount = z.object({ keyword: z.string().min(1), products: Count });

/** Each entry parses on its own. A bad entry drops itself, not its collection. */
export function each<T>(schema: z.ZodType<T>, values: readonly unknown[]): T[] {
  return values.flatMap((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

/** The rows of the context statement by collection id. A row that does not parse is left out. */
export function contextRows(raw: unknown): Map<string, ContextRow> {
  return new Map(each(ContextRow, Array.isArray(raw) ? raw : []).map((row) => [row.id, row]));
}

function toContext(scored: Scored, row: ContextRow, texts: readonly string[]): unknown {
  return {
    collection: { id: scored.id, kind: scored.kind, name: scored.name, description: scored.description, ...(row.parent ? { parent: row.parent } : {}) },
    score: round3(scored.score),
    match: { name: scored.name_match, name_score: round3(scored.name_score), product_score: round3(scored.product_score), matched_products: scored.matched },
    catalog: row.catalog,
    fields: each(ContextField, row.fields),
    criteria: each(ContextCriterion, row.criteria),
    related: each(Related, row.related),
    vocabulary: rankVocabulary({ tags: each(TagCount, row.tags), groups: each(GroupCount, row.groups), keywords: each(KeywordCount, row.keywords) }, texts),
  };
}

/** The context of one collection from its scores and its context row, or null when there is no row or it does not parse. */
export function collectionContext(scored: Scored, row: ContextRow | undefined, texts: readonly string[]): CollectionContext | null {
  if (row === undefined) return null;
  const parsed = CollectionContext.safeParse(toContext(scored, row, texts));
  return parsed.success ? parsed.data : null;
}

const best = (scored: readonly Scored[], key: 'score' | 'name_score' | 'product_score') => round3(Math.max(0, ...scored.map((s) => s[key])));

type Run = { scored: Scored[]; failures: number; reason: 'timeout' | 'invalid_rows' | null };

/**
 * Every collection that passes the cut, best first, with its context. With none, the outcome is
 * no_match and up to 3 near misses. When the budget runs out, or when no passed collection has a
 * readable context row, the outcome is degraded with no collections. Any other query error
 * propagates for the dispatcher to map. One `category_context` log event per call, with numbers
 * only (node 07 spec 13).
 */
export async function getCategoryContext(db: CatalogDb, input: CategoryContextInput, now: () => number = Date.now): Promise<CategoryContextResult> {
  const started = now();
  const texts = lookupTexts(input);
  const run: Run = { scored: [], failures: 0, reason: null };
  let result: CategoryContextResult | undefined;
  try {
    result = texts.length === 0 ? noMatch() : await inReadOnlyTransaction(db, STATEMENT_TIMEOUT_MS, () => rank(db, input, texts, run, () => started + STATEMENT_TIMEOUT_MS - now()));
    return result;
  } catch (err) {
    if (!(err instanceof CatalogQueryError && err.kind === 'timeout')) throw err;
    run.reason = 'timeout';
    result = degraded();
    return result;
  } finally {
    const top = best(run.scored, 'score');
    logEvent('category_context', {
      outcome: result?.outcome ?? 'error',
      count: result?.collections.length ?? 0,
      best_score: top,
      cut_score: round3(Math.max(CONTEXT_THRESHOLDS.floor, CONTEXT_THRESHOLDS.share_of_best * top)),
      name_top_score: best(run.scored, 'name_score'),
      product_top_score: best(run.scored, 'product_score'),
      failures: run.failures,
      reason: run.reason,
      duration_ms: now() - started,
    });
  }
}

/**
 * get_category_context as a chat tool: the adapter from the model input. A parse failure returns its
 * errors to the model, as find_products does, and logs the code invalid_args.
 */
export async function runCategoryContext(db: CatalogDb, input: unknown, now: () => number = Date.now): Promise<CategoryContextResult | { errors: ArgError[] }> {
  const parsed = parseCategoryContextArgs(input);
  if (parsed.ok) return getCategoryContext(db, parsed.value, now);
  logEvent('category_context', { outcome: 'invalid_args', count: 0, failures: parsed.errors.length, reason: 'invalid_args' });
  return { errors: parsed.errors };
}

const noMatch = (): CategoryContextResult => ({ outcome: 'no_match', collections: [], near_misses: [] });
const degraded = (): CategoryContextResult => ({ outcome: 'degraded', collections: [], near_misses: [] });

async function rank(db: CatalogDb, input: CategoryContextInput, texts: readonly string[], run: Run, left: () => number): Promise<CategoryContextResult> {
  const [row] = await db.query(buildChannelQuery(texts, productTerms(input)));
  const channels = ChannelRow.parse(row);
  run.scored = channels.collections.map((counts) => scoreCollection(counts, channels.query_matches));
  const { passed, near_misses } = cutCollections(run.scored);
  if (passed.length === 0) {
    const misses = each(NearMiss, near_misses.map((s) => ({ id: s.id, kind: s.kind, name: s.name, score: round3(s.score) })));
    return { outcome: 'no_match', collections: [], near_misses: misses };
  }
  // The context statement gets only the time that the channel statement left.
  const remaining = Math.floor(left());
  if (remaining < 1) throw new CatalogQueryError('timeout', 'the context budget ran out before the context statement');
  await db.query(statementTimeout(remaining));
  const [contextRow] = await db.query<{ context: unknown }>(buildContextQuery(passed, texts));
  const rows = contextRows(contextRow?.context);
  const collections = passed.flatMap((s) => {
    const context = collectionContext(s, rows.get(s.id), texts);
    if (context !== null) return [context];
    run.failures += 1;
    return [];
  });
  if (collections.length > 0) return { outcome: 'matches', collections, near_misses: [] };
  run.reason = 'invalid_rows';
  return degraded();
}
