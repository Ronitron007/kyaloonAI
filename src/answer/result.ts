import type { AttributeCode, CollectionId, Verdict } from './schema';
import type { Card, FindResult, Lane, Related } from './stored';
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

/** One shown item of an answer: the lane of its card and the verdicts of the model. */
export type ShownItem = { lane: Lane; verdicts: readonly Pick<Verdict, 'condition' | 'verdict'>[] };

/**
 * The outcome of a published answer (`mvp.publish_answer`, the outcome). Code sets it from the
 * lane of each shown item and the verdicts of the model. A must condition with no verdict counts as
 * unknown, so missing data never passes a must condition. As in outcomeOf, a weak item never counts
 * as a fit. Zero items while the result has cards stand for cards that the model did not show.
 */
export function answerOutcome(result: FindResult, shown: readonly ShownItem[]): AnswerOutcome {
  if (!result.complete) return 'failure';
  if (result.unfound_mentions.length > 0) return 'unresolved_identity';
  const musts = result.request.conditions.filter((condition) => condition.need === 'must').map((condition) => condition.id);
  const mustVerdicts = (item: ShownItem): Tri[] => musts.map((id) => item.verdicts.find((given) => given.condition === id)?.verdict ?? 'unknown');
  if (shown.some((item) => item.lane === 'match' && mustVerdicts(item).every((verdict) => verdict === 'meets'))) return 'matches';
  if (shown.some((item) => item.lane !== 'weak' && !mustVerdicts(item).includes('fails'))) return 'unknown';
  if (shown.length === 0 && result.ranked.length > 0) return 'unknown';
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
