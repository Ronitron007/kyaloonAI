import { describe, expect, it } from 'vitest';
import { OPS, checkConstraint, type Bound, type Constraint, type FactState, type Implication, type Op, type Shape } from '../../src/answer';
import { BOUNDS } from '../../src/answer/check';
import { amount, attr, range, scale, unit, vocab } from './fixtures';

const NO_IMPLICATIONS: Implication[] = [];

function check(constraint: Omit<Constraint, 'need'>, fact: FactState | undefined, implications: Implication[] = NO_IMPLICATIONS) {
  const facts = new Map(fact === undefined ? [] : [[constraint.attribute, fact] as const]);
  return checkConstraint({ constraint: { ...constraint, need: 'must' } as Constraint, facts, implications });
}

const PROTEIN = attr('protein_per_serving_g');
const SHARE = attr('protein_share_of_powder');
const SHELF = attr('shelf_life_after_opening');
const PER_DAY = attr('protein_per_day_g');
const GRADE = attr('evidence_grade');
const VEG = attr('diet_vegetarian');
const FORM = attr('whey_form');
const STRAINS = attr('probiotic_strains');

const valid = (stated: Omit<Extract<FactState, { state: 'valid' }>, 'state'>): FactState => ({ state: 'valid', ...stated } as FactState);

describe('checkConstraint: each op on each shape', () => {
  const protein = valid({ value: amount(24, 'g'), comparator: 'eq' });
  const proteinAtMost = valid({ value: amount(24, 'g'), comparator: 'lte' });
  it.each([
    ['eq meets', { op: 'eq', value: amount(24, 'g') }, protein, 'meets'],
    ['eq fails', { op: 'eq', value: amount(25, 'g') }, protein, 'fails'],
    ['eq unknown on a bound', { op: 'eq', value: amount(24, 'g') }, proteinAtMost, 'unknown'],
    ['gte meets', { op: 'gte', value: amount(20, 'g') }, protein, 'meets'],
    ['gte fails', { op: 'gte', value: amount(25, 'g') }, protein, 'fails'],
    ['gte unknown on a bound', { op: 'gte', value: amount(20, 'g') }, proteinAtMost, 'unknown'],
    ['lte meets', { op: 'lte', value: amount(30, 'g') }, protein, 'meets'],
    ['lte fails', { op: 'lte', value: amount(20, 'g') }, protein, 'fails'],
    ['lte unknown on a bound', { op: 'lte', value: amount(20, 'g') }, valid({ value: amount(10, 'g'), comparator: 'gte' }), 'unknown'],
    ['between meets', { op: 'between', value: range(20, 30, 'g') }, protein, 'meets'],
    ['between fails', { op: 'between', value: range(25, 30, 'g') }, protein, 'fails'],
    ['between unknown on a bound', { op: 'between', value: range(20, 30, 'g') }, proteinAtMost, 'unknown'],
  ] as const)('amount: %s', (_name, rule, fact, outcome) => {
    expect(check({ attribute: PROTEIN, ...rule } as Omit<Constraint, 'need'>, fact).outcome).toBe(outcome);
  });

  it('amount: a label bound decides when the whole bound is on one side', () => {
    const lessThanOne = valid({ value: amount(1, 'g'), comparator: 'lt' });
    expect(check({ attribute: PROTEIN, op: 'lte', value: amount(1, 'g') }, lessThanOne)).toEqual({ attribute: PROTEIN, outcome: 'meets' });
    expect(check({ attribute: PROTEIN, op: 'gte', value: amount(1, 'g') }, lessThanOne)).toEqual({ attribute: PROTEIN, outcome: 'fails' });
    expect(check({ attribute: PROTEIN, op: 'gte', value: amount(0.5, 'g') }, lessThanOne)).toEqual({ attribute: PROTEIN, outcome: 'unknown', reason: 'range_spans' });
  });

  const share = valid({ value: { shape: 'ratio', a: 80, b: 100 }, comparator: 'eq' });
  it.each([
    ['eq meets (a ÷ b, not a and b)', { op: 'eq', value: { shape: 'ratio', a: 4, b: 5 } }, share, 'meets'],
    ['eq fails', { op: 'eq', value: { shape: 'ratio', a: 9, b: 10 } }, share, 'fails'],
    ['eq unknown on a bound', { op: 'eq', value: { shape: 'ratio', a: 80, b: 100 } }, valid({ value: { shape: 'ratio', a: 80, b: 100 }, comparator: 'gte' }), 'unknown'],
    ['gte meets', { op: 'gte', value: { shape: 'ratio', a: 70, b: 100 } }, share, 'meets'],
    ['gte fails', { op: 'gte', value: { shape: 'ratio', a: 90, b: 100 } }, share, 'fails'],
    ['gte unknown', { op: 'gte', value: { shape: 'ratio', a: 70, b: 100 } }, valid({ value: { shape: 'ratio', a: 80, b: 100 }, comparator: 'lte' }), 'unknown'],
    ['lte meets', { op: 'lte', value: { shape: 'ratio', a: 90, b: 100 } }, share, 'meets'],
    ['lte fails', { op: 'lte', value: { shape: 'ratio', a: 70, b: 100 } }, share, 'fails'],
    ['lte unknown', { op: 'lte', value: { shape: 'ratio', a: 90, b: 100 } }, valid({ value: { shape: 'ratio', a: 80, b: 100 }, comparator: 'gte' }), 'unknown'],
    ['between meets', { op: 'between', value: range(70, 90, '%') }, share, 'meets'],
    ['between fails', { op: 'between', value: range(85, 95, '%') }, share, 'fails'],
    ['between unknown', { op: 'between', value: range(70, 90, '%') }, valid({ value: { shape: 'ratio', a: 75, b: 100 }, comparator: 'gte' }), 'unknown'],
  ] as const)('ratio: %s', (_name, rule, fact, outcome) => {
    expect(check({ attribute: SHARE, ...rule } as Omit<Constraint, 'need'>, fact).outcome).toBe(outcome);
  });

  it('ratio: a/b in the unit % is 100 × a ÷ b, so 80/100 is 80, not 0.8', () => {
    expect(check({ attribute: SHARE, op: 'between', value: range(79, 81, '%') }, share)).toEqual({ attribute: SHARE, outcome: 'meets' });
    expect(check({ attribute: SHARE, op: 'between', value: range(0.7, 0.9, '%') }, share)).toEqual({ attribute: SHARE, outcome: 'fails' });
    expect(check({ attribute: SHARE, op: 'between', value: range(70, 90, 'g') }, share)).toEqual({ attribute: SHARE, outcome: 'unknown', reason: 'unit_mismatch' });
  });

  const shelf = valid({ value: { shape: 'span', days: 30 }, comparator: 'eq' });
  const shelfAtLeast = valid({ value: { shape: 'span', days: 30 }, comparator: 'gte' });
  it.each([
    ['eq meets', { op: 'eq', value: { shape: 'span', num: 30, unit: unit('d') } }, shelf, 'meets'],
    ['eq fails', { op: 'eq', value: { shape: 'span', num: 60, unit: unit('d') } }, shelf, 'fails'],
    ['eq unknown', { op: 'eq', value: { shape: 'span', num: 30, unit: unit('d') } }, shelfAtLeast, 'unknown'],
    ['gte meets', { op: 'gte', value: { shape: 'span', num: 20, unit: unit('d') } }, shelf, 'meets'],
    ['gte fails', { op: 'gte', value: { shape: 'span', num: 60, unit: unit('d') } }, shelf, 'fails'],
    ['gte unknown', { op: 'gte', value: { shape: 'span', num: 60, unit: unit('d') } }, shelfAtLeast, 'unknown'],
    ['lte meets', { op: 'lte', value: { shape: 'span', num: 60, unit: unit('d') } }, shelf, 'meets'],
    ['lte fails', { op: 'lte', value: { shape: 'span', num: 20, unit: unit('d') } }, shelf, 'fails'],
    ['lte unknown', { op: 'lte', value: { shape: 'span', num: 60, unit: unit('d') } }, shelfAtLeast, 'unknown'],
    ['between meets', { op: 'between', value: range(20, 40, 'd') }, shelf, 'meets'],
    ['between fails', { op: 'between', value: range(40, 90, 'd') }, shelf, 'fails'],
    ['between unknown', { op: 'between', value: range(20, 40, 'd') }, shelfAtLeast, 'unknown'],
  ] as const)('span: %s', (_name, rule, fact, outcome) => {
    expect(check({ attribute: SHELF, ...rule } as Omit<Constraint, 'need'>, fact).outcome).toBe(outcome);
  });

  it('span: a fact is in days, so a bound in weeks or months decides nothing until the plan check converts it', () => {
    expect(check({ attribute: SHELF, op: 'gte', value: { shape: 'span', num: 4, unit: unit('wk') } }, shelf))
      .toEqual({ attribute: SHELF, outcome: 'unknown', reason: 'unit_mismatch' });
    expect(check({ attribute: SHELF, op: 'between', value: range(1, 2, 'mo') }, shelf))
      .toEqual({ attribute: SHELF, outcome: 'unknown', reason: 'unit_mismatch' });
  });

  const perDay = valid({ value: range(20, 30, 'g'), comparator: 'between' });
  it.each([
    ['eq meets on a single point', { op: 'eq', value: amount(25, 'g') }, valid({ value: range(25, 25, 'g'), comparator: 'between' }), 'meets'],
    ['eq fails', { op: 'eq', value: amount(40, 'g') }, perDay, 'fails'],
    ['eq unknown', { op: 'eq', value: amount(25, 'g') }, perDay, 'unknown'],
    ['gte meets', { op: 'gte', value: amount(20, 'g') }, perDay, 'meets'],
    ['gte fails', { op: 'gte', value: amount(35, 'g') }, perDay, 'fails'],
    ['gte unknown', { op: 'gte', value: amount(25, 'g') }, perDay, 'unknown'],
    ['lte meets', { op: 'lte', value: amount(30, 'g') }, perDay, 'meets'],
    ['lte fails', { op: 'lte', value: amount(15, 'g') }, perDay, 'fails'],
    ['lte unknown', { op: 'lte', value: amount(25, 'g') }, perDay, 'unknown'],
    ['between meets', { op: 'between', value: range(15, 35, 'g') }, perDay, 'meets'],
    ['between fails', { op: 'between', value: range(40, 50, 'g') }, perDay, 'fails'],
    ['between unknown', { op: 'between', value: range(25, 35, 'g') }, perDay, 'unknown'],
    ['between with an open end', { op: 'between', value: range(15, undefined, 'g') }, perDay, 'meets'],
  ] as const)('range: %s', (_name, rule, fact, outcome) => {
    expect(check({ attribute: PER_DAY, ...rule } as Omit<Constraint, 'need'>, fact).outcome).toBe(outcome);
  });

  it('step: eq meets, fails, and is unknown on a stale fact', () => {
    const grade = { value: { shape: 'step', scale: scale('grade'), step: 'b' }, comparator: 'eq' } as const;
    expect(check({ attribute: GRADE, op: 'eq', value: { shape: 'step', step: 'b' } }, { state: 'valid', ...grade }).outcome).toBe('meets');
    expect(check({ attribute: GRADE, op: 'eq', value: { shape: 'step', step: 'a' } }, { state: 'valid', ...grade }).outcome).toBe('fails');
    expect(check({ attribute: GRADE, op: 'eq', value: { shape: 'step', step: 'b' } }, { state: 'stale', as_of: '2026-09-01T00:00:00Z', ...grade }))
      .toEqual({ attribute: GRADE, outcome: 'unknown', reason: 'stale' });
  });

  it('flag: eq meets, fails, and is unknown on an absent fact', () => {
    const vegetarian = valid({ value: { shape: 'flag', on: true }, comparator: 'eq' });
    expect(check({ attribute: VEG, op: 'eq', value: { shape: 'flag', on: true } }, vegetarian).outcome).toBe('meets');
    expect(check({ attribute: VEG, op: 'eq', value: { shape: 'flag', on: false } }, vegetarian).outcome).toBe('fails');
    expect(check({ attribute: VEG, op: 'eq', value: { shape: 'flag', on: true } }, { state: 'absent', reason: 'not_reported' }))
      .toEqual({ attribute: VEG, outcome: 'unknown', reason: 'not_reported' });
  });

  const isolate = valid({ value: { shape: 'choice', code: 'isolate', of: vocab('whey_form') }, comparator: 'eq' });
  const conflict: FactState = { state: 'conflict', claims: [] };
  it.each([
    ['eq meets', { op: 'eq', value: { shape: 'choice', code: 'isolate' } }, isolate, 'meets'],
    ['eq fails', { op: 'eq', value: { shape: 'choice', code: 'concentrate' } }, isolate, 'fails'],
    ['eq unknown', { op: 'eq', value: { shape: 'choice', code: 'isolate' } }, conflict, 'unknown'],
    ['in meets', { op: 'in', value: { shape: 'choice', codes: ['isolate', 'hydrolysed'] } }, isolate, 'meets'],
    ['in fails', { op: 'in', value: { shape: 'choice', codes: ['concentrate'] } }, isolate, 'fails'],
    ['in unknown', { op: 'in', value: { shape: 'choice', codes: ['isolate'] } }, conflict, 'unknown'],
    ['contains meets', { op: 'contains', value: { shape: 'choice', code: 'isolate' } }, isolate, 'meets'],
    ['contains fails', { op: 'contains', value: { shape: 'choice', code: 'blend' } }, isolate, 'fails'],
    ['contains unknown', { op: 'contains', value: { shape: 'choice', code: 'isolate' } }, conflict, 'unknown'],
  ] as const)('choice: %s', (_name, rule, fact, outcome) => {
    expect(check({ attribute: FORM, ...rule } as Omit<Constraint, 'need'>, fact).outcome).toBe(outcome);
  });

  it('choice with several codes: eq is the whole set, in is a subset, contains is one member', () => {
    const strains = valid({ value: { shape: 'choice', codes: ['lgg', 'bb12'], of: vocab('strains') }, comparator: 'eq' });
    const outcome = (rule: Omit<Constraint, 'need' | 'attribute'>) => check({ attribute: STRAINS, ...rule } as Omit<Constraint, 'need'>, strains).outcome;
    expect(outcome({ op: 'contains', value: { shape: 'choice', code: 'lgg' } })).toBe('meets');
    expect(outcome({ op: 'contains', value: { shape: 'choice', code: 'reuteri' } })).toBe('fails');
    expect(outcome({ op: 'in', value: { shape: 'choice', codes: ['lgg', 'bb12', 'reuteri'] } })).toBe('meets');
    expect(outcome({ op: 'in', value: { shape: 'choice', codes: ['lgg'] } })).toBe('fails');
    expect(outcome({ op: 'eq', value: { shape: 'choice', code: 'lgg' } })).toBe('fails');
  });

  it('choice with no codes: in fails, because an empty set holds none of the asked codes', () => {
    const none = valid({ value: { shape: 'choice', codes: [], of: vocab('strains') }, comparator: 'eq' });
    expect(check({ attribute: STRAINS, op: 'in', value: { shape: 'choice', codes: ['lgg', 'bb12'] } }, none)).toEqual({ attribute: STRAINS, outcome: 'fails' });
    expect(check({ attribute: STRAINS, op: 'contains', value: { shape: 'choice', code: 'lgg' } }, none)).toEqual({ attribute: STRAINS, outcome: 'fails' });
  });
});

describe('checkConstraint: only a valid fact decides', () => {
  const rule = { attribute: PROTEIN, op: 'gte', value: amount(20, 'g') } as const;
  const stated = { value: amount(24, 'g'), comparator: 'eq' } as const;
  it.each([
    ['valid', { state: 'valid', ...stated }, { attribute: PROTEIN, outcome: 'meets' }],
    ['stale', { state: 'stale', as_of: '2026-08-01T00:00:00Z', ...stated }, { attribute: PROTEIN, outcome: 'unknown', reason: 'stale' }],
    ['conflict', { state: 'conflict', claims: [] }, { attribute: PROTEIN, outcome: 'unknown', reason: 'conflict' }],
    ['absent', { state: 'absent', reason: 'withheld' }, { attribute: PROTEIN, outcome: 'unknown', reason: 'withheld' }],
    ['no fact', undefined, { attribute: PROTEIN, outcome: 'unknown', reason: 'no_fact' }],
  ] as const)('%s', (_name, fact, expected) => {
    expect(check(rule, fact as FactState | undefined)).toEqual(expected);
  });

  it('a fact in another unit or another shape decides nothing', () => {
    expect(check(rule, valid({ value: amount(24000, 'mg'), comparator: 'eq' }))).toEqual({ attribute: PROTEIN, outcome: 'unknown', reason: 'unit_mismatch' });
    expect(check(rule, valid({ value: { shape: 'flag', on: true }, comparator: 'eq' }))).toEqual({ attribute: PROTEIN, outcome: 'unknown', reason: 'shape_mismatch' });
  });
});

describe('checkConstraint: flag implications come in as data', () => {
  const VEGAN = attr('diet_vegan');
  const JAIN = attr('diet_jain');
  const implications: Implication[] = [{ flag: VEGAN, implies: VEG }, { flag: JAIN, implies: VEG }];
  const flag = (on: boolean) => valid({ value: { shape: 'flag', on }, comparator: 'eq' });
  const vegetarian = { constraint: { attribute: VEG, op: 'eq', value: { shape: 'flag', on: true }, need: 'must' } as Constraint, implications };

  it('a valid true flag of an implying attribute meets the implied one', () => {
    const facts = new Map([[VEG, { state: 'absent', reason: 'not_reported' } as FactState], [VEGAN, flag(true)]]);
    expect(checkConstraint({ ...vegetarian, facts })).toEqual({ attribute: VEG, outcome: 'meets', reason: 'implied_by:diet_vegan' });
  });

  it('an implying flag that is false implies nothing', () => {
    const facts = new Map([[VEGAN, flag(false)]]);
    expect(checkConstraint({ ...vegetarian, facts })).toEqual({ attribute: VEG, outcome: 'unknown', reason: 'no_fact' });
  });

  it('an own valid fact that a related valid fact contradicts gives unknown, in both directions', () => {
    const contradictory = new Map([[VEGAN, flag(true)], [VEG, flag(false)]]);
    const vegan = { attribute: VEGAN, op: 'eq', value: { shape: 'flag', on: true }, need: 'must' } as Constraint;
    expect(checkConstraint({ constraint: vegan, implications, facts: contradictory })).toEqual({ attribute: VEGAN, outcome: 'unknown', reason: 'conflicting_diet_facts' });
    expect(checkConstraint({ ...vegetarian, facts: contradictory })).toEqual({ attribute: VEG, outcome: 'unknown', reason: 'conflicting_diet_facts' });
  });

  it('the product\'s own valid fact decides when its related facts agree with it', () => {
    const vegan = { attribute: VEGAN, op: 'eq', value: { shape: 'flag', on: true }, need: 'must' } as Constraint;
    expect(checkConstraint({ constraint: vegan, implications, facts: new Map([[VEGAN, flag(true)], [VEG, flag(true)]]) })).toEqual({ attribute: VEGAN, outcome: 'meets' });
    expect(checkConstraint({ constraint: vegan, implications, facts: new Map([[VEGAN, flag(false)], [VEG, flag(true)]]) })).toEqual({ attribute: VEGAN, outcome: 'fails' });
    expect(checkConstraint({ ...vegetarian, facts: new Map([[VEG, flag(false)], [VEGAN, flag(false)]]) })).toEqual({ attribute: VEG, outcome: 'fails' });
  });

  it('the product\'s own conflict gives unknown, and a true implier never overrides it', () => {
    const facts = new Map([[VEG, { state: 'conflict', claims: [] } as FactState], [VEGAN, flag(true)]]);
    expect(checkConstraint({ ...vegetarian, facts })).toEqual({ attribute: VEG, outcome: 'unknown', reason: 'conflict' });
  });

  it('a stale own fact is not valid, so an implication still applies', () => {
    const facts = new Map([[VEG, { state: 'stale', as_of: '2026-08-01T00:00:00Z', value: { shape: 'flag', on: false }, comparator: 'eq' } as FactState], [VEGAN, flag(true)]]);
    expect(checkConstraint({ ...vegetarian, facts })).toEqual({ attribute: VEG, outcome: 'meets', reason: 'implied_by:diet_vegan' });
  });

  it('reads a relation both ways: a valid false implied flag fails the implying one, so a vegan does not see fish oil as unknown', () => {
    const vegan = { attribute: VEGAN, op: 'eq', value: { shape: 'flag', on: true }, need: 'must' } as Constraint;
    expect(checkConstraint({ constraint: vegan, implications, facts: new Map([[VEG, flag(false)]]) }))
      .toEqual({ attribute: VEGAN, outcome: 'fails', reason: 'implied_by:diet_vegetarian' });
    expect(checkConstraint({ constraint: vegan, implications, facts: new Map([[VEG, flag(false)], [VEGAN, { state: 'conflict', claims: [] } as FactState]]) }))
      .toEqual({ attribute: VEGAN, outcome: 'unknown', reason: 'conflict' });
    expect(checkConstraint({ constraint: vegan, implications, facts: new Map([[VEG, flag(true)]]) }))
      .toEqual({ attribute: VEGAN, outcome: 'unknown', reason: 'no_fact' });
  });

  it('a true implier and a false implied flag disagree, so neither decides', () => {
    const EGG = attr('diet_eggetarian');
    const chain: Implication[] = [{ flag: VEGAN, implies: VEG }, { flag: VEG, implies: EGG }];
    const facts = new Map([[VEGAN, flag(true)], [EGG, flag(false)]]);
    expect(checkConstraint({ constraint: vegetarian.constraint, implications: chain, facts })).toEqual({ attribute: VEG, outcome: 'unknown', reason: 'conflict' });
    const vegan = { attribute: VEGAN, op: 'eq', value: { shape: 'flag', on: true }, need: 'must' } as Constraint;
    expect(checkConstraint({ constraint: vegan, implications: chain, facts: new Map([[EGG, flag(false)]]) }))
      .toEqual({ attribute: VEGAN, outcome: 'fails', reason: 'implied_by:diet_eggetarian' });
  });

  it('implications chain', () => {
    const chain: Implication[] = [{ flag: attr('diet_a'), implies: attr('diet_b') }, { flag: attr('diet_b'), implies: VEG }];
    const facts = new Map([[attr('diet_a'), flag(true)]]);
    expect(checkConstraint({ constraint: vegetarian.constraint, implications: chain, facts })).toEqual({ attribute: VEG, outcome: 'meets', reason: 'implied_by:diet_a' });
  });

  it('a request for "not vegetarian" fails on an implied vegetarian', () => {
    const facts = new Map([[JAIN, flag(true)]]);
    const notVegetarian = { attribute: VEG, op: 'eq', value: { shape: 'flag', on: false }, need: 'must' } as Constraint;
    expect(checkConstraint({ constraint: notVegetarian, implications, facts })).toEqual({ attribute: VEG, outcome: 'fails', reason: 'implied_by:diet_jain' });
  });
});

describe('checkConstraint: the shape table and the check agree', () => {
  const FACTS: Record<Shape, FactState | null> = {
    amount: valid({ value: amount(24, 'g'), comparator: 'eq' }),
    range: valid({ value: range(20, 30, 'g'), comparator: 'between' }),
    ratio: valid({ value: { shape: 'ratio', a: 80, b: 100 }, comparator: 'eq' }),
    span: valid({ value: { shape: 'span', days: 30 }, comparator: 'eq' }),
    step: valid({ value: { shape: 'step', scale: scale('grade'), step: 'b' }, comparator: 'eq' }),
    flag: valid({ value: { shape: 'flag', on: true }, comparator: 'eq' }),
    choice: valid({ value: { shape: 'choice', code: 'isolate', of: vocab('whey_form') }, comparator: 'eq' }),
    text: null,
  };
  const VALUES: Record<Bound['shape'], Bound> = {
    amount: amount(24, 'g'),
    range: range(20, 30, 'g'),
    ratio: { shape: 'ratio', a: 80, b: 100 },
    span: { shape: 'span', num: 30, unit: unit('d') },
    step: { shape: 'step', step: 'b' },
    flag: { shape: 'flag', on: true },
    choice: { shape: 'choice', code: 'isolate' },
  };
  const valueFor = (op: Op, shape: Bound['shape']): Bound => (op === 'in' && shape === 'choice' ? { shape: 'choice', codes: ['isolate'] } : VALUES[shape]);

  it('decides every pair the table allows, and calls every other pair a shape mismatch', () => {
    const mismatches: string[] = [];
    for (const [kind, fact] of Object.entries(FACTS)) {
      if (fact === null) continue;
      for (const op of OPS) {
        for (const shape of Object.keys(VALUES) as Bound['shape'][]) {
          const allowed = BOUNDS[kind as Shape][op] === shape;
          const result = check({ attribute: PROTEIN, op, value: valueFor(op, shape) } as Omit<Constraint, 'need'>, fact);
          const mismatch = result.outcome === 'unknown' && result.reason === 'shape_mismatch';
          if (allowed === mismatch) mismatches.push(`${kind} ${op} ${shape}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});
