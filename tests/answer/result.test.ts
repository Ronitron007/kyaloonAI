import { describe, expect, it } from 'vitest';
import { outcomeOf, toFindProductsResult, type FindResult } from '../../src/answer';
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

  it('unresolved_identity: a named product was not found', () => {
    expect(outcomeOf(only((items) => items, { unfound_mentions: [product(9)] }))).toBe('unresolved_identity');
  });

  it('failure: a stage failed, which outranks every other outcome', () => {
    expect(outcomeOf(only((items) => items, { complete: false, unfound_mentions: [product(9)] }))).toBe('failure');
  });
});

describe('toFindProductsResult', () => {
  it('gives the model the cards in code\'s order, with the outcome that code computed, and no related collections on a match', () => {
    const result = wheyResult();
    expect(toFindProductsResult(result)).toEqual({
      find_id: 'find_1',
      outcome: 'matches',
      cards: result.ranked.map((item) => item.card),
      left_out: [{ reason: 'over ₹2,000', count: 4 }, { reason: 'held for pregnancy', count: 1 }],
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
