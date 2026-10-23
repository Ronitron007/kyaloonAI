import { describe, expect, it } from 'vitest';
import { MAX_TOOL_INPUT_BYTES } from '../../src/agent-contracts';
import { cardBytes, gateAnswer, parseAnswerCard, SHORT_EVIDENCE_TEXT, withBlocks, type FindResult, type GateResult, type Verdict } from '../../src/answer';
import { code, fullAnswer, largest, N, type Shape } from './large-card';

// Release 6, the duties of a producer: every card that the gate publishes fits the 32 KiB cap of a
// display input, and parses with RenderAnswerCardInput. The trim order is in src/answer/gate.ts.

function publish(shape: Shape, claims = 8, verdictOf?: (j: number) => Verdict['verdict']): { result: FindResult; gated: GateResult } {
  const result = largest(shape);
  const args = fullAnswer(result, shape.char, claims, verdictOf);
  return { result, gated: gateAnswer({ args, storedInThisChat: (id) => (id === result.find_id ? result : undefined) }) };
}

const parses = (gated: GateResult) => gated.ok && parseAnswerCard(withBlocks(gated.answer, new Map())).ok;

describe('the size of the answer card', () => {
  it.each(['x', 'é', '"', '\\', '₹', 'अ'])('the largest card with "%s" in each text fits the cap after the trim, keeps every verdict, and parses', (char) => {
    const { gated } = publish({ char, need: 'must', leftOut: 2 });
    expect(gated.ok && gated.fallback).toBe(false);
    if (!gated.ok) return;
    expect(Object.values(gated.trimmed).some((count) => count > 0)).toBe(true);
    expect(cardBytes(gated.answer)).toBeLessThanOrEqual(MAX_TOOL_INPUT_BYTES);
    expect(parses(gated)).toBe(true);
    expect(gated.answer.items.map((item) => item.conditions.map((condition) => [condition.verdict, condition.evidence.length > 0]))).toEqual(
      N.map(() => N.map(() => ['meets', true])),
    );
    expect(gated.answer.items.map((item) => [item.lane, item.price?.paise, item.eval_final])).toEqual(N.map(() => ['match', 100_000_000, 9.99]));
    expect(gated.answer.left_out).toHaveLength(2);
  });

  it('trims the lowest item first: with 3 claims for each item, only the lowest item gives up its second evidence entries', () => {
    const { gated } = publish({ char: 'x', need: 'must', leftOut: 2 }, 3);
    if (!gated.ok) throw new Error('the gate refused the card');
    expect(gated.trimmed).toEqual({ evidence: 5, cut_texts: 0, claims: 0, notes: 0 });
    expect(gated.answer.items.map((item) => item.conditions.map((condition) => condition.evidence.length))).toEqual([
      [2, 2, 2, 2, 2], [2, 2, 2, 2, 2], [2, 2, 2, 2, 2], [2, 2, 2, 2, 2], [1, 1, 1, 1, 1],
    ]);
    expect(gated.answer.items.map((item) => item.claims.length)).toEqual([3, 3, 3, 3, 3]);
  });

  it('drops the second evidence entries of every item before any claim, and then the claims that no must constraint names, lowest first', () => {
    const { gated } = publish({ char: 'x', need: 'must', leftOut: 2 });
    if (!gated.ok) throw new Error('the gate refused the card');
    expect(gated.answer.items.map((item) => item.conditions.map((condition) => condition.evidence.length))).toEqual(N.map(() => [1, 1, 1, 1, 1]));
    expect(gated.answer.items.map((item) => item.claims.map((claim) => claim.attribute).length)).toEqual([8, 8, 8, 8, 2]);
    expect(gated.answer.items[4]?.claims.map((claim) => claim.attribute)).toEqual([code('f', 0), code('f', 1)]);
    expect(gated.answer.notes).toHaveLength(3);
    expect(gated.trimmed).toEqual({ evidence: 25, cut_texts: 0, claims: 6, notes: 0 });
  });

  it('first takes the evidence of unknown verdicts, lowest item first, and keeps both entries of each meets verdict', () => {
    const { gated } = publish({ char: 'x', need: 'must', leftOut: 2 }, 3, (j) => (j < 3 ? 'unknown' : 'meets'));
    if (!gated.ok) throw new Error('the gate refused the card');
    expect(gated.trimmed).toEqual({ evidence: 6, cut_texts: 0, claims: 0, notes: 0 });
    expect(gated.answer.items.map((item) => item.conditions.map((condition) => [condition.verdict, condition.evidence.length]))).toEqual([
      ...[0, 1, 2, 3].map(() => [['unknown', 2], ['unknown', 2], ['unknown', 2], ['meets', 2], ['meets', 2]]),
      [['unknown', 0], ['unknown', 0], ['unknown', 0], ['meets', 2], ['meets', 2]],
    ]);
  });

  it('with 3-byte text, the trim reaches the notes, then the second cut of each evidence text, then the claims of must constraints', () => {
    const { gated } = publish({ char: '₹', need: 'must', leftOut: 2 });
    if (!gated.ok) throw new Error('the gate refused the card');
    expect(gated.answer.notes).toEqual([]);
    expect(gated.answer.items.map((item) => item.claims.map((claim) => claim.attribute))).toEqual([...[0, 1, 2, 3].map(() => [code('f', 0), code('f', 1)]), []]);
    const texts = gated.answer.items.flatMap((item) => item.conditions.flatMap((condition) => condition.evidence.map((entry) => entry.text)));
    expect(texts).toHaveLength(25);
    expect(texts.every((text) => text.length <= SHORT_EVIDENCE_TEXT && text.endsWith('…'))).toBe(true);
    expect(gated.trimmed).toEqual({ evidence: 25, cut_texts: 25, claims: 32, notes: 3 });
  });

  it('publishes the fallback card when no trim makes the card of the model fit', () => {
    // Prefer conditions do not show on the fallback, and 40 long reasons left out keep the card of the model over the cap.
    const { gated } = publish({ char: '₹', need: 'prefer', leftOut: 40 });
    if (!gated.ok) throw new Error('the gate refused the card');
    expect(gated.fallback).toBe(true);
    expect(gated.answer.headline).toBe('At least one of these products meets all that you asked for. Each card shows its checks.');
    expect(gated.answer.items.map((item) => item.conditions)).toEqual(N.map(() => []));
    expect(gated.answer.left_out).toHaveLength(40);
    expect(cardBytes(gated.answer)).toBeLessThanOrEqual(MAX_TOOL_INPUT_BYTES);
    expect(parses(gated)).toBe(true);
  });

  it('publishes the fallback card when the contract refuses the card of the model for another reason', () => {
    const { gated } = publish({ char: 'x', need: 'prefer', leftOut: 0, badLabel: true });
    expect(gated.ok && [gated.fallback, gated.answer.items.map((item) => item.conditions.length)]).toEqual([true, [0, 0, 0, 0, 0]]);
    expect(parses(gated)).toBe(true);
  });

  it('refuses with card_fits when not even the fallback card fits', () => {
    const { gated } = publish({ char: '₹', need: 'prefer', leftOut: 60 });
    expect(gated).toEqual({
      ok: false,
      failures: [{
        rule: 'card_fits',
        detail: 'No answer card of this result fits the size limit of a card, also with the top cards alone and no verdicts. Answer the shopper in text.',
      }],
    });
  });
});
