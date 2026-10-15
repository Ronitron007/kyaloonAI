// The three-valued check of one constraint, twice: as a SQL leaf that narrows every candidate, and
// as the src/answer evaluator that decides the shown cards. Each SQL leaf mirrors checkConstraint
// on the same fact. It gives TRUE or FALSE only where the evaluator gives meets or fails, and NULL
// for every other case, so SQL never drops a product that the evaluator keeps (query_path, the
// narrowing rule). Numbers compare as float8, the IEEE doubles that the evaluator compares.

import { BOUNDS, checkConstraint, reach, type Implication } from '../answer/check';
import { UnitCode, type AttributeCode, type Constraint } from '../answer/schema';
import { FactState, type ConstraintResult, type Price, type Shape, type UnknownReason } from '../answer/stored';
import { DAY } from '../answer/units';

const PAISE = UnitCode.parse('paise');

export const ATTRIBUTE_SOURCES = ['fact', 'offer', 'pack', 'computed'] as const;
type AttributeSource = (typeof ATTRIBUTE_SOURCES)[number];

/** An active attribute. Its shape and unit decide how a fact compares. Its source says where the value lives. */
export type AttributeRow = {
  id: string;
  key: AttributeCode;
  label: string;
  shape: Shape;
  unit: UnitCode | null;
  many: boolean;
  source: AttributeSource;
};

/** Adds a query parameter and returns its placeholder, with a cast when `type` is given. */
export type Param = (value: unknown, type?: string) => string;

/** The flag attributes that set a flag attribute through the implications, as attribute ids. */
export type FlagLinks = { impliers: string[]; implied: string[] };

const NULL_LEAF = 'NULL::boolean';

export function flagLinks(key: AttributeCode, implications: readonly Implication[], attributes: ReadonlyMap<AttributeCode, AttributeRow>): FlagLinks {
  const ids = (keys: readonly AttributeCode[]) => keys.flatMap((code) => {
    const row = attributes.get(code);
    return row === undefined ? [] : [row.id];
  });
  return {
    impliers: ids(reach(key, implications.map(({ flag, implies }) => [implies, flag] as const))),
    implied: ids(reach(key, implications.map(({ flag, implies }) => [flag, implies] as const))),
  };
}

type IntervalSql = { lo: string; hi: string; loOpen: string; hiOpen: string };

/** The numbers that a numeric constraint compares with. A ratio bound compares as a ÷ b. */
type Target = { op: 'eq' | 'gte' | 'lte'; t: number } | { op: 'between'; low: number | undefined; high: number | undefined };

function targetOf(constraint: Constraint): Target | null {
  const value = constraint.value;
  if (constraint.op === 'between') return value.shape === 'range' ? { op: 'between', low: value.low, high: value.high } : null;
  if (constraint.op !== 'eq' && constraint.op !== 'gte' && constraint.op !== 'lte') return null;
  switch (value.shape) {
    case 'amount':
    case 'span':
      return { op: constraint.op, t: value.num };
    case 'ratio':
      return { op: constraint.op, t: value.a / value.b };
    default:
      return null;
  }
}

/** Mirrors AGAINST and within of src/answer/check.ts on one interval. */
function verdict(target: Target, iv: IntervalSql, param: Param): string {
  const { lo, hi, loOpen, hiOpen } = iv;
  const below = (t: string) => `${hi} < ${t} OR (${hi} = ${t} AND ${hiOpen})`;
  const above = (t: string) => `${lo} > ${t} OR (${lo} = ${t} AND ${loOpen})`;
  let meets: string;
  let fails: string;
  if (target.op === 'between') {
    const low = target.low === undefined ? `'-Infinity'::float8` : param(target.low, 'float8');
    const high = target.high === undefined ? `'Infinity'::float8` : param(target.high, 'float8');
    meets = `${lo} >= ${low} AND ${hi} <= ${high}`;
    fails = `${below(low)} OR ${above(high)}`;
  } else {
    const t = param(target.t, 'float8');
    switch (target.op) {
      case 'eq':
        meets = `${lo} = ${t} AND ${hi} = ${t} AND NOT ${loOpen} AND NOT ${hiOpen}`;
        fails = `${below(t)} OR ${above(t)}`;
        break;
      case 'gte':
        meets = `${lo} >= ${t}`;
        fails = below(t);
        break;
      case 'lte':
        meets = `${hi} <= ${t}`;
        fails = above(t);
        break;
    }
  }
  return `CASE WHEN ${lo} IS NULL OR ${hi} IS NULL THEN NULL WHEN ${meets} THEN TRUE WHEN ${fails} THEN FALSE END`;
}

function boundUnit(constraint: Constraint): string | null {
  const value = constraint.value;
  return value.shape === 'amount' || value.shape === 'range' || value.shape === 'span' ? value.unit : null;
}

/**
 * How a numeric fact becomes an interval in the unit of the bound (intervalIn of src/answer/check.ts).
 * `point` is the value of a fact with the comparator eq, gte, gt, lte or lt. `range` says if a fact
 * with the comparator between compares as [num, num_upper]. A null point or a false range is a shape
 * or unit mismatch, which the evaluator reads as unknown.
 */
function numericPlan(constraint: Constraint, attribute: AttributeRow): { point: string | null; range: boolean } {
  const { op } = constraint;
  const bound = constraint.value;
  const unit = attribute.unit;
  const range = BOUNDS.range[op] === bound.shape && unit !== null && unit === boundUnit(constraint);
  if (attribute.shape === 'range' || BOUNDS[attribute.shape][op] !== bound.shape) return { point: null, range };
  const ratioB = unit === '%' ? 100 : 1;
  switch (attribute.shape) {
    case 'amount':
      return { point: unit !== null && unit === boundUnit(constraint) ? 'f.num::float8' : null, range };
    case 'span':
      return { point: boundUnit(constraint) === DAY ? 'f.num::float8' : null, range };
    case 'ratio': {
      if (op !== 'between') return { point: `f.num::float8 / ${ratioB}::float8`, range };
      const to = boundUnit(constraint);
      if (to === '%') return { point: `(100::float8 * f.num::float8) / ${ratioB}::float8`, range };
      return { point: to === '1' ? `f.num::float8 / ${ratioB}::float8` : null, range };
    }
    default:
      return { point: null, range };
  }
}

function ownFact(attribute: AttributeRow, param: Param): string {
  return `f.product_id = c.product_id AND f.attribute_id = ${param(attribute.id, 'uuid')} AND f.state = 'valid'`;
}

function numericLeaf(constraint: Constraint, attribute: AttributeRow, param: Param): string {
  const plan = numericPlan(constraint, attribute);
  const target = targetOf(constraint);
  if (target === null || (plan.point === null && !plan.range)) return NULL_LEAF;
  const point = plan.point ?? 'NULL::float8';
  const low = plan.range ? 'f.num::float8' : 'NULL::float8';
  const high = plan.range ? 'f.num_upper::float8' : 'NULL::float8';
  const lo = `CASE f.comparator WHEN 'between' THEN ${low} WHEN 'lte' THEN '-Infinity'::float8 WHEN 'lt' THEN '-Infinity'::float8 ELSE ${point} END`;
  const hi = `CASE f.comparator WHEN 'between' THEN ${high} WHEN 'gte' THEN 'Infinity'::float8 WHEN 'gt' THEN 'Infinity'::float8 ELSE ${point} END`;
  const iv = { lo: 'iv.lo', hi: 'iv.hi', loOpen: 'iv.lo_open', hiOpen: 'iv.hi_open' };
  // The evaluator refuses NaN and infinity, and a float8 cast of a larger numeric fails, so a number
  // outside ±1e300 stays unknown.
  return `(SELECT ${verdict(target, iv, param)} FROM public.facts f`
    + ` CROSS JOIN LATERAL (SELECT ${lo} AS lo, ${hi} AS hi, f.comparator IN ('gt', 'lte', 'lt') AS lo_open,`
    + ` f.comparator IN ('gte', 'gt', 'lt') AS hi_open) iv`
    + ` WHERE ${ownFact(attribute, param)} AND f.num BETWEEN -1e300 AND 1e300`
    + ` AND (f.num_upper IS NULL OR f.num_upper BETWEEN -1e300 AND 1e300))`;
}

function flagLeaf(constraint: Constraint, attribute: AttributeRow, links: FlagLinks, param: Param): string {
  const bound = constraint.value;
  if (attribute.shape !== 'flag' || bound.shape !== 'flag' || constraint.op !== 'eq') return NULL_LEAF;
  const on = param(bound.on, 'boolean');
  const id = param(attribute.id, 'uuid');
  const flagFact = `f.product_id = c.product_id AND f.attribute_id = ${id} AND f.state = 'valid' AND f.comparator = 'eq'`;
  if (links.impliers.length === 0 && links.implied.length === 0) {
    return `(SELECT f.bool = ${on} FROM public.facts f WHERE ${flagFact})`;
  }
  const linked = (ids: readonly string[], value: string) => `EXISTS (SELECT 1 FROM public.facts f WHERE f.product_id = c.product_id`
    + ` AND f.attribute_id = ANY (${param(ids, 'uuid[]')}) AND f.state = 'valid' AND f.comparator = 'eq' AND ${value})`;
  // settingFlags of src/answer/check.ts: a true implier sets the flag on, and a false implied flag sets it off.
  return `(SELECT CASE WHEN x.own_state = 'conflict' THEN NULL`
    + ` WHEN x.own_bool IS NOT NULL AND ((x.own_bool AND x.off_by) OR (NOT x.own_bool AND x.on_by)) THEN NULL`
    + ` WHEN x.own_bool IS NOT NULL THEN x.own_bool = ${on}`
    + ` WHEN x.on_by AND x.off_by THEN NULL WHEN x.on_by THEN ${on} WHEN x.off_by THEN NOT ${on} END`
    + ` FROM (SELECT (SELECT f.state FROM public.facts f WHERE f.product_id = c.product_id AND f.attribute_id = ${id}) AS own_state,`
    + ` (SELECT f.bool FROM public.facts f WHERE ${flagFact}) AS own_bool,`
    + ` ${linked(links.impliers, 'f.bool')} AS on_by, ${linked(links.implied, 'NOT f.bool')} AS off_by) x)`;
}

/** The test of a step or choice fact against the bound, before any parameter is added. */
function codeTest(constraint: Constraint, attribute: AttributeRow): ((param: Param) => string) | null {
  const bound = constraint.value;
  if (attribute.shape === 'step') {
    return constraint.op === 'eq' && bound.shape === 'step' ? (param) => `f.enum_value = ${param(bound.step)}` : null;
  }
  if (attribute.shape !== 'choice' || bound.shape !== 'choice') return null;
  if (constraint.op === 'in' && 'codes' in bound) {
    return (param) => {
      const codes = param(bound.codes, 'text[]');
      return `CASE WHEN f.set_value IS NOT NULL THEN cardinality(f.set_value) > 0 AND f.set_value <@ ${codes} ELSE f.enum_value = ANY (${codes}) END`;
    };
  }
  if (!('code' in bound)) return null;
  switch (constraint.op) {
    case 'eq':
      return (param) => {
        const code = param(bound.code);
        return `CASE WHEN f.set_value IS NOT NULL THEN cardinality(f.set_value) = 1 AND f.set_value[1] = ${code} ELSE f.enum_value = ${code} END`;
      };
    case 'contains':
      return (param) => {
        const code = param(bound.code);
        return `CASE WHEN f.set_value IS NOT NULL THEN ${code} = ANY (f.set_value) ELSE f.enum_value = ${code} END`;
      };
    default:
      return null;
  }
}

function codeLeaf(constraint: Constraint, attribute: AttributeRow, param: Param): string {
  const test = codeTest(constraint, attribute);
  if (test === null) return NULL_LEAF;
  return `(SELECT ${test(param)} FROM public.facts f WHERE ${ownFact(attribute, param)} AND f.comparator = 'eq')`;
}

/** The stored price is one point in paise. It decides only while its status is ok. */
function offerLeaf(constraint: Constraint, param: Param): string {
  const target = targetOf(constraint);
  const comparable = constraint.op === 'between' || constraint.value.shape === 'amount';
  if (target === null || !comparable || boundUnit(constraint) !== PAISE) return NULL_LEAF;
  const point = { lo: 'c.price_paise', hi: 'c.price_paise', loOpen: 'FALSE', hiOpen: 'FALSE' };
  return `CASE WHEN c.price_ok THEN ${verdict(target, point, param)} END`;
}

/**
 * The SQL leaf of one constraint: TRUE (meets), FALSE (fails) or NULL (unknown). It reads the row
 * `c` of a candidate, with the columns product_id, price_paise and price_ok.
 */
export function leafSql(constraint: Constraint, attribute: AttributeRow | undefined, links: FlagLinks, param: Param): string {
  if (attribute === undefined) return NULL_LEAF;
  switch (attribute.source) {
    case 'offer':
      return offerLeaf(constraint, param);
    case 'pack':
    case 'computed':
      return NULL_LEAF;
    case 'fact':
      break;
  }
  switch (constraint.value.shape) {
    case 'flag':
      return flagLeaf(constraint, attribute, links, param);
    case 'choice':
    case 'step':
      return codeLeaf(constraint, attribute, param);
    case 'amount':
    case 'ratio':
    case 'span':
    case 'range':
      return numericLeaf(constraint, attribute, param);
  }
}

export type FactRow = {
  attribute: AttributeCode;
  state: 'valid' | 'stale' | 'conflict' | 'absent';
  comparator: string | null;
  num: number | null;
  num_upper: number | null;
  bool: boolean | null;
  enum_value: string | null;
  set_value: string[] | null;
  absent_reason: string | null;
  as_of: string;
};

const UNREADABLE: FactState = { state: 'absent', reason: 'error' };

/** The fact as a stated value, before the parse: the attribute's shape decides the value columns. */
function statedOf(row: FactRow, attribute: AttributeRow): { comparator: string | null; value: Record<string, unknown> } | null {
  const { comparator } = row;
  if (comparator === 'between') return { comparator, value: { shape: 'range', low: row.num, high: row.num_upper, unit: attribute.unit } };
  switch (attribute.shape) {
    case 'amount':
      return { comparator, value: { shape: 'amount', num: row.num, unit: attribute.unit } };
    case 'ratio':
      return { comparator, value: { shape: 'ratio', a: row.num, b: attribute.unit === '%' ? 100 : 1 } };
    case 'span':
      return { comparator, value: { shape: 'span', days: row.num } };
    case 'flag':
      return { comparator, value: { shape: 'flag', on: row.bool } };
    case 'step':
      return { comparator, value: { shape: 'step', scale: attribute.key, step: row.enum_value } };
    case 'choice':
      return row.set_value !== null
        ? { comparator, value: { shape: 'choice', codes: row.set_value, of: attribute.key } }
        : { comparator, value: { shape: 'choice', code: row.enum_value, of: attribute.key } };
    case 'range':
    case 'text':
      return null;
  }
}

/** The fact as the evaluator reads it. A row that does not parse is unknown, with the reason error. */
export function factStateOf(row: FactRow, attribute: AttributeRow): FactState {
  switch (row.state) {
    // The evaluator reads only the state of a conflict, so its claims stay out of the read.
    case 'conflict':
      return { state: 'conflict', claims: [] };
    case 'absent': {
      const parsed = FactState.safeParse({ state: 'absent', reason: row.absent_reason });
      return parsed.success ? parsed.data : UNREADABLE;
    }
    case 'valid':
    case 'stale': {
      const stated = statedOf(row, attribute);
      if (stated === null) return UNREADABLE;
      const parsed = FactState.safeParse(row.state === 'valid' ? { state: 'valid', ...stated } : { state: 'stale', as_of: row.as_of, ...stated });
      return parsed.success ? parsed.data : UNREADABLE;
    }
  }
}

/** The stored price as a fact in paise. It is valid only while its status is ok. */
export function priceFactOf(price: Price | null): FactState | undefined {
  if (price === null || price.status !== 'ok') return undefined;
  return { state: 'valid', comparator: 'eq', value: { shape: 'amount', num: price.paise, unit: PAISE } };
}

/** The evaluator's result for one constraint. It decides each card, and every SQL leaf mirrors it. */
export function constraintResult(input: {
  constraint: Constraint;
  attribute: AttributeRow | undefined;
  facts: ReadonlyMap<AttributeCode, FactState>;
  price: Price | null;
  implications: readonly Implication[];
}): ConstraintResult {
  const { constraint, attribute } = input;
  const unknown = (reason: UnknownReason): ConstraintResult => ({ attribute: constraint.attribute, outcome: 'unknown', reason });
  if (attribute === undefined) return unknown('no_fact');
  switch (attribute.source) {
    case 'offer': {
      const fact = priceFactOf(input.price);
      if (fact === undefined) return unknown(input.price === null ? 'no_fact' : 'stale');
      return checkConstraint({ constraint, facts: new Map([[constraint.attribute, fact]]), implications: [] });
    }
    case 'pack':
    case 'computed':
      return unknown('not_computed');
    case 'fact':
      return checkConstraint({ constraint, facts: input.facts, implications: input.implications });
  }
}
