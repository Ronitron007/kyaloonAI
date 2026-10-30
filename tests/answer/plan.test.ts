import { describe, expect, it } from 'vitest';
import { applyTilts, checkPlan, ConditionId, type CategoryContext, type CriterionCode, type FindProductsArgs, type SearchProfile, type WeightBounds } from '../../src/answer';
import { PROFILE_CONDITION_NEED } from '../../src/llm/system_prompt';
import { allergen, amount, attr, coll, crit, diet, pop, product, range, unit, wheyContext } from './fixtures';

const NO_PROFILE: SearchProfile = { populations: [], dietary_preferences: [], allergies: [] };

function plan(overrides: Partial<FindProductsArgs> = {}): FindProductsArgs {
  return {
    collections: [{ id: coll('type:whey-protein'), need: 'must' }],
    constraints: [{ attribute: attr('price_per_pack'), op: 'lte', value: amount(2000, 'INR'), need: 'must' }],
    conditions: [],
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
          { attribute: 'diet_vegetarian', op: 'eq', value: { shape: 'flag', on: true }, need: PROFILE_CONDITION_NEED },
        ],
        conditions: [],
        text: null,
        objective: { kind: 'best_fit' },
        tilts: [],
        mentions: [product(1)],
        unresolved: ['chocolate'],
        populations: ['pregnant-lactating'],
      },
    });
  });

  it('keeps the conditions of the plan in the request', () => {
    const condition = { id: ConditionId.parse('no_artificial_sweetener'), text: 'No artificial sweetener', need: 'must' as const, search: ['sucralose'] };
    const checked = checkPlan({ args: plan({ conditions: [condition] }), context: wheyContext(), profile: NO_PROFILE });
    expect(checked.ok && checked.request.conditions).toEqual([condition]);
  });

  it('refuses a condition id that equals a field code of the context', () => {
    const condition = { id: ConditionId.parse('whey_form'), text: 'An isolate', need: 'must' as const, search: ['isolate'] };
    expect(errorsOf(plan({ conditions: [condition] }))).toEqual([
      { path: '/conditions/0/id', message: '"whey_form" is a field of the category context. Use a constraint on that field, or give the condition another id.' },
    ]);
  });

  it('accepts a related collection of the context', () => {
    expect(errorsOf(plan({ collections: [{ id: coll('type:yeast-protein'), need: 'must' }] }))).toEqual([]);
  });

  it('accepts a follow-up that picks the parent that the context names only in collection.parent', () => {
    const specContext = wheyContext().map((entry) => ({ ...entry, related: entry.related.filter((related) => related.relation !== 'parent') }));
    expect(errorsOf(plan({ collections: [{ id: coll('type:protein-supplements'), need: 'must' }] }), NO_PROFILE, specContext)).toEqual([]);
  });

  // The profile constraints take the need of the profile conditions of the prompt (plan.profile_constraint_need).
  it('makes a profile allergy a constraint that the product does not contain it, with the need PROFILE_CONDITION_NEED', () => {
    expect(PROFILE_CONDITION_NEED).toBe('prefer');
    const checked = checkPlan({ args: plan({ constraints: [] }), context: wheyContext(), profile: { ...NO_PROFILE, allergies: [allergen('milk')] } });
    expect(checked.ok && checked.request.constraints).toEqual([
      { attribute: 'allergen_milk', op: 'eq', value: { shape: 'flag', on: false }, need: PROFILE_CONDITION_NEED },
    ]);
  });

  it('keeps one constraint for the model\'s matching constraint and the profile\'s, with the stronger need of the two', () => {
    for (const need of ['must', 'prefer'] as const) {
      const vegetarian = { attribute: attr('diet_vegetarian'), op: 'eq', value: { shape: 'flag', on: true }, need } as const;
      const checked = checkPlan({ args: plan({ constraints: [vegetarian] }), context: wheyContext(), profile: { ...NO_PROFILE, dietary_preferences: [diet('vegetarian')] } });
      const stronger = need === 'must' || PROFILE_CONDITION_NEED === 'must' ? 'must' : 'prefer';
      expect(checked.ok && checked.request.constraints, need).toEqual([{ ...vegetarian, need: stronger }]);
    }
  });

  // A must of the shopper stays must when the profile need is prefer.
  it('keeps the shopper\'s must on a constraint that the profile also adds as prefer', () => {
    const vegetarian = { attribute: attr('diet_vegetarian'), op: 'eq', value: { shape: 'flag', on: true }, need: 'must' } as const;
    const checked = checkPlan({ args: plan({ constraints: [vegetarian] }), context: wheyContext(), profile: { ...NO_PROFILE, dietary_preferences: [diet('vegetarian')] } });
    expect(checked.ok && checked.request.constraints).toEqual([
      { attribute: 'diet_vegetarian', op: 'eq', value: { shape: 'flag', on: true }, need: 'must' },
    ]);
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
      message: '"type:wey" is not in the category context. Use one of these collections: type:whey-protein, type:protein-supplements, type:yeast-protein, ingredient:whey-protein.',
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
  const NO_BOUNDS = new Map<CriterionCode, WeightBounds>();
  const rounded = (tilted: ReturnType<typeof applyTilts>) =>
    (tilted.ok ? { ok: true, weights: Object.fromEntries([...tilted.weights].map(([criterion, weight]) => [criterion, Number(weight.toFixed(6))])) } : tilted);

  it('adds the deltas to the weights', () => {
    expect(rounded(applyTilts({
      weights: whey,
      tilts: [{ criterion: crit('dosage'), delta: 0.05, reason: 'request' }, { criterion: crit('communication'), delta: -0.05, reason: 'request' }],
      bounds: NO_BOUNDS,
    }))).toEqual({
      ok: true,
      weights: { dosage: 0.37, form: 0.2, safety_interactions: 0.16, formulation_cofactors: 0.12, additive_profile: 0.1, communication: 0.05 },
    });
  });

  it('floors a weight at 0, then renormalizes so the weights sum to 1', () => {
    expect(rounded(applyTilts({
      weights: whey,
      tilts: [{ criterion: crit('communication'), delta: -0.15, reason: 'request' }, { criterion: crit('dosage'), delta: 0.05, reason: 'request' }],
      bounds: NO_BOUNDS,
    }))).toEqual({
      ok: true,
      weights: { dosage: 0.389474, form: 0.210526, safety_interactions: 0.168421, formulation_cofactors: 0.126316, additive_profile: 0.105263, communication: 0 },
    });
  });

  it('then holds each weight inside its bounds, and moves the rest to the other criteria in proportion', () => {
    const cap = new Map([[crit('communication'), { min: 0, max: 0.1 }]]);
    expect(rounded(applyTilts({ weights: whey, tilts: [{ criterion: crit('dosage'), delta: -0.1, reason: 'request' }], bounds: cap }))).toEqual({
      ok: true,
      weights: { dosage: 0.2475, form: 0.225, safety_interactions: 0.18, formulation_cofactors: 0.135, additive_profile: 0.1125, communication: 0.1 },
    });
  });

  it('raises a weight to its minimum, and takes that mass from the others in proportion', () => {
    const floor = new Map([[crit('communication'), { min: 0.08, max: 0.1 }]]);
    expect(rounded(applyTilts({ weights: whey, tilts: [{ criterion: crit('communication'), delta: -0.1, reason: 'request' }], bounds: floor }))).toEqual({
      ok: true,
      weights: { dosage: 0.327111, form: 0.204444, safety_interactions: 0.163556, formulation_cofactors: 0.122667, additive_profile: 0.102222, communication: 0.08 },
    });
  });

  it('gives weights inside their bounds that sum to 1, on 500 seeded packs, bounds and tilts', () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const codes = [...whey.keys()];
    const broken: string[] = [];
    for (let run = 0; run < 500; run += 1) {
      const raw = codes.map(() => 0.05 + random());
      const sum = raw.reduce((total, weight) => total + weight, 0);
      const weights = new Map(codes.map((code, i) => [code, (raw[i] ?? 0) / sum]));
      const bounds = new Map([...weights].map(([code, weight]) => [code, {
        min: random() < 0.3 ? weight * random() : 0,
        max: random() < 0.3 ? Math.min(1, weight * (1 + random())) : 1,
      }]));
      const deltas = codes.map(() => random() - 0.5);
      const scale = 0.2 / deltas.reduce((total, delta) => total + Math.abs(delta), 0);
      const tilts = codes.map((criterion, i) => ({ criterion, delta: (deltas[i] ?? 0) * scale, reason: 'request' as const }));
      const tilted = applyTilts({ weights, tilts, bounds });
      if (!tilted.ok) {
        broken.push(`run ${run}: ${tilted.reason}`);
        continue;
      }
      const total = [...tilted.weights.values()].reduce((sum, weight) => sum + weight, 0);
      if (Math.abs(total - 1) > 1e-9) broken.push(`run ${run}: the weights sum to ${total}`);
      for (const [code, weight] of tilted.weights) {
        const bound = bounds.get(code) ?? { min: 0, max: 1 };
        if (weight < bound.min - 1e-9 || weight > bound.max + 1e-9) broken.push(`run ${run}: ${code} is ${weight}, outside ${bound.min} to ${bound.max}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it('refuses bounds that cannot give weights that sum to 1, and a bound outside 0 to 1', () => {
    const tight = new Map([...whey.keys()].map((criterion) => [criterion, { min: 0, max: 0.1 }]));
    expect(applyTilts({ weights: whey, tilts: [], bounds: tight })).toEqual({ ok: false, reason: 'The bounds of the criteria cannot give weights that sum to 1.' });
    expect(applyTilts({ weights: whey, tilts: [], bounds: new Map([[crit('form'), { min: 0.3, max: 0.2 }]]) }))
      .toEqual({ ok: false, reason: 'The bounds of "form" need 0 ≤ min ≤ max ≤ 1.' });
  });
});
