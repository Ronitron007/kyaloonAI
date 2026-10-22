// find_products (RealDose design 2026-10-21-find-products-mvp, `mvp.find_products`). The model
// sends a plan: collections, constraints on context fields, conditions, product words, an objective
// and tilts. Code reads the context of the chosen collections again and checks the plan against
// it. Then the pool statement returns what the rank needs for each product of the pool, and the
// answer core decides in TypeScript: the typed values, the lanes and the rank (`mvp.typed_values`,
// `mvp.price`). The card statement then reads the card data of the top 20 only.
//
// Code narrows, checks stated values and counts. It never judges a condition: the evidence search
// only finds rows for the model to judge in publish_answer, and a product with no row for a
// condition stays in the pool (RealDose invariant 11). Every product that leaves gets a counted
// reason with its kind (#46 review, find.must_text_silent_drop and find.data_gap_reads_as_no_fit).
//
// All statements run in one read-only transaction with one snapshot and one budget of 2 s. The
// tool stores nothing: the dispatcher stores the result in the chat under its find_id.

import { z } from 'zod/v4';
import { buildCard, cardEvidence, type EvidenceHit } from '../answer/card';
import { round3 } from '../answer/context_rank';
import { applyTilts, checkPlan } from '../answer/plan';
import { toFindProductsResult } from '../answer/result';
import {
  AttributeCode, CollectionId, CriterionCode, parseFindProductsArgs, ProductId, UnitCode, type ArgError, type FindId, type FindProductsArgs,
  type Tilt,
} from '../answer/schema';
import {
  Card, CollectionKind, MAX_CARDS, MAX_CONDITION_ROWS, Shape, type CategoryContext, type ConstraintResult, type FactState, type FindResult, type LeftOut,
  type ResolvedRequest, type Via,
} from '../answer/stored';
import { ATTRIBUTE_SOURCES, checkTyped, isPackPrice, rankNumber, typedValue, type AttributeRow, type QuantityRow, type Typed } from '../answer/typed';
import type { FindProductsResult, Hit, SearchProfile } from '../answer/types';
import { logEvent } from '../llm/log';
import { buildContextQuery, collectionContext, COLLECTIONS_SQL, contextRows, each } from './category_context';
import { CatalogQueryError, inReadOnlyTransaction, statementTimeout, type CatalogDb, type SqlQuery } from './db';
import { membersCtes } from './members';
import { packOf, priceOf, RETAILER, type PackRow, type PriceRow } from './price';

/** All statements of one call share this time (`mvp.find_products`, limits). After it, the find did not complete. */
export const FIND_TIMEOUT_MS = 2_000;

// The profile adds no constraint in the MVP: the diet and allergen fields left the schema on 2026-10-19.
const NO_PROFILE: SearchProfile = { populations: [], dietary_preferences: [], allergies: [] };

// How a collection holds its members (src/catalog/members.ts).
const VIA: Record<CollectionKind, Via> = { type: 'type', ingredient: 'defining', combo: 'set', brand: 'brand' };

type Reason = Pick<LeftOut, 'reason' | 'kind'>;

/**
 * The reasons of left_out. The answer card shows them to the shopper, so they name a collection or
 * an attribute by its name (#46 review, find.left_out_shows_codes). A word miss is not_checked: the
 * product can state the thing in other words, such as "KSM-66" for "KSM66". Code cannot verify it,
 * and "cannot verify" stays apart from "does not match" (RealDose invariant 11).
 */
export const LEFT_OUT = {
  notIn: (collection: string): Reason => ({ reason: `not in ${collection}`, kind: 'checked' }),
  noHome: { reason: 'category not known yet', kind: 'not_checked' },
  noTextMatch: { reason: 'does not match the search words', kind: 'not_checked' },
  notGraded: { reason: 'not graded', kind: 'not_checked' },
  fails: (label: string): Reason => ({ reason: `fails the ${label} check`, kind: 'checked' }),
  belowTop: { reason: `ranked below the top ${MAX_CARDS}`, kind: 'not_checked' },
  invalid: { reason: 'invalid catalog data', kind: 'not_checked' },
} as const satisfies Record<string, Reason | ((name: string) => Reason)>;

const searchLines = (conditions: ResolvedRequest['conditions']) =>
  conditions.flatMap((condition, cond) => condition.search.map((line) => ({ cond, line })));

// ── The plan statement ──

/**
 * The id, kind, name and description of each chosen collection that is active, the count of the
 * words that the search can use in the text, and the query of each condition. A condition is one
 * tsquery: each search line is one phraseto_tsquery, and the lines join with OR. A line of short
 * common words only gives an empty query, and the condition leaves it out. The later statements
 * take each query as a constant, so the planner can read its words in the statistics of the index.
 */
export function buildPlanQuery(args: Pick<FindProductsArgs, 'collections' | 'text' | 'conditions'>): SqlQuery {
  const lines = searchLines(args.conditions);
  return {
    text: `WITH cols AS (${COLLECTIONS_SQL}) SELECT json_build_object('collections', coalesce((SELECT json_agg(json_build_object(`
      + `'id', c.id, 'kind', c.kind, 'name', c.name, 'description', coalesce(c.description, '')) ORDER BY c.id COLLATE "C")`
      + ` FROM cols c WHERE c.id = ANY ($1::text[])), '[]'),`
      + ` 'text_words', CASE WHEN $2::text IS NULL THEN NULL ELSE numnode(plainto_tsquery('english', $2::text)) END,`
      + ` 'conditions', coalesce((SELECT json_agg(json_build_object('cond', x.cond, 'words', x.words, 'query', x.query) ORDER BY x.cond) FROM (`
      + `SELECT l.cond, sum(numnode(l.tq)) AS words, string_agg(CASE WHEN numnode(l.tq) > 0 THEN '(' || l.tq::text || ')' END, ' | ' ORDER BY l.n) AS query`
      + ` FROM (SELECT u.cond, u.n, phraseto_tsquery('english', u.line) AS tq FROM unnest($3::int[], $4::text[]) WITH ORDINALITY AS u(cond, line, n)) l`
      + ` GROUP BY l.cond) x), '[]')) AS plan`,
    values: [[...new Set(args.collections.map(({ id }) => id))], args.text?.query ?? null, lines.map(({ cond }) => cond), lines.map(({ line }) => line)],
  };
}

const NamedCollection = z.object({ id: CollectionId, kind: CollectionKind, name: z.string().min(1), description: z.string() });
type NamedCollection = z.infer<typeof NamedCollection>;
const PlanRow = z.object({
  collections: z.array(z.unknown()),
  text_words: z.number().int().min(0).nullable(),
  conditions: z.array(z.object({ cond: z.number().int().min(0), words: z.coerce.number().int().min(0), query: z.string().min(1).nullable() })),
});

/** The tsquery of each condition, as text, by its place in the request. */
export type ConditionQueries = ReadonlyMap<number, string>;

/** The plan errors of a text or a condition that has no word that the search can use. They would find nothing. */
function wordErrors(args: Pick<FindProductsArgs, 'text' | 'conditions'>, plan: z.infer<typeof PlanRow>): ArgError[] {
  const errors: ArgError[] = [];
  if (args.text !== null && plan.text_words === 0) {
    errors.push({ path: '/text/query', message: `"${args.text.query}" has no word that the search can use. Write product words, such as a name, a form or an ingredient.` });
  }
  args.conditions.forEach((condition, cond) => {
    const words = plan.conditions.find((entry) => entry.cond === cond)?.words ?? 0;
    if (words === 0) {
      errors.push({
        path: `/conditions/${cond}/search`,
        message: `The search lines of "${condition.id}" have no word that the search can use. Write the words that a label states, such as "sucralose" or "lab tested".`,
      });
    }
  });
  return errors;
}

// find_products reads the context with no message, so no collection has a score or a name match.
const unscored = (named: NamedCollection) => ({
  ...named, exact: false, fuzzy: 0, word: false, members: 0, matched: 0, name_match: null, name_score: 0, product_score: 0, score: 0,
});

// ── The pool statement ──

/**
 * What the rank needs for each product of the pool. A product joins when it is a member of every
 * must collection. With no must collection, it joins when it is a member of a prefer collection.
 * With no collection, it joins when its search_vector matches the text. A mentioned product always
 * joins. A must text removes the products that it does not match. A member of one must collection
 * that another must collection does not hold leaves with the first collection that it misses, in
 * request order. When it lacks the data of that collection's rule, code could not check it: no home
 * node for a type, no grading set for an ingredient or a combo. The grading set comes from the
 * criterion rows (src/catalog/members.ts), so a v3 product with no grading set has no criterion row,
 * and it leaves as invalid catalog data. A product with no v3 eval leaves as not graded (#58 verify,
 * verify.zero_rows).
 *
 * A product of the pool with no v3 eval leaves as not graded, as a count only. Each v3 product
 * comes back with its collections, final score, text match, criterion rows, the quantity rows of
 * the request's attributes, the price when the request reads an offer attribute, and the must
 * conditions that at least one of its evidence rows matches.
 *
 * Each must condition gives one match set: the evals with at least one evidence row that matches
 * the query of the condition. The statement reads each set once, through the index evidence_search,
 * and the pool probes it with a hash. The query is a constant, so the planner reads its words in the
 * statistics of the index. A search line with two or more words that the search can use is a
 * phrase: the index finds the rows that hold each word, and PostgreSQL makes the tsvector of each
 * such row again to check the order. That check costs the most time when the words are common. A
 * set of the evals of the pool only was slower at the scale of the design. Only the card statement
 * ranks rows.
 */
function poolSql(mustConditions: number): string {
  const hits = Array.from({ length: mustConditions }, (_, i) => `, hit${i} AS MATERIALIZED (SELECT DISTINCT e.eval_id FROM public.evidence e`
    + ` WHERE to_tsvector('english', e.body) @@ $${8 + i}::tsquery)`);
  const hitList = Array.from({ length: mustConditions }, (_, i) => `CASE WHEN g.eval_id IN (SELECT h.eval_id FROM hit${i} h) THEN ($7::int[])[${i + 1}] END`);
  return [
    `WITH req AS (SELECT r.id, r.need, r.ord, split_part(r.id, ':', 1) AS kind, substr(r.id, strpos(r.id, ':') + 1) AS code`
    + ` FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS r(id, need, ord))`,
    `, ${membersCtes('req').join(', ')}`,
    `, words AS (SELECT CASE WHEN $3::text IS NULL THEN NULL ELSE plainto_tsquery('english', $3::text) END AS tq)`,
    `, held AS (SELECT m.product_id, array_agg(r.ord) AS ords FROM members m JOIN req r ON r.id = m.id GROUP BY m.product_id)`,
    `, base AS (SELECT h.product_id, h.ords FROM held h WHERE EXISTS (SELECT 1 FROM req r WHERE r.ord = ANY (h.ords)`
    + ` AND r.need = CASE WHEN EXISTS (SELECT 1 FROM req x WHERE x.need = 'must') THEN 'must' ELSE 'prefer' END)`
    + ` UNION ALL SELECT p.id, '{}'::bigint[] FROM public.products p CROSS JOIN words w`
    + ` WHERE NOT EXISTS (SELECT 1 FROM req) AND w.tq IS NOT NULL AND p.search_vector @@ w.tq)`,
    `, judged AS (SELECT b.product_id, b.ords, p.home_node_id, p.search_vector, g.set_key IS NOT NULL AS graded, p.current_eval_id IS NOT NULL AS evaluated,`
    + ` (SELECT min(r.ord) FROM req r WHERE r.need = 'must' AND NOT (r.ord = ANY (b.ords))) AS miss`
    + ` FROM base b JOIN public.products p ON p.id = b.product_id LEFT JOIN current_sets g ON g.product_id = b.product_id)`,
    `, found AS (SELECT DISTINCT ON (f.product_id) f.product_id, f.ords, f.ord, f.left_at FROM (`
    + `SELECT j.product_id, j.ords, j.miss AS ord, CASE`
    + ` WHEN j.miss IS NOT NULL THEN CASE WHEN r.kind = 'type' AND j.home_node_id IS NULL THEN 'no_home'`
    + ` WHEN r.kind IN ('ingredient', 'combo') AND NOT j.graded THEN CASE WHEN j.evaluated THEN 'invalid' ELSE 'not_graded' END ELSE 'not_in' END`
    + ` WHEN $4::text = 'must' AND EXISTS (SELECT 1 FROM req) AND NOT coalesce(j.search_vector @@ (SELECT w.tq FROM words w), false) THEN 'no_text'`
    + ` END AS left_at FROM judged j LEFT JOIN req r ON r.ord = j.miss`
    + ` UNION ALL SELECT p.id, coalesce((SELECT h.ords FROM held h WHERE h.product_id = p.id), '{}'), NULL, NULL`
    + ` FROM public.products p WHERE p.id = ANY ($5::uuid[])) f ORDER BY f.product_id, f.left_at NULLS FIRST)`,
    `, kept AS MATERIALIZED (SELECT f.product_id, f.ords, p.search_vector, pe.id AS eval_id, pe.final_score`
    + ` FROM found f JOIN public.products p ON p.id = f.product_id LEFT JOIN public.product_evals pe ON pe.id = p.current_eval_id`
    + ` WHERE f.left_at IS NULL)`,
    `, graded AS MATERIALIZED (SELECT k.product_id, k.ords, k.search_vector, k.eval_id, k.final_score FROM kept k WHERE k.eval_id IS NOT NULL)`,
    ...hits,
    // The request's attributes, and every offer attribute, so code can find the one that the card price fills.
    `, attrs AS MATERIALIZED (SELECT a.key, a.label, a.shape, a.canonical_unit, a.denominator, a.source FROM public.attributes a`
    + ` WHERE a.status = 'active' AND (a.key = ANY ($6::text[]) OR a.source = 'offer'))`,
    // A fact or a pack attribute reads quantity rows, and an offer attribute reads the price.
    `, needs AS (SELECT EXISTS (SELECT 1 FROM attrs t WHERE t.key = ANY ($6::text[]) AND t.source = 'offer') AS price,`
    + ` coalesce((SELECT array_agg(t.key) FROM attrs t WHERE t.key = ANY ($6::text[]) AND t.source IN ('fact', 'pack')), '{}') AS fact_keys)`,
    `SELECT json_build_object(`
    + `'left', coalesce((SELECT json_agg(json_build_object('reason', x.left_at, 'ord', x.ord, 'count', x.count)) FROM (`
    + `SELECT f.left_at, f.ord, count(*) AS count FROM found f WHERE f.left_at IS NOT NULL GROUP BY f.left_at, f.ord`
    + ` UNION ALL SELECT 'not_graded', NULL, count(*) FROM kept k WHERE k.eval_id IS NULL HAVING count(*) > 0) x), '[]'),`
    + ` 'rows', coalesce((SELECT json_agg(json_build_object('id', g.product_id, 'ords', g.ords, 'final', g.final_score,`
    + ` 'text', CASE WHEN $3::text IS NULL THEN NULL ELSE coalesce(g.search_vector @@ (SELECT w.tq FROM words w), false) END,`
    + ` 'crit', (SELECT json_object_agg(cs.criterion_id, json_build_array(cs.effective_level, cs.pack_weight))`
    + ` FROM public.criterion_scores cs WHERE cs.eval_id = g.eval_id),`
    + ` 'qty', CASE WHEN cardinality((SELECT nd.fact_keys FROM needs nd)) > 0 THEN (SELECT json_agg(json_build_array(e.key, e.num, e.unit, e.status)`
    + ` ORDER BY e.pointer COLLATE "C") FROM public.evidence e WHERE e.eval_id = g.eval_id AND e.key = ANY ((SELECT nd.fact_keys FROM needs nd)::text[])) END,`
    + ` 'hits', ${mustConditions === 0 ? "'{}'::int[]" : `array_remove(ARRAY[${hitList.join(', ')}]::int[], NULL)`},`
    + ` 'price', CASE WHEN cp.product_id IS NULL THEN NULL`
    + ` ELSE json_build_object('price_inr', cp.price_inr, 'status', cp.status, 'is_stale', cp.is_stale, 'observed_at', cp.observed_at) END)`
    + ` ORDER BY g.product_id) FROM graded g LEFT JOIN public.current_prices cp ON (SELECT nd.price FROM needs nd)`
    + ` AND cp.product_id = g.product_id AND cp.retailer_key = '${RETAILER}' AND cp.is_primary), '[]'),`
    + ` 'attributes', coalesce((SELECT json_agg(json_build_object('key', t.key, 'label', t.label, 'shape', t.shape, 'unit', t.canonical_unit,`
    + ` 'denominator', t.denominator, 'source', t.source) ORDER BY t.key COLLATE "C") FROM attrs t), '[]'),`
    + ` 'unfound', coalesce((SELECT json_agg(u.id ORDER BY u.ord) FROM unnest($5::uuid[]) WITH ORDINALITY AS u(id, ord)`
    + ` WHERE NOT EXISTS (SELECT 1 FROM public.products p WHERE p.id = u.id)), '[]')) AS result`,
  ].join('\n');
}

/** The attributes whose typed values the request reads: each constraint's and the objective's. */
function requestKeys(request: Pick<FindProductsArgs, 'constraints' | 'objective'>): AttributeCode[] {
  const keys = request.constraints.map((constraint) => constraint.attribute);
  if (request.objective.kind !== 'best_fit') keys.push(request.objective.attribute);
  return [...new Set(keys)];
}

/** The pool statement of a checked request, with the query of each condition. Only the must conditions take part in the rank. */
export function buildPoolQuery(request: ResolvedRequest, queries: ConditionQueries): SqlQuery {
  const must = request.conditions.flatMap((condition, cond) => {
    const query = queries.get(cond);
    return condition.need === 'must' && query !== undefined ? [{ cond, query }] : [];
  });
  return {
    text: poolSql(must.length),
    values: [
      request.collections.map(({ id }) => id),
      request.collections.map(({ need }) => need),
      request.text?.query ?? null,
      request.text?.need ?? null,
      request.mentions,
      requestKeys(request),
      // The statement names $7 and the queries only when a must condition has a query.
      ...(must.length === 0 ? [] : [must.map(({ cond }) => cond), ...must.map(({ query }) => query)]),
    ],
  };
}

// ── The card statement ──

/**
 * The card data of the shown products, in the order of the rank: name, brand, price, amazon_in
 * listings and their packs, the displayed attributes of the home node with their quantity rows,
 * and the 3 best evidence rows of each condition by ts_rank_cd. Each row gets its tsvector once:
 * OFFSET 0 keeps the planner from putting to_tsvector back into each condition test and each rank.
 */
const CARDS_SQL = [
  `WITH top AS MATERIALIZED (SELECT t.id AS product_id, t.n, p.product_name, p.brand_id, p.home_node_id, p.current_eval_id AS eval_id`
  + ` FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, n) JOIN public.products p ON p.id = t.id)`,
  `, cq AS MATERIALIZED (SELECT c.cond, c.query::tsquery AS tq FROM unnest($2::int[], $3::text[]) AS c(cond, query))`,
  `, shown AS MATERIALIZED (SELECT na.node_id, a.key, a.label, a.shape, a.canonical_unit, a.denominator, a.source FROM public.node_attributes na`
  + ` JOIN public.attributes a ON a.id = na.attribute_id`
  + ` WHERE na.node_id IN (SELECT t.home_node_id FROM top t) AND na.displayed AND na.status = 'active' AND a.status = 'active')`,
  `, listing AS MATERIALIZED (SELECT t.product_id, bl.pack_id FROM top t JOIN public.buy_links bl ON bl.product_id = t.product_id`
  + ` WHERE bl.retailer_key = '${RETAILER}')`,
  `, ranked AS (SELECT cq.cond, t.product_id, e.pointer, e.criterion, e.body, row_number() OVER (PARTITION BY cq.cond, t.product_id`
  + ` ORDER BY ts_rank_cd(v.doc, cq.tq) DESC, e.pointer COLLATE "C") AS n FROM top t JOIN public.evidence e ON e.eval_id = t.eval_id`
  + ` CROSS JOIN LATERAL (SELECT to_tsvector('english', e.body) AS doc OFFSET 0) v JOIN cq ON v.doc @@ cq.tq)`,
  `, hits AS (SELECT r.product_id, json_agg(json_build_object('cond', r.cond, 'pointer', r.pointer, 'criterion', r.criterion, 'body', r.body)`
  + ` ORDER BY r.cond, r.n) AS rows FROM ranked r WHERE r.n <= ${MAX_CONDITION_ROWS} GROUP BY r.product_id)`,
  `, qty AS (SELECT t.product_id, json_agg(json_build_array(e.key, e.num, e.unit, e.status) ORDER BY e.pointer COLLATE "C") AS rows`
  + ` FROM top t JOIN public.evidence e ON e.eval_id = t.eval_id JOIN shown s ON s.node_id = t.home_node_id AND s.key = e.key GROUP BY t.product_id)`,
  `, listing_rows AS (SELECT ls.product_id, json_agg(ls.pack_id ORDER BY ls.pack_id) AS rows FROM listing ls GROUP BY ls.product_id)`,
  `, pack_rows AS (SELECT ls.product_id, json_agg(json_build_object('id', pk.id, 'product_id', pk.product_id, 'quantity', pk.pack_quantity,`
  + ` 'unit', pk.pack_unit) ORDER BY pk.id) AS rows FROM listing ls JOIN public.packs pk ON pk.id = ls.pack_id GROUP BY ls.product_id)`,
  `SELECT json_build_object('rows', coalesce((SELECT json_agg(json_build_object('id', t.product_id, 'name', t.product_name, 'brand', br.name,`
  + ` 'price', (SELECT json_build_object('price_inr', cp.price_inr, 'status', cp.status, 'is_stale', cp.is_stale, 'observed_at', cp.observed_at)`
  + ` FROM public.current_prices cp WHERE cp.product_id = t.product_id AND cp.retailer_key = '${RETAILER}' AND cp.is_primary),`
  + ` 'listings', coalesce(lr.rows, '[]'), 'packs', coalesce(pr.rows, '[]'),`
  + ` 'displayed', coalesce((SELECT json_agg(s.key ORDER BY s.key COLLATE "C") FROM shown s WHERE s.node_id = t.home_node_id), '[]'),`
  + ` 'qty', coalesce(q.rows, '[]'), 'evidence', coalesce(h.rows, '[]')) ORDER BY t.n)`
  + ` FROM top t JOIN public.brands br ON br.id = t.brand_id LEFT JOIN listing_rows lr ON lr.product_id = t.product_id`
  + ` LEFT JOIN pack_rows pr ON pr.product_id = t.product_id LEFT JOIN qty q ON q.product_id = t.product_id`
  + ` LEFT JOIN hits h ON h.product_id = t.product_id), '[]'),`
  + ` 'attributes', coalesce((SELECT json_agg(json_build_object('key', d.key, 'label', d.label, 'shape', d.shape, 'unit', d.canonical_unit,`
  + ` 'denominator', d.denominator, 'source', d.source) ORDER BY d.key COLLATE "C") FROM (SELECT DISTINCT s.key, s.label, s.shape,`
  + ` s.canonical_unit, s.denominator, s.source FROM shown s) d), '[]')) AS result`,
].join('\n');

/** The card statement of the shown products, best first. Every condition gives its evidence rows. */
export function buildCardsQuery(productIds: readonly ProductId[], queries: ConditionQueries): SqlQuery {
  const conditions = [...queries].sort(([a], [b]) => a - b);
  return { text: CARDS_SQL, values: [productIds, conditions.map(([cond]) => cond), conditions.map(([, query]) => query)] };
}

// ── Parsing the rows ──
// Each row and each entry parses on its own (#46 review, find.parse_throws). A product whose own
// fields do not parse leaves as invalid catalog data. An entry that does not parse leaves alone,
// and the result counts it in dropped_rows (#58 review, find.entry_drop_unreported). A criterion
// row is the exception: the fit needs every criterion row of the eval, and a fit of the other rows
// gives their weights more share. So a product with a criterion row that does not parse leaves as
// invalid catalog data, and the row still counts in dropped_rows (#58 verify,
// find.criterion_drop_rescales_fit). The criterion rows of a product also take the weight rules of
// the pack gate, so a row that is not in the database, an extra row or a wrong weight makes the
// product leave the same way, with no dropped row (#58 verify, find.criterion_row_absent_rescales_fit).
// So does a product with no criterion row: it has a v3 eval, so "not graded" would be wrong, and
// "not graded" stays for a product with no v3 eval (#58 verify, verify.fix_round_3.not_graded).

/**
 * The pack gate refuses a pack whose weights do not sum to 1 within this (RealDose checkStructure,
 * through parseStoredPack). The criterion rows copy the pack weights and take the same rule
 * (RealDose decisions.tsv, 2026-10-21), so a stricter rule here would refuse a product of a pack
 * that the gate accepts.
 */
const WEIGHT_SUM_TOLERANCE = 1e-6;
/** The weight rules of the pack gate: each weight is above 0 and at most 1 (RealDose PackUniversalSchema), and the sum is 1. No row sums to 0. */
const weightsPassTheGate = (criteria: readonly { weight: number }[]) =>
  criteria.every(({ weight }) => weight > 0 && weight <= 1)
  && Math.abs(criteria.reduce((sum, { weight }) => sum + weight, 0) - 1) <= WEIGHT_SUM_TOLERANCE;

const Finite = z.number();
const AnyNumber = z.custom<number>((value) => typeof value === 'number');
const Count = z.coerce.number().int().min(0);
const LeftRow = z.object({ reason: z.enum(['not_in', 'no_home', 'no_text', 'not_graded', 'invalid']), ord: z.number().int().min(1).nullable(), count: Count });
const PriceRead = z.object({ price_inr: z.number().nullable(), status: z.string(), is_stale: z.boolean(), observed_at: z.string() });
// A number of a quantity row may be too large for a double. It stays, and its typed value says shape_mismatch.
const QuantityRead = z.tuple([z.string(), AnyNumber.nullable(), z.string().nullable(), z.string().nullable()])
  .transform(([key, num, unit, status]) => ({ key, num, unit, status }));
type QuantityRead = QuantityRow & { key: string };
const CriterionRead = z.tuple([z.string(), z.tuple([Finite, Finite])])
  .transform(([criterion, [level, weight]]) => ({ criterion, level, weight }))
  .pipe(z.object({ criterion: CriterionCode, level: Finite, weight: Finite }));
const HitRead = z.object({ cond: z.number().int().min(0), pointer: z.string().min(1), criterion: z.unknown(), body: z.string().min(1) })
  // A criterion that is no code keeps its row, with no criterion.
  .transform((hit) => ({ ...hit, criterion: CriterionCode.safeParse(hit.criterion).data ?? null }));
const PackRead = z.object({ id: z.string(), product_id: z.string(), quantity: Finite, unit: z.string() });
const AttributeRead = z.object({
  key: AttributeCode,
  label: z.string().min(1),
  shape: Shape,
  unit: UnitCode.nullable(),
  denominator: z.string().nullable(),
  source: z.enum(ATTRIBUTE_SOURCES),
});
const PoolRow = z.object({
  id: ProductId,
  ords: z.array(z.number().int().min(1)),
  final: Finite,
  text: z.boolean().nullable(),
  crit: z.record(z.string(), z.unknown()).nullable(),
  qty: z.array(z.unknown()).nullable(),
  hits: z.array(z.unknown()).nullable(),
  price: PriceRead.nullable(),
});
const PoolResult = z.object({ left: z.array(z.unknown()), rows: z.array(z.unknown()), attributes: z.array(z.unknown()), unfound: z.array(ProductId) });
const CardRow = z.object({
  id: ProductId,
  name: z.string(),
  brand: z.string(),
  price: PriceRead.nullable(),
  listings: z.array(z.unknown()),
  packs: z.array(z.unknown()),
  displayed: z.array(z.unknown()),
  qty: z.array(z.unknown()),
  evidence: z.array(z.unknown()),
});
const CardsResult = z.object({ rows: z.array(z.unknown()), attributes: z.array(z.unknown()) });

/** A product of the pool, with what the rank needs. */
export type PoolProduct = {
  product_id: ProductId;
  /** The places in the request of the collections that hold the product, from 1. */
  ords: number[];
  eval_final: number;
  text_hit: boolean | null;
  criteria: { criterion: CriterionCode; level: number; weight: number }[];
  /** The quantity rows of the request's attributes. */
  quantities: QuantityRead[];
  /** The must conditions, by their place in the request, that an evidence row of the product matches. */
  must_hits: number[];
  /** The price row, when the request reads an offer attribute. */
  price: PriceRow | null;
};

/**
 * What the pool statement returned. `invalid` counts the products whose own fields or criterion
 * rows do not parse, or whose criterion rows are not there or break a weight rule of the pack gate,
 * and `dropped` the entries that do not parse, criterion rows included.
 */
export type Pool = {
  left: z.infer<typeof LeftRow>[];
  rows: PoolProduct[];
  attributes: Map<AttributeCode, AttributeRow>;
  unfound: ProductId[];
  invalid: number;
  dropped: number;
};

/** The card data of one shown product. */
export type CardProduct = {
  product_id: ProductId;
  name: string;
  brand: string;
  price: PriceRow | null;
  listings: (string | null)[];
  packs: PackRow[];
  displayed: AttributeCode[];
  /** The quantity rows of the displayed attributes. */
  quantities: QuantityRead[];
  evidence: { cond: number; pointer: string; criterion: CriterionCode | null; body: string }[];
};

export type CardRows = { rows: Map<ProductId, CardProduct>; attributes: Map<AttributeCode, AttributeRow>; invalid: number; dropped: number };

/** Parses entries one by one, and counts the ones that do not parse. */
function entries() {
  let dropped = 0;
  const some = <T>(schema: z.ZodType<T, unknown>, values: readonly unknown[] | null): T[] => {
    if (values === null) return [];
    const kept = values.flatMap((value) => {
      const parsed = schema.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    });
    dropped += values.length - kept.length;
    return kept;
  };
  return { some, dropped: () => dropped };
}

export function parsePool(raw: unknown): Pool {
  const read = PoolResult.parse(raw);
  const { some, dropped } = entries();
  const rows: PoolProduct[] = [];
  for (const value of read.rows) {
    const row = PoolRow.safeParse(value);
    if (!row.success) continue;
    const { id, ords, final, text, crit, qty, hits, price } = row.data;
    const criterionRows = crit === null ? [] : Object.entries(crit);
    const criteria = some(CriterionRead, criterionRows);
    if (criteria.length < criterionRows.length || !weightsPassTheGate(criteria)) continue;
    rows.push({
      product_id: id, ords, eval_final: final, text_hit: text,
      criteria,
      quantities: some(QuantityRead, qty),
      must_hits: some(z.number().int().min(0), hits),
      price,
    });
  }
  return {
    left: some(LeftRow, read.left),
    rows,
    attributes: new Map(some(AttributeRead, read.attributes).map((row) => [row.key, row])),
    unfound: read.unfound,
    invalid: read.rows.length - rows.length,
    dropped: dropped(),
  };
}

export function parseCards(raw: unknown): CardRows {
  const read = CardsResult.parse(raw);
  const { some, dropped } = entries();
  const rows = new Map<ProductId, CardProduct>();
  for (const value of read.rows) {
    const row = CardRow.safeParse(value);
    if (!row.success) continue;
    rows.set(row.data.id, {
      product_id: row.data.id, name: row.data.name, brand: row.data.brand, price: row.data.price,
      listings: some(z.string().nullable(), row.data.listings),
      packs: some(PackRead, row.data.packs),
      displayed: some(z.string().pipe(AttributeCode), row.data.displayed),
      quantities: some(QuantityRead, row.data.qty),
      evidence: some(HitRead, row.data.evidence),
    });
  }
  return {
    rows,
    attributes: new Map(some(AttributeRead, read.attributes).map((row) => [row.key, row])),
    invalid: read.rows.length - rows.size,
    dropped: dropped(),
  };
}

// ── Deciding in TypeScript ──

/** The fit of a product: the mean of the effective levels, weighted by the pack weights after the tilts, over 10. Null when the weights cannot sum to 1. */
export function fitOf(criteria: readonly { criterion: CriterionCode; level: number; weight: number }[], tilts: readonly Tilt[]): number | null {
  if (criteria.length === 0) return null;
  const tilted = applyTilts({ weights: new Map(criteria.map(({ criterion, weight }) => [criterion, weight])), tilts, bounds: new Map() });
  if (!tilted.ok) return null;
  return round3(criteria.reduce((sum, { criterion, level }) => sum + (tilted.weights.get(criterion) ?? 0) * level, 0) / 10);
}

/** A product that can become a card, with its place in the rank. */
export type Candidate = {
  product_id: ProductId;
  lane: 'match' | 'unknown';
  must_hits: number;
  objective: number | null;
  prefer: number;
  fit: number;
  eval_final: number;
  ords: number[];
  constraints: ConstraintResult[];
  /** The typed values of the request's attributes. */
  typed: Map<AttributeCode, Typed>;
};

const LANE_ORDER = { match: 0, unknown: 1 } as const;

/**
 * The rank order (`mvp.find_products`, step Rank): the lane, match first; the count of must
 * conditions with at least one evidence row, high first; the objective, when it names an attribute,
 * with no value last; the prefer score, high first; the fit, high first; the product id.
 */
export function compareRanked(objective: ResolvedRequest['objective']['kind']) {
  const byObjective = (a: number | null, b: number | null) => {
    if (objective === 'best_fit' || a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return objective === 'lowest' ? a - b : b - a;
  };
  return (a: Pick<Candidate, 'lane' | 'must_hits' | 'objective' | 'prefer' | 'fit' | 'product_id'>, b: Pick<Candidate, 'lane' | 'must_hits' | 'objective' | 'prefer' | 'fit' | 'product_id'>): number =>
    LANE_ORDER[a.lane] - LANE_ORDER[b.lane]
    || b.must_hits - a.must_hits
    || byObjective(a.objective, b.objective)
    || b.prefer - a.prefer
    || b.fit - a.fit
    || (a.product_id < b.product_id ? -1 : a.product_id > b.product_id ? 1 : 0);
}

/** The one attribute that the card price fills. With none, or with two or more, no attribute gets it. */
function packPriceOf(attributes: ReadonlyMap<AttributeCode, AttributeRow>): AttributeCode | null {
  const prices = [...attributes.values()].filter(isPackPrice);
  return prices.length === 1 ? (prices[0]?.key ?? null) : null;
}

const kindOf = (id: CollectionId): CollectionKind => CollectionKind.parse(id.slice(0, id.indexOf(':')));

class LeftOutCounts {
  private readonly counts = new Map<string, LeftOut>();

  add(reason: Reason, count: number): void {
    if (count <= 0) return;
    const key = `${reason.kind} ${reason.reason}`;
    this.counts.set(key, { ...reason, count: (this.counts.get(key)?.count ?? 0) + count });
  }

  list(): LeftOut[] {
    return [...this.counts.values()].sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
  }
}

export type Ranking = { candidates: Candidate[]; left: LeftOutCounts; packPrice: AttributeCode | null; attributes: Map<AttributeCode, AttributeRow> };

/**
 * The candidates of a checked request, best first, and the left-out counts so far. A must
 * constraint that fails removes the product, as checked. An unknown keeps it, in the lane unknown.
 * A condition never changes the lane: only the model judges it.
 */
export function rankPool(input: {
  context: CategoryContext;
  request: ResolvedRequest;
  /** The names of the chosen collections, by id. */
  names: ReadonlyMap<string, string>;
  pool: Pool;
  /** The time at which the prices are dated, in ms. */
  now: number;
}): Ranking {
  const { request, pool, names } = input;
  const left = new LeftOutCounts();
  for (const { reason, ord, count } of pool.left) {
    const collection = ord === null ? undefined : request.collections[ord - 1]?.id;
    switch (reason) {
      case 'not_in':
        left.add(collection === undefined ? LEFT_OUT.invalid : LEFT_OUT.notIn(names.get(collection) ?? collection), count);
        break;
      case 'no_home':
        left.add(LEFT_OUT.noHome, count);
        break;
      case 'no_text':
        left.add(LEFT_OUT.noTextMatch, count);
        break;
      case 'not_graded':
        left.add(LEFT_OUT.notGraded, count);
        break;
      case 'invalid':
        left.add(LEFT_OUT.invalid, count);
        break;
    }
  }
  left.add(LEFT_OUT.invalid, pool.invalid);

  const fieldLabels = new Map(input.context.flatMap((entry) => entry.fields.map((field) => [field.code, field.label] as const)));
  const labelOf = (key: AttributeCode) => pool.attributes.get(key)?.label ?? fieldLabels.get(key) ?? key;
  const packPrice = packPriceOf(pool.attributes);
  const needOf = new Map(request.collections.map(({ id, need }) => [id, need]));
  const mustConditions = new Set(request.conditions.flatMap((condition, cond) => (condition.need === 'must' ? [cond] : [])));
  const keys = requestKeys(request);
  const candidates: Candidate[] = [];

  for (const row of pool.rows) {
    const fit = fitOf(row.criteria, request.tilts);
    // Each product of the pool has a v3 eval, so one with no fit has broken criterion rows. A card
    // holds a fit from 0 to 1 and a final score from 0 to 10.
    if (fit === null || !(fit >= 0 && fit <= 1 && row.eval_final >= 0 && row.eval_final <= 10)) {
      left.add(LEFT_OUT.invalid, 1);
      continue;
    }
    const price = priceOf(row.price, input.now);
    const typed = new Map(keys.map((key) => [key, typedValue({
      attribute: pool.attributes.get(key), rows: row.quantities.filter((quantity) => quantity.key === key), price, packPrice,
    })] as const));
    const typedOf = (key: AttributeCode): Typed => typed.get(key) ?? { known: false, reason: 'no_fact' };
    const constraints = request.constraints.map((constraint) => checkTyped(constraint, typedOf(constraint.attribute)));
    const failed = constraints.find((result, i) => request.constraints[i]?.need === 'must' && result.outcome === 'fails');
    if (failed !== undefined) {
      left.add(LEFT_OUT.fails(labelOf(failed.attribute)), 1);
      continue;
    }
    const collections = row.ords.flatMap((ord) => request.collections[ord - 1]?.id ?? []);
    candidates.push({
      product_id: row.product_id,
      lane: constraints.every((result, i) => request.constraints[i]?.need !== 'must' || result.outcome === 'meets') ? 'match' : 'unknown',
      must_hits: new Set(row.must_hits.filter((cond) => mustConditions.has(cond))).size,
      objective: request.objective.kind === 'best_fit' ? null : rankNumber(typedOf(request.objective.attribute)),
      prefer: collections.filter((collection) => needOf.get(collection) === 'prefer').length
        + (request.text?.need === 'prefer' && row.text_hit === true ? 1 : 0)
        + constraints.filter((result, i) => request.constraints[i]?.need === 'prefer' && result.outcome === 'meets').length,
      fit,
      eval_final: row.eval_final,
      ords: row.ords,
      constraints,
      typed,
    });
  }
  return { candidates: candidates.sort(compareRanked(request.objective.kind)), left, packPrice, attributes: pool.attributes };
}

/** The cards of the top candidates from their card data, at most 20, best first. A card that does not parse leaves as invalid catalog data. */
export function buildResult(input: {
  find_id: FindId;
  context: CategoryContext;
  request: ResolvedRequest;
  ranking: Ranking;
  cards: CardRows;
  unfound: ProductId[];
  dropped: number;
  now: number;
}): FindResult {
  const { request, ranking, cards } = input;
  const attributes = new Map([...cards.attributes, ...ranking.attributes]);
  const metas = new Map([...attributes.values()].map(({ key, label, unit }) => [key, unit === null ? { label } : { label, unit }]));
  const top = ranking.candidates.slice(0, MAX_CARDS);
  ranking.left.add(LEFT_OUT.belowTop, ranking.candidates.length - top.length);
  const shown: Card[] = [];
  for (const candidate of top) {
    const data = cards.rows.get(candidate.product_id);
    const card = data === undefined ? null : cardOf(candidate, data, { request, attributes, metas, packPrice: ranking.packPrice, now: input.now });
    if (card === null) ranking.left.add(LEFT_OUT.invalid, 1);
    else shown.push(card);
  }
  return {
    find_id: input.find_id,
    context: input.context,
    request,
    complete: true,
    unfound_mentions: input.unfound,
    ranked: shown.map((card) => ({ card, candidate_blocks: [] })),
    left_out: ranking.left.list(),
    dropped_rows: input.dropped,
  };
}

function cardOf(
  candidate: Candidate,
  data: CardProduct,
  context: { request: ResolvedRequest; attributes: ReadonlyMap<AttributeCode, AttributeRow>; metas: ReadonlyMap<AttributeCode, { label: string; unit?: UnitCode }>; packPrice: AttributeCode | null; now: number },
): Card | null {
  const { request } = context;
  const price = priceOf(data.price, context.now);
  const facts = new Map<AttributeCode, FactState>();
  for (const key of [...request.constraints.map((constraint) => constraint.attribute), ...data.displayed]) {
    const value = candidate.typed.get(key) ?? typedValue({
      attribute: context.attributes.get(key), rows: data.quantities.filter((quantity) => quantity.key === key), price, packPrice: context.packPrice,
    });
    if (value.known) facts.set(key, value.fact);
  }
  const hits: EvidenceHit[] = data.evidence.flatMap(({ cond, pointer, criterion, body }) => {
    const condition = request.conditions[cond];
    return condition === undefined ? [] : [{ condition: condition.id, pointer, criterion, body }];
  });
  const pack = packOf(data.product_id, data.listings, data.packs);
  const hit: Hit = {
    product_id: data.product_id,
    pack_id: pack?.id ?? null,
    lane: candidate.lane,
    reasons: candidate.ords.flatMap((ord) => {
      const collection = request.collections[ord - 1]?.id;
      return collection === undefined ? [] : [{ collection, via: VIA[kindOf(collection)] }];
    }),
    constraints: candidate.constraints,
    health: [],
    candidate_blocks: [],
    price,
  };
  const built = buildCard({
    hit,
    product: { name: data.name, brand: data.brand, pack, fit: candidate.fit, eval_final: candidate.eval_final },
    facts,
    attributes: context.metas,
    request,
    displayed: data.displayed,
    evidence: cardEvidence(hits, request.conditions),
  });
  const card = built.ok ? Card.safeParse(built.card) : null;
  return card?.success === true ? card.data : null;
}

/** The rank and the cards in one step, from both statements. The tool runs the two steps around the card statement. */
export function decide(input: {
  find_id: FindId;
  context: CategoryContext;
  request: ResolvedRequest;
  names: ReadonlyMap<string, string>;
  pool: Pool;
  cards: CardRows;
  now: number;
}): FindResult {
  const ranking = rankPool(input);
  return buildResult({ ...input, ranking, unfound: input.pool.unfound, dropped: input.pool.dropped + input.cards.dropped });
}

// ── The tool ──

export type FindProductsOutput =
  | { ok: true; stored: FindResult; result: FindProductsResult }
  | { ok: false; errors: ArgError[] };

type Run = { reason: 'invalid_args' | 'invalid_plan' | 'timeout' | null; failures: number; graded: number; evidence_rows: number };

/** The time left of the budget as the timeout of the next statement. With no time left, the find did not complete. */
async function nextStatement(db: CatalogDb, left: () => number): Promise<void> {
  const remaining = Math.floor(left());
  if (remaining < 1) throw new CatalogQueryError('timeout', 'the find budget ran out before the next statement');
  await db.query(statementTimeout(remaining));
}

/**
 * find_products: the stored result and the model result, or the parse and plan errors. When the
 * budget runs out, the result does not complete, and its outcome is failure. Any other query error
 * propagates for the dispatcher to map. One `find_products` log event per call, with numbers and
 * fixed codes only.
 */
export async function findProducts(db: CatalogDb, args: unknown, options: { findId: FindId; now?: () => number }): Promise<FindProductsOutput> {
  const now = options.now ?? Date.now;
  const started = now();
  const left = () => started + FIND_TIMEOUT_MS - now();
  const run: Run = { reason: null, failures: 0, graded: 0, evidence_rows: 0 };
  let output: FindProductsOutput | undefined;
  let conditions = 0;
  try {
    const parsed = parseFindProductsArgs(args);
    if (!parsed.ok) {
      run.reason = 'invalid_args';
      output = { ok: false, errors: parsed.errors };
      return output;
    }
    conditions = parsed.value.conditions.length;
    const partial: { context: CategoryContext; request: ResolvedRequest } = { context: [], request: { ...parsed.value, populations: [] } };
    try {
      output = await inReadOnlyTransaction(db, FIND_TIMEOUT_MS, () => find(db, parsed.value, options.findId, started, left, partial, run), true);
    } catch (err) {
      if (!(err instanceof CatalogQueryError && err.kind === 'timeout')) throw err;
      run.reason = 'timeout';
      const stored: FindResult = { find_id: options.findId, ...partial, complete: false, unfound_mentions: [], ranked: [], left_out: [], dropped_rows: 0 };
      output = { ok: true, stored, result: toFindProductsResult(stored) };
    }
    return output;
  } finally {
    const result = output?.ok === true ? output.result : undefined;
    const kinds = (kind: LeftOut['kind']) => result?.left_out.filter((entry) => entry.kind === kind).reduce((sum, entry) => sum + entry.count, 0) ?? 0;
    logEvent('find_products', {
      outcome: result?.outcome ?? run.reason ?? 'error',
      count: result?.cards.length ?? 0,
      graded: run.graded,
      checked: kinds('checked'),
      not_checked: kinds('not_checked'),
      conditions,
      evidence_rows: run.evidence_rows,
      failures: run.failures,
      reason: run.reason,
      duration_ms: now() - started,
    });
  }
}

async function find(
  db: CatalogDb,
  args: FindProductsArgs,
  findId: FindId,
  started: number,
  left: () => number,
  partial: { context: CategoryContext; request: ResolvedRequest },
  run: Run,
): Promise<FindProductsOutput> {
  let named: NamedCollection[] = [];
  let plan: z.infer<typeof PlanRow> = { collections: [], text_words: null, conditions: [] };
  if (args.collections.length > 0 || args.text !== null || args.conditions.length > 0) {
    const [planRow] = await db.query<{ plan: unknown }>(buildPlanQuery(args));
    plan = PlanRow.parse(planRow?.plan);
    named = each(NamedCollection, plan.collections);
  }
  if (named.length > 0) {
    await nextStatement(db, left);
    const [contextRow] = await db.query<{ context: unknown }>(buildContextQuery(named, []));
    const rows = contextRows(contextRow?.context);
    partial.context = named.flatMap((collection) => {
      const context = collectionContext(unscored(collection), rows.get(collection.id), []);
      if (context !== null) return [context];
      run.failures += 1;
      return [];
    });
  }
  const checked = checkPlan({ args, context: partial.context, profile: NO_PROFILE });
  const errors = [...(checked.ok ? [] : checked.errors), ...wordErrors(args, plan)];
  if (!checked.ok || errors.length > 0) {
    run.reason = 'invalid_plan';
    return { ok: false, errors };
  }
  partial.request = checked.request;
  await nextStatement(db, left);
  const queries: ConditionQueries = new Map(plan.conditions.flatMap(({ cond, query }) => (query === null ? [] : [[cond, query] as const])));
  const [poolRow] = await db.query<{ result: unknown }>(buildPoolQuery(checked.request, queries));
  const pool = parsePool(poolRow?.result);
  const names = new Map(named.map(({ id, name }) => [id, name]));
  const ranking = rankPool({ context: partial.context, request: checked.request, names, pool, now: started });
  const top = ranking.candidates.slice(0, MAX_CARDS).map(({ product_id }) => product_id);
  let cards: CardRows = { rows: new Map(), attributes: new Map(), invalid: 0, dropped: 0 };
  if (top.length > 0) {
    await nextStatement(db, left);
    const [cardsRow] = await db.query<{ result: unknown }>(buildCardsQuery(top, queries));
    cards = parseCards(cardsRow?.result);
  }
  const dropped = pool.dropped + cards.dropped;
  const stored = buildResult({
    find_id: findId, context: partial.context, request: checked.request, ranking, cards, unfound: pool.unfound, dropped, now: started,
  });
  run.failures += pool.invalid + cards.invalid + dropped;
  run.graded = pool.rows.length;
  run.evidence_rows = stored.ranked.reduce((sum, { card }) => sum + card.evidence.length, 0);
  return { ok: true, stored, result: toFindProductsResult(stored) };
}
