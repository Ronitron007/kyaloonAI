import { describe, expect, it } from 'vitest';
import { fallbackAnswer, gateAnswer, withBlocks, type FindResult, type PublishAnswerArgs } from '../../src/answer';
import { amount, attr, block, coll, findId, product, unit, wheyResult } from './fixtures';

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
      { product_id: ACME, claims: [attr('protein_per_serving_g'), attr('diet_vegetarian')] },
      { product_id: BRAND_C, claims: [attr('protein_per_serving_g')] },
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

describe('gateAnswer: a clean answer', () => {
  it('passes, and code writes the outcome, lanes, prices, health, claims and counts', () => {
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
          },
          {
            product_id: BRAND_C, rank: 2, lane: 'unknown', price: { paise: 149900, status: 'ok', age_h: 5 }, health: [],
            claims: [{ attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: { shape: 'amount', num: 25.5, unit: 'g' }, comparator: 'eq' }],
          },
        ],
        left_out: [{ reason: 'over ₹2,000', count: 4 }, { reason: 'held for pregnancy', count: 1 }],
        notes: ['Brand C Whey 100% has 25.5 g protein, but its label does not say if it is vegetarian.', '4 more are over budget.'],
      },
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
      detail: 'No stored result has find_id "find_7" in this chat. Use the find_id that find_products returned.',
    }]);
  });

  it('rule 2: each item is a card of that result, shown once', () => {
    expect(failuresOf(answer({
      items: [{ product_id: ACME, claims: [] }, { product_id: product(9), claims: [] }, { product_id: ACME, claims: [] }],
      notes: [],
    }))).toEqual([
      { rule: 'item_on_result', detail: `Item 2: product ${product(9)} is not a card of this result. Show only products from the cards of find_id "find_1".` },
      { rule: 'item_on_result', detail: 'Item 3: Acme Raw Whey Isolate is already item 1. Show each product once.' },
    ]);
  });

  it('rule 3: each claim names a fact on the card of that item', () => {
    expect(failuresOf(answer({
      items: [{ product_id: ACME, claims: [attr('whey_form'), attr('sugar_g'), attr('sugar_g')] }],
      notes: [],
    }))).toEqual([
      { rule: 'claim_on_card', detail: 'Item 1 claims "whey_form", which is not a fact on the card of Acme Raw Whey Isolate. Its facts are: protein_per_serving_g, diet_vegetarian, sugar_g.' },
      { rule: 'claim_on_card', detail: 'Item 1 claims "sugar_g" twice. Claim each fact once.' },
    ]);
  });

  it('rule 4: each number in the headline and the notes is a value of the stored request or result', () => {
    expect(failuresOf(answer({ headline: 'Acme Raw Whey Isolate costs ₹1,999.', notes: ['It has 30 g protein.'] }))).toEqual([
      { rule: 'number', detail: 'The headline has the number 1,999, which is not a value of this result. Use only numbers from the shown cards (facts, price, pack size), the counts left out, or the request.' },
      { rule: 'number', detail: 'Note 1 has the number 30, which is not a value of this result. Use only numbers from the shown cards (facts, price, pack size), the counts left out, or the request.' },
    ]);
  });

  it('rule 4: a fact of a card that the answer does not show is not a shown value', () => {
    expect(failuresOf(answer({ items: [{ product_id: ACME, claims: [] }], notes: ['Another one has 25.5 g protein.'] }))).toEqual([
      { rule: 'number', detail: 'Note 1 has the number 25.5, which is not a value of this result. Use only numbers from the shown cards (facts, price, pack size), the counts left out, or the request.' },
    ]);
  });

  it('rule 4: a price after Rs. or INR, and a decimal with no leading zero, are numbers too', () => {
    expect(failuresOf(answer({ headline: 'Acme Raw Whey Isolate costs Rs.999, or INR999.', notes: ['Each scoop has .5 g sugar.'] }))).toEqual([
      { rule: 'number', detail: 'The headline has the number 999, which is not a value of this result. Use only numbers from the shown cards (facts, price, pack size), the counts left out, or the request.' },
      { rule: 'number', detail: 'Note 1 has the number 0.5, which is not a value of this result. Use only numbers from the shown cards (facts, price, pack size), the counts left out, or the request.' },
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
  const passes = (text: string) => failuresOf(answer({ headline: text, notes: [] })).length === 0;

  it('a fact, a price in rupees, a pack size, a count left out and a request bound', () => {
    expect(passes('Acme Raw Whey Isolate: 27 g protein, under 1 g sugar, ₹1,849 for 1 kg.')).toBe(true);
    expect(passes('4 more are over ₹2,000, and 1 is held.')).toBe(true);
  });

  it('the count of items shown, and each rank up to it', () => {
    expect(passes('The top 2 picks. #1 is Acme Raw Whey Isolate.')).toBe(true);
    expect(passes('The top 3 picks.')).toBe(false);
  });

  it('digits inside a shown name or an ingredient name are not numbers', () => {
    expect(passes('Brand C Whey 100% and Acme Raw Whey Isolate, with vitamin B12, D3 and omega-3.')).toBe(true);
  });

  it('digits inside a collection code of the request are not numbers, and a quantity before a hyphen is', () => {
    const fiveHtp = { ...wheyResult(), request: { ...wheyResult().request, collections: [{ id: coll('ingredient:5-htp'), need: 'must' as const }] } };
    expect(failuresOf(answer({ headline: 'Two 5-HTP picks.', notes: [] }), fiveHtp)).toEqual([]);
    expect(failuresOf(answer({ headline: 'Two 5-HTP picks, each a 30-day supply.', notes: [] }), fiveHtp)).toEqual([
      { rule: 'number', detail: 'The headline has the number 30, which is not a value of this result. Use only numbers from the shown cards (facts, price, pack size), the counts left out, or the request.' },
    ]);
  });

  it('a ratio fact in % shows as 100 × a ÷ b, so 80/100 is the number 80', () => {
    const result = wheyResult();
    const [acme, ...rest] = result.ranked;
    if (acme === undefined) throw new Error('fixture has no card');
    const share = { attribute: attr('protein_share_of_powder'), label: 'Protein share of the powder', unit: unit('%'), value: { shape: 'ratio' as const, a: 80, b: 100 }, comparator: 'eq' as const };
    const withShare = { ...result, ranked: [{ ...acme, card: { ...acme.card, facts: [...acme.card.facts, share] } }, ...rest] };
    expect(failuresOf(answer({ headline: 'Acme Raw Whey Isolate is 80% protein.', notes: [] }), withShare)).toEqual([]);
  });

  it('a computed value matches at the display precision, so ₹56.03 is the price per serving of ₹1,849 over 33 servings', () => {
    const result = wheyResult();
    const [acme, ...rest] = result.ranked;
    if (acme === undefined) throw new Error('fixture has no card');
    const perServing = { attribute: attr('price_per_serving'), label: 'Price per serving', unit: unit('paise'), value: amount(184900 / 33, 'paise'), comparator: 'eq' as const };
    const withPerServing = { ...result, ranked: [{ ...acme, card: { ...acme.card, facts: [...acme.card.facts, perServing] } }, ...rest] };
    expect(failuresOf(answer({ headline: 'Acme Raw Whey Isolate costs ₹56.03 a serving.', notes: [] }), withPerServing)).toEqual([]);
  });

  it('a rounded price is a different number', () => {
    expect(passes('Acme Raw Whey Isolate costs ₹1,850.')).toBe(false);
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
      headline: 'These products meet what you asked for. Here are their facts.',
      items: [10, 11, 12, 13, 14].map((n) => ({ product_id: product(n), claims: ['protein_per_serving_g', 'diet_vegetarian', 'sugar_g'] })),
      notes: [],
    });
  });

  it('passes the gate for every outcome', () => {
    const results: FindResult[] = [
      wheyResult(),
      { ...wheyResult(), ranked: [] },
      { ...wheyResult(), unfound_mentions: [product(9)] },
      { ...wheyResult(), complete: false },
    ];
    expect(results.map((result) => {
      const gated = gate(fallbackAnswer(result), result);
      return gated.ok ? gated.answer.outcome : gated.failures;
    })).toEqual(['matches', 'no_fit', 'unresolved_identity', 'failure']);
  });
});
