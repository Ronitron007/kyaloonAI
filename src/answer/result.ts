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

/**
 * The outcome that code can give before the model's verdicts. Only the model judges a condition, so
 * a request with a must condition never gives matches here. A product that code could not check
 * might fit, so a not_checked count gives unknown when no card meets.
 */
export function outcomeOf(result: FindResult): AnswerOutcome {
  if (!result.complete) return 'failure';
  if (result.unfound_mentions.length > 0) return 'unresolved_identity';
  const musts = [...new Set(result.request.constraints.filter((constraint) => constraint.need === 'must').map((constraint) => constraint.attribute))];
  const checked = result.ranked.flatMap(({ card }) => (card.lane === 'weak' ? [] : [{ lane: card.lane, verdict: verdictOf(card, musts) }]));
  const mustCondition = result.request.conditions.some((condition) => condition.need === 'must');
  if (!mustCondition && checked.some(({ lane, verdict }) => lane === 'match' && verdict === 'meets')) return 'matches';
  if (checked.some(({ verdict }) => verdict !== 'fails')) return 'unknown';
  return result.left_out.some((left) => left.kind === 'not_checked' && left.count > 0) ? 'unknown' : 'no_fit';
}

const nameFromCode = (id: CollectionId) => {
  const words = id.slice(id.indexOf(':') + 1).replace(/[-_+.]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

function relatedOf(result: FindResult): Related[] {
  const chosen = new Set<CollectionId>(result.request.collections.map(({ id }) => id));
  const names = new Map<CollectionId, string>([
    ...result.context.flatMap((context) => context.related.map(({ id, name }) => [id, name] as const)),
    ...result.context.map(({ collection }) => [collection.id, collection.name] as const),
  ]);
  const related = new Map<CollectionId, Related>();
  const offer = (entry: Related) => {
    if (!chosen.has(entry.id) && !related.has(entry.id)) related.set(entry.id, entry);
  };
  for (const { collection, related: listed } of result.context) {
    if (collection.parent !== undefined) offer({ id: collection.parent, name: names.get(collection.parent) ?? nameFromCode(collection.parent), relation: 'parent' });
    for (const entry of listed) if (entry.relation === 'parent' || entry.relation === 'sibling') offer(entry);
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
