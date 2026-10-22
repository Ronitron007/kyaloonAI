import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod/v4';
import { parseContract, type RenderAnswerCardInput } from '../../src/agent-contracts';
import {
  fallbackAnswer, gateAnswer, parseAnswerCard, withBlocks, type AnswerCard, type AnswerCondition, type BlockId, type Card, type CardFact, type FindId,
  type FindResult, type ProductId, type PublishAnswerArgs, type UnitCode,
} from '../../src/answer';
import { ANSWER_CARD } from '../contracts/samples';
import { amount, attr, block, findId, paise, product, scale, unit, vocab, wheyResult } from './fixtures';

/** T without its zod brands, and without the `undefined` that zod adds to an optional key. */
type Plain<T> = T extends z.core.$brand
  ? T extends string ? string : T extends number ? number : T
  : T extends readonly (infer U)[]
    ? Plain<U>[]
    : T extends object
      ? { [K in keyof T]: Plain<{} extends Pick<T, K> ? Exclude<T[K], undefined> : T[K]> }
      : T;

const CLEAN_ANSWER: PublishAnswerArgs = {
  find_id: findId('find_1'),
  headline: 'Acme Raw Whey Isolate is the best vegetarian whey under ₹2,000, at ₹1,849.',
  items: [
    { product_id: product(1), claims: [attr('protein_per_serving_g'), attr('diet_vegetarian')], verdicts: [] },
    { product_id: product(2), claims: [attr('protein_per_serving_g')], verdicts: [] },
  ],
  notes: ['Brand C Whey 100% has 25.5 g protein, but its label does not say if it is vegetarian.', '4 more are over budget.'],
};

const storedOnly = (result: FindResult) => (id: FindId) => (id === result.find_id ? result : undefined);

type ContractCondition = RenderAnswerCardInput['items'][number]['conditions'][number];

describe('the answer card on the wire (release 6)', () => {
  it('AnswerCard is the release 6 wire shape', () => {
    // The card lock alone misses a change in an evidence entry, and TypeScript reuses that result
    // for a later lock on the same types. So the condition lock comes first.
    expectTypeOf<Plain<AnswerCondition>>().toEqualTypeOf<Plain<ContractCondition>>();
    expectTypeOf<Plain<AnswerCard>>().toEqualTypeOf<Plain<RenderAnswerCardInput>>();
  });

  it('the lock refuses undefined on a required key, and ignores the undefined that zod adds to an optional key', () => {
    expectTypeOf<Plain<{ block: BlockId | null | undefined }>>().not.toEqualTypeOf<Plain<{ block: string | null }>>();
    expectTypeOf<Plain<{ unit?: UnitCode | undefined }>>().toEqualTypeOf<Plain<{ unit?: string }>>();
  });

  it('the gated card passes the contract unchanged', () => {
    const gated = gateAnswer({ args: CLEAN_ANSWER, storedInThisChat: storedOnly(wheyResult()) });
    const card = gated.ok ? withBlocks(gated.answer, new Map([[product(1), block(2)]])) : null;
    expect(card).toEqual(ANSWER_CARD);
    expect(card && parseAnswerCard(card)).toEqual({ ok: true, value: ANSWER_CARD });
  });

  it('the fallback card passes for every outcome', () => {
    const results: FindResult[] = [
      wheyResult(),
      { ...wheyResult(), ranked: [] },
      { ...wheyResult(), unfound_mentions: [product(9)] },
      { ...wheyResult(), complete: false },
    ];
    const cards = results.map((result) => {
      const gated = gateAnswer({ args: fallbackAnswer(result), storedInThisChat: storedOnly(result) });
      return gated.ok ? withBlocks(gated.answer, new Map<ProductId, BlockId>()) : null;
    });
    expect(cards.map((card) => card?.outcome)).toEqual(['matches', 'no_fit', 'unresolved_identity', 'failure']);
    expect(cards.map((card) => card && parseAnswerCard(card))).toEqual(cards.map((card) => ({ ok: true, value: card })));
  });

  it('a field that the gate must not add fails', () => {
    const card = { ...ANSWER_CARD, items: ANSWER_CARD.items.map((item, i) => (i === 0 ? { ...item, name: 'Acme Raw Whey Isolate' } : item)) };
    expect(parseContract('RenderAnswerCardInput', card)).toEqual({
      ok: false,
      errors: [{ code: 'unknown_key', path: '/items/0', rule: 'shape.RenderAnswerCardInput.items' }],
    });
  });
});

describe('the gate builds only cards that the contract takes', () => {
  const ISOLATE: CardFact = { attribute: attr('whey_form'), label: 'Whey form', value: { shape: 'choice', code: 'Isolate', of: vocab('whey_form') }, comparator: 'eq' };
  const BATCH_TESTED: CardFact = { attribute: attr('testing'), label: 'Testing', value: { shape: 'step', scale: scale('testing'), step: 'Batch tested' }, comparator: 'eq' };
  const NO_LABEL: CardFact = { attribute: attr('serving_g'), label: '', unit: unit('g'), value: amount(30, 'g'), comparator: 'eq' };

  function withCard(index: number, change: Partial<Card>): FindResult {
    const result = wheyResult();
    return { ...result, ranked: result.ranked.map((entry, i) => (i === index ? { ...entry, card: { ...entry.card, ...change } } : entry)) };
  }

  const gate = (args: PublishAnswerArgs, result: FindResult) => gateAnswer({ args, storedInThisChat: storedOnly(result) });

  it('leaves out each claim that the contract refuses, and returns the errors as the reason', () => {
    const acmeFacts = wheyResult().ranked[0]?.card.facts ?? [];
    const result = withCard(0, { facts: [...acmeFacts, ISOLATE, BATCH_TESTED, NO_LABEL] });
    const claims = [attr('protein_per_serving_g'), attr('whey_form'), attr('testing'), attr('serving_g')];
    const gated = gate({ ...CLEAN_ANSWER, items: [{ product_id: product(1), claims, verdicts: [] }], notes: [] }, result);
    expect(gated.ok && gated.answer.items.map((item) => item.claims.map((claim) => claim.attribute))).toEqual([['protein_per_serving_g']]);
    expect(gated.ok && gated.dropped).toEqual([
      { code: 'invalid_format', path: '/items/0/claims/3/label', rule: 'shape.RenderAnswerCardInput.items.claims.label' },
      { code: 'out_of_bounds', path: '/items/0/claims/3/label', rule: 'shape.RenderAnswerCardInput.items.claims.label' },
      { code: 'invalid_format', path: '/items/0/claims/1/value/code', rule: 'shape.RenderAnswerCardInput.items.claims.value.code' },
      { code: 'invalid_format', path: '/items/0/claims/2/value/step', rule: 'shape.RenderAnswerCardInput.items.claims.value.step' },
    ]);
    const card = gated.ok ? withBlocks(gated.answer, new Map()) : null;
    expect(card && parseAnswerCard(card)).toEqual({ ok: true, value: card });
  });

  it('clamps a negative price age at 0, and leaves out a price and a left-out count that the contract refuses', () => {
    const result = {
      ...withCard(0, { price: { paise: paise(184900), status: 'ok', age_h: -0.2 } }),
      left_out: [{ reason: 'over ₹2,000', count: 4, kind: 'checked' as const }, { reason: 'held for pregnancy', count: 0, kind: 'checked' as const }],
    };
    const tooHigh = { ...result, ranked: result.ranked.map((entry, i) => (i === 1 ? { ...entry, card: { ...entry.card, price: { paise: paise(100_000_001), status: 'ok' as const, age_h: 5 } } } : entry)) };
    const gated = gate(CLEAN_ANSWER, tooHigh);
    expect(gated.ok && [gated.answer.items.map((item) => item.price), gated.answer.left_out]).toEqual([
      [{ paise: 184900, status: 'ok', age_h: 0 }, null],
      [{ reason: 'over ₹2,000', count: 4 }],
    ]);
    expect(gated.ok && gated.dropped).toEqual([
      { code: 'out_of_bounds', path: '/items/1/price/paise', rule: 'shape.RenderAnswerCardInput.items.price.paise' },
      { code: 'out_of_bounds', path: '/left_out/1/count', rule: 'shape.RenderAnswerCardInput.left_out.count' },
    ]);
  });

  it('the fallback card passes when every fact of a card is bad', () => {
    const result = withCard(0, { facts: [ISOLATE, BATCH_TESTED, NO_LABEL] });
    const gated = gate(fallbackAnswer(result), result);
    const card = gated.ok ? withBlocks(gated.answer, new Map()) : null;
    expect(card?.items.map((item) => item.claims.length)).toEqual([0, 1, 2]);
    expect(card && parseAnswerCard(card)).toEqual({ ok: true, value: card });
  });

  it('the fallback shows each product once, and each fact of a card once, up to 8', () => {
    const nine = Array.from({ length: 9 }, (_, n): CardFact => ({ attribute: attr(`fact_${n}`), label: `Fact ${n}`, unit: unit('g'), value: amount(n, 'g'), comparator: 'eq' }));
    const base = withCard(0, { facts: [...nine, ...nine] });
    const [acme, ...rest] = base.ranked;
    const result = { ...base, ranked: acme === undefined ? rest : [acme, acme, ...rest] };
    const args = fallbackAnswer(result);
    expect(args.items.map((item) => [item.product_id, item.claims.length])).toEqual([[product(1), 8], [product(2), 1], [product(3), 2]]);
    expect(gate(args, result).ok).toBe(true);
  });
});
