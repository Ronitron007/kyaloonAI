import { describe, expect, it } from 'vitest';
import { outcomeOf, toFindProductsResult, type FindResult } from '../../src/answer';
import { attr, product, wheyResult } from './fixtures';

type Item = FindResult['ranked'][number];

function only(pick: (items: Item[]) => Item[], change: Partial<FindResult> = {}): FindResult {
  const result = wheyResult();
  return { ...result, ranked: pick(result.ranked), ...change };
}

describe('outcomeOf', () => {
  it('matches: at least one card meets every must constraint', () => {
    expect(outcomeOf(wheyResult())).toBe('matches');
  });

  it('matches with a weak-lane card too, since the lane is not a constraint', () => {
    expect(outcomeOf(only(([acme]) => (acme === undefined ? [] : [{ ...acme, card: { ...acme.card, lane: 'weak' } }])))).toBe('matches');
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
  it('gives the model the cards in code\'s order, with the outcome that code computed', () => {
    const result = wheyResult();
    expect(toFindProductsResult(result)).toEqual({
      find_id: 'find_1',
      outcome: 'matches',
      cards: result.ranked.map((item) => item.card),
      left_out: [{ reason: 'over ₹2,000', count: 4 }, { reason: 'held for pregnancy', count: 1 }],
      related: [],
    });
  });
});
