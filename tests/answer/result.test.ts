import { describe, expect, it } from 'vitest';
import { answerOutcome, ConditionId, outcomeOf, toFindProductsResult, type FindResult, type ShownItem } from '../../src/answer';
import { attr, coll, product, wheyResult } from './fixtures';

type Item = FindResult['ranked'][number];

function only(pick: (items: Item[]) => Item[], change: Partial<FindResult> = {}): FindResult {
  const result = wheyResult();
  return { ...result, ranked: pick(result.ranked), ...change };
}

describe('outcomeOf', () => {
  it('matches: at least one card meets every must constraint', () => {
    expect(outcomeOf(wheyResult())).toBe('matches');
  });

  it('no_fit with weak-lane cards alone, even when they meet every must constraint', () => {
    expect(outcomeOf(only(([acme]) => (acme === undefined ? [] : [{ ...acme, card: { ...acme.card, lane: 'weak' } }])))).toBe('no_fit');
  });

  it('matches needs the card that meets every must constraint to be in the match lane', () => {
    expect(outcomeOf(only(([acme]) => (acme === undefined ? [] : [{ ...acme, card: { ...acme.card, lane: 'unknown' } }])))).toBe('unknown');
  });

  it('unknown: no card meets every must constraint, and some card could not be checked', () => {
    expect(outcomeOf(only(([, brandC, brandD]) => [brandC, brandD].filter((item) => item !== undefined)))).toBe('unknown');
  });

  it('unknown: a must constraint missing from a card counts as not checked', () => {
    expect(outcomeOf(only(([acme]) => (acme === undefined ? [] : [{ ...acme, card: { ...acme.card, constraints: [{ attribute: attr('price_per_pack'), outcome: 'meets' }] } }]))))
      .toBe('unknown');
  });

  it('no_fit: every candidate was checked and each one failed', () => {
    expect(outcomeOf(only(() => []))).toBe('no_fit');
    const failed = (item: Item): Item => ({ ...item, card: { ...item.card, constraints: [{ attribute: attr('price_per_pack'), outcome: 'fails' }, { attribute: attr('diet_vegetarian'), outcome: 'unknown', reason: 'stale' }] } });
    expect(outcomeOf(only((items) => items.map(failed)))).toBe('no_fit');
  });

  const sweetener = (need: 'must' | 'prefer') => ({
    id: ConditionId.parse('no_artificial_sweetener'), text: 'No artificial sweetener', need, search: ['artificial sweetener', 'sucralose'],
  });

  it('unknown, never matches, while a must condition waits for the model\'s verdict', () => {
    const result = wheyResult();
    expect(outcomeOf({ ...result, request: { ...result.request, conditions: [sweetener('must')] } })).toBe('unknown');
  });

  it('matches with a prefer condition, which the verdict of the model does not gate', () => {
    const result = wheyResult();
    expect(outcomeOf({ ...result, request: { ...result.request, conditions: [sweetener('prefer')] } })).toBe('matches');
  });

  it('unknown: no card meets, and code could not check some products', () => {
    expect(outcomeOf(only(() => [], { left_out: [{ reason: 'not graded', count: 94, kind: 'not_checked' }] }))).toBe('unknown');
    expect(outcomeOf(only(() => [], { left_out: [{ reason: 'ranked below the top 20', count: 3, kind: 'not_checked' }] }))).toBe('unknown');
  });

  it('no_fit: no card, and code checked each product that left', () => {
    expect(outcomeOf(only(() => [], { left_out: [{ reason: 'fails the Price per pack check', count: 9, kind: 'checked' }] }))).toBe('no_fit');
    expect(outcomeOf(only(() => [], { left_out: [{ reason: 'not graded', count: 0, kind: 'not_checked' }] }))).toBe('no_fit');
  });

  it('unresolved_identity: a named product was not found', () => {
    expect(outcomeOf(only((items) => items, { unfound_mentions: [product(9)] }))).toBe('unresolved_identity');
  });

  it('failure: a stage failed, which outranks every other outcome', () => {
    expect(outcomeOf(only((items) => items, { complete: false, unfound_mentions: [product(9)] }))).toBe('failure');
  });
});

describe('answerOutcome: the outcome of a published answer (mvp.publish_answer, the outcome)', () => {
  const MUST = ConditionId.parse('no_artificial_sweetener');
  const PREFER = ConditionId.parse('lab_tested');
  const withConditions = (change: Partial<FindResult> = {}): FindResult => {
    const result = wheyResult();
    const conditions = [
      { id: MUST, text: 'No artificial sweetener', need: 'must' as const, search: ['sucralose'] },
      { id: PREFER, text: 'Tested by a lab', need: 'prefer' as const, search: ['lab tested'] },
    ];
    return { ...result, request: { ...result.request, conditions }, ...change };
  };
  const item = (lane: 'match' | 'unknown' | 'weak', ...verdicts: Array<[typeof MUST, 'meets' | 'fails' | 'unknown']>): ShownItem => ({
    lane, verdicts: verdicts.map(([condition, verdict]) => ({ condition, verdict })),
  });

  it('failure: the find did not complete, which outranks every other outcome', () => {
    expect(answerOutcome(withConditions({ complete: false, unfound_mentions: [product(9)] }), [item('match', [MUST, 'meets'])])).toBe('failure');
  });

  it('unresolved_identity: a mentioned product was not found', () => {
    expect(answerOutcome(withConditions({ unfound_mentions: [product(9)] }), [item('match', [MUST, 'meets'])])).toBe('unresolved_identity');
  });

  it('matches: a shown item in the lane match meets each must condition, whatever its prefer verdicts', () => {
    expect(answerOutcome(withConditions(), [item('unknown', [MUST, 'meets']), item('match', [MUST, 'meets'], [PREFER, 'fails'])])).toBe('matches');
    expect(answerOutcome(wheyResult(), [item('match')])).toBe('matches');
  });

  it('unknown: a shown item has no must verdict fails, but none matches', () => {
    expect(answerOutcome(withConditions(), [item('match', [MUST, 'unknown'])])).toBe('unknown');
    expect(answerOutcome(withConditions(), [item('match')])).toBe('unknown');
    expect(answerOutcome(withConditions(), [item('unknown', [MUST, 'meets']), item('match', [MUST, 'fails'])])).toBe('unknown');
  });

  it('unknown: zero items stand for cards that the model did not show', () => {
    expect(answerOutcome(withConditions(), [])).toBe('unknown');
  });

  it('unknown: each shown item fails a must condition, and a not_checked count exists', () => {
    const notChecked = withConditions({ left_out: [{ reason: 'not graded', count: 94, kind: 'not_checked' }] });
    expect(answerOutcome(notChecked, [item('match', [MUST, 'fails'])])).toBe('unknown');
  });

  it('no_fit: otherwise, as when each shown item fails a must condition, or no card exists and code checked each product', () => {
    expect(answerOutcome(withConditions(), [item('match', [MUST, 'fails']), item('unknown', [MUST, 'fails'], [PREFER, 'meets'])])).toBe('no_fit');
    expect(answerOutcome(withConditions({ ranked: [] }), [])).toBe('no_fit');
  });

  it('a weak item counts as no fit, as in outcomeOf', () => {
    expect(answerOutcome(wheyResult(), [item('weak')])).toBe('no_fit');
  });
});

describe('toFindProductsResult', () => {
  it('gives the model the cards in code\'s order, with the outcome that code computed, and no related collections on a match', () => {
    const result = wheyResult();
    expect(toFindProductsResult(result)).toEqual({
      find_id: 'find_1',
      outcome: 'matches',
      cards: result.ranked.map((item) => item.card),
      left_out: [{ reason: 'over ₹2,000', count: 4, kind: 'checked' }, { reason: 'held for pregnancy', count: 1, kind: 'checked' }],
      related: [],
    });
  });

  it('fills related with the parent and sibling collections of the stored context when the outcome is not matches', () => {
    const weakOnly = only((items) => items.map((item) => ({ ...item, card: { ...item.card, lane: 'weak' as const } })));
    expect(toFindProductsResult(weakOnly)).toMatchObject({
      outcome: 'no_fit',
      related: [
        { id: 'type:protein-supplements', name: 'Protein Supplements', relation: 'parent' },
        { id: 'type:yeast-protein', name: 'Yeast Protein', relation: 'sibling' },
      ],
    });
  });

  it('offers the parent that the context names only in collection.parent, as the spec example does', () => {
    const result = wheyResult();
    const specContext = result.context.map((entry) => ({ ...entry, related: entry.related.filter((related) => related.relation !== 'parent') }));
    const weakOnly = { ...result, context: specContext, ranked: result.ranked.map((item) => ({ ...item, card: { ...item.card, lane: 'weak' as const } })) };
    expect(toFindProductsResult(weakOnly).related).toEqual([
      { id: 'type:protein-supplements', name: 'Protein supplements', relation: 'parent' },
      { id: 'type:yeast-protein', name: 'Yeast Protein', relation: 'sibling' },
    ]);
  });

  it('names the parent with the name of its own context entry when the context has one', () => {
    const result = wheyResult();
    const [whey] = result.context;
    if (whey === undefined) throw new Error('fixture has no context');
    const parentEntry = { ...whey, collection: { id: coll('type:protein-supplements'), kind: 'type' as const, name: 'Protein Supplements', description: 'Protein powders and bars.' }, related: [] };
    const renamed = { ...whey, related: whey.related.map((related) => (related.relation === 'parent' ? { ...related, name: 'protein stuff' } : related)) };
    const weakOnly = { ...result, context: [renamed, parentEntry], ranked: result.ranked.map((item) => ({ ...item, card: { ...item.card, lane: 'weak' as const } })) };
    expect(toFindProductsResult(weakOnly).related[0]).toEqual({ id: 'type:protein-supplements', name: 'Protein Supplements', relation: 'parent' });
  });

  it('leaves a collection that the request already chose out of related', () => {
    const result = only(() => []);
    const chose = { ...result, request: { ...result.request, collections: [...result.request.collections, { id: coll('type:yeast-protein'), need: 'prefer' as const }] } };
    expect(toFindProductsResult(chose).related).toEqual([{ id: 'type:protein-supplements', name: 'Protein Supplements', relation: 'parent' }]);
  });
});
