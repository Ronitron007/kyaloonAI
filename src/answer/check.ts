import { ratioIn, type AttributeCode, type Bound, type Constraint, type Op, type UnitCode } from './schema';
import type { ChoiceValue, ConstraintResult, FactState, Shape, Stated, Tri, UnknownReason } from './types';
import { DAY } from './units';

export type Implication = { flag: AttributeCode; implies: AttributeCode };

type Interval = { lo: number; hi: number; lo_open: boolean; hi_open: boolean };
type Verdict = Tri | 'unit_mismatch' | 'shape_mismatch';

const allAtLeast = (iv: Interval, t: number) => iv.lo >= t;
const allAbove = (iv: Interval, t: number) => iv.lo > t || (iv.lo === t && iv.lo_open);
const allAtMost = (iv: Interval, t: number) => iv.hi <= t;
const allBelow = (iv: Interval, t: number) => iv.hi < t || (iv.hi === t && iv.hi_open);
const isPoint = (iv: Interval, t: number) => iv.lo === t && iv.hi === t && !iv.lo_open && !iv.hi_open;

const AGAINST: Record<'eq' | 'gte' | 'lte', (iv: Interval, t: number) => Tri> = {
  eq: (iv, t) => (isPoint(iv, t) ? 'meets' : allBelow(iv, t) || allAbove(iv, t) ? 'fails' : 'unknown'),
  gte: (iv, t) => (allAtLeast(iv, t) ? 'meets' : allBelow(iv, t) ? 'fails' : 'unknown'),
  lte: (iv, t) => (allAtMost(iv, t) ? 'meets' : allAbove(iv, t) ? 'fails' : 'unknown'),
};

function within(iv: Interval, low = -Infinity, high = Infinity): Tri {
  if (allAtLeast(iv, low) && allAtMost(iv, high)) return 'meets';
  return allBelow(iv, low) || allAbove(iv, high) ? 'fails' : 'unknown';
}

export const BOUNDS: Record<Shape, Partial<Record<Op, Bound['shape']>>> = {
  amount: { eq: 'amount', gte: 'amount', lte: 'amount', between: 'range' },
  ratio: { eq: 'ratio', gte: 'ratio', lte: 'ratio', between: 'range' },
  span: { eq: 'span', gte: 'span', lte: 'span', between: 'range' },
  range: { eq: 'amount', gte: 'amount', lte: 'amount', between: 'range' },
  step: { eq: 'step' },
  flag: { eq: 'flag' },
  choice: { eq: 'choice', in: 'choice', contains: 'choice' },
  text: {},
};

const BOUND_OF: Record<'eq' | 'gte' | 'lte' | 'gt' | 'lt', (x: number) => Interval> = {
  eq: (x) => ({ lo: x, hi: x, lo_open: false, hi_open: false }),
  gte: (x) => ({ lo: x, hi: Infinity, lo_open: false, hi_open: true }),
  gt: (x) => ({ lo: x, hi: Infinity, lo_open: true, hi_open: true }),
  lte: (x) => ({ lo: -Infinity, hi: x, lo_open: true, hi_open: false }),
  lt: (x) => ({ lo: -Infinity, hi: x, lo_open: true, hi_open: true }),
};

/** The fact as an interval in `unit`, the unit of the bound that it is compared with. */
function intervalIn(stated: Stated, unit: UnitCode | null): Interval | Exclude<Verdict, Tri> {
  if (stated.comparator === 'between') {
    const { low, high } = stated.value;
    return stated.value.unit === unit ? { lo: low ?? -Infinity, hi: high ?? Infinity, lo_open: false, hi_open: false } : 'unit_mismatch';
  }
  const boundOf = BOUND_OF[stated.comparator];
  const value = stated.value;
  switch (value.shape) {
    case 'amount':
      return value.unit === unit ? boundOf(value.num) : 'unit_mismatch';
    case 'ratio': {
      const x = ratioIn(value, unit);
      return x === null ? 'unit_mismatch' : boundOf(x);
    }
    case 'span':
      return unit === DAY ? boundOf(value.days) : 'unit_mismatch';
    case 'flag':
    case 'choice':
    case 'step':
      return 'shape_mismatch';
  }
}

const codesOf = (value: ChoiceValue): readonly string[] => ('codes' in value ? value.codes : [value.code]);

function compare(constraint: Constraint, stated: Stated): Verdict {
  if (BOUNDS[stated.value.shape][constraint.op] !== constraint.value.shape) return 'shape_mismatch';
  switch (constraint.op) {
    case 'eq':
    case 'gte':
    case 'lte': {
      const bound = constraint.value;
      switch (bound.shape) {
        case 'flag':
          return stated.value.shape === 'flag' ? (stated.value.on === bound.on ? 'meets' : 'fails') : 'shape_mismatch';
        case 'step':
          return stated.value.shape === 'step' ? (stated.value.step === bound.step ? 'meets' : 'fails') : 'shape_mismatch';
        case 'choice': {
          if (stated.value.shape !== 'choice') return 'shape_mismatch';
          const codes = codesOf(stated.value);
          return codes.length === 1 && codes[0] === bound.code ? 'meets' : 'fails';
        }
        case 'amount':
        case 'ratio':
        case 'span': {
          const fact = intervalIn(stated, bound.shape === 'ratio' ? null : bound.unit);
          const target = bound.shape === 'ratio' ? bound.a / bound.b : bound.num;
          return typeof fact === 'string' ? fact : AGAINST[constraint.op](fact, target);
        }
      }
    }
    case 'between': {
      const fact = intervalIn(stated, constraint.value.unit);
      return typeof fact === 'string' ? fact : within(fact, constraint.value.low, constraint.value.high);
    }
    case 'in': {
      if (stated.value.shape !== 'choice') return 'shape_mismatch';
      const allowed = new Set(constraint.value.codes);
      const codes = codesOf(stated.value);
      return codes.length > 0 && codes.every((code) => allowed.has(code)) ? 'meets' : 'fails';
    }
    case 'contains':
      if (stated.value.shape !== 'choice') return 'shape_mismatch';
      return codesOf(stated.value).includes(constraint.value.code) ? 'meets' : 'fails';
  }
}

function impliers(attribute: AttributeCode, implications: readonly Implication[]): AttributeCode[] {
  const found: AttributeCode[] = [];
  const queue = [attribute];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const target = next;
    for (const { flag } of implications.filter((implication) => implication.implies === target)) {
      if (flag !== attribute && !found.includes(flag)) {
        found.push(flag);
        queue.push(flag);
      }
    }
  }
  return found;
}

const isTrueFlag = (fact: FactState | undefined) => fact?.state === 'valid' && fact.value.shape === 'flag' && fact.value.on;

function result(attribute: AttributeCode, verdict: Verdict, via?: AttributeCode): ConstraintResult {
  if (verdict === 'meets' || verdict === 'fails') return via === undefined ? { attribute, outcome: verdict } : { attribute, outcome: verdict, reason: `implied_by:${via}` };
  return { attribute, outcome: 'unknown', reason: verdict === 'unknown' ? 'range_spans' : verdict };
}

const unknown = (attribute: AttributeCode, reason: UnknownReason): ConstraintResult => ({ attribute, outcome: 'unknown', reason });

export function checkConstraint(input: {
  constraint: Constraint;
  facts: ReadonlyMap<AttributeCode, FactState>;
  implications: readonly Implication[];
}): ConstraintResult {
  const { constraint, facts, implications } = input;
  const { attribute } = constraint;
  const own = facts.get(attribute);
  if (constraint.value.shape === 'flag') {
    const implier = impliers(attribute, implications).find((source) => isTrueFlag(facts.get(source)));
    if (implier !== undefined) {
      if (own?.state === 'valid' && own.value.shape === 'flag' && !own.value.on) return unknown(attribute, 'conflict');
      if (own?.state !== 'valid') return result(attribute, compare(constraint, { value: { shape: 'flag', on: true }, comparator: 'eq' }), implier);
    }
  }
  if (own === undefined) return unknown(attribute, 'no_fact');
  switch (own.state) {
    case 'valid':
      return result(attribute, compare(constraint, own));
    case 'stale':
      return unknown(attribute, 'stale');
    case 'conflict':
      return unknown(attribute, 'conflict');
    case 'absent':
      return unknown(attribute, own.reason);
  }
}
