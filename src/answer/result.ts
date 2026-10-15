import type { AttributeCode, CollectionId } from './schema';
import type { Card, FindResult, Related } from './stored';
import type { AnswerOutcome, FindProductsResult, Tri } from './types';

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
  const checked = result.ranked.flatMap(({ card }) => (card.lane === 'weak' ? [] : [{ lane: card.lane, verdict: verdictOf(card, musts) }]));
  if (checked.some(({ lane, verdict }) => lane === 'match' && verdict === 'meets')) return 'matches';
  return checked.some(({ verdict }) => verdict !== 'fails') ? 'unknown' : 'no_fit';
}

function relatedOf(result: FindResult): Related[] {
  const chosen = new Set<CollectionId>(result.request.collections.map(({ id }) => id));
  const related = new Map<CollectionId, Related>();
  for (const entry of result.context.flatMap((context) => context.related)) {
    if ((entry.relation === 'parent' || entry.relation === 'sibling') && !chosen.has(entry.id) && !related.has(entry.id)) related.set(entry.id, entry);
  }
  return [...related.values()];
}

export function toFindProductsResult(result: FindResult): FindProductsResult {
  const outcome = outcomeOf(result);
  return {
    find_id: result.find_id,
    outcome,
    cards: result.ranked.map((item) => item.card),
    left_out: result.left_out,
    related: outcome === 'matches' ? [] : relatedOf(result),
  };
}
