import { ratioInCanonicalUnit, type AttributeCode, type Bound, type Constraint, type Op, type UnitCode } from './schema';
import type { ChoiceValue, ConstraintResult, FactState, Shape, Stated, Tri, UnknownReason } from './types';
import { DAY } from './units';

export type Implication = { flag: AttributeCode; implies: AttributeCode };

type Interval = { lo: number; hi: number; lo_open: boolean; hi_open: boolean };
type Numeric = { iv: Interval; unit: UnitCode | null };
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

function numeric(stated: Stated): Numeric | null {
  switch (stated.comparator) {
    case 'between':
      return { iv: { lo: stated.value.low ?? -Infinity, hi: stated.value.high ?? Infinity, lo_open: false, hi_open: false }, unit: stated.value.unit };
    case 'eq':
    case 'gte':
    case 'gt':
    case 'lte':
    case 'lt': {
      if (stated.value.shape === 'flag' || stated.value.shape === 'choice' || stated.value.shape === 'step') return null;
      const value = stated.value;
      switch (value.shape) {
        case 'amount':
          return { iv: BOUND_OF[stated.comparator](value.num), unit: value.unit };
        case 'ratio':
          return { iv: BOUND_OF[stated.comparator](ratioInCanonicalUnit(value)), unit: null };
        case 'span':
          return { iv: BOUND_OF[stated.comparator](value.days), unit: DAY };
      }
    }
  }
}

const sameUnit = (fact: UnitCode | null, bound: UnitCode | null) => fact === null || bound === null || fact === bound;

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
          const fact = numeric(stated);
          if (fact === null) return 'shape_mismatch';
          const unit = bound.shape === 'ratio' ? null : bound.unit;
          if (!sameUnit(fact.unit, unit)) return 'unit_mismatch';
          const target = bound.shape === 'ratio' ? ratioInCanonicalUnit(bound) : bound.num;
          return AGAINST[constraint.op](fact.iv, target);
        }
      }
    }
    case 'between': {
      const fact = numeric(stated);
      if (fact === null) return 'shape_mismatch';
      if (!sameUnit(fact.unit, constraint.value.unit)) return 'unit_mismatch';
      return within(fact.iv, constraint.value.low, constraint.value.high);
    }
    case 'in': {
      if (stated.value.shape !== 'choice') return 'shape_mismatch';
      const allowed = new Set(constraint.value.codes);
      return codesOf(stated.value).every((code) => allowed.has(code)) ? 'meets' : 'fails';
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
