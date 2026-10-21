import { describe, expect, it } from 'vitest';
import { MAX_TOOL_INPUT_BYTES } from '../../src/agent-contracts';
import {
  cardBytes, ConditionId, gateAnswer, parseAnswerCard, SHORT_EVIDENCE_TEXT, withBlocks, type Card, type CardEvidence, type CardFact, type Condition, type Constraint,
  type FindResult, type GateResult, type LeftOut, type PublishAnswerArgs,
} from '../../src/answer';
import { amount, attr, crit, findId, paise, product, unit, wheyContext } from './fixtures';

// Release 6, the duties of a producer: every card that the gate publishes fits the 32 KiB cap of a
// display input, and parses with RenderAnswerCardInput. The trim order is in src/answer/gate.ts.

const code = (head: string, n: number) => `${head}${'x'.repeat(62)}${n}`;
const N = [0, 1, 2, 3, 4];

type Shape = { char: string; need: Condition['need']; leftOut: number; badLabel?: boolean };

/** A stored result with every text that the gate copies at its limit: 5 cards, 8 facts each, and 10 evidence rows of 300 units each. */
function largest({ char, need, leftOut, badLabel = false }: Shape): FindResult {
  const conditions: Condition[] = N.map((j) => ({
    id: ConditionId.parse(code('c', j)),
    text: badLabel && j === 0 ? `Bad\u0085label` : char.repeat(120),
    need,
    search: ['sucralose'],
  }));
  const facts: CardFact[] = Array.from({ length: 8 }, (_, n): CardFact => ({
    attribute: attr(code('f', n)), label: char.repeat(200), unit: unit('mg'), value: amount(123456.789, 'mg'), comparator: 'eq',
  }));
  const evidence: CardEvidence[] = N.flatMap((j) => [0, 1].map((k) => ({
    pointer: `/criteria/${j}/facts/${k}`, condition: ConditionId.parse(code('c', j)), criterion: crit(code('k', j)), text: `${char.repeat(299)}${k}`,
  })));
  const card = (n: number): Card => ({
    product_id: product(n + 1), name: `Product ${String.fromCharCode(65 + n)}`, brand: 'Acme', pack: null, lane: 'match', reasons: [], constraints: [], health: [],
    price: { paise: paise(100_000_000), status: 'unresolved', age_h: 12345.678 }, fit: 0.5, eval_final: 9.99, facts, evidence,
  });
  // Two facts are must constraints, so their claims stay longer than the others.
  const constraints: Constraint[] = [0, 1].map((n) => ({ attribute: attr(code('f', n)), op: 'gte', value: amount(1, 'mg'), need: 'must' }));
  const left_out: LeftOut[] = Array.from({ length: leftOut }, (_, k) => ({ reason: `${char.repeat(199)}${String.fromCharCode(65 + (k % 26))}`, count: k + 1, kind: 'checked' }));
  return {
    find_id: findId('f'.repeat(64)),
    context: wheyContext(),
    request: { collections: [], constraints, conditions, text: null, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [], populations: [] },
    complete: true,
    unfound_mentions: [],
    ranked: N.map((n) => ({ card: card(n), candidate_blocks: [] })),
    left_out,
  };
}

/** The model shows all 5 cards, claims all 8 facts, and gives a meets verdict with 2 pointers on each condition. */
function fullAnswer(result: FindResult, char: string): PublishAnswerArgs {
  return {
    find_id: result.find_id,
    headline: char.repeat(200),
    items: result.ranked.map(({ card }) => ({
      product_id: card.product_id,
      claims: card.facts.map((fact) => fact.attribute),
      verdicts: N.map((j) => ({ condition: ConditionId.parse(code('c', j)), verdict: 'meets' as const, evidence: [`/criteria/${j}/facts/0`, `/criteria/${j}/facts/1`] })),
    })),
    notes: [char.repeat(200), char.repeat(200), char.repeat(200)],
  };
}

function publish(shape: Shape, claims = 8): { result: FindResult; gated: GateResult } {
  const result = largest(shape);
  const args = fullAnswer(result, shape.char);
  const fewer = { ...args, items: args.items.map((item) => ({ ...item, claims: item.claims.slice(0, claims) })) };
  return { result, gated: gateAnswer({ args: fewer, storedInThisChat: (id) => (id === result.find_id ? result : undefined) }) };
}

const parses = (gated: GateResult) => gated.ok && parseAnswerCard(withBlocks(gated.answer, new Map())).ok;

describe('the size of the answer card', () => {
  it.each(['x', 'é', '"', '\\', '₹', 'अ'])('the largest card with "%s" in each text fits the cap after the trim, keeps every verdict, and parses', (char) => {
    const { gated } = publish({ char, need: 'must', leftOut: 2 });
    expect(gated.ok && gated.fallback).toBe(false);
    if (!gated.ok) return;
    expect(gated.trimmed).toBeGreaterThan(0);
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
    expect(gated.trimmed).toBe(1);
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
  });

  it('with 3-byte text, the trim reaches the notes, then the second cut of each evidence text, then the claims of must constraints', () => {
    const { gated } = publish({ char: '₹', need: 'must', leftOut: 2 });
    if (!gated.ok) throw new Error('the gate refused the card');
    expect(gated.answer.notes).toEqual([]);
    expect(gated.answer.items.map((item) => item.claims.map((claim) => claim.attribute))).toEqual([...[0, 1, 2, 3].map(() => [code('f', 0), code('f', 1)]), []]);
    const texts = gated.answer.items.flatMap((item) => item.conditions.flatMap((condition) => condition.evidence.map((entry) => entry.text)));
    expect(texts).toHaveLength(25);
    expect(texts.every((text) => text.length <= SHORT_EVIDENCE_TEXT && text.endsWith('…'))).toBe(true);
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
