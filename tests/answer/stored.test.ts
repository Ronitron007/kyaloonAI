import { describe, expect, it } from 'vitest';
import {
  checkPlan, ConditionId, CONTEXT_THRESHOLDS, MAX_CARD_EVIDENCE, MAX_CARD_FACTS, MAX_CARDS, MAX_CONDITIONS, MAX_EVIDENCE_TEXT, MAX_SEARCH_LINES, parseFactState,
  parseFindProductsArgs, parseFindResult, type FindResult,
} from '../../src/answer';
import { amount, attr, coll, product, wheyResult } from './fixtures';

const asStored = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe('parseFindResult', () => {
  it('reads back a result that ChatDO stored as JSON', () => {
    const result = wheyResult();
    expect(parseFindResult(asStored(result))).toEqual({ ok: true, value: result });
  });

  it('keeps the category context, so a follow-up plan is checked against it', () => {
    const stored = parseFindResult(asStored(wheyResult()));
    const followUp = parseFindProductsArgs({
      collections: [{ id: 'type:whey-protein', need: 'must' }],
      constraints: [{ attribute: 'price_per_pack', op: 'lte', value: { shape: 'amount', num: 1500, unit: 'INR' }, need: 'must' }],
      conditions: [], text: null, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [],
    });
    const profile = { populations: [], dietary_preferences: [], allergies: [] };
    const checked = stored.ok && followUp.ok ? checkPlan({ args: followUp.value, context: stored.value.context, profile }) : null;
    expect(checked?.ok && checked.request.constraints).toEqual([
      { attribute: 'price_per_pack', op: 'lte', value: { shape: 'amount', num: 150000, unit: 'paise' }, need: 'must' },
    ]);
  });

  it('reads back a request that holds the profile constraints on top of the 20 that the model may write', () => {
    const result = wheyResult();
    const constraints = Array.from({ length: 22 }, (_, i) => ({ attribute: attr(`fact_${i}`), op: 'gte' as const, value: amount(i, 'g'), need: 'prefer' as const }));
    const stored = { ...result, request: { ...result.request, constraints } };
    expect(parseFindResult(asStored(stored))).toEqual({ ok: true, value: stored });
  });

  it('refuses a stored result with a field it does not know, at the path of the field', () => {
    const stored = asStored(wheyResult()) as { ranked: { card: { lane: string } }[] };
    const [first] = stored.ranked;
    if (first !== undefined) first.card.lane = 'maybe';
    expect(parseFindResult(stored)).toEqual({
      ok: false,
      errors: [{ path: '/ranked/0/card/lane', message: 'Invalid option: expected one of "match"|"unknown"|"weak"' }],
    });
  });

  // #59 review, review.find_unreadable: each limit of a plan must fit the limits of the stored result.
  it('reads back a result that holds the largest plan and the most cards, facts and evidence rows', () => {
    const result = wheyResult();
    const [whey] = result.context;
    const [first] = result.ranked;
    if (whey === undefined || first === undefined) throw new Error('fixture has no context or card');
    const ids = Array.from({ length: CONTEXT_THRESHOLDS.max_collections }, (_, i) => coll(`type:whey-${i}`));
    const context = ids.map((id) => ({ ...whey, collection: { ...whey.collection, id } }));
    const conditions = Array.from({ length: MAX_CONDITIONS }, (_, i) => ({
      id: ConditionId.parse(`condition_${i}`), text: 'x'.repeat(120), need: 'must' as const, search: Array.from({ length: MAX_SEARCH_LINES }, () => 'y'.repeat(60)),
    }));
    const evidence = Array.from({ length: MAX_CARD_EVIDENCE }, (_, i) => ({
      pointer: `/criteria/${i}/facts/0`, condition: conditions[i % MAX_CONDITIONS]?.id ?? ConditionId.parse('condition_0'), criterion: null, text: 'z'.repeat(MAX_EVIDENCE_TEXT),
    }));
    const facts = Array.from({ length: MAX_CARD_FACTS }, (_, i) => ({ attribute: attr(`fact_${i}`), label: `Fact ${i}`, value: amount(i, 'g'), comparator: 'eq' as const }));
    const largest: FindResult = {
      ...result,
      context,
      request: {
        ...result.request,
        collections: ids.map((id) => ({ id, need: 'prefer' as const })),
        conditions,
        text: { query: 'w'.repeat(200), need: 'prefer' },
        mentions: Array.from({ length: 20 }, (_, i) => product(i + 1)),
        unresolved: Array.from({ length: 20 }, () => 'v'.repeat(100)),
      },
      ranked: Array.from({ length: MAX_CARDS }, (_, i) => ({ ...first, card: { ...first.card, product_id: product(i + 1), facts, evidence } })),
      dropped_rows: 3,
    };
    const { populations: _populations, ...args } = largest.request;
    expect(parseFindProductsArgs(asStored(args)).ok).toBe(true);
    expect(parseFindResult(asStored(largest))).toEqual({ ok: true, value: largest });
  });

  it('refuses a plan with more collections than a stored context holds', () => {
    const ids = Array.from({ length: CONTEXT_THRESHOLDS.max_collections + 1 }, (_, i) => ({ id: `type:whey-${i}`, need: 'prefer' }));
    const { populations: _populations, ...args } = wheyResult().request;
    expect(parseFindProductsArgs({ ...args, collections: ids })).toEqual({
      ok: false, errors: [{ path: '/collections', message: 'Choose at most 8 collections. The category context holds no more.' }],
    });
  });
});

describe('parseFactState', () => {
  const claim = {
    source_kind: 'label', source_id: 'img_1', source_version: 'sha256:ab', mapping_id: 'map_1', value: { text: '27 g' },
    observed_at: '2026-10-01T00:00:00Z', tested_at: null, pointer: '/panel/0',
  };

  it('reads each of the four states', () => {
    const states = [
      { state: 'valid', value: amount(27, 'g'), comparator: 'eq' },
      { state: 'valid', value: { shape: 'range', low: 20, high: 30, unit: 'g' }, comparator: 'between' },
      { state: 'stale', as_of: '2026-08-01T00:00:00Z', value: { shape: 'flag', on: true }, comparator: 'eq' },
      { state: 'conflict', claims: [claim, { ...claim, source_id: 'img_2', value: { text: '24 g' } }] },
      { state: 'absent', reason: 'withheld' },
    ];
    expect(states.map((state) => parseFactState(state))).toEqual(states.map((value) => ({ ok: true, value })));
  });

  it('refuses a value that its comparator cannot hold, a conflict with no claims, an unknown reason and a value with a reason', () => {
    expect([
      { state: 'valid', value: amount(27, 'g'), comparator: 'between' },
      { state: 'conflict', claims: [] },
      { state: 'absent', reason: 'forgot' },
      { state: 'valid', value: { shape: 'flag', on: true }, comparator: 'eq', reason: 'not_reported' },
    ].map((state) => parseFactState(state))).toEqual([
      { ok: false, errors: [{ path: '/value/shape', message: 'Invalid input: expected "range"' }, { path: '/value', message: 'Unrecognized key: "num"' }] },
      { ok: false, errors: [{ path: '/claims', message: 'Too small: expected array to have >=1 items' }] },
      {
        ok: false,
        errors: [{ path: '/reason', message: 'Invalid option: expected one of "not_reported"|"not_tested"|"below_detection"|"no_reference"|"not_computed"|"withheld"|"not_applicable"|"error"' }],
      },
      { ok: false, errors: [{ path: '', message: 'Unrecognized key: "reason"' }] },
    ]);
  });
});
