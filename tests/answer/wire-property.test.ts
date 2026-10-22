import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  fallbackAnswer, gateAnswer, parseAnswerCard, withBlocks, type Card, type CardFact, type ConstraintResult, type FindId, type FindResult, type PublishAnswerArgs,
} from '../../src/answer';
import { attr, block, paise, pop, product, scale, unit, vocab, wheyResult } from './fixtures';

// Each string and number field mixes good values with values that the contract refuses.
const NUMBER = fc.oneof(fc.double(), fc.constantFrom(0, -0.2, 1, 24, 25.5));
const TEXT = fc.constantFrom('Protein per serving', 'शाकाहारी', 'over ₹2,000', '', '   ', 'Protein\nper serving', 'NUL\u0000', 'x'.repeat(201), '\uD800');
const CODE = fc.constantFrom('isolate', 'concentrate', '3rd-party', 'Isolate', 'Batch tested', '');
const UNIT = fc.constantFrom('g', '%', 'paise').map(unit);
const ATTRIBUTE = fc.constantFrom('protein_per_serving_g', 'whey_form', 'diet_vegetarian', 'sugar_g', 'testing').map(attr);

const ORDERED = fc.oneof(
  fc.record({ shape: fc.constant('amount' as const), num: NUMBER, unit: UNIT }),
  fc.record({ shape: fc.constant('ratio' as const), a: NUMBER, b: NUMBER }),
  fc.record({ shape: fc.constant('span' as const), days: NUMBER }),
);
const EQ_ONLY = fc.oneof(
  fc.record({ shape: fc.constant('flag' as const), on: fc.boolean() }),
  fc.record({ shape: fc.constant('step' as const), scale: fc.constant(scale('testing')), step: CODE }),
  fc.record({ shape: fc.constant('choice' as const), code: CODE, of: fc.constant(vocab('whey_form')) }),
  fc.record({ shape: fc.constant('choice' as const), codes: fc.array(CODE, { maxLength: 22 }), of: fc.constant(vocab('whey_form')) }),
);
const RANGE = fc.record({ shape: fc.constant('range' as const), low: NUMBER, high: NUMBER, unit: UNIT }, { requiredKeys: ['shape', 'unit'] });

const FACT: fc.Arbitrary<CardFact> = fc
  .tuple(
    fc.record({ attribute: ATTRIBUTE, label: TEXT, unit: UNIT }, { requiredKeys: ['attribute', 'label'] }),
    fc.oneof(
      fc.record({ comparator: fc.constant('eq' as const), value: fc.oneof(ORDERED, EQ_ONLY) }),
      fc.record({ comparator: fc.constantFrom('gte' as const, 'lte' as const, 'gt' as const, 'lt' as const), value: ORDERED }),
      fc.record({ comparator: fc.constant('between' as const), value: RANGE }),
    ),
  )
  .map(([keys, stated]) => ({ ...keys, ...stated }));

const CONSTRAINT: fc.Arbitrary<ConstraintResult> = fc.oneof(
  fc.record({ attribute: fc.constantFrom('price_per_pack', 'diet_vegetarian').map(attr), outcome: fc.constantFrom('meets' as const, 'fails' as const) }),
  fc.record({ attribute: fc.constantFrom('price_per_pack', 'diet_vegetarian').map(attr), outcome: fc.constant('unknown' as const), reason: fc.constant('not_reported' as const) }),
);

const CARD: fc.Arbitrary<Card> = fc
  .record({
    product: fc.integer({ min: 1, max: 12 }),
    lane: fc.constantFrom('match' as const, 'unknown' as const, 'weak' as const),
    constraints: fc.array(CONSTRAINT, { maxLength: 3 }),
    health: fc.array(fc.record({ population: fc.constantFrom('pregnancy', 'kidney_disease').map(pop), result: fc.constantFrom('caution' as const, 'passes' as const, 'not_assessed' as const) }), { maxLength: 3 }),
    price: fc.option(
      fc.record({
        paise: fc.integer({ min: 0, max: 200_000_000 }).map(paise),
        status: fc.constantFrom('ok' as const, 'stale' as const, 'unresolved' as const, 'delisted' as const),
        age_h: fc.option(NUMBER, { nil: null }),
      }),
      { nil: null },
    ),
    facts: fc.array(FACT, { maxLength: 10 }),
  })
  .map(({ product: n, ...rest }) => ({ product_id: product(n), name: 'Whey', brand: 'Acme', pack: null, reasons: [], fit: 0.5, eval_final: 7, evidence: [], ...rest }));

const RESULT: fc.Arbitrary<FindResult> = fc
  .record({
    complete: fc.boolean(),
    unfound: fc.boolean(),
    ranked: fc.array(CARD, { maxLength: 8 }),
    left_out: fc.array(fc.record({ reason: TEXT, count: fc.oneof(fc.integer({ min: -1, max: 9 }), fc.constantFrom(1.5, Number.NaN)), kind: fc.constantFrom('checked' as const, 'not_checked' as const) }), { maxLength: 4 }),
  })
  .map(({ complete, unfound, ranked, left_out }) => ({
    ...wheyResult(),
    complete,
    unfound_mentions: unfound ? [product(99)] : [],
    ranked: ranked.map((card) => ({ card, candidate_blocks: [] })),
    left_out,
  }));

/** A model answer that passes the gate. It shows the result's products with a choice of their facts, and its text has no number. */
function modelAnswer(result: FindResult, picks: readonly boolean[]): PublishAnswerArgs {
  const cards = [...new Map(result.ranked.map(({ card }) => [card.product_id, card])).values()].slice(0, 5);
  return {
    find_id: result.find_id,
    headline: 'These fit what you asked for.',
    items: cards.map((card, i) => ({
      product_id: card.product_id,
      claims: [...new Set(card.facts.map((fact) => fact.attribute))].filter((_, j) => picks[i * 8 + j] ?? true).slice(0, 8),
      verdicts: [],
    })),
    notes: [],
  };
}

describe('the answer card on the wire, for random stored results', () => {
  it('every card that the gate or the fallback builds parses with the contract', () => {
    fc.assert(
      fc.property(RESULT, fc.array(fc.boolean(), { maxLength: 40 }), (result, picks) => {
        const storedInThisChat = (id: FindId) => (id === result.find_id ? result : undefined);
        for (const args of [fallbackAnswer(result), modelAnswer(result, picks)]) {
          const gated = gateAnswer({ args, storedInThisChat });
          expect(gated.ok).toBe(true);
          if (!gated.ok) return;
          const card = withBlocks(gated.answer, new Map(gated.answer.items.map((item, i) => [item.product_id, i % 2 === 0 ? block(i + 1) : null])));
          expect(parseAnswerCard(card)).toEqual({ ok: true, value: card });
        }
      }),
      { numRuns: 300 },
    );
  });
});
