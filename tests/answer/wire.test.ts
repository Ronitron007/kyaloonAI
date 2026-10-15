import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod/v4';
import { parseContract, type RenderAnswerCardInput } from '../../src/agent-contracts';
import {
  fallbackAnswer, gateAnswer, withBlocks, type AnswerCard, type BlockId, type FindId, type FindResult, type ProductId, type PublishAnswerArgs, type UnitCode,
} from '../../src/answer';
import { ANSWER_CARD } from '../contracts/samples';
import { attr, block, findId, product, wheyResult } from './fixtures';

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
    { product_id: product(1), claims: [attr('protein_per_serving_g'), attr('diet_vegetarian')] },
    { product_id: product(2), claims: [attr('protein_per_serving_g')] },
  ],
  notes: ['Brand C Whey 100% has 25.5 g protein, but its label does not say if it is vegetarian.', '4 more are over budget.'],
};

const storedOnly = (result: FindResult) => (id: FindId) => (id === result.find_id ? result : undefined);

describe('the answer card on the wire (release 5)', () => {
  it('AnswerCard is the release 5 wire shape', () => {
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
    expect(parseContract('RenderAnswerCardInput', card)).toEqual({ ok: true, value: ANSWER_CARD });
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
    expect(cards.map((card) => parseContract('RenderAnswerCardInput', card))).toEqual(cards.map((card) => ({ ok: true, value: card })));
  });

  it('a field that the gate must not add fails', () => {
    const card = { ...ANSWER_CARD, items: ANSWER_CARD.items.map((item, i) => (i === 0 ? { ...item, name: 'Acme Raw Whey Isolate' } : item)) };
    expect(parseContract('RenderAnswerCardInput', card)).toEqual({
      ok: false,
      errors: [{ code: 'unknown_key', path: '/items/0', rule: 'shape.RenderAnswerCardInput.items' }],
    });
  });
});
