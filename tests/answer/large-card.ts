import {
  ConditionId, type Card, type CardEvidence, type CardFact, type Condition, type Constraint, type FindResult, type PublishAnswerArgs, type Verdict,
} from '../../src/answer';
import { amount, attr, crit, findId, paise, product, unit, wheyContext } from './fixtures';

// A stored result and an answer with every text that the gate copies at its limit. The size tests
// of the answer card (release 6, the duties of a producer) and of publish_answer use them.

export const code = (head: string, n: number) => `${head}${'x'.repeat(62)}${n}`;
export const N = [0, 1, 2, 3, 4];

export type Shape = { char: string; need: Condition['need']; leftOut: number; badLabel?: boolean };

/** 5 cards, 8 facts each, 5 conditions, and 2 evidence rows of 300 units for each condition. */
export function largest({ char, need, leftOut, badLabel = false }: Shape): FindResult {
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
  const left_out = Array.from({ length: leftOut }, (_, k) => ({ reason: `${char.repeat(199)}${String.fromCharCode(65 + (k % 26))}`, count: k + 1, kind: 'checked' as const }));
  return {
    find_id: findId('f'.repeat(64)),
    context: wheyContext(),
    request: { collections: [], constraints, conditions, text: null, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [], populations: [] },
    complete: true,
    unfound_mentions: [],
    ranked: N.map((n) => ({ card: card(n), candidate_blocks: [] })),
    left_out,
    dropped_rows: 0,
  };
}

/** The model shows all 5 cards, claims their first `claims` facts, and cites 2 rows for each verdict. By default each verdict is meets. */
export function fullAnswer(result: FindResult, char: string, claims = 8, verdictOf: (j: number) => Verdict['verdict'] = () => 'meets'): PublishAnswerArgs {
  return {
    find_id: result.find_id,
    headline: char.repeat(200),
    items: result.ranked.map(({ card }) => ({
      product_id: card.product_id,
      claims: card.facts.map((fact) => fact.attribute).slice(0, claims),
      verdicts: N.map((j) => ({ condition: ConditionId.parse(code('c', j)), verdict: verdictOf(j), evidence: [`/criteria/${j}/facts/0`, `/criteria/${j}/facts/1`] })),
    })),
    notes: [char.repeat(200), char.repeat(200), char.repeat(200)],
  };
}
