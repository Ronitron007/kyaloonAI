import type { AttributeCode } from './schema';
import type { AnswerOutcome, Card, FindProductsResult, FindResult, Tri } from './types';

function verdictOf(card: Card, musts: readonly AttributeCode[]): Tri {
  let unknown = false;
  for (const attribute of musts) {
    const outcomes = card.constraints.filter((constraint) => constraint.attribute === attribute).map((constraint) => constraint.outcome);
    if (outcomes.includes('fails')) return 'fails';
    if (outcomes.length === 0 || outcomes.includes('unknown')) unknown = true;
  }
  return unknown ? 'unknown' : 'meets';
}

export function outcomeOf(result: FindResult): AnswerOutcome {
  if (!result.complete) return 'failure';
  if (result.unfound_mentions.length > 0) return 'unresolved_identity';
  const musts = [...new Set(result.request.constraints.filter((constraint) => constraint.need === 'must').map((constraint) => constraint.attribute))];
  const verdicts = result.ranked.map(({ card }) => verdictOf(card, musts));
  if (verdicts.includes('meets')) return 'matches';
  return verdicts.includes('unknown') ? 'unknown' : 'no_fit';
}

export function toFindProductsResult(result: FindResult): FindProductsResult {
  return {
    find_id: result.find_id,
    outcome: outcomeOf(result),
    cards: result.ranked.map((item) => item.card),
    left_out: result.left_out,
    related: result.related,
  };
}
