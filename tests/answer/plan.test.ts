import { describe, expect, it } from 'vitest';
import { applyTilts, checkPlan, type CategoryContext, type FindProductsArgs, type SearchProfile } from '../../src/answer';
import { allergen, amount, attr, coll, crit, diet, pop, product, range, unit, wheyContext } from './fixtures';

const NO_PROFILE: SearchProfile = { populations: [], dietary_preferences: [], allergies: [] };

function plan(overrides: Partial<FindProductsArgs> = {}): FindProductsArgs {
  return {
    collections: [{ id: coll('type:whey-protein'), need: 'must' }],
    constraints: [{ attribute: attr('price_per_pack'), op: 'lte', value: amount(2000, 'INR'), need: 'must' }],
    text: null,
    objective: { kind: 'best_fit' },
    tilts: [],
    mentions: [],
    unresolved: [],
    ...overrides,
  };
}

const errorsOf = (args: FindProductsArgs, profile: SearchProfile = NO_PROFILE, context = wheyContext()) => {
  const checked = checkPlan({ args, context, profile });
  return checked.ok ? [] : checked.errors;
};

const DAYS = attr('days_of_supply');

function withSupplyField(): CategoryContext {
  return wheyContext().map((entry) => ({
    ...entry,
    fields: [...entry.fields, { code: DAYS, label: 'Days of supply', kind: 'span' as const, unit: unit('d'), filterable: true, comparable: true }],
  }));
}

describe('checkPlan: a valid plan', () => {
  it('becomes the ResolvedRequest, with the profile added', () => {
    const profile: SearchProfile = { populations: [pop('pregnant-lactating')], dietary_preferences: [diet('vegetarian')], allergies: [] };
    expect(checkPlan({ args: plan({ mentions: [product(1)], unresolved: ['chocolate'] }), context: wheyContext(), profile })).toEqual({
      ok: true,
      request: {
        collections: [{ id: 'type:whey-protein', need: 'must' }],
        constraints: [
          { attribute: 'price_per_pack', op: 'lte', value: { shape: 'amount', num: 200000, unit: 'paise' }, need: 'must' },
          { attribute: 'diet_vegetarian', op: 'eq', value: { shape: 'flag', on: true }, need: 'must' },
        ],
        text: null,
        objective: { kind: 'best_fit' },
        tilts: [],
        mentions: [product(1)],
        unresolved: ['chocolate'],
        populations: ['pregnant-lactating'],
      },
    });
  });

  it('accepts a related collection of the context', () => {
    expect(errorsOf(plan({ collections: [{ id: coll('type:yeast-protein'), need: 'must' }] }))).toEqual([]);
  });

  it('makes a profile allergy a must constraint that the product does not contain it', () => {
    const checked = checkPlan({ args: plan({ constraints: [] }), context: wheyContext(), profile: { ...NO_PROFILE, allergies: [allergen('milk')] } });
    expect(checked.ok && checked.request.constraints).toEqual([
      { attribute: 'allergen_milk', op: 'eq', value: { shape: 'flag', on: false }, need: 'must' },
    ]);
  });

  it('turns the model\'s matching prefer constraint into the profile\'s must, once', () => {
    const vegetarian = { attribute: attr('diet_vegetarian'), op: 'eq', value: { shape: 'flag', on: true }, need: 'prefer' } as const;
    const checked = checkPlan({ args: plan({ constraints: [vegetarian] }), context: wheyContext(), profile: { ...NO_PROFILE, dietary_preferences: [diet('vegetarian')] } });
    expect(checked.ok && checked.request.constraints).toEqual([{ ...vegetarian, need: 'must' }]);
  });
});

describe('checkPlan: the model writes the display unit, and code converts it to the canonical unit', () => {
  const constraintsOf = (args: FindProductsArgs, context = wheyContext()) => {
    const checked = checkPlan({ args, context, profile: NO_PROFILE });
    return checked.ok ? checked.request.constraints : checked.errors;
  };

  it('turns a price in rupees into integer paise', () => {
    expect(constraintsOf(plan({
      constraints: [
        { attribute: attr('price_per_pack'), op: 'lte', value: amount(1999.99, 'INR'), need: 'must' },
        { attribute: attr('price_per_serving'), op: 'between', value: range(40, 60.5, 'INR'), need: 'prefer' },
      ],
    }))).toEqual([
      { attribute: 'price_per_pack', op: 'lte', value: { shape: 'amount', num: 199999, unit: 'paise' }, need: 'must' },
      { attribute: 'price_per_serving', op: 'between', value: { shape: 'range', low: 4000, high: 6050, unit: 'paise' }, need: 'prefer' },
    ]);
  });

  it('turns a span in days, weeks or months into days, with 30 days in a month', () => {
    expect(constraintsOf(plan({
      constraints: [
        { attribute: DAYS, op: 'gte', value: { shape: 'span', num: 3, unit: unit('mo') }, need: 'must' },
        { attribute: DAYS, op: 'lte', value: { shape: 'span', num: 26, unit: unit('wk') }, need: 'must' },
        { attribute: DAYS, op: 'between', value: range(2, 4, 'wk'), need: 'must' },
        { attribute: DAYS, op: 'eq', value: { shape: 'span', num: 45, unit: unit('d') }, need: 'must' },
      ],
    }), withSupplyField())).toEqual([
      { attribute: 'days_of_supply', op: 'gte', value: { shape: 'span', num: 90, unit: 'd' }, need: 'must' },
      { attribute: 'days_of_supply', op: 'lte', value: { shape: 'span', num: 182, unit: 'd' }, need: 'must' },
      { attribute: 'days_of_supply', op: 'between', value: { shape: 'range', low: 14, high: 28, unit: 'd' }, need: 'must' },
      { attribute: 'days_of_supply', op: 'eq', value: { shape: 'span', num: 45, unit: 'd' }, need: 'must' },
    ]);
  });

  it('refuses a unit that code cannot convert to the field\'s unit', () => {
    expect(errorsOf(plan({
      constraints: [
        { attribute: attr('price_per_pack'), op: 'lte', value: amount(200000, 'paise'), need: 'must' },
        { attribute: DAYS, op: 'gte', value: { shape: 'span', num: 3, unit: unit('a') }, need: 'must' },
        { attribute: DAYS, op: 'between', value: range(1, 2, 'g'), need: 'must' },
      ],
    }), NO_PROFILE, withSupplyField())).toEqual([
      { path: '/constraints/0/value/unit', message: '"price_per_pack" is in paise. Write the value in INR.' },
      { path: '/constraints/1/value/unit', message: '"days_of_supply" is in d. Write the value in d, wk or mo.' },
      { path: '/constraints/2/value/unit', message: '"days_of_supply" is in d. Write the value in d, wk or mo.' },
    ]);
  });

  it('refuses a price below zero', () => {
    expect(errorsOf(plan({ constraints: [{ attribute: attr('price_per_pack'), op: 'between', value: range(-5, 100, 'INR'), need: 'must' }] }))).toEqual([
      { path: '/constraints/0/value/low', message: '"price_per_pack" needs a value of 0 or more.' },
    ]);
  });
});

describe('checkPlan: each error names its path and how to fix it', () => {
  it('a plan with no collection, no text and no mention, which names nothing to search', () => {
    expect(errorsOf(plan({ collections: [], text: null, mentions: [] }))).toEqual([{
      path: '',
      message: 'The plan names nothing to search. Add a collection from the category context, a text query or a mentioned product.',
    }]);
    expect(errorsOf(plan({ collections: [], text: { query: 'chocolate', need: 'must' }, mentions: [] }))).toEqual([]);
    expect(errorsOf(plan({ collections: [], text: null, mentions: [product(1)] }))).toEqual([]);
  });

  it('a collection that is not in the context', () => {
    expect(errorsOf(plan({ collections: [{ id: coll('type:wey'), need: 'must' }] }))).toEqual([{
      path: '/collections/0/id',
      message: '"type:wey" is not in the category context. Use one of these collections: type:whey-protein, type:yeast-protein, ingredient:whey-protein.',
    }]);
  });

  it('a field that is not in the context', () => {
    expect(errorsOf(plan({ constraints: [{ attribute: attr('protein_g'), op: 'gte', value: amount(25, 'g'), need: 'must' }] }))).toEqual([{
      path: '/constraints/0/attribute',
      message: '"protein_g" is not a field of the category context. Use one of these fields: price_per_pack, price_per_serving, protein_per_serving_g, whey_form, diet_vegetarian, allergen_milk.',
    }]);
  });

  it('a field that cannot filter', () => {
    expect(errorsOf(plan({ constraints: [{ attribute: attr('protein_share_of_powder'), op: 'gte', value: { shape: 'ratio', a: 80, b: 100 }, need: 'must' }] }))).toEqual([{
      path: '/constraints/0/attribute',
      message: '"protein_share_of_powder" is not filterable. Use one of these fields: price_per_pack, price_per_serving, protein_per_serving_g, whey_form, diet_vegetarian, allergen_milk.',
    }]);
  });

  it('an op that the field shape does not take', () => {
    expect(errorsOf(plan({ constraints: [{ attribute: attr('whey_form'), op: 'gte', value: amount(1, 'g'), need: 'must' }] }))).toEqual([{
      path: '/constraints/0/op',
      message: 'Op gte does not apply to "whey_form", a choice field. Use one of these ops: eq, in, contains.',
    }]);
  });

  it('a value shape that the field and op do not take', () => {
    expect(errorsOf(plan({ constraints: [{ attribute: attr('price_per_pack'), op: 'eq', value: { shape: 'flag', on: true }, need: 'must' }] }))).toEqual([{
      path: '/constraints/0/value/shape',
      message: '"price_per_pack" with op eq needs an amount value.',
    }]);
  });

  it('a unit that is not the field\'s unit', () => {
    expect(errorsOf(plan({ constraints: [{ attribute: attr('protein_per_serving_g'), op: 'between', value: range(20000, 30000, 'mg'), need: 'must' }] }))).toEqual([{
      path: '/constraints/0/value/unit',
      message: '"protein_per_serving_g" is in g. Write the value in g.',
    }]);
  });

  it('a choice code that the field does not list', () => {
    expect(errorsOf(plan({ constraints: [{ attribute: attr('whey_form'), op: 'in', value: { shape: 'choice', codes: ['isolate', 'native'] }, need: 'must' }] }))).toEqual([{
      path: '/constraints/0/value/codes/1',
      message: '"native" is not a value of "whey_form". Use one of these values: concentrate, isolate, hydrolysed, blend.',
    }]);
  });

  it('one field with both needs', () => {
    expect(errorsOf(plan({
      constraints: [
        { attribute: attr('price_per_pack'), op: 'lte', value: amount(2000, 'INR'), need: 'must' },
        { attribute: attr('price_per_pack'), op: 'lte', value: amount(1500, 'INR'), need: 'prefer' },
      ],
    }))).toEqual([{ path: '/constraints/1/need', message: '"price_per_pack" has must and prefer constraints. Give one field one need.' }]);
  });

  it('a constraint that contradicts the profile', () => {
    const notVegetarian = { attribute: attr('diet_vegetarian'), op: 'eq', value: { shape: 'flag', on: false }, need: 'must' } as const;
    expect(errorsOf(plan({ constraints: [notVegetarian] }), { ...NO_PROFILE, dietary_preferences: [diet('vegetarian')] })).toEqual([{
      path: '/constraints/0',
      message: '"diet_vegetarian" contradicts the shopper\'s profile. Leave it out, or update the profile first.',
    }]);
  });

  it('an objective on a field that cannot rank', () => {
    expect(errorsOf(plan({ objective: { kind: 'lowest', attribute: attr('whey_form') } }))).toEqual([{
      path: '/objective/attribute',
      message: '"whey_form" is not comparable. Use one of these fields: price_per_pack, price_per_serving, protein_per_serving_g, protein_share_of_powder.',
    }]);
    expect(errorsOf(plan({ objective: { kind: 'highest', attribute: attr('protein_g') } }))).toEqual([{
      path: '/objective/attribute',
      message: '"protein_g" is not a field of the category context. Use one of these fields: price_per_pack, price_per_serving, protein_per_serving_g, protein_share_of_powder.',
    }]);
  });

  it('a tilt on a criterion that the context does not list, or twice on one criterion', () => {
    expect(errorsOf(plan({
      tilts: [
        { criterion: crit('price'), delta: 0.1, reason: 'request' },
        { criterion: crit('dosage'), delta: 0.05, reason: 'request' },
        { criterion: crit('dosage'), delta: 0.05, reason: 'profile' },
      ],
    }))).toEqual([
      { path: '/tilts/0/criterion', message: '"price" is not a criterion of the category context. Use one of these criteria: dosage, form, safety_interactions, formulation_cofactors, additive_profile, communication.' },
      { path: '/tilts/2/criterion', message: '"dosage" is tilted twice. Tilt each criterion once.' },
    ]);
  });
});

describe('tilts: at most 0.20 in total, then the weights sum to 1', () => {
  it('scales the tilts down to 0.20 in total, keeping their proportions', () => {
    const checked = checkPlan({
      args: plan({ tilts: [{ criterion: crit('dosage'), delta: 0.3, reason: 'request' }, { criterion: crit('form'), delta: -0.1, reason: 'profile' }] }),
      context: wheyContext(),
      profile: NO_PROFILE,
    });
    const tilts = checked.ok ? checked.request.tilts : [];
    expect(tilts.map((tilt) => tilt.criterion)).toEqual(['dosage', 'form']);
    expect(tilts[0]?.delta).toBeCloseTo(0.15, 12);
    expect(tilts[1]?.delta).toBeCloseTo(-0.05, 12);
  });

  it('keeps tilts that are already within 0.20', () => {
    const tilts = [{ criterion: crit('dosage'), delta: 0.05, reason: 'request' }, { criterion: crit('communication'), delta: -0.05, reason: 'request' }] as const;
    const checked = checkPlan({ args: plan({ tilts: [...tilts] }), context: wheyContext(), profile: NO_PROFILE });
    expect(checked.ok && checked.request.tilts).toEqual(tilts);
  });

  const whey = new Map(wheyContext()[0]?.criteria.map((criterion) => [criterion.code, criterion.weight]));

  it('adds the deltas to the weights', () => {
    const weights = applyTilts(whey, [{ criterion: crit('dosage'), delta: 0.05, reason: 'request' }, { criterion: crit('communication'), delta: -0.05, reason: 'request' }]);
    expect(weights.get(crit('dosage'))).toBeCloseTo(0.37, 12);
    expect(weights.get(crit('communication'))).toBeCloseTo(0.05, 12);
    expect(weights.get(crit('form'))).toBeCloseTo(0.2, 12);
  });

  it('floors a weight at 0, then renormalizes so the weights sum to 1', () => {
    const weights = applyTilts(whey, [{ criterion: crit('communication'), delta: -0.15, reason: 'request' }, { criterion: crit('dosage'), delta: 0.05, reason: 'request' }]);
    expect(weights.get(crit('communication'))).toBe(0);
    expect(weights.get(crit('dosage'))).toBeCloseTo(0.37 / 0.95, 12);
    expect(weights.get(crit('form'))).toBeCloseTo(0.2 / 0.95, 12);
    expect([...weights.values()].reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1, 12);
  });
});
