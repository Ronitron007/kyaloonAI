// find, narrow and rank of find_products (retrieval.architecture.path), then decide. Three reads:
// the vocabulary of the request, one find statement, and the facts of the shown products. SQL
// narrows every candidate and orders them. The src/answer evaluator then checks each shown product
// exactly and builds its card. The evaluator wins when the two differ, and the log records it.
// Every candidate becomes a card or a count in left_out. The judge call makes the final order.

import { z } from 'zod/v4';
import { buildCard, type ProductRow } from '../answer/card';
import type { Implication } from '../answer/check';
import { toPaise } from '../answer/money';
import { AttributeCode, CollectionId, Population, ProductId, UnitCode, type FindId } from '../answer/schema';
import {
  Card, MAX_CARDS, Shape, Via, type CategoryContext, type ConstraintResult, type FactState, type FindResult, type HealthResult, type LeftOut,
  type Price, type ResolvedRequest,
} from '../answer/stored';
import type { Hit } from '../answer/types';
import { logEvent } from '../llm/log';
import type { CatalogDb, SqlQuery } from './db';
import { isCollectionKind, membersCtes } from './members';
import { ATTRIBUTE_SOURCES, constraintResult, factStateOf, flagLinks, leafSql, priceFactOf, type AttributeRow, type FactRow, type Param } from './narrow';

/** The reasons of left_out. SQL and the evaluator count with the same words. */
export const LEFT_OUT = {
  fails: (attribute: string) => `fails ${attribute}`,
  heldFor: (population: string) => `held for ${population}`,
  notGraded: 'not graded',
  notListed: 'no catalog listing',
  belowTop: `ranked below the top ${MAX_CARDS}`,
  invalid: 'invalid catalog data',
} as const;

const AttributeRowSchema = z.object({
  id: z.uuid(),
  key: AttributeCode,
  label: z.string().min(1),
  shape: Shape,
  unit: UnitCode.nullable(),
  many: z.boolean(),
  source: z.enum(ATTRIBUTE_SOURCES),
});

const VocabularySchema = z.object({
  attributes: z.array(AttributeRowSchema),
  implies: z.array(z.object({ diet: z.string(), implies: z.string() })),
});

export type Vocabulary = { attributes: Map<AttributeCode, AttributeRow>; implications: Implication[] };

const FoundRowSchema = z.object({
  product_id: ProductId,
  name: z.string().min(1),
  brand: z.string().min(1),
  lane: z.enum(['match', 'unknown']),
  rank: z.number().int().min(1),
  price_inr: z.number().int().min(0).nullable(),
  price_status: z.string().nullable(),
  fit: z.number().min(0).max(1),
  weighted_mean: z.number(),
  set_key: z.string().min(1),
  leaves: z.array(z.boolean().nullable()),
  reasons: z.array(z.object({ collection: CollectionId, via: Via })),
});
type FoundRow = z.infer<typeof FoundRowSchema>;

const LeftOutSchema = z.object({ reason: z.string().min(1), count: z.number().int().min(0) });
const FoundSchema = z.object({ rows: z.array(z.unknown()), left_out: z.array(LeftOutSchema), unfound: z.array(ProductId) });
export type Found = { rows: FoundRow[]; left_out: LeftOut[]; unfound: ProductId[] };

const FactRowSchema = z.object({
  product_id: ProductId,
  attribute: AttributeCode,
  state: z.enum(['valid', 'stale', 'conflict', 'absent']),
  comparator: z.string().nullable(),
  num: z.number().nullable(),
  num_upper: z.number().nullable(),
  bool: z.boolean().nullable(),
  enum_value: z.string().nullable(),
  set_value: z.array(z.string()).nullable(),
  absent_reason: z.string().nullable(),
  as_of: z.string().min(1),
});

const RuleSchema = z.object({ product_id: ProductId, population: Population, rule: z.enum(['exclude', 'caution', 'clear']), threshold: z.boolean() });
type Rule = z.infer<typeof RuleSchema>;

const DetailSchema = z.object({
  facts: z.array(z.unknown()),
  attributes: z.array(AttributeRowSchema),
  displayed: z.array(z.object({ product_id: ProductId, attribute: AttributeCode })),
  rules: z.array(RuleSchema),
});
export type Detail = {
  facts: Map<ProductId, (FactRow & { product_id: ProductId })[]>;
  attributes: AttributeRow[];
  displayed: Map<ProductId, AttributeCode[]>;
  rules: Rule[];
};

function params(): { values: unknown[]; param: Param } {
  const values: unknown[] = [];
  const param: Param = (value, type) => {
    values.push(value);
    return type === undefined ? `$${values.length}` : `$${values.length}::${type}`;
  };
  return { values, param };
}

function requestKeys(request: ResolvedRequest): AttributeCode[] {
  const keys = request.constraints.map((constraint) => constraint.attribute);
  if (request.objective.kind !== 'best_fit') keys.push(request.objective.attribute);
  return [...new Set(keys)];
}

/** The attributes of the request, every diet flag that an implication names, and the implications. */
export function buildVocabularyQuery(keys: readonly AttributeCode[]): SqlQuery {
  const text = `SELECT json_build_object(`
    + `'attributes', coalesce((SELECT json_agg(json_build_object('id', a.id, 'key', a.key, 'label', a.label, 'shape', a.shape,`
    + ` 'unit', a.canonical_unit, 'many', a.many, 'source', a.source) ORDER BY a.key) FROM public.attributes a`
    + ` WHERE a.status = 'active' AND (a.key = ANY ($1::text[]) OR a.key IN (SELECT 'diet_' || di.diet FROM public.diet_implies di`
    + ` WHERE di.status = 'active' UNION SELECT 'diet_' || di.implies FROM public.diet_implies di WHERE di.status = 'active'))), '[]'),`
    + ` 'implies', coalesce((SELECT json_agg(json_build_object('diet', di.diet, 'implies', di.implies) ORDER BY di.diet, di.implies)`
    + ` FROM public.diet_implies di WHERE di.status = 'active'), '[]')) AS vocabulary`;
  return { text, values: [keys] };
}

export function parseVocabulary(raw: unknown): Vocabulary {
  const parsed = VocabularySchema.parse(raw);
  const implications = parsed.implies.flatMap(({ diet, implies }): Implication[] => {
    const flag = AttributeCode.safeParse(`diet_${diet}`);
    const implied = AttributeCode.safeParse(`diet_${implies}`);
    return flag.success && implied.success ? [{ flag: flag.data, implies: implied.data }] : [];
  });
  return { attributes: new Map(parsed.attributes.map((row) => [row.key, row])), implications };
}

function candidateCte(): string {
  return `cand AS (SELECT p.id AS product_id, p.product_name AS name, p.home_node_id, p.current_eval_id, p.search_vector,`
    + ` lp.id IS NOT NULL AS listed, lp.brand_name AS brand, lp.price_inr, lp.price_status,`
    + ` (lp.price_inr * 100)::float8 AS price_paise, coalesce(lp.price_status = 'ok' AND lp.price_inr IS NOT NULL, false) AS price_ok`
    + ` FROM found fd JOIN public.products p ON p.id = fd.product_id LEFT JOIN public.llm_products lp ON lp.id = fd.product_id)`;
}

function leavesSql(request: ResolvedRequest, vocabulary: Vocabulary, param: Param): string {
  const leaves = request.constraints.map((constraint) =>
    leafSql(constraint, vocabulary.attributes.get(constraint.attribute), flagLinks(constraint.attribute, vocabulary.implications, vocabulary.attributes), param));
  return `ARRAY[${leaves.join(', ')}]::boolean[]`;
}

/** The SQL leaf of each constraint for the given products, in request order. The property test reads it. */
export function buildLeafProbe(productIds: readonly ProductId[], request: ResolvedRequest, vocabulary: Vocabulary): SqlQuery {
  const { values, param } = params();
  const text = `WITH found AS (SELECT unnest(${param(productIds, 'uuid[]')}) AS product_id), ${candidateCte()}`
    + ` SELECT c.product_id, c.price_inr, c.price_status, ${leavesSql(request, vocabulary, param)} AS leaves FROM cand c ORDER BY c.product_id`;
  return { text, values };
}

function objectiveSql(request: ResolvedRequest, vocabulary: Vocabulary, param: Param): string {
  if (request.objective.kind === 'best_fit') return 'NULL::float8';
  const attribute = vocabulary.attributes.get(request.objective.attribute);
  if (attribute?.source === 'offer') return 'CASE WHEN c.price_ok THEN c.price_paise END';
  if (attribute?.source !== 'fact' || !['amount', 'ratio', 'span'].includes(attribute.shape)) return 'NULL::float8';
  return `(SELECT f.num::float8 FROM public.facts f WHERE f.product_id = c.product_id AND f.attribute_id = ${param(attribute.id, 'uuid')}`
    + ` AND f.state = 'valid' AND f.num BETWEEN -1e300 AND 1e300)`;
}

/**
 * The find statement. Must collections intersect, and with none, prefer collections unite, and with
 * none, the text search finds the candidates. Must text narrows the collections. Mentioned products
 * always join. Each must constraint fails, meets or stays unknown on valid facts and the stored
 * price. Each lane keeps its top 20 by the objective, the preferences, then the fit.
 */
export function buildFindQuery(request: ResolvedRequest, vocabulary: Vocabulary): SqlQuery {
  const { values, param } = params();
  const kinds = new Set(request.collections.map(({ id }) => id.slice(0, id.indexOf(':'))).filter(isCollectionKind));
  const musts = request.collections.filter(({ need }) => need === 'must');
  const prefers = request.collections.filter(({ need }) => need === 'prefer');
  const words = request.text === null ? null : `plainto_tsquery('english', ${param(request.text.query)})`;

  let found = 'SELECT NULL::uuid AS product_id WHERE FALSE';
  if (musts.length > 0) {
    found = `SELECT m.product_id FROM members m JOIN req r ON r.id = m.id AND r.need = 'must'`
      + ` GROUP BY m.product_id HAVING count(DISTINCT r.id) = ${musts.length}`;
  } else if (prefers.length > 0) {
    found = 'SELECT DISTINCT m.product_id FROM members m';
  } else if (words !== null) {
    found = `SELECT p.id AS product_id FROM public.products p WHERE p.search_vector @@ ${words}`;
  }
  if (request.collections.length > 0 && request.text?.need === 'must' && words !== null) {
    found = `SELECT b.product_id FROM (${found}) b JOIN public.products p ON p.id = b.product_id WHERE p.search_vector @@ ${words}`;
  }
  const mentions = param(request.mentions, 'uuid[]');
  if (request.mentions.length > 0) found = `${found} UNION SELECT p.id FROM public.products p WHERE p.id = ANY (${mentions})`;

  const populations = request.populations.length === 0 ? null : param(request.populations, 'text[]');
  const held = populations === null ? 'NULL::int'
    : `(SELECT min(array_position(${populations}, pr.population_key)) FROM public.population_rules pr`
      + ` LEFT JOIN public.category_nodes rule_node ON rule_node.id = pr.node_id`
      + ` LEFT JOIN public.category_nodes home ON home.id = c.home_node_id`
      + ` WHERE pr.population_key = ANY (${populations}) AND pr.rule = 'exclude' AND pr.threshold IS NULL`
      + ` AND pr.status = 'active' AND pr.reviewed`
      + ` AND ((pr.node_id IS NOT NULL AND home.path OPERATOR(extensions.<@) rule_node.path)`
      + ` OR (pr.active_slug IS NOT NULL AND pr.active_slug = ANY (string_to_array(s.set_key, '+')))))`;
  const preferHits = prefers.length === 0 ? '0'
    : `(SELECT count(*) FROM members m JOIN req r ON r.id = m.id AND r.need = 'prefer' WHERE m.product_id = c.product_id)`;
  const textHit = request.collections.length > 0 && request.text?.need === 'prefer' && words !== null
    ? `CASE WHEN c.search_vector @@ ${words} THEN 1 ELSE 0 END` : '0';

  const mustAt = request.constraints.flatMap((constraint, i) => (constraint.need === 'must' ? [{ at: i + 1, attribute: constraint.attribute }] : []));
  const preferAt = request.constraints.flatMap((constraint, i) => (constraint.need === 'prefer' ? [i + 1] : []));
  const failed = mustAt.map(({ at, attribute }) => `WHEN k.leaves[${at}] IS FALSE THEN ${param(LEFT_OUT.fails(attribute))}`).join(' ');
  const allMeet = mustAt.length === 0 ? 'TRUE' : mustAt.map(({ at }) => `k.leaves[${at}] IS TRUE`).join(' AND ');
  const soft = ['k.prefer_hits', 'k.text_hit', ...preferAt.map((at) => `CASE k.leaves[${at}] WHEN TRUE THEN 1 WHEN FALSE THEN 0 ELSE 0.5 END`)].join(' + ');
  const objectiveOrder = request.objective.kind === 'lowest' ? 'k.objective ASC NULLS LAST, '
    : request.objective.kind === 'highest' ? 'k.objective DESC NULLS LAST, ' : '';
  const tilts = request.tilts;

  const ctes = [
    `req AS (SELECT r.id, r.need, split_part(r.id, ':', 1) AS kind, substr(r.id, strpos(r.id, ':') + 1) AS code`
      + ` FROM unnest(${param(request.collections.map(({ id }) => id), 'text[]')}, ${param(request.collections.map(({ need }) => need), 'text[]')}) AS r(id, need))`,
    ...membersCtes('req', kinds),
    `found AS (${found})`,
    candidateCte(),
    `scores AS (SELECT c.product_id, min(cs.set_key) AS set_key,`
      + ` sum(greatest(cs.pack_weight + coalesce(t.delta, 0), 0) * cs.effective_level)`
      + ` / nullif(sum(greatest(cs.pack_weight + coalesce(t.delta, 0), 0)), 0) / 10 AS fit,`
      + ` sum(cs.pack_weight * cs.effective_level) / nullif(sum(cs.pack_weight), 0) AS weighted_mean`
      + ` FROM cand c JOIN public.criterion_scores cs ON cs.eval_id = c.current_eval_id`
      + ` LEFT JOIN unnest(${param(tilts.map(({ criterion }) => criterion), 'text[]')}, ${param(tilts.map(({ delta }) => delta), 'numeric[]')})`
      + ` AS t(criterion, delta) ON t.criterion = cs.criterion_id GROUP BY c.product_id)`,
    `checked AS (SELECT c.*, s.set_key, s.fit, s.weighted_mean, ${leavesSql(request, vocabulary, param)} AS leaves,`
      + ` ${held} AS held_at, ${objectiveSql(request, vocabulary, param)} AS objective,`
      + ` ${preferHits} AS prefer_hits, ${textHit} AS text_hit FROM cand c LEFT JOIN scores s ON s.product_id = c.product_id)`,
    `classified AS (SELECT k.*, CASE ${failed}`
      + ` WHEN k.held_at IS NOT NULL THEN (${param(request.populations.map(LEFT_OUT.heldFor), 'text[]')})[k.held_at]`
      + ` WHEN k.fit IS NULL OR k.weighted_mean IS NULL THEN ${param(LEFT_OUT.notGraded)}`
      + ` WHEN NOT k.listed THEN ${param(LEFT_OUT.notListed)} END AS left_reason,`
      + ` CASE WHEN ${allMeet} THEN 'match' ELSE 'unknown' END AS lane, (${soft})::float8 AS soft FROM checked k)`,
    `ranked AS (SELECT k.*, row_number() OVER (PARTITION BY k.lane ORDER BY ${objectiveOrder}k.soft DESC, k.fit DESC, k.product_id) AS rank`
      + ` FROM classified k WHERE k.left_reason IS NULL)`,
  ];
  const text = `WITH ${ctes.join(',\n')}\nSELECT json_build_object(`
    + `'rows', coalesce((SELECT json_agg(json_build_object('product_id', r.product_id, 'name', r.name, 'brand', r.brand,`
    + ` 'lane', r.lane, 'rank', r.rank, 'price_inr', r.price_inr, 'price_status', r.price_status, 'fit', r.fit,`
    + ` 'weighted_mean', r.weighted_mean, 'set_key', r.set_key, 'leaves', to_json(r.leaves),`
    + ` 'reasons', coalesce((SELECT json_agg(json_build_object('collection', m.id, 'via', m.via) ORDER BY m.id)`
    + ` FROM members m WHERE m.product_id = r.product_id), '[]'))`
    + ` ORDER BY array_position(ARRAY['match', 'unknown'], r.lane), r.rank) FROM ranked r WHERE r.rank <= ${MAX_CARDS}), '[]'),`
    + ` 'left_out', coalesce((SELECT json_agg(json_build_object('reason', x.reason, 'count', x.count) ORDER BY x.reason) FROM (`
    + `SELECT k.left_reason AS reason, count(*) AS count FROM classified k WHERE k.left_reason IS NOT NULL GROUP BY k.left_reason`
    + ` UNION ALL SELECT ${param(LEFT_OUT.belowTop)}, count(*) FROM ranked r WHERE r.rank > ${MAX_CARDS} HAVING count(*) > 0) x), '[]'),`
    + ` 'unfound', coalesce((SELECT json_agg(u.id ORDER BY u.ord) FROM unnest(${mentions}) WITH ORDINALITY AS u(id, ord)`
    + ` WHERE NOT EXISTS (SELECT 1 FROM public.products p WHERE p.id = u.id)), '[]')) AS result`;
  return { text, values };
}

/** A row that does not parse leaves the list as invalid catalog data. */
export function parseFound(raw: unknown): Found {
  const parsed = FoundSchema.parse(raw);
  const rows: FoundRow[] = [];
  for (const row of parsed.rows) {
    const one = FoundRowSchema.safeParse(row);
    if (one.success) rows.push(one.data);
  }
  const invalid = parsed.rows.length - rows.length;
  return { rows, left_out: invalid === 0 ? parsed.left_out : [...parsed.left_out, { reason: LEFT_OUT.invalid, count: invalid }], unfound: parsed.unfound };
}

/** The facts, the displayed fields and the health rules of the shown products. */
export function buildDetailQuery(rows: readonly Pick<FoundRow, 'product_id' | 'set_key'>[], populations: readonly Population[]): SqlQuery {
  const text = `SELECT json_build_object(`
    + `'facts', coalesce((SELECT json_agg(json_build_object('product_id', f.product_id, 'attribute', a.key, 'state', f.state,`
    + ` 'comparator', f.comparator, 'num', f.num, 'num_upper', f.num_upper, 'bool', f.bool, 'enum_value', f.enum_value,`
    + ` 'set_value', f.set_value, 'absent_reason', f.absent_reason, 'as_of', coalesce((SELECT max(claim.item ->> 'observed_at')`
    + ` FROM jsonb_array_elements(f.claims) AS claim(item)), f.updated_at::text)) ORDER BY f.product_id, a.key)`
    + ` FROM public.facts f JOIN public.attributes a ON a.id = f.attribute_id WHERE f.product_id = ANY ($1::uuid[])), '[]'),`
    + ` 'attributes', coalesce((SELECT json_agg(json_build_object('id', a.id, 'key', a.key, 'label', a.label, 'shape', a.shape,`
    + ` 'unit', a.canonical_unit, 'many', a.many, 'source', a.source) ORDER BY a.key) FROM public.attributes a`
    + ` WHERE a.status = 'active' AND a.id IN (SELECT na.attribute_id FROM public.products p`
    + ` JOIN public.node_attributes na ON na.node_id = p.home_node_id WHERE p.id = ANY ($1::uuid[]) AND na.displayed`
    + ` AND na.status = 'active')), '[]'),`
    + ` 'displayed', coalesce((SELECT json_agg(json_build_object('product_id', p.id, 'attribute', a.key) ORDER BY p.id, a.key)`
    + ` FROM public.products p JOIN public.node_attributes na ON na.node_id = p.home_node_id AND na.displayed AND na.status = 'active'`
    + ` JOIN public.attributes a ON a.id = na.attribute_id AND a.status = 'active' WHERE p.id = ANY ($1::uuid[])), '[]'),`
    + ` 'rules', coalesce((SELECT json_agg(json_build_object('product_id', t.id, 'population', pr.population_key, 'rule', pr.rule,`
    + ` 'threshold', pr.threshold IS NOT NULL) ORDER BY t.id, pr.population_key, pr.rule)`
    + ` FROM unnest($1::uuid[], $2::text[]) AS t(id, set_key) JOIN public.products p ON p.id = t.id`
    + ` LEFT JOIN public.category_nodes home ON home.id = p.home_node_id`
    + ` JOIN public.population_rules pr ON pr.population_key = ANY ($3::text[]) AND pr.status = 'active' AND pr.reviewed`
    + ` LEFT JOIN public.category_nodes rule_node ON rule_node.id = pr.node_id`
    + ` WHERE (pr.node_id IS NOT NULL AND home.path OPERATOR(extensions.<@) rule_node.path)`
    + ` OR (pr.active_slug IS NOT NULL AND pr.active_slug = ANY (string_to_array(t.set_key, '+')))), '[]')) AS detail`;
  return { text, values: [rows.map((row) => row.product_id), rows.map((row) => row.set_key), populations] };
}

export function parseDetail(raw: unknown): { detail: Detail; invalid: number } {
  const parsed = DetailSchema.parse(raw);
  const facts = new Map<ProductId, (FactRow & { product_id: ProductId })[]>();
  let invalid = 0;
  for (const row of parsed.facts) {
    const one = FactRowSchema.safeParse(row);
    if (!one.success) {
      invalid += 1;
      continue;
    }
    facts.set(one.data.product_id, [...(facts.get(one.data.product_id) ?? []), one.data]);
  }
  const displayed = new Map<ProductId, AttributeCode[]>();
  for (const { product_id, attribute } of parsed.displayed) displayed.set(product_id, [...(displayed.get(product_id) ?? []), attribute]);
  return { detail: { facts, attributes: parsed.attributes, displayed, rules: parsed.rules }, invalid };
}

/** A rule with a threshold is not evaluated yet, so it can only warn: it never holds a product, and it never clears one. */
function healthOf(rules: readonly Pick<Rule, 'rule' | 'threshold'>[]): HealthResult {
  if (rules.some(({ rule, threshold }) => rule === 'exclude' && !threshold)) return 'held';
  if (rules.some(({ rule }) => rule === 'exclude' || rule === 'caution')) return 'caution';
  if (rules.some(({ rule, threshold }) => rule === 'clear' && !threshold)) return 'passes';
  return 'not_assessed';
}

function priceOf(row: FoundRow): Price | null {
  const paise = row.price_inr === null ? null : toPaise(row.price_inr);
  return paise === null ? null : { paise, status: row.price_status === 'ok' ? 'ok' : 'stale', age_h: null };
}

const sqlOutcome = (leaf: boolean | null | undefined) => (leaf === true ? 'meets' : leaf === false ? 'fails' : 'unknown');

/**
 * The evaluator checks each row that SQL kept, and builds its card. A row that fails a must
 * constraint, or that a health rule holds, leaves the list with its reason. The cards keep the SQL
 * order inside each lane, the match lane first, at most 20.
 */
export function decide(input: {
  find_id: FindId;
  context: CategoryContext;
  request: ResolvedRequest;
  vocabulary: Vocabulary;
  found: Found;
  detail: Detail;
}): FindResult {
  const { request, vocabulary, found, detail } = input;
  const attributes = new Map(vocabulary.attributes);
  for (const row of detail.attributes) if (!attributes.has(row.key)) attributes.set(row.key, row);
  const offerKeys = [...attributes.values()].filter(({ source }) => source === 'offer').map(({ key }) => key);
  const metas = new Map([...attributes.values()].map(({ key, label, unit }) => [key, unit === null ? { label } : { label, unit }]));
  const leftOut = new Map(found.left_out.map(({ reason, count }) => [reason, count]));
  const count = (reason: string) => leftOut.set(reason, (leftOut.get(reason) ?? 0) + 1);
  const lanes: Record<Card['lane'], Card[]> = { match: [], unknown: [], weak: [] };

  for (const row of found.rows) {
    const facts = new Map<AttributeCode, FactState>();
    for (const fact of detail.facts.get(row.product_id) ?? []) {
      const attribute = attributes.get(fact.attribute);
      if (attribute !== undefined && attribute.source === 'fact') facts.set(fact.attribute, factStateOf(fact, attribute));
    }
    const price = priceOf(row);
    const results: ConstraintResult[] = request.constraints.map((constraint) =>
      constraintResult({ constraint, attribute: attributes.get(constraint.attribute), facts, price, implications: vocabulary.implications }));
    results.forEach((result, i) => {
      const sql = sqlOutcome(row.leaves[i]);
      if (sql !== result.outcome) logEvent('find_products_sql_mismatch', { code: result.attribute, reason: `sql ${sql} evaluator ${result.outcome}` });
    });
    const failed = results.find((result, i) => request.constraints[i]?.need === 'must' && result.outcome === 'fails');
    if (failed !== undefined) {
      count(LEFT_OUT.fails(failed.attribute));
      continue;
    }
    const rules = detail.rules.filter(({ product_id }) => product_id === row.product_id);
    const health = request.populations.map((population) => ({ population, result: healthOf(rules.filter((rule) => rule.population === population)) }));
    const held = health.find(({ result }) => result === 'held');
    if (held !== undefined) {
      count(LEFT_OUT.heldFor(held.population));
      continue;
    }
    const meetsMusts = results.every((result, i) => request.constraints[i]?.need !== 'must' || result.outcome === 'meets');
    const hit: Hit = {
      product_id: row.product_id, pack_id: null, lane: meetsMusts ? 'match' : 'unknown', reasons: row.reasons,
      constraints: results, health, candidate_blocks: [], price,
    };
    // chat_catalog_read cannot read product_evals.final_score, so eval_final is the eval's weighted
    // mean of its effective levels, without the eval's net adjustment.
    const product: ProductRow = {
      name: row.name, brand: row.brand, pack: null, fit: row.fit, eval_final: Math.min(10, Math.max(1, Math.round(row.weighted_mean * 10) / 10)),
    };
    const priceFact = priceFactOf(price);
    const cardFacts = new Map(facts);
    if (priceFact !== undefined) for (const key of offerKeys) cardFacts.set(key, priceFact);
    const built = buildCard({ hit, product, facts: cardFacts, attributes: metas, request, displayed: detail.displayed.get(row.product_id) ?? [] });
    const card = built.ok ? Card.safeParse(built.card) : null;
    if (card?.success !== true) {
      count(LEFT_OUT.invalid);
      continue;
    }
    lanes[card.data.lane].push(card.data);
  }

  const cards = [...lanes.match, ...lanes.unknown, ...lanes.weak];
  for (let i = MAX_CARDS; i < cards.length; i += 1) count(LEFT_OUT.belowTop);
  return {
    find_id: input.find_id,
    context: input.context,
    request,
    complete: true,
    unfound_mentions: found.unfound,
    ranked: cards.slice(0, MAX_CARDS).map((card) => ({ card, candidate_blocks: [] })),
    left_out: [...leftOut].map(([reason, n]) => ({ reason, count: n })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  };
}

const EMPTY_DETAIL: Detail = { facts: new Map(), attributes: [], displayed: new Map(), rules: [] };

/** find_products after the plan check: find, narrow and rank in SQL, then decide. */
export async function findProducts(db: CatalogDb, input: { find_id: FindId; context: CategoryContext; request: ResolvedRequest }): Promise<FindResult> {
  const { request } = input;
  const [vocabularyRow] = await db.query<{ vocabulary: unknown }>(buildVocabularyQuery(requestKeys(request)));
  const vocabulary = parseVocabulary(vocabularyRow?.vocabulary);
  const [foundRow] = await db.query<{ result: unknown }>(buildFindQuery(request, vocabulary));
  const found = parseFound(foundRow?.result);
  let detail = EMPTY_DETAIL;
  if (found.rows.length > 0) {
    const [detailRow] = await db.query<{ detail: unknown }>(buildDetailQuery(found.rows, request.populations));
    const read = parseDetail(detailRow?.detail);
    detail = read.detail;
    if (read.invalid > 0) logEvent('find_products_invalid_fact', { count: read.invalid });
  }
  return decide({ ...input, vocabulary, found, detail });
}
