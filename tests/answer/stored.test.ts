import { describe, expect, it } from 'vitest';
import { CategoryContext, checkPlan, parseFactState, parseFindProductsArgs, parseFindResult } from '../../src/answer';
import { amount, attr, wheyContext, wheyResult } from './fixtures';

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
      text: null, objective: { kind: 'best_fit' }, tilts: [], mentions: [], unresolved: [],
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

describe('CategoryContext', () => {
  it('reads a field per day, a denominator of the seed vocabulary', () => {
    const [whey] = wheyContext();
    const field = { code: 'protein_per_day_g', label: 'Protein per day', kind: 'amount', unit: 'g', per: 'per_day', filterable: true, comparable: true };
    const parsed = CategoryContext.safeParse(whey === undefined ? [] : [{ ...whey, fields: [field] }]);
    expect(parsed.success && parsed.data[0]?.fields).toEqual([field]);
  });
});
