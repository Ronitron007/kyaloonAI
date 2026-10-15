// get_category_context (retrieval.architecture.category_context). The message and the model's
// product words match collection names and reviewed search aliases: an exact alias first, then
// trigram similarity, then full-text search. Scores compare only inside one tier. Up to 10
// collections come back, best match first, each with the context that the plan call needs.

import { CategoryContext } from '../answer/stored';
import { logEvent } from '../llm/log';
import type { CatalogDb, SqlQuery } from './db';
import { COLLECTION_KINDS, membersCtes } from './members';

const MAX_CONTEXT_COLLECTIONS = 10;
const MAX_SIBLINGS = 10;
const MAX_INGREDIENTS = 5;

export type CategoryContextInput = { message: string; rewrite_terms: readonly string[] };

const SEPARATORS = /[\s\p{P}\p{S}]+/gu;

/** The message and each product word, lowercased, with each run of spaces, punctuation and symbols as one space. */
export function lookupTexts(input: CategoryContextInput): string[] {
  const texts = [input.message, ...input.rewrite_terms].map((text) => text.toLowerCase().replace(SEPARATORS, ' ').trim());
  return [...new Set(texts.filter((text) => text !== ''))];
}

/** Every word of the texts once, as an OR query for to_tsquery. The words hold letters and digits only. */
export function searchWords(texts: readonly string[]): string {
  return [...new Set(texts.flatMap((text) => text.split(' ')))].join(' | ');
}

const SQL = [
  `WITH texts AS (SELECT t FROM unnest($1::text[]) AS t)`,
  `, aliases AS (SELECT CASE WHEN sa.node_slug IS NOT NULL THEN 'type:' || sa.node_slug`
  + ` WHEN sa.family_slug IS NOT NULL THEN 'ingredient:' || sa.family_slug`
  + ` WHEN sa.set_key IS NOT NULL THEN 'combo:' || sa.set_key ELSE 'brand:' || sa.brand_slug END AS id, sa.normalized`
  + ` FROM public.search_aliases sa WHERE sa.status = 'active' AND (sa.reviewed OR sa.source <> 'ai_proposed'))`,
  `, hits AS (`
  + `SELECT al.id, 3 AS tier, 1::float8 AS score FROM aliases al JOIN texts x`
  + ` ON position(' ' || trim(regexp_replace(lower(al.normalized), '[[:space:][:punct:]]+', ' ', 'g')) || ' ' IN ' ' || x.t || ' ') > 0`
  + ` UNION ALL SELECT al.id, 2, greatest(word_similarity(al.normalized, x.t), word_similarity(x.t, al.normalized))::float8`
  + ` FROM aliases al JOIN texts x ON al.normalized <% x.t OR al.normalized %> x.t`
  + ` UNION ALL SELECT col.id, 2, greatest(word_similarity(col.name, x.t), word_similarity(x.t, col.name))::float8`
  + ` FROM public.collections col JOIN texts x ON col.name <% x.t OR col.name %> x.t`
  + ` UNION ALL SELECT col.id, 1, ts_rank(to_tsvector('english', col.name || ' ' || coalesce(col.description, '')), to_tsquery('english', $2))::float8`
  + ` FROM public.collections col WHERE $2 <> ''`
  + ` AND to_tsvector('english', col.name || ' ' || coalesce(col.description, '')) @@ to_tsquery('english', $2))`,
  `, matched AS (SELECT col.id, col.kind, substr(col.id, strpos(col.id, ':') + 1) AS code, col.name, col.description, h.tier, h.score`
  + ` FROM (SELECT DISTINCT ON (id) id, tier, score FROM hits ORDER BY id, tier DESC, score DESC) h`
  + ` JOIN public.collections col ON col.id = h.id ORDER BY h.tier DESC, h.score DESC, h.id LIMIT $3)`,
  `, ${membersCtes('matched', new Set(COLLECTION_KINDS)).join(', ')}`,
  `, stats AS (SELECT m.id, count(*) AS products, count(DISTINCT p.brand_id) AS brands, min(lp.price_inr) AS price_min,`
  + ` percentile_cont(0.5) WITHIN GROUP (ORDER BY lp.price_inr) AS price_median, max(lp.price_inr) AS price_max`
  + ` FROM members m JOIN public.products p ON p.id = m.product_id LEFT JOIN public.llm_products lp ON lp.id = m.product_id`
  + ` GROUP BY m.id)`,
  // A type lists the fields that all leaves of its subtree share. Any other kind lists the fields
  // that all home nodes of its members share.
  `, leaves AS (SELECT s.id, leaf.id AS node_id FROM matched s`
  + ` JOIN public.category_nodes root ON s.kind = 'type' AND root.slug = s.code`
  + ` JOIN public.category_nodes leaf ON leaf.path OPERATOR(extensions.<@) root.path AND leaf.status = 'active'`
  + ` WHERE NOT EXISTS (SELECT 1 FROM public.category_nodes child WHERE child.parent_id = leaf.id)`
  + ` UNION SELECT m.id, p.home_node_id FROM members m JOIN matched s ON s.id = m.id AND s.kind <> 'type'`
  + ` JOIN public.products p ON p.id = m.product_id WHERE p.home_node_id IS NOT NULL)`,
  `, fields AS (SELECT l.id, a.key, a.label, a.shape, a.canonical_unit, a.denominator, a.enum_values,`
  + ` bool_and(na.filterable) AS filterable, bool_and(na.comparable) AS comparable FROM leaves l`
  + ` JOIN public.node_attributes na ON na.node_id = l.node_id AND na.status = 'active' AND (na.filterable OR na.comparable)`
  + ` JOIN public.attributes a ON a.id = na.attribute_id AND a.status = 'active'`
  + ` GROUP BY l.id, a.id HAVING count(*) = (SELECT count(*) FROM leaves other WHERE other.id = l.id))`,
  `, criteria AS (SELECT m.id, cs.criterion_id AS code, round(avg(cs.pack_weight), 4) AS weight FROM members m`
  + ` JOIN public.products p ON p.id = m.product_id JOIN public.criterion_scores cs ON cs.eval_id = p.current_eval_id`
  + ` GROUP BY m.id, cs.criterion_id)`,
  `, related AS (SELECT s.id, 'type:' || parent.slug AS related_id, parent.name, 'parent' AS relation, 0 AS ord, 0::bigint AS rank`
  + ` FROM matched s JOIN public.category_nodes node ON s.kind = 'type' AND node.slug = s.code`
  + ` JOIN public.category_nodes parent ON parent.id = node.parent_id AND parent.status = 'active'`
  + ` UNION ALL SELECT s.id, 'type:' || nearby.slug, nearby.name, 'sibling', 1, 0`
  + ` FROM matched s JOIN public.category_nodes node ON s.kind = 'type' AND node.slug = s.code`
  + ` CROSS JOIN LATERAL (SELECT sib.slug, sib.name FROM public.category_nodes sib`
  + ` WHERE sib.parent_id = node.parent_id AND sib.id <> node.id AND sib.status = 'active'`
  + ` AND EXISTS (SELECT 1 FROM public.category_nodes below JOIN public.products p ON p.home_node_id = below.id`
  + ` WHERE below.path OPERATOR(extensions.<@) sib.path) ORDER BY sib.name LIMIT ${MAX_SIBLINGS}) nearby`
  + ` UNION ALL SELECT x.id, x.related_id, x.name, 'ingredient', 2, x.rank FROM (`
  + `SELECT m.id, col.id AS related_id, col.name, row_number() OVER (PARTITION BY m.id ORDER BY count(*) DESC, col.id) AS rank`
  + ` FROM members m JOIN matched s ON s.id = m.id AND s.kind = 'type' JOIN current_sets g ON g.product_id = m.product_id`
  + ` CROSS JOIN LATERAL unnest(string_to_array(g.set_key, '+')) AS fam(slug)`
  + ` JOIN public.collections col ON col.id = 'ingredient:' || fam.slug GROUP BY m.id, col.id, col.name) x`
  + ` WHERE x.rank <= ${MAX_INGREDIENTS})`,
  `, variants AS (SELECT DISTINCT m.id, replace(k.key, '_', ' ') AS variant FROM members m`
  + ` JOIN public.llm_products lp ON lp.id = m.product_id CROSS JOIN LATERAL jsonb_object_keys(`
  + `CASE WHEN jsonb_typeof(lp.variant_axes) = 'object' THEN lp.variant_axes ELSE '{}'::jsonb END) AS k(key))`,
  `SELECT coalesce(json_agg(json_build_object(`
  + `'collection', jsonb_strip_nulls(jsonb_build_object('id', s.id, 'kind', s.kind, 'name', s.name,`
  + ` 'description', coalesce(s.description, ''),`
  + ` 'parent', (SELECT r.related_id FROM related r WHERE r.id = s.id AND r.relation = 'parent'))),`
  + ` 'catalog', json_build_object('products', coalesce(st.products, 0), 'brands', coalesce(st.brands, 0),`
  + ` 'price_inr', json_build_object('min', coalesce(st.price_min, 0), 'median', coalesce(st.price_median, 0),`
  + ` 'max', coalesce(st.price_max, 0))),`
  + ` 'fields', coalesce((SELECT json_agg(jsonb_strip_nulls(jsonb_build_object('code', fl.key, 'label', fl.label,`
  + ` 'kind', fl.shape, 'unit', fl.canonical_unit, 'per', fl.denominator, 'values', to_jsonb(fl.enum_values),`
  + ` 'filterable', fl.filterable, 'comparable', fl.comparable)) ORDER BY fl.key) FROM fields fl WHERE fl.id = s.id), '[]'),`
  + ` 'criteria', coalesce((SELECT json_agg(json_build_object('code', cr.code, 'weight', cr.weight)`
  + ` ORDER BY cr.weight DESC, cr.code) FROM criteria cr WHERE cr.id = s.id), '[]'),`
  + ` 'related', coalesce((SELECT json_agg(json_build_object('id', r.related_id, 'name', r.name, 'relation', r.relation)`
  + ` ORDER BY r.ord, r.rank, r.name) FROM related r WHERE r.id = s.id), '[]'),`
  + ` 'variants', coalesce((SELECT json_agg(v.variant ORDER BY v.variant) FROM variants v WHERE v.id = s.id), '[]')`
  + `) ORDER BY s.tier DESC, s.score DESC, s.id), '[]') AS context FROM matched s LEFT JOIN stats st ON st.id = s.id`,
].join('\n');

export function buildCategoryContextQuery(texts: readonly string[]): SqlQuery {
  return { text: SQL, values: [texts, searchWords(texts), MAX_CONTEXT_COLLECTIONS] };
}

/** Each entry parses on its own: one malformed vocabulary row drops its own collection, not the context. */
export async function getCategoryContext(db: CatalogDb, input: CategoryContextInput): Promise<CategoryContext> {
  const texts = lookupTexts(input);
  if (texts.length === 0) return [];
  const [row] = await db.query<{ context: unknown }>(buildCategoryContextQuery(texts));
  const entries: unknown[] = Array.isArray(row?.context) ? row.context : [];
  const context: CategoryContext = [];
  for (const entry of entries) {
    const parsed = CategoryContext.element.safeParse(entry);
    if (parsed.success) context.push(parsed.data);
  }
  if (context.length < entries.length) logEvent('category_context_invalid', { count: entries.length - context.length });
  return context;
}
