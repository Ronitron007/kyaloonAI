import { describe, expect, it } from 'vitest';
import { fallbackAnswer, gateAnswer, withBlocks, type FindResult, type PublishAnswerArgs } from '../../src/answer';
import { amount, attr, block, coll, findId, pack, product, unit, wheyResult } from './fixtures';

function lookupOf(...results: FindResult[]) {
  const stored = new Map(results.map((result) => [result.find_id, result]));
  return (id: PublishAnswerArgs['find_id']) => stored.get(id);
}

const ACME = product(1);
const BRAND_C = product(2);

function answer(overrides: Partial<PublishAnswerArgs> = {}): PublishAnswerArgs {
  return {
    find_id: findId('find_1'),
    headline: 'Acme Raw Whey Isolate is the best vegetarian whey under ₹2,000, at ₹1,849.',
    items: [
      { product_id: ACME, claims: [attr('protein_per_serving_g'), attr('diet_vegetarian')], verdicts: [] },
      { product_id: BRAND_C, claims: [attr('protein_per_serving_g')], verdicts: [] },
    ],
    notes: ['Brand C Whey 100% has 25.5 g protein, but its label does not say if it is vegetarian.', '4 more are over budget.'],
    ...overrides,
  };
}

const gate = (args: PublishAnswerArgs, result: FindResult = wheyResult()) => gateAnswer({ args, storedInThisChat: lookupOf(result) });
const failuresOf = (args: PublishAnswerArgs, result?: FindResult) => {
  const gated = gate(args, result);
  return gated.ok ? [] : gated.failures;
};

const bare = (where: string, number: string) => ({
  rule: 'number',
  detail: `${where} has the number ${number}, with no unit. A number with no unit may only be the number of products shown or a count left out. Write a price, an amount or a limit with its unit, such as ₹2,000 or 25 g.`,
});
const withUnit = (where: string, text: string) => ({
  rule: 'number',
  detail: `${where} has "${text}", which is not a value of this result in that unit. Use only values from the shown cards (facts, price, pack size) or the request, each in its own unit.`,
});
const unknownUnit = (where: string, text: string, word: string) => ({
  rule: 'number',
  detail: `${where} has "${text}", with the unknown unit "${word}". Write each value in a unit that the cards show, such as g, mg, %, days or ₹.`,
});

describe('gateAnswer: a clean answer', () => {
  it('passes, and code writes the outcome, lanes, prices, health, claims, scores and counts', () => {
    expect(gate(answer())).toEqual({
      ok: true,
      answer: {
        find_id: 'find_1',
        outcome: 'matches',
        headline: 'Acme Raw Whey Isolate is the best vegetarian whey under ₹2,000, at ₹1,849.',
        items: [
          {
            product_id: ACME, rank: 1, lane: 'match', price: { paise: 184900, status: 'ok', age_h: 3 }, health: [],
            claims: [
              { attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: { shape: 'amount', num: 27, unit: 'g' }, comparator: 'eq' },
              { attribute: 'diet_vegetarian', label: 'diet_vegetarian', value: { shape: 'flag', on: true }, comparator: 'eq' },
            ],
            eval_final: 7.6, conditions: [],
          },
          {
            product_id: BRAND_C, rank: 2, lane: 'unknown', price: { paise: 149900, status: 'ok', age_h: 5 }, health: [],
            claims: [{ attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: { shape: 'amount', num: 25.5, unit: 'g' }, comparator: 'eq' }],
            eval_final: 7, conditions: [],
          },
        ],
        left_out: [{ reason: 'over ₹2,000', count: 4 }, { reason: 'held for pregnancy', count: 1 }],
        notes: ['Brand C Whey 100% has 25.5 g protein, but its label does not say if it is vegetarian.', '4 more are over budget.'],
      },
      dropped: [],
      trimmed: { evidence: 0, cut_texts: 0, claims: 0, notes: 0 },
      fallback: false,
    });
  });

  it('then takes the blocks that Jev picked, and none for a product that Jev did not answer', () => {
    const gated = gate(answer());
    const card = gated.ok ? withBlocks(gated.answer, new Map([[ACME, block(2)]])) : null;
    expect(card?.items.map((item) => [item.product_id, item.block])).toEqual([[ACME, block(2)], [BRAND_C, null]]);
  });
});

describe('gateAnswer: each rule refuses its case', () => {
  it('rule 1: find_id names a stored result of this chat', () => {
    expect(failuresOf(answer({ find_id: findId('find_7') }))).toEqual([{
      rule: 'find_id',
      detail: 'No stored result has find_id "find_7" in this chat. A chat keeps only its newest 20 results. Call find_products again, and publish the find_id that it returns.',
    }]);
  });

  it('rule 2: each item is a card of that result, shown once', () => {
    expect(failuresOf(answer({
      items: [{ product_id: ACME, claims: [], verdicts: [] }, { product_id: product(9), claims: [], verdicts: [] }, { product_id: ACME, claims: [], verdicts: [] }],
      notes: [],
    }))).toEqual([
      { rule: 'item_on_result', detail: `Item 2: product ${product(9)} is not a card of this result. Show only products from the cards of find_id "find_1".` },
      { rule: 'item_on_result', detail: 'Item 3: Acme Raw Whey Isolate is already item 1. Show each product once.' },
    ]);
  });

  it('rule 3: each claim names a fact on the card of that item', () => {
    expect(failuresOf(answer({
      items: [{ product_id: ACME, claims: [attr('whey_form'), attr('sugar_g'), attr('sugar_g')], verdicts: [] }],
      notes: [],
    }))).toEqual([
      { rule: 'claim_on_card', detail: 'Item 1 claims "whey_form", which is not a fact on the card of Acme Raw Whey Isolate. Its facts are: protein_per_serving_g, diet_vegetarian, sugar_g.' },
      { rule: 'claim_on_card', detail: 'Item 1 claims "sugar_g" twice. Claim each fact once.' },
    ]);
  });

  it('rule 4: each number in the headline and the notes is a value of the stored request or result', () => {
    expect(failuresOf(answer({ headline: 'Acme Raw Whey Isolate costs ₹1,999.', notes: ['It has 30 g protein, and 9 more fit.'] }))).toEqual([
      withUnit('The headline', '₹1,999'),
      withUnit('Note 1', '30 g'),
      bare('Note 1', '9'),
    ]);
  });

  it('rule 4: a fact of a card that the answer does not show is not a shown value', () => {
    expect(failuresOf(answer({ items: [{ product_id: ACME, claims: [], verdicts: [] }], notes: ['Another one has 25.5 g protein.'] }))).toEqual([
      withUnit('Note 1', '25.5 g'),
    ]);
  });

  it('rule 4: a price after Rs. or INR, and a decimal with no leading zero, are numbers too', () => {
    expect(failuresOf(answer({ headline: 'Acme Raw Whey Isolate costs Rs.999, or INR999.', notes: ['Each scoop has .5 g sugar.'] }))).toEqual([
      withUnit('The headline', 'Rs.999'),
      withUnit('Note 1', '.5 g'),
    ]);
  });

  it('rule 4: digits outside 0 to 9 cannot be checked', () => {
    expect(failuresOf(answer({ notes: ['₹२,००० से कम'] }))).toEqual([
      { rule: 'number', detail: 'Note 1 has digits outside 0 to 9. Write each number with the digits 0 to 9.' },
    ]);
  });

  it('rule 5: the item list is empty only when the result has no cards', () => {
    expect(failuresOf(answer({ headline: 'Nothing fits.', items: [], notes: [] }))).toEqual([
      { rule: 'items_empty', detail: 'The answer shows no product, but the result has 3 cards. Show at least one card.' },
    ]);
    expect(failuresOf(answer({ headline: 'Nothing fits.', items: [], notes: [] }), { ...wheyResult(), ranked: [] })).toEqual([]);
  });
});

describe('gateAnswer: the numbers that may appear', () => {
  const failuresIn = (headline: string, result?: FindResult) => failuresOf(answer({ headline, notes: [] }), result);

  function withFirstFact(fact: FindResult['ranked'][number]['card']['facts'][number]): FindResult {
    const result = wheyResult();
    const [acme, ...rest] = result.ranked;
    if (acme === undefined) throw new Error('fixture has no card');
    return { ...result, ranked: [{ ...acme, card: { ...acme.card, facts: [...acme.card.facts, fact] } }, ...rest] };
  }

  it('a fact, a price in rupees, a pack size, a count left out and a request bound, each in its own unit', () => {
    expect(failuresIn('Acme Raw Whey Isolate: 27 g protein, under 1 g sugar, ₹1,849 for 1 kg.')).toEqual([]);
    expect(failuresIn('4 more are over Rs. 2,000, and 1 is held.')).toEqual([]);
  });

  it('a number with a unit must be a value in that unit, so 27 kg is not the 27 g fact', () => {
    expect(failuresIn('Acme Raw Whey Isolate has 27 kg protein for ₹27.')).toEqual([withUnit('The headline', '27 kg'), withUnit('The headline', '₹27')]);
  });

  function fiveCreatineCards(): FindResult {
    const base = wheyResult();
    const [acme] = base.ranked;
    if (acme === undefined) throw new Error('fixture has no card');
    const creatine = { attribute: attr('creatine_g'), label: 'Creatine per serving', unit: unit('g'), value: amount(24, 'g'), comparator: 'eq' as const };
    return {
      ...base,
      left_out: [{ reason: 'over ₹2,000', count: 7, kind: 'checked' }],
      ranked: [1, 2, 3, 4, 5].map((n) => ({
        candidate_blocks: [],
        card: { ...acme.card, product_id: product(n), name: `Creatine ${n}`, brand: 'Acme', pack: { id: pack(n), size: '250 g' }, facts: [creatine] },
      })),
    };
  }
  const allFive = [1, 2, 3, 4, 5].map((n) => ({ product_id: product(n), claims: [], verdicts: [] }));
  const failuresForFive = (headline: string) => failuresOf(answer({ headline, items: allFive, notes: [] }), fiveCreatineCards());

  it('a bare number may equal the count of products shown, but a rank gives no pass', () => {
    expect(failuresForFive('Each has 5 g creatine.')).toEqual([withUnit('The headline', '5 g')]);
    expect(failuresForFive('The top 5 picks.')).toEqual([]);
    expect(failuresForFive('#2 is the best value.')).toEqual([bare('The headline', '2')]);
  });

  it('a number before a word that names no known unit is refused, even when it equals the count of products', () => {
    expect(failuresIn('Acme Raw Whey Isolate is 1 lb, or 2 oz, with 5 gr of sugar.')).toEqual([
      unknownUnit('The headline', '1 lb', 'lb'), unknownUnit('The headline', '2 oz', 'oz'), unknownUnit('The headline', '5 gr', 'gr'),
    ]);
    expect(failuresForFive('The top 5 tubs.')).toEqual([unknownUnit('The headline', '5 tubs', 'tubs')]);
  });

  it('a unit one or two words after a word that names no unit still makes the number unit-bearing', () => {
    expect(failuresIn('It has 4 more grams of protein.')).toEqual([withUnit('The headline', '4 more grams')]);
    const three = [ACME, BRAND_C, product(3)].map((product_id) => ({ product_id, claims: [], verdicts: [] }));
    expect(failuresOf(answer({ headline: 'Take 3 a day.', items: three, notes: [] }))).toEqual([unknownUnit('The headline', '3 a day', 'a day')]);
    expect(failuresOf(answer({ headline: 'The top 3 picks.', items: three, notes: ['4 more are over budget, and 1 is held.'] }))).toEqual([]);
  });

  it('a range carries its unit to both ends, so the 5 in "5-24 g" is 5 g, not the count of 5 products', () => {
    expect(failuresForFive('Each has 5-24 g creatine.')).toEqual([withUnit('The headline', '5-24 g')]);
    expect(failuresForFive('Each has 5 to 24 g creatine.')).toEqual([withUnit('The headline', '5 to 24 g')]);
    expect(failuresForFive('Each has between 5 and 24 g creatine.')).toEqual([withUnit('The headline', '5 and 24 g')]);
  });

  it('a pack count and a CFU amount must be values in their own units', () => {
    expect(failuresForFive('Each has 24 capsules and 5 billion CFU.')).toEqual([withUnit('The headline', '24 capsules'), withUnit('The headline', '5 billion CFU')]);
    const cfu = { attribute: attr('cfu_per_serving'), label: 'CFU per serving', unit: unit('[CFU]'), value: amount(5e9, '[CFU]'), comparator: 'eq' as const };
    const capsules = withFirstFact(cfu);
    const [first, ...rest] = capsules.ranked;
    if (first === undefined) throw new Error('fixture has no card');
    const sized = { ...capsules, ranked: [{ ...first, card: { ...first.card, pack: { id: pack(1), size: '60 capsules (30 servings)' } } }, ...rest] };
    expect(failuresIn('Acme Raw Whey Isolate has 60 capsules, 30 servings and 5 billion CFU.', sized)).toEqual([]);
  });

  it('reads "2k" as 2000, and any run of spaces as one space', () => {
    expect(failuresIn('All are under ₹2k.')).toEqual([]);
    expect(failuresIn('All are under ₹3k.')).toEqual([withUnit('The headline', '₹3k')]);
    expect(failuresIn('Acme Raw Whey Isolate has 27  g protein, not 5  g.')).toEqual([withUnit('The headline', '5 g')]);
  });

  it('a number with no unit may only be a count, so a price, an amount or a request bound needs its unit (RealDose #419)', () => {
    expect(failuresIn('Acme Raw Whey Isolate costs 2,000, and its protein is 25.')).toEqual([bare('The headline', '2,000'), bare('The headline', '25')]);
    expect(failuresIn('All are under 2k.')).toEqual([bare('The headline', '2,000')]);
    expect(failuresIn('Acme Raw Whey Isolate costs 1,849 and has 27.')).toEqual([bare('The headline', '1,849'), bare('The headline', '27')]);
    expect(failuresIn('These 2 are the best. 4 more are over ₹2,000, and 1 is held.')).toEqual([]);
  });

  it('a span in weeks or months is read in days', () => {
    const base = wheyResult();
    const supply = { attribute: attr('days_of_supply'), op: 'gte' as const, value: { shape: 'span' as const, num: 90, unit: unit('d') }, need: 'must' as const };
    const lasting = { ...base, request: { ...base.request, constraints: [...base.request.constraints, supply] } };
    expect(failuresIn('Each lasts at least 3 months, or 90 days.', lasting)).toEqual([]);
    expect(failuresIn('Each lasts at least 12 weeks.', lasting)).toEqual([withUnit('The headline', '12 weeks')]);
  });

  it('digits inside a shown name or an ingredient name are not numbers', () => {
    expect(failuresIn('Brand C Whey 100% and Acme Raw Whey Isolate, with vitamin B12, D3 and omega-3.')).toEqual([]);
  });

  it('digits inside a collection code of the request are not numbers, and a quantity before a hyphen is', () => {
    const fiveHtp = { ...wheyResult(), request: { ...wheyResult().request, collections: [{ id: coll('ingredient:5-htp'), need: 'must' as const }] } };
    expect(failuresIn('Two 5-HTP picks.', fiveHtp)).toEqual([]);
    expect(failuresIn('Two 5-HTP picks, each a 30-day supply.', fiveHtp)).toEqual([withUnit('The headline', '30-day')]);
  });

  it('a ratio fact in % shows as 100 × a ÷ b, so 80/100 is 80%', () => {
    const share = { attribute: attr('protein_share_of_powder'), label: 'Protein share of the powder', unit: unit('%'), value: { shape: 'ratio' as const, a: 80, b: 100 }, comparator: 'eq' as const };
    expect(failuresIn('Acme Raw Whey Isolate is 80% protein.', withFirstFact(share))).toEqual([]);
  });

  it('a ratio bound of the request is in the unit of its field in the stored context, so 70/100 in % is 70%', () => {
    const base = wheyResult();
    const share = { attribute: attr('protein_share_of_powder'), op: 'gte' as const, value: { shape: 'ratio' as const, a: 70, b: 100 }, need: 'prefer' as const };
    const asked = { ...base, request: { ...base.request, constraints: [...base.request.constraints, share] } };
    expect(failuresIn('Each is at least 70% protein.', asked)).toEqual([]);
  });

  it('a computed value matches at the display precision, so ₹56.03 is the price per serving of ₹1,849 over 33 servings', () => {
    const perServing = { attribute: attr('price_per_serving'), label: 'Price per serving', unit: unit('paise'), value: amount(184900 / 33, 'paise'), comparator: 'eq' as const };
    expect(failuresIn('Acme Raw Whey Isolate costs ₹56.03 a serving.', withFirstFact(perServing))).toEqual([]);
  });

  it('a rounded price is a different number', () => {
    expect(failuresIn('Acme Raw Whey Isolate costs ₹1,850.')).toEqual([withUnit('The headline', '₹1,850')]);
  });
});

describe('fallbackAnswer', () => {
  it('is code\'s rank order, the top 5 cards, their facts as claims, a fixed headline and no notes', () => {
    const result = wheyResult();
    const items = Array.from({ length: 7 }, (_, i) => {
      const first = result.ranked[0];
      if (first === undefined) throw new Error('fixture has no card');
      return { ...first, card: { ...first.card, product_id: product(10 + i), name: `Whey ${i}` } };
    });
    expect(fallbackAnswer({ ...result, ranked: items })).toEqual({
      find_id: 'find_1',
      headline: 'At least one of these products meets all that you asked for. Each card shows its checks.',
      items: [10, 11, 12, 13, 14].map((n) => ({ product_id: product(n), claims: ['protein_per_serving_g', 'diet_vegetarian', 'sugar_g'], verdicts: [] })),
      notes: [],
    });
  });

  it('passes the gate for every outcome, with a fixed headline that is true of every card it shows', () => {
    const result = wheyResult();
    const results: FindResult[] = [
      result,
      { ...result, ranked: result.ranked.filter(({ card }) => card.lane === 'unknown') },
      { ...result, ranked: [] },
      { ...result, unfound_mentions: [product(9)] },
      { ...result, complete: false },
    ];
    expect(results.map((each) => {
      const gated = gate(fallbackAnswer(each), each);
      return gated.ok ? [gated.answer.outcome, gated.answer.items.map((item) => item.lane), gated.answer.headline] : gated.failures;
    })).toEqual([
      ['matches', ['match', 'unknown', 'unknown'], 'At least one of these products meets all that you asked for. Each card shows its checks.'],
      ['unknown', ['unknown', 'unknown'], 'These products might fit, but some facts are not confirmed.'],
      ['no_fit', [], 'No product meets all that you asked for.'],
      ['unresolved_identity', ['match', 'unknown', 'unknown'], 'We could not find a product that you named.'],
      ['failure', ['match', 'unknown', 'unknown'], 'The search did not finish. Here is what we checked.'],
    ]);
  });
});
