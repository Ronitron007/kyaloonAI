// find_products (RealDose design 2026-10-21-find-products-mvp, `mvp.find_products`). The model
// sends a plan: collections, constraints on context fields, conditions, product words, an objective
// and tilts. Code reads the context of the chosen collections again and checks the plan against
// it. Then one statement returns the pool and its data as JSON, and the answer core decides in
// TypeScript: the typed values, the lanes, the rank and the cards (`mvp.typed_values`, `mvp.price`).
//
// Code narrows, checks stated values and counts. It never judges a condition: the evidence search
// only finds rows for the model to judge in publish_answer, and a product with no row for a
// condition stays in the pool (RealDose invariant 11). Every product that leaves gets a counted
// reason with its kind (#46 review, find.must_text_silent_drop and find.data_gap_reads_as_no_fit).
//
// All statements run in one read-only transaction with one budget of 2 s. The tool stores
// nothing: the dispatcher stores the result in the chat under its find_id.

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
import { ATTRIBUTE_SOURCES, checkTyped, isPackPrice, rankNumber, typedValue, type AttributeRow, type Typed } from '../answer/typed';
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

// ── The collections statement ──

/** The id, kind, name and description of each chosen collection that is active. */
export function buildCollectionsQuery(ids: readonly string[]): SqlQuery {
  return {
    text: `WITH cols AS (${COLLECTIONS_SQL}) SELECT coalesce(json_agg(json_build_object('id', c.id, 'kind', c.kind, 'name', c.name,`
      + ` 'description', coalesce(c.description, '')) ORDER BY c.id COLLATE "C"), '[]') AS collections FROM cols c WHERE c.id = ANY ($1::text[])`,
    values: [ids],
  };
}

const NamedCollection = z.object({ id: CollectionId, kind: CollectionKind, name: z.string().min(1), description: z.string() });
type NamedCollection = z.infer<typeof NamedCollection>;

// find_products reads the context with no message, so no collection has a score or a name match.
const unscored = (named: NamedCollection) => ({
  ...named, exact: false, fuzzy: 0, word: false, members: 0, matched: 0, name_match: null, name_score: 0, product_score: 0, score: 0,
});

// ── The find statement ──

/**
 * The pool and its data. A product joins when it is a member of every must collection. With no
 * must collection, it joins when it is a member of a prefer collection. With no collection, it
 * joins when its search_vector matches the text. A mentioned product always joins. A must text
 * removes the products that it does not match. A member of one must collection that another must
 * collection does not hold leaves with the first collection that it misses, in request order. When
 * it lacks the data of that collection's rule, code could not check it: no home node for a type,
 * no grading set for an ingredient or a combo.
 *
 * Each product of the pool with no v3 eval leaves as not graded. Each v3 product comes back with
 * its name, brand, final score, price row, amazon_in listings and their packs, criterion rows,
 * displayed attributes, quantity rows, and its best evidence rows for each condition. Each search
 * line of a condition is one phraseto_tsquery, and the lines join with OR. The search reads the
 * expression of the GIN index evidence_search.
 */
const FIND_SQL = [
  `WITH req AS (SELECT r.id, r.need, r.ord, split_part(r.id, ':', 1) AS kind, substr(r.id, strpos(r.id, ':') + 1) AS code`
  + ` FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS r(id, need, ord))`,
  `, ${membersCtes('req').join(', ')}`,
  `, words AS (SELECT CASE WHEN $3::text IS NULL THEN NULL ELSE plainto_tsquery('english', $3::text) END AS tq)`,
  `, held AS (SELECT m.product_id, array_agg(r.ord) AS ords FROM members m JOIN req r ON r.id = m.id GROUP BY m.product_id)`,
  `, base AS (SELECT h.product_id, h.ords FROM held h WHERE EXISTS (SELECT 1 FROM req r WHERE r.ord = ANY (h.ords)`
  + ` AND r.need = CASE WHEN EXISTS (SELECT 1 FROM req x WHERE x.need = 'must') THEN 'must' ELSE 'prefer' END)`
  + ` UNION ALL SELECT p.id, '{}'::bigint[] FROM public.products p CROSS JOIN words w`
  + ` WHERE NOT EXISTS (SELECT 1 FROM req) AND w.tq IS NOT NULL AND p.search_vector @@ w.tq)`,
  `, judged AS (SELECT b.product_id, b.ords, p.home_node_id, p.search_vector, g.set_key IS NOT NULL AS graded,`
  + ` (SELECT min(r.ord) FROM req r WHERE r.need = 'must' AND NOT (r.ord = ANY (b.ords))) AS miss`
  + ` FROM base b JOIN public.products p ON p.id = b.product_id LEFT JOIN current_sets g ON g.product_id = b.product_id)`,
  `, found AS (SELECT DISTINCT ON (f.product_id) f.product_id, f.ords, f.ord, f.left_at FROM (`
  + `SELECT j.product_id, j.ords, j.miss AS ord, CASE`
  + ` WHEN j.miss IS NOT NULL THEN CASE WHEN r.kind = 'type' AND j.home_node_id IS NULL THEN 'no_home'`
  + ` WHEN r.kind IN ('ingredient', 'combo') AND NOT j.graded THEN 'not_graded' ELSE 'not_in' END`
  + ` WHEN $4::text = 'must' AND EXISTS (SELECT 1 FROM req) AND NOT coalesce(j.search_vector @@ (SELECT w.tq FROM words w), false) THEN 'no_text'`
  + ` END AS left_at FROM judged j LEFT JOIN req r ON r.ord = j.miss`
  + ` UNION ALL SELECT p.id, coalesce((SELECT h.ords FROM held h WHERE h.product_id = p.id), '{}'), NULL, NULL`
  + ` FROM public.products p WHERE p.id = ANY ($5::uuid[])) f ORDER BY f.product_id, f.left_at NULLS FIRST)`,
  `, kept AS MATERIALIZED (SELECT f.product_id, f.ords, p.product_name, p.brand_id, p.home_node_id, p.search_vector, pe.id AS eval_id, pe.final_score`
  + ` FROM found f JOIN public.products p ON p.id = f.product_id LEFT JOIN public.product_evals pe ON pe.id = p.current_eval_id`
  + ` WHERE f.left_at IS NULL)`,
  `, cq AS MATERIALIZED (SELECT s.cond, (string_agg('(' || s.tq::text || ')', ' | ' ORDER BY s.n))::tsquery AS tq FROM (`
  + `SELECT l.cond, l.n, phraseto_tsquery('english', l.line) AS tq FROM unnest($7::int[], $8::text[]) WITH ORDINALITY AS l(cond, line, n)) s`
  + ` WHERE numnode(s.tq) > 0 GROUP BY s.cond)`,
  // The search reads the evidence through the GIN index first, and only then keeps the rows of the
  // pool, so its cost follows the rows that match and not the size of the pool.
  `, matched AS MATERIALIZED (SELECT cq.cond, e.eval_id, e.pointer, e.criterion, e.body,`
  + ` ts_rank_cd(to_tsvector('english', e.body), cq.tq) AS rank FROM cq JOIN public.evidence e ON to_tsvector('english', e.body) @@ cq.tq)`,
  `, hits AS MATERIALIZED (SELECT t.cond, t.product_id, t.pointer, t.criterion, t.body, t.n FROM (`
  + `SELECT mt.cond, k.product_id, mt.pointer, mt.criterion, mt.body, row_number() OVER (PARTITION BY mt.cond, k.product_id`
  + ` ORDER BY mt.rank DESC, mt.pointer COLLATE "C") AS n FROM matched mt JOIN kept k ON k.eval_id = mt.eval_id) t`
  + ` WHERE t.n <= ${MAX_CONDITION_ROWS})`,
  `SELECT json_build_object(`
  + `'left', coalesce((SELECT json_agg(json_build_object('reason', x.left_at, 'ord', x.ord, 'count', x.count)) FROM (`
  + `SELECT f.left_at, f.ord, count(*) AS count FROM found f WHERE f.left_at IS NOT NULL GROUP BY f.left_at, f.ord`
  + ` UNION ALL SELECT 'not_graded', NULL, count(*) FROM kept k WHERE k.eval_id IS NULL HAVING count(*) > 0) x), '[]'),`
  + ` 'rows', coalesce((SELECT json_agg(json_build_object('product_id', k.product_id, 'name', k.product_name, 'brand', br.name,`
  + ` 'eval_final', k.final_score,`
  + ` 'collections', coalesce((SELECT json_agg(r.id ORDER BY r.ord) FROM req r WHERE r.ord = ANY (k.ords)), '[]'),`
  + ` 'text_hit', CASE WHEN $3::text IS NULL THEN NULL ELSE coalesce(k.search_vector @@ (SELECT w.tq FROM words w), false) END,`
  + ` 'price', (SELECT json_build_object('price_inr', cp.price_inr, 'status', cp.status, 'is_stale', cp.is_stale, 'observed_at', cp.observed_at)`
  + ` FROM public.current_prices cp WHERE cp.product_id = k.product_id AND cp.retailer_key = '${RETAILER}' AND cp.is_primary),`
  + ` 'listings', coalesce((SELECT json_agg(bl.pack_id ORDER BY bl.pack_id) FROM public.buy_links bl`
  + ` WHERE bl.product_id = k.product_id AND bl.retailer_key = '${RETAILER}'), '[]'),`
  + ` 'packs', coalesce((SELECT json_agg(json_build_object('id', pk.id, 'product_id', pk.product_id, 'quantity', pk.pack_quantity, 'unit', pk.pack_unit)`
  + ` ORDER BY pk.id) FROM public.packs pk WHERE pk.id IN (SELECT bl.pack_id FROM public.buy_links bl`
  + ` WHERE bl.product_id = k.product_id AND bl.retailer_key = '${RETAILER}')), '[]'),`
  + ` 'criteria', coalesce((SELECT json_agg(json_build_object('criterion', cs.criterion_id, 'level', cs.effective_level, 'weight', cs.pack_weight)`
  + ` ORDER BY cs.criterion_id COLLATE "C") FROM public.criterion_scores cs WHERE cs.eval_id = k.eval_id), '[]'),`
  + ` 'displayed', coalesce((SELECT json_agg(a.key ORDER BY a.key COLLATE "C") FROM public.node_attributes na`
  + ` JOIN public.attributes a ON a.id = na.attribute_id AND a.status = 'active'`
  + ` WHERE na.node_id = k.home_node_id AND na.displayed AND na.status = 'active'), '[]'),`
  + ` 'quantities', coalesce((SELECT json_agg(json_build_object('key', e.key, 'num', e.num, 'unit', e.unit, 'status', e.status)`
  + ` ORDER BY e.pointer COLLATE "C") FROM public.evidence e WHERE e.eval_id = k.eval_id AND e.key IS NOT NULL), '[]'),`
  + ` 'evidence', coalesce((SELECT json_agg(json_build_object('cond', t.cond, 'pointer', t.pointer, 'criterion', t.criterion, 'body', t.body)`
  + ` ORDER BY t.cond, t.n) FROM hits t WHERE t.product_id = k.product_id), '[]'))`
  + ` ORDER BY k.product_id) FROM kept k JOIN public.brands br ON br.id = k.brand_id WHERE k.eval_id IS NOT NULL), '[]'),`
  + ` 'attributes', coalesce((SELECT json_agg(json_build_object('key', a.key, 'label', a.label, 'shape', a.shape, 'unit', a.canonical_unit,`
  + ` 'denominator', a.denominator, 'source', a.source) ORDER BY a.key COLLATE "C") FROM public.attributes a WHERE a.status = 'active'`
  + ` AND (a.key = ANY ($6::text[]) OR a.id IN (SELECT na.attribute_id FROM kept k JOIN public.node_attributes na ON na.node_id = k.home_node_id`
  + ` WHERE k.eval_id IS NOT NULL AND na.displayed AND na.status = 'active'))), '[]'),`
  + ` 'unfound', coalesce((SELECT json_agg(u.id ORDER BY u.ord) FROM unnest($5::uuid[]) WITH ORDINALITY AS u(id, ord)`
  + ` WHERE NOT EXISTS (SELECT 1 FROM public.products p WHERE p.id = u.id)), '[]')) AS result`,
].join('\n');

/** The attributes whose typed values the request reads: each constraint's and the objective's. */
function requestKeys(request: Pick<FindProductsArgs, 'constraints' | 'objective'>): AttributeCode[] {
  const keys = request.constraints.map((constraint) => constraint.attribute);
  if (request.objective.kind !== 'best_fit') keys.push(request.objective.attribute);
  return [...new Set(keys)];
}

/** The find statement of a checked request. */
export function buildFindQuery(request: ResolvedRequest): SqlQuery {
  const lines = request.conditions.flatMap((condition, cond) => condition.search.map((line) => ({ cond, line })));
  return {
    text: FIND_SQL,
    values: [
      request.collections.map(({ id }) => id),
      request.collections.map(({ need }) => need),
      request.text?.query ?? null,
      request.text?.need ?? null,
      request.mentions,
      requestKeys(request),
      lines.map(({ cond }) => cond),
      lines.map(({ line }) => line),
    ],
  };
}

// ── Parsing the rows ──

const Count = z.coerce.number().int().min(0);
const LeftRow = z.object({ reason: z.enum(['not_in', 'no_home', 'no_text', 'not_graded']), ord: z.number().int().min(1).nullable(), count: Count });
const PoolRow = z.object({
  product_id: ProductId,
  name: z.string(),
  brand: z.string(),
  eval_final: z.number(),
  collections: z.array(CollectionId),
  text_hit: z.boolean().nullable(),
  price: z.object({ price_inr: z.number().nullable(), status: z.string(), is_stale: z.boolean(), observed_at: z.string() }).nullable(),
  listings: z.array(z.string().nullable()),
  packs: z.array(z.object({ id: z.string(), product_id: z.string(), quantity: z.number(), unit: z.string() })),
  criteria: z.array(z.object({ criterion: CriterionCode, level: z.number(), weight: z.number() })),
  displayed: z.array(z.unknown()),
  quantities: z.array(z.object({ key: z.string(), num: z.number().nullable(), unit: z.string().nullable(), status: z.string().nullable() })),
  evidence: z.array(z.unknown()),
});
type PoolRowRead = z.infer<typeof PoolRow>;
const HitRow = z.object({ cond: z.number().int().min(0), pointer: z.string().min(1), criterion: CriterionCode.nullable(), body: z.string().min(1) });
const AttributeRowSchema = z.object({
  key: AttributeCode,
  label: z.string().min(1),
  shape: Shape,
  unit: UnitCode.nullable(),
  denominator: z.string().nullable(),
  source: z.enum(ATTRIBUTE_SOURCES),
});
const FoundRow = z.object({ left: z.array(z.unknown()), rows: z.array(z.unknown()), attributes: z.array(z.unknown()), unfound: z.array(ProductId) });

export type PoolProduct = Omit<PoolRowRead, 'price' | 'packs' | 'displayed' | 'evidence'> & {
  price: PriceRow | null;
  packs: PackRow[];
  displayed: AttributeCode[];
  evidence: z.infer<typeof HitRow>[];
};

/** What the find statement returned. `invalid` counts the products whose row does not parse, and `dropped` the entries of a row that do not. */
export type Found = {
  left: z.infer<typeof LeftRow>[];
  rows: PoolProduct[];
  attributes: Map<AttributeCode, AttributeRow>;
  unfound: ProductId[];
  invalid: number;
  dropped: number;
};

/** Each row parses on its own (#46 review, find.parse_throws). A bad product leaves as invalid catalog data, and a bad entry drops itself. */
export function parseFound(raw: unknown): Found {
  const read = FoundRow.parse(raw);
  let dropped = 0;
  const some = <T>(schema: z.ZodType<T>, values: readonly unknown[]): T[] => {
    const kept = each(schema, values);
    dropped += values.length - kept.length;
    return kept;
  };
  const rows: PoolProduct[] = [];
  for (const value of read.rows) {
    const row = PoolRow.safeParse(value);
    if (!row.success) continue;
    const displayed = row.data.displayed.flatMap((key) => {
      const code = AttributeCode.safeParse(key);
      if (!code.success) dropped += 1;
      return code.success ? [code.data] : [];
    });
    rows.push({ ...row.data, displayed, evidence: some(HitRow, row.data.evidence) });
  }
  return {
    left: some(LeftRow, read.left),
    rows,
    attributes: new Map(some(AttributeRowSchema, read.attributes).map((row) => [row.key, row])),
    unfound: read.unfound,
    invalid: read.rows.length - rows.length,
    dropped,
  };
}

// ── Deciding in TypeScript ──

/** The fit of a product: the mean of the effective levels, weighted by the pack weights after the tilts, over 10. Null when the weights cannot sum to 1. */
export function fitOf(criteria: readonly { criterion: CriterionCode; level: number; weight: number }[], tilts: readonly Tilt[]): number | null {
  const tilted = applyTilts({ weights: new Map(criteria.map(({ criterion, weight }) => [criterion, weight])), tilts, bounds: new Map() });
  if (!tilted.ok) return null;
  return round3(criteria.reduce((sum, { criterion, level }) => sum + (tilted.weights.get(criterion) ?? 0) * level, 0) / 10);
}

type Ranked = {
  product_id: ProductId;
  lane: 'match' | 'unknown';
  must_hits: number;
  objective: number | null;
  prefer: number;
  fit: number;
  build: () => ReturnType<typeof buildCard>;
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
  return (a: Omit<Ranked, 'build'>, b: Omit<Ranked, 'build'>): number =>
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

export type Decided = { result: FindResult; graded: number; evidence_rows: number };

/**
 * The cards and the left-out counts of a checked request. A must constraint that fails removes the
 * product, as checked. An unknown keeps it, in the lane unknown. A condition never changes the
 * lane: only the model judges it. At most 20 cards, best first.
 */
export function decide(input: {
  find_id: FindId;
  context: CategoryContext;
  request: ResolvedRequest;
  /** The names of the chosen collections, by id. */
  names: ReadonlyMap<string, string>;
  found: Found;
  /** The time at which the prices are dated, in ms. */
  now: number;
}): Decided {
  const { request, found, names } = input;
  const leftOut = new Map<string, LeftOut>();
  const add = (reason: Reason, count: number) => {
    if (count <= 0) return;
    const key = `${reason.kind} ${reason.reason}`;
    leftOut.set(key, { ...reason, count: (leftOut.get(key)?.count ?? 0) + count });
  };
  for (const { reason, ord, count } of found.left) {
    const collection = ord === null ? undefined : request.collections[ord - 1]?.id;
    switch (reason) {
      case 'not_in':
        add(collection === undefined ? LEFT_OUT.invalid : LEFT_OUT.notIn(names.get(collection) ?? collection), count);
        break;
      case 'no_home':
        add(LEFT_OUT.noHome, count);
        break;
      case 'no_text':
        add(LEFT_OUT.noTextMatch, count);
        break;
      case 'not_graded':
        add(LEFT_OUT.notGraded, count);
        break;
    }
  }
  add(LEFT_OUT.invalid, found.invalid);

  const fieldLabels = new Map(input.context.flatMap((entry) => entry.fields.map((field) => [field.code, field.label] as const)));
  const labelOf = (key: AttributeCode) => found.attributes.get(key)?.label ?? fieldLabels.get(key) ?? key;
  const metas = new Map([...found.attributes.values()].map(({ key, label, unit }) => [key, unit === null ? { label } : { label, unit }]));
  const packPrice = packPriceOf(found.attributes);
  const needOf = new Map(request.collections.map(({ id, need }) => [id, need]));
  const mustConditions = request.conditions.filter((condition) => condition.need === 'must').map((condition) => condition.id);
  const ranked: Ranked[] = [];

  for (const row of found.rows) {
    const fit = row.criteria.length === 0 ? null : fitOf(row.criteria, request.tilts);
    if (fit === null) {
      add(LEFT_OUT.notGraded, 1);
      continue;
    }
    const price = priceOf(row.price, input.now);
    const typed = new Map<AttributeCode, Typed>();
    const typedOf = (key: AttributeCode): Typed => {
      const value = typed.get(key) ?? typedValue({
        attribute: found.attributes.get(key), rows: row.quantities.filter((quantity) => quantity.key === key), price, packPrice,
      });
      typed.set(key, value);
      return value;
    };
    const constraints: ConstraintResult[] = request.constraints.map((constraint) => checkTyped(constraint, typedOf(constraint.attribute)));
    const failed = constraints.find((result, i) => request.constraints[i]?.need === 'must' && result.outcome === 'fails');
    if (failed !== undefined) {
      add(LEFT_OUT.fails(labelOf(failed.attribute)), 1);
      continue;
    }
    const lane = constraints.every((result, i) => request.constraints[i]?.need !== 'must' || result.outcome === 'meets') ? 'match' : 'unknown';
    const hits: EvidenceHit[] = row.evidence.flatMap(({ cond, pointer, criterion, body }) => {
      const condition = request.conditions[cond];
      return condition === undefined ? [] : [{ condition: condition.id, pointer, criterion, body }];
    });
    const facts = new Map<AttributeCode, FactState>();
    for (const key of [...request.constraints.map((constraint) => constraint.attribute), ...row.displayed]) {
      const value = typedOf(key);
      if (value.known) facts.set(key, value.fact);
    }
    const pack = packOf(row.product_id, row.listings, row.packs);
    const hit: Hit = {
      product_id: row.product_id,
      pack_id: pack?.id ?? null,
      lane,
      reasons: row.collections.map((collection) => ({ collection, via: VIA[kindOf(collection)] })),
      constraints,
      health: [],
      candidate_blocks: [],
      price,
    };
    ranked.push({
      product_id: row.product_id,
      lane,
      must_hits: mustConditions.filter((id) => hits.some((entry) => entry.condition === id)).length,
      objective: request.objective.kind === 'best_fit' ? null : rankNumber(typedOf(request.objective.attribute)),
      prefer: row.collections.filter((collection) => needOf.get(collection) === 'prefer').length
        + (request.text?.need === 'prefer' && row.text_hit === true ? 1 : 0)
        + constraints.filter((result, i) => request.constraints[i]?.need === 'prefer' && result.outcome === 'meets').length,
      fit,
      build: () => buildCard({
        hit,
        product: { name: row.name, brand: row.brand, pack, fit, eval_final: row.eval_final },
        facts,
        attributes: metas,
        request,
        displayed: row.displayed,
        evidence: cardEvidence(hits, request.conditions),
      }),
    });
  }

  const cards: Card[] = [];
  for (const entry of ranked.sort(compareRanked(request.objective.kind))) {
    const built = entry.build();
    const card = built.ok ? Card.safeParse(built.card) : null;
    if (card?.success === true) cards.push(card.data);
    else add(LEFT_OUT.invalid, 1);
  }
  add(LEFT_OUT.belowTop, cards.length - MAX_CARDS);
  const shown = cards.slice(0, MAX_CARDS);

  return {
    result: {
      find_id: input.find_id,
      context: input.context,
      request,
      complete: true,
      unfound_mentions: found.unfound,
      ranked: shown.map((card) => ({ card, candidate_blocks: [] })),
      left_out: [...leftOut.values()].sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)),
    },
    graded: found.rows.length,
    evidence_rows: shown.reduce((sum, card) => sum + card.evidence.length, 0),
  };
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
      output = await inReadOnlyTransaction(db, FIND_TIMEOUT_MS, () => find(db, parsed.value, options.findId, started, left, partial, run));
    } catch (err) {
      if (!(err instanceof CatalogQueryError && err.kind === 'timeout')) throw err;
      run.reason = 'timeout';
      const stored: FindResult = { find_id: options.findId, ...partial, complete: false, unfound_mentions: [], ranked: [], left_out: [] };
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
  const ids = [...new Set(args.collections.map(({ id }) => id))];
  const named = ids.length === 0 ? [] : each(NamedCollection, await readArray(db, buildCollectionsQuery(ids), 'collections'));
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
  if (!checked.ok) {
    run.reason = 'invalid_plan';
    return { ok: false, errors: checked.errors };
  }
  partial.request = checked.request;
  await nextStatement(db, left);
  const [foundRow] = await db.query<{ result: unknown }>(buildFindQuery(checked.request));
  const found = parseFound(foundRow?.result);
  run.failures += found.invalid + found.dropped;
  const decided = decide({
    find_id: findId,
    context: partial.context,
    request: checked.request,
    names: new Map(named.map(({ id, name }) => [id, name])),
    found,
    now: started,
  });
  run.graded = decided.graded;
  run.evidence_rows = decided.evidence_rows;
  return { ok: true, stored: decided.result, result: toFindProductsResult(decided.result) };
}

async function readArray(db: CatalogDb, query: SqlQuery, column: string): Promise<unknown[]> {
  const [row] = await db.query(query);
  const value = row?.[column];
  return Array.isArray(value) ? value : [];
}
