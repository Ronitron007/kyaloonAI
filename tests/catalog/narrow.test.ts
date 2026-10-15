import { describe, it, expect } from 'vitest';
import { AttributeCode, type Constraint, type FactState } from '../../src/answer';
import { constraintResult, factStateOf, leafSql, type AttributeRow, type FactRow, type Param } from '../../src/catalog/narrow';
import { amount, attr, paise, scale, unit, vocab } from '../answer/fixtures';

let ids = 0;
const row = (key: string, shape: AttributeRow['shape'], extra: Partial<AttributeRow> = {}): AttributeRow => {
  ids += 1;
  return { id: `a0000000-0000-4000-8000-${String(ids).padStart(12, '0')}`, key: AttributeCode.parse(key), label: key, shape, unit: null, many: false, source: 'fact', ...extra };
};

const PROTEIN = row('protein_per_serving_g', 'amount', { unit: unit('g') });
const SHARE = row('protein_share_of_powder', 'ratio', { unit: unit('%') });
const DOSE = row('dose_g_per_day', 'range', { unit: unit('g') });
const VEG = row('diet_vegetarian', 'flag');
const SOURCES = row('protein_sources', 'choice', { many: true });
const GRADE = row('evidence_grade', 'step');
const PRICE = row('price_per_pack', 'amount', { unit: unit('paise'), source: 'offer' });
const PER_SERVING = row('price_per_serving', 'amount', { unit: unit('paise'), source: 'computed' });

const fact = (attribute: AttributeRow, values: Partial<FactRow>): FactRow => ({
  attribute: attribute.key, state: 'valid', comparator: 'eq', num: null, num_upper: null, bool: null, enum_value: null, set_value: null,
  absent_reason: null, as_of: '2026-09-01T00:00:00Z', ...values,
});

describe('factStateOf', () => {
  it.each<[string, AttributeRow, Partial<FactRow>, FactState]>([
    ['an amount in its canonical unit', PROTEIN, { num: 27 }, { state: 'valid', comparator: 'eq', value: amount(27, 'g') }],
    ['a percentage as a ratio over 100', SHARE, { num: 80, comparator: 'gte' }, { state: 'valid', comparator: 'gte', value: { shape: 'ratio', a: 80, b: 100 } }],
    ['a range with the comparator between', DOSE, { comparator: 'between', num: 2, num_upper: 5 }, { state: 'valid', comparator: 'between', value: { shape: 'range', low: 2, high: 5, unit: unit('g') } }],
    ['a stale flag, as of its newest claim', VEG, { state: 'stale', bool: true }, { state: 'stale', as_of: '2026-09-01T00:00:00Z', comparator: 'eq', value: { shape: 'flag', on: true } }],
    ['many choices', SOURCES, { set_value: ['whey', 'casein'] }, { state: 'valid', comparator: 'eq', value: { shape: 'choice', codes: ['whey', 'casein'], of: vocab('protein_sources') } }],
    ['a step on the scale of its attribute', GRADE, { enum_value: 'a' }, { state: 'valid', comparator: 'eq', value: { shape: 'step', scale: scale('evidence_grade'), step: 'a' } }],
    ['an absent fact with its reason', VEG, { state: 'absent', comparator: null, absent_reason: 'not_reported' }, { state: 'absent', reason: 'not_reported' }],
    ['a conflict, with no claims read', VEG, { state: 'conflict', comparator: null }, { state: 'conflict', claims: [] }],
    ['a flag that a comparator other than eq states, as unreadable', VEG, { bool: true, comparator: 'gte' }, { state: 'absent', reason: 'error' }],
    ['an amount of an attribute with no unit, as unreadable', row('count', 'amount'), { num: 3 }, { state: 'absent', reason: 'error' }],
  ])('reads %s', (_name, attribute, values, expected) => {
    expect(factStateOf(fact(attribute, values), attribute)).toEqual(expected);
  });
});

describe('constraintResult', () => {
  const atMost = (paiseValue: number): Constraint => ({ attribute: PRICE.key, op: 'lte', value: amount(paiseValue, 'paise'), need: 'must' });
  const checked = (constraint: Constraint, attribute: AttributeRow | undefined, price: Parameters<typeof constraintResult>[0]['price'], facts = new Map()) =>
    constraintResult({ constraint, attribute, facts, price, implications: [] });

  it('decides a price bound on an ok price', () => {
    expect(checked(atMost(200000), PRICE, { paise: paise(184900), status: 'ok', age_h: null })).toEqual({ attribute: PRICE.key, outcome: 'meets' });
    expect(checked(atMost(150000), PRICE, { paise: paise(184900), status: 'ok', age_h: null })).toEqual({ attribute: PRICE.key, outcome: 'fails' });
  });

  it('leaves a stale or missing price unknown', () => {
    expect(checked(atMost(200000), PRICE, { paise: paise(149900), status: 'stale', age_h: null })).toEqual({ attribute: PRICE.key, outcome: 'unknown', reason: 'stale' });
    expect(checked(atMost(200000), PRICE, null)).toEqual({ attribute: PRICE.key, outcome: 'unknown', reason: 'no_fact' });
  });

  it('leaves a computed value unknown, and an attribute that the vocabulary lacks', () => {
    const perServing: Constraint = { attribute: PER_SERVING.key, op: 'lte', value: amount(5000, 'paise'), need: 'must' };
    expect(checked(perServing, PER_SERVING, null)).toEqual({ attribute: PER_SERVING.key, outcome: 'unknown', reason: 'not_computed' });
    expect(checked(perServing, undefined, null)).toEqual({ attribute: PER_SERVING.key, outcome: 'unknown', reason: 'no_fact' });
  });

  it('checks a fact with the src/answer evaluator', () => {
    const atLeast: Constraint = { attribute: PROTEIN.key, op: 'gte', value: amount(25, 'g'), need: 'must' };
    const facts = new Map([[PROTEIN.key, factStateOf(fact(PROTEIN, { num: 24 }), PROTEIN)]]);
    expect(checked(atLeast, PROTEIN, null, facts)).toEqual({ attribute: PROTEIN.key, outcome: 'fails' });
  });
});

describe('leafSql', () => {
  const compile = (constraint: Constraint, attribute: AttributeRow | undefined) => {
    const values: unknown[] = [];
    const param: Param = (value, type) => {
      values.push(value);
      return type === undefined ? `$${values.length}` : `$${values.length}::${type}`;
    };
    return { sql: leafSql(constraint, attribute, { impliers: [], implied: [] }, param), values };
  };

  it('compiles a price bound on the stored price, which decides only while it is ok', () => {
    expect(compile({ attribute: PRICE.key, op: 'lte', value: amount(200000, 'paise'), need: 'must' }, PRICE)).toEqual({
      sql: 'CASE WHEN c.price_ok THEN CASE WHEN c.price_paise IS NULL OR c.price_paise IS NULL THEN NULL'
        + ' WHEN c.price_paise <= $1::float8 THEN TRUE WHEN c.price_paise > $1::float8 OR (c.price_paise = $1::float8 AND FALSE) THEN FALSE END END',
      values: [200000],
    });
  });

  it('compiles a flag with no implications to the valid fact alone', () => {
    expect(compile({ attribute: VEG.key, op: 'eq', value: { shape: 'flag', on: true }, need: 'must' }, VEG)).toEqual({
      sql: `(SELECT f.bool = $1::boolean FROM public.facts f WHERE f.product_id = c.product_id AND f.attribute_id = $2::uuid AND f.state = 'valid' AND f.comparator = 'eq')`,
      values: [true, VEG.id],
    });
  });

  it.each<[string, Constraint, AttributeRow | undefined]>([
    ['a computed value', { attribute: PER_SERVING.key, op: 'lte', value: amount(5000, 'paise'), need: 'must' }, PER_SERVING],
    ['an attribute that the vocabulary lacks', { attribute: attr('missing'), op: 'gte', value: amount(1, 'g'), need: 'must' }, undefined],
    ['a bound in another unit', { attribute: PROTEIN.key, op: 'gte', value: amount(25000, 'mg'), need: 'must' }, PROTEIN],
    ['a choice bound on a step', { attribute: GRADE.key, op: 'eq', value: { shape: 'choice', code: 'a' }, need: 'must' }, GRADE],
    ['a flag bound on an amount', { attribute: PROTEIN.key, op: 'eq', value: { shape: 'flag', on: true }, need: 'must' }, PROTEIN],
  ])('gives NULL, with no parameter, for %s', (_name, constraint, attribute) => {
    expect(compile(constraint, attribute)).toEqual({ sql: 'NULL::boolean', values: [] });
  });
});
