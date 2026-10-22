import { describe, expect, it } from 'vitest';
import { parseFindProductsArgs, parsePublishAnswerArgs } from '../../src/answer';

const PRODUCT = '1b7f6c2e-3d4a-4b5c-8d9e-0f1a2b3c4d5e';

const plan = {
  collections: [{ id: 'type:whey-protein', need: 'must' }],
  constraints: [
    { attribute: 'price_per_pack', op: 'lte', value: { shape: 'amount', num: 200000, unit: 'paise' }, need: 'must' },
    { attribute: 'whey_form', op: 'in', value: { shape: 'choice', codes: ['isolate', 'hydrolysed'] }, need: 'prefer' },
    { attribute: 'protein_per_serving_g', op: 'between', value: { shape: 'range', low: 20, high: 30, unit: 'g' }, need: 'prefer' },
  ],
  conditions: [{ id: 'no_artificial_sweetener', text: 'No artificial sweetener', need: 'must', search: ['artificial sweetener', 'sucralose'] }],
  text: null,
  objective: { kind: 'best_fit' },
  tilts: [{ criterion: 'dosage', delta: 0.05, reason: 'request' }],
  mentions: [],
  unresolved: ['chocolate'],
};

describe('parseFindProductsArgs', () => {
  it('reads a plan that the model writes', () => {
    const parsed = parseFindProductsArgs(plan);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.value.constraints[0]).toEqual({
      attribute: 'price_per_pack', op: 'lte', value: { shape: 'amount', num: 200000, unit: 'paise' }, need: 'must',
    });
  });

  it('refuses a value shape that its op cannot take, at the path of the value', () => {
    const bad = { ...plan, constraints: [{ attribute: 'price_per_pack', op: 'between', value: { shape: 'amount', num: 1, unit: 'paise' }, need: 'must' }] };
    expect(parseFindProductsArgs(bad)).toEqual({
      ok: false,
      errors: [
        { path: '/constraints/0/value/shape', message: 'Invalid input: expected "range"' },
        { path: '/constraints/0/value', message: 'Unrecognized key: "num"' },
      ],
    });
  });

  it('names the ops and shapes it knows when the model writes another one', () => {
    const constraint = (op: string, value: object) => ({ ...plan, constraints: [{ attribute: 'whey_form', op, value, need: 'must' }] });
    expect(parseFindProductsArgs(constraint('like', { shape: 'choice', code: 'isolate' }))).toEqual({
      ok: false,
      errors: [{ path: '/constraints/0/op', message: 'Use one of these ops: eq, gte, lte, between, in, contains.' }],
    });
    expect(parseFindProductsArgs(constraint('eq', { shape: 'words', text: 'isolate' }))).toEqual({
      ok: false,
      errors: [{ path: '/constraints/0/value/shape', message: 'With op eq, use one of these shapes: amount, ratio, span, flag, step, choice.' }],
    });
  });

  it('refuses a key that the shape does not declare, and a missing field', () => {
    const { tilts: _tilts, ...rest } = plan;
    expect(parseFindProductsArgs({ ...rest, extra: 1 })).toEqual({
      ok: false,
      errors: [
        { path: '/tilts', message: 'Invalid input: expected array, received undefined' },
        { path: '', message: 'Unrecognized key: "extra"' },
      ],
    });
  });

  it('refuses a range with no end, or with its ends crossed', () => {
    const range = (value: object) => ({ ...plan, constraints: [{ attribute: 'protein_per_serving_g', op: 'between', value, need: 'must' }] });
    expect(parseFindProductsArgs(range({ shape: 'range', unit: 'g' }))).toEqual({
      ok: false,
      errors: [{ path: '/constraints/0/value', message: 'A range needs low, high or both, with low at most high.' }],
    });
    expect(parseFindProductsArgs(range({ shape: 'range', low: 30, high: 20, unit: 'g' })).ok).toBe(false);
  });

  it('refuses an in with no codes, so no later step holds an empty in', () => {
    const empty = { ...plan, constraints: [{ attribute: 'whey_form', op: 'in', value: { shape: 'choice', codes: [] }, need: 'must' }] };
    expect(parseFindProductsArgs(empty)).toEqual({
      ok: false,
      errors: [{ path: '/constraints/0/value/codes', message: 'Too small: expected array to have >=1 items' }],
    });
  });

  it('reads the conditions, each with its search lines', () => {
    const parsed = parseFindProductsArgs(plan);
    expect(parsed.ok && parsed.value.conditions).toEqual([
      { id: 'no_artificial_sweetener', text: 'No artificial sweetener', need: 'must', search: ['artificial sweetener', 'sucralose'] },
    ]);
  });

  it('refuses more than 5 conditions, and a condition with no search line or more than 8', () => {
    const condition = (id: string, search: string[]) => ({ id, text: 'No soy', need: 'prefer', search });
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => condition(id, ['soy']));
    expect(parseFindProductsArgs({ ...plan, conditions: six })).toEqual({
      ok: false, errors: [{ path: '/conditions', message: 'Too big: expected array to have <=5 items' }],
    });
    expect(parseFindProductsArgs({ ...plan, conditions: [condition('a', []), condition('b', Array.from({ length: 9 }, () => 'soy'))] })).toEqual({
      ok: false,
      errors: [
        { path: '/conditions/0/search', message: 'Too small: expected array to have >=1 items' },
        { path: '/conditions/1/search', message: 'Too big: expected array to have <=8 items' },
      ],
    });
  });

  it('refuses a condition text over 120 characters, a search line over 60, and a line break', () => {
    const bad = { id: 'no_soy', text: 'x'.repeat(121), need: 'must', search: ['y'.repeat(61), 'soy\nlecithin'] };
    expect(parseFindProductsArgs({ ...plan, conditions: [bad] })).toEqual({
      ok: false,
      errors: [
        { path: '/conditions/0/text', message: 'Too big: expected string to have <=120 characters' },
        { path: '/conditions/0/search/0', message: 'Too big: expected string to have <=60 characters' },
        { path: '/conditions/0/search/1', message: 'Write one line of text.' },
      ],
    });
  });

  it('refuses a condition id off the code pattern, and an id that is listed twice', () => {
    const condition = (id: string) => ({ id, text: 'No soy', need: 'must', search: ['soy'] });
    expect(parseFindProductsArgs({ ...plan, conditions: [condition('No-Soy')] }).ok).toBe(false);
    expect(parseFindProductsArgs({ ...plan, conditions: [condition('no_soy'), condition('no_soy')] })).toEqual({
      ok: false, errors: [{ path: '/conditions/1/id', message: '"no_soy" is listed twice. Give each condition its own id.' }],
    });
  });

  it('refuses an id that does not have the id format', () => {
    expect(parseFindProductsArgs({ ...plan, collections: [{ id: 'whey', need: 'must' }] }).ok).toBe(false);
    expect(parseFindProductsArgs({ ...plan, mentions: ['prod_acme'] }).ok).toBe(false);
  });
});

describe('parsePublishAnswerArgs', () => {
  const answer = { find_id: 'find_1', headline: 'Two isolates fit your budget.', items: [{ product_id: PRODUCT, claims: ['protein_per_serving_g'], verdicts: [] }], notes: [] };

  it('reads an answer that the model writes', () => {
    expect(parsePublishAnswerArgs(answer)).toEqual({ ok: true, value: answer });
  });

  it('refuses more than 5 items and more than 3 notes', () => {
    const items = Array.from({ length: 6 }, () => answer.items[0]);
    expect(parsePublishAnswerArgs({ ...answer, items, notes: ['a', 'b', 'c', 'd'] })).toEqual({
      ok: false,
      errors: [
        { path: '/items', message: 'Too big: expected array to have <=5 items' },
        { path: '/notes', message: 'Too big: expected array to have <=3 items' },
      ],
    });
  });

  it('refuses a headline with a line break', () => {
    expect(parsePublishAnswerArgs({ ...answer, headline: 'One.\nTwo.' })).toEqual({
      ok: false,
      errors: [{ path: '/headline', message: 'Write one line of text.' }],
    });
  });
});
