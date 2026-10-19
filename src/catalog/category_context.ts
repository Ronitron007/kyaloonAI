// get_category_context (RealDose design 2026-10-19-category-context, `context`). The message and
// the model's product words find every collection that probably holds what the shopper wants. Two
// channels score each collection: its names (`context.sources`) and the products that it holds
// (`context.score`). The cut keeps the strong ones, best first (`context.cut`). Each kept
// collection carries the context that the product search needs. The model picks from the list:
// this code ranks and shortlists, it never picks one collection (RealDose invariant 11).
//
// Two statements in one read-only transaction with a statement timeout: the channel counts, then
// the context of the collections that passed. The score and the cut run in TypeScript between them.

import { z } from 'zod/v4';
import {
  CONTEXT_THRESHOLDS, cutCollections, normalizeText, rankVocabulary, round3, scoreCollection, SEPARATOR_RANGES, STRIP_RANGES,
  type ChannelCounts, type Scored,
} from '../answer/context_rank';
import { CollectionContext, CollectionKind, ContextCriterion, ContextField, NearMiss, Related, type CategoryContextResult } from '../answer/stored';
import { logEvent } from '../llm/log';
import { CatalogQueryError, type CatalogDb, type SqlQuery } from './db';
import { membersCtes } from './members';

export type CategoryContextInput = { message: string; rewrite_terms: readonly string[] };

/** The server stops each statement after this time (`context.failures`). The outcome is then degraded. */
export const STATEMENT_TIMEOUT_MS = 750;
const MAX_SIBLINGS = 10;
const MAX_INGREDIENTS = 5;
const LOG_TOP = 10;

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
const pgChar = (code: number) => (code > 0xffff ? `\\U${code.toString(16).padStart(8, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`);
const pgClass = (ranges: readonly (readonly [number, number])[]) => ranges.map(([from, to]) => `${pgChar(Math.max(from, 1))}-${pgChar(to)}`).join('');

export function sqlNormalize(expression: string): string {
  return `btrim(regexp_replace(regexp_replace(lower((${expression}) COLLATE pg_c_utf8),`
    + ` '[${pgClass(STRIP_RANGES)}]', '', 'g'), '[${pgClass(SEPARATOR_RANGES)}]+', ' ', 'g'), ' ')`;
}

/** True in SQL when the normalized phrase appears in one of the lookup texts as whole words. */
const sqlPhraseIn = (phrase: string) => `EXISTS (SELECT 1 FROM texts x WHERE position(' ' || ${phrase} || ' ' IN ' ' || x.t || ' ') > 0)`;

const CHANNEL_SQL = [
  `WITH texts AS (SELECT x.t FROM unnest($1::text[]) AS x(t))`,
  `, terms AS (SELECT plainto_tsquery('english', pt.term) AS tq FROM unnest($3::text[]) AS pt(term))`,
  `, q AS (SELECT DISTINCT p.id FROM terms JOIN public.products p ON p.search_vector @@ terms.tq WHERE numnode(terms.tq) > 0)`,
  `, cols AS (SELECT 'type:' || n.slug AS id, 'type' AS kind, n.slug AS code, n.name, n.description`
  + ` FROM public.category_nodes n WHERE n.status = 'active'`
  + ` UNION ALL SELECT 'ingredient:' || fam.slug, 'ingredient', fam.slug, fam.display_name, ''`
  + ` FROM public.active_families fam WHERE fam.status = 'active'`
  + ` UNION ALL SELECT 'combo:' || aset.key, 'combo', aset.key, aset.name, ''`
  + ` FROM public.active_sets aset WHERE aset.status = 'active' AND aset.name IS NOT NULL`
  + ` UNION ALL SELECT 'brand:' || br.slug, 'brand', br.slug, br.name, '' FROM public.brands br WHERE br.status = 'active')`,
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
  + ` 'word', w.id IS NOT NULL, 'members', coalesce(ct.members, 0), 'matched', coalesce(ct.matched, 0)) ORDER BY c.id), '[]') AS collections`
  + ` FROM cols c LEFT JOIN names nm ON nm.id = c.id LEFT JOIN words w ON w.id = c.id LEFT JOIN counts ct ON ct.id = c.id`
  + ` WHERE nm.exact OR nm.fuzzy >= $4 OR w.id IS NOT NULL OR ct.matched > 0`,
].join('\n');

/** The channel statement: the signals and the counts of every collection that either channel finds. */
export function buildChannelQuery(texts: readonly string[], terms: readonly string[]): SqlQuery {
  return { text: CHANNEL_SQL, values: [texts, searchWords(texts), terms, CONTEXT_THRESHOLDS.name_fuzzy_min] };
}

const CONTEXT_SQL = [
  `WITH chosen AS (SELECT ch.id, ch.kind, ch.code FROM unnest($1::text[], $2::text[], $3::text[]) AS ch(id, kind, code))`,
  `, texts AS (SELECT x.t FROM unnest($4::text[]) AS x(t))`,
  `, ${membersCtes('chosen').join(', ')}`,
  `, stats AS (SELECT m.id, count(*) AS products, count(DISTINCT p.brand_id) AS brands, min(lp.price_inr) AS price_min,`
  + ` percentile_cont(0.5) WITHIN GROUP (ORDER BY lp.price_inr) AS price_median, max(lp.price_inr) AS price_max`
  + ` FROM members m JOIN public.products p ON p.id = m.product_id LEFT JOIN public.llm_products lp ON lp.id = m.product_id`
  + ` GROUP BY m.id)`,
  // A type lists the fields that all leaves of its subtree share. Any other kind lists the fields
  // that all home nodes of its members share.
  `, leaves AS (SELECT ch.id, leaf.id AS node_id FROM chosen ch`
  + ` JOIN public.category_nodes root ON ch.kind = 'type' AND root.slug = ch.code`
  + ` JOIN public.category_nodes leaf ON leaf.path OPERATOR(extensions.<@) root.path AND leaf.status = 'active'`
  + ` WHERE NOT EXISTS (SELECT 1 FROM public.category_nodes child WHERE child.parent_id = leaf.id)`
  + ` UNION SELECT m.id, p.home_node_id FROM members m JOIN chosen ch ON ch.id = m.id AND ch.kind <> 'type'`
  + ` JOIN public.products p ON p.id = m.product_id WHERE p.home_node_id IS NOT NULL)`,
  `, fields AS (SELECT l.id, a.key, a.label, a.shape, a.canonical_unit, a.denominator, a.enum_values,`
  + ` bool_and(na.filterable) AS filterable, bool_and(na.comparable) AS comparable FROM leaves l`
  + ` JOIN public.node_attributes na ON na.node_id = l.node_id AND na.status = 'active' AND (na.filterable OR na.comparable)`
  + ` JOIN public.attributes a ON a.id = na.attribute_id AND a.status = 'active'`
  + ` GROUP BY l.id, a.id HAVING count(*) = (SELECT count(*) FROM leaves other WHERE other.id = l.id))`,
  `, criteria AS (SELECT m.id, cs.criterion_id AS code, round(avg(cs.pack_weight), 4) AS weight FROM members m`
  + ` JOIN public.products p ON p.id = m.product_id JOIN public.criterion_scores cs ON cs.eval_id = p.current_eval_id`
  + ` GROUP BY m.id, cs.criterion_id)`,
  `, related AS (SELECT ch.id, 'type:' || parent.slug AS related_id, parent.name, 'parent' AS relation, 0 AS ord, 0::bigint AS rank`
  + ` FROM chosen ch JOIN public.category_nodes node ON ch.kind = 'type' AND node.slug = ch.code`
  + ` JOIN public.category_nodes parent ON parent.id = node.parent_id AND parent.status = 'active'`
  + ` UNION ALL SELECT ch.id, 'type:' || nearby.slug, nearby.name, 'sibling', 1, 0`
  + ` FROM chosen ch JOIN public.category_nodes node ON ch.kind = 'type' AND node.slug = ch.code`
  + ` CROSS JOIN LATERAL (SELECT sib.slug, sib.name FROM public.category_nodes sib`
  + ` WHERE sib.parent_id = node.parent_id AND sib.id <> node.id AND sib.status = 'active'`
  + ` AND EXISTS (SELECT 1 FROM public.category_nodes below JOIN public.products p ON p.home_node_id = below.id`
  + ` WHERE below.path OPERATOR(extensions.<@) sib.path) ORDER BY sib.name LIMIT ${MAX_SIBLINGS}) nearby`
  + ` UNION ALL SELECT top.id, top.related_id, top.name, 'ingredient', 2, top.rank FROM (`
  + `SELECT m.id, 'ingredient:' || fam.slug AS related_id, fam.display_name AS name,`
  + ` row_number() OVER (PARTITION BY m.id ORDER BY count(*) DESC, fam.slug) AS rank`
  + ` FROM members m JOIN chosen ch ON ch.id = m.id AND ch.kind = 'type' JOIN current_sets g ON g.product_id = m.product_id`
  + ` CROSS JOIN LATERAL unnest(string_to_array(g.set_key, '+')) AS part(slug)`
  + ` JOIN public.active_families fam ON fam.slug = part.slug AND fam.status = 'active'`
  + ` GROUP BY m.id, fam.slug, fam.display_name) top WHERE top.rank <= ${MAX_INGREDIENTS})`,
  `, tag_counts AS (SELECT m.id, tg.tag, count(DISTINCT m.product_id) AS products FROM members m`
  + ` JOIN public.products p ON p.id = m.product_id CROSS JOIN LATERAL unnest(p.tags) AS tg(tag) GROUP BY m.id, tg.tag)`,
  `, keyword_counts AS (SELECT m.id, kw.keyword, split_part(kw.keyword, '-', 1) AS grp, count(DISTINCT m.product_id) AS products`
  + ` FROM members m JOIN public.products p ON p.id = m.product_id CROSS JOIN LATERAL unnest(p.keywords) AS kw(keyword)`
  + ` GROUP BY m.id, kw.keyword)`,
  `, group_counts AS (SELECT m.id, split_part(kw.keyword, '-', 1) AS grp, count(DISTINCT m.product_id) AS products`
  + ` FROM members m JOIN public.products p ON p.id = m.product_id CROSS JOIN LATERAL unnest(p.keywords) AS kw(keyword)`
  + ` GROUP BY m.id, split_part(kw.keyword, '-', 1))`,
  // The Worker ranks the vocabulary (rankVocabulary). This statement sends only the values that
  // the ranking can keep: the most used values of each group, and every value that matches a text.
  `, kept_keywords AS (SELECT r.id, r.keyword, r.products FROM (SELECT k.*,`
  + ` row_number() OVER (PARTITION BY k.id, k.grp ORDER BY k.products DESC, k.keyword COLLATE "C") AS rank FROM keyword_counts k) r`
  + ` WHERE r.rank <= $5 OR ${sqlPhraseIn(sqlNormalize('r.keyword'))}`
  + ` OR ${sqlPhraseIn(sqlNormalize(`substr(r.keyword, strpos(r.keyword, '-') + 1)`))})`,
  `SELECT coalesce(json_agg(json_build_object(`
  + `'id', ch.id,`
  + ` 'parent', (SELECT r.related_id FROM related r WHERE r.id = ch.id AND r.relation = 'parent' LIMIT 1),`
  + ` 'catalog', json_build_object('products', coalesce(st.products, 0), 'brands', coalesce(st.brands, 0),`
  + ` 'price_inr', json_build_object('min', coalesce(st.price_min, 0), 'median', coalesce(st.price_median, 0),`
  + ` 'max', coalesce(st.price_max, 0))),`
  + ` 'fields', coalesce((SELECT json_agg(jsonb_strip_nulls(jsonb_build_object('code', fl.key, 'label', fl.label,`
  + ` 'kind', fl.shape, 'unit', fl.canonical_unit, 'per', fl.denominator, 'values', to_jsonb(fl.enum_values),`
  + ` 'filterable', fl.filterable, 'comparable', fl.comparable)) ORDER BY fl.key) FROM fields fl WHERE fl.id = ch.id), '[]'),`
  + ` 'criteria', coalesce((SELECT json_agg(json_build_object('code', cr.code, 'weight', cr.weight)`
  + ` ORDER BY cr.weight DESC, cr.code) FROM criteria cr WHERE cr.id = ch.id), '[]'),`
  + ` 'related', coalesce((SELECT json_agg(json_build_object('id', r.related_id, 'name', r.name, 'relation', r.relation)`
  + ` ORDER BY r.ord, r.rank, r.name) FROM related r WHERE r.id = ch.id), '[]'),`
  + ` 'tags', coalesce((SELECT json_agg(json_build_object('tag', tc.tag, 'products', tc.products)) FROM tag_counts tc WHERE tc.id = ch.id), '[]'),`
  + ` 'groups', coalesce((SELECT json_agg(json_build_object('group', gc.grp, 'products', gc.products)) FROM group_counts gc WHERE gc.id = ch.id), '[]'),`
  + ` 'keywords', coalesce((SELECT json_agg(json_build_object('keyword', kk.keyword, 'products', kk.products)) FROM kept_keywords kk WHERE kk.id = ch.id), '[]')`
  + `)), '[]') AS context FROM chosen ch LEFT JOIN stats st ON st.id = ch.id`,
].join('\n');

/** The context statement: catalog, fields, criteria, related and vocabulary counts of the collections that passed. */
export function buildContextQuery(passed: readonly Pick<ChannelCounts, 'id' | 'kind'>[], texts: readonly string[]): SqlQuery {
  const codes = passed.map(({ id }) => id.slice(id.indexOf(':') + 1));
  return { text: CONTEXT_SQL, values: [passed.map(({ id }) => id), passed.map(({ kind }) => kind), codes, texts, CONTEXT_THRESHOLDS.max_keyword_values] };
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
  catalog: z.unknown(),
  fields: z.array(z.unknown()),
  criteria: z.array(z.unknown()),
  related: z.array(z.unknown()),
  tags: z.array(z.object({ tag: z.string(), products: Count })),
  groups: z.array(z.object({ group: z.string(), products: Count })),
  keywords: z.array(z.object({ keyword: z.string(), products: Count })),
});
type ContextRow = z.infer<typeof ContextRow>;

/** Each entry parses on its own. A bad field, criterion or related entry drops itself, not its collection. */
function each<T>(schema: z.ZodType<T>, values: readonly unknown[]): T[] {
  return values.flatMap((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

function toContext(scored: Scored, row: ContextRow | undefined, texts: readonly string[]): unknown {
  return {
    collection: { id: scored.id, kind: scored.kind, name: scored.name, description: scored.description, ...(row?.parent ? { parent: row.parent } : {}) },
    score: round3(scored.score),
    match: { name: scored.name_match, name_score: round3(scored.name_score), product_score: round3(scored.product_score), matched_products: scored.matched },
    catalog: row?.catalog ?? { products: 0, brands: 0, price_inr: { min: 0, median: 0, max: 0 } },
    fields: each(ContextField, row?.fields ?? []),
    criteria: each(ContextCriterion, row?.criteria ?? []),
    related: each(Related, row?.related ?? []),
    vocabulary: rankVocabulary({ tags: row?.tags ?? [], groups: row?.groups ?? [], keywords: row?.keywords ?? [] }, texts),
  };
}

const top = (scored: readonly Scored[], key: 'name_score' | 'product_score') =>
  [...scored].filter((s) => s[key] > 0).sort((a, b) => b[key] - a[key] || (a.id < b.id ? -1 : 1)).slice(0, LOG_TOP)
    .map((s) => `${s.id} ${round3(s[key])}`);

const BEGIN: SqlQuery = { text: `BEGIN READ ONLY; SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`, values: [] };
const COMMIT: SqlQuery = { text: 'COMMIT', values: [] };
const ROLLBACK: SqlQuery = { text: 'ROLLBACK', values: [] };

/**
 * Every collection that passes the cut, best first, with its context. With none, the outcome is
 * no_match and up to 3 near misses. A statement timeout gives degraded with no collections. Any
 * other query error propagates for the dispatcher to map. One `category_context` log event per call.
 */
export async function getCategoryContext(db: CatalogDb, input: CategoryContextInput): Promise<CategoryContextResult> {
  const started = Date.now();
  const texts = lookupTexts(input);
  const run = { scored: [] as Scored[], query_matches: 0, invalid: 0 };
  let result: CategoryContextResult | undefined;
  try {
    result = texts.length === 0 ? noMatch() : await inTransaction(db, () => rank(db, input, texts, run));
    return result;
  } catch (err) {
    if (!(err instanceof CatalogQueryError && err.kind === 'timeout')) throw err;
    result = { outcome: 'degraded', collections: [], near_misses: [] };
    return result;
  } finally {
    logEvent('category_context', {
      outcome: result?.outcome ?? 'error',
      duration_ms: Date.now() - started,
      count: result?.collections.length ?? 0,
      query_matches: run.query_matches,
      failures: run.invalid,
      name_top: top(run.scored, 'name_score'),
      product_top: top(run.scored, 'product_score'),
      returned: [
        ...(result?.collections ?? []).map(({ collection, score }) => `${collection.id} ${score}`),
        ...(result?.near_misses ?? []).map(({ id, score }) => `${id} ${score}`),
      ],
    });
  }
}

const noMatch = (): CategoryContextResult => ({ outcome: 'no_match', collections: [], near_misses: [] });

async function inTransaction<T>(db: CatalogDb, work: () => Promise<T>): Promise<T> {
  await db.query(BEGIN);
  try {
    const value = await work();
    await db.query(COMMIT);
    return value;
  } catch (err) {
    await db.query(ROLLBACK).catch(() => undefined);
    throw err;
  }
}

async function rank(
  db: CatalogDb, input: CategoryContextInput, texts: readonly string[], run: { scored: Scored[]; query_matches: number; invalid: number },
): Promise<CategoryContextResult> {
  const [row] = await db.query(buildChannelQuery(texts, productTerms(input)));
  const channels = ChannelRow.parse(row);
  run.query_matches = channels.query_matches;
  run.scored = channels.collections.map((counts) => scoreCollection(counts, channels.query_matches));
  const { passed, near_misses } = cutCollections(run.scored);
  if (passed.length === 0) {
    const misses = each(NearMiss, near_misses.map((s) => ({ id: s.id, kind: s.kind, name: s.name, score: round3(s.score) })));
    return { outcome: 'no_match', collections: [], near_misses: misses };
  }
  const [contextRow] = await db.query<{ context: unknown }>(buildContextQuery(passed, texts));
  const rows = new Map(each(ContextRow, Array.isArray(contextRow?.context) ? contextRow.context : []).map((r) => [r.id, r]));
  const collections = passed.flatMap((s) => {
    const parsed = CollectionContext.safeParse(toContext(s, rows.get(s.id), texts));
    if (!parsed.success) run.invalid += 1;
    return parsed.success ? [parsed.data] : [];
  });
  return collections.length > 0 ? { outcome: 'matches', collections, near_misses: [] } : noMatch();
}
