import { describe, expect, it } from 'vitest';
import {
  checkTyped, isPackPrice, priceValue, quantityValue, rankNumber, typedValue, type AttributeRow, type Constraint, type QuantityRow, type Typed,
  type UnknownReason, type ValidFact,
} from '../../src/answer';
import { amount, attr, paise, unit } from './fixtures';

const attribute = (key: string, shape: AttributeRow['shape'], canonical: string | null, source: AttributeRow['source'] = 'fact', denominator: string | null = null): AttributeRow => ({
  key: attr(key), label: key, shape, unit: canonical === null ? null : unit(canonical), denominator, source,
});
const row = (num: number | null, rowUnit: string | null, status: string | null = 'ok'): QuantityRow => ({ num, unit: rowUnit, status });
const fact = (value: ValidFact['value']): Typed => ({ known: true, fact: { state: 'valid', comparator: 'eq', value } });
const gap = (reason: UnknownReason): Typed => ({ known: false, reason });

const PROTEIN = attribute('protein_per_serving_g', 'amount', 'g');
const SERVINGS = attribute('servings_per_day', 'amount', '1');
const WITHANOLIDES = attribute('withanolide_percent', 'ratio', '%');
const EPA_TO_DHA = attribute('epa_to_dha_ratio', 'ratio', '1');
const COURSE = attribute('course_length_days', 'span', 'd');
const FSSAI = attribute('fssai_licence_printed', 'flag', null);
const SOURCE = attribute('vitamin_d_source', 'choice', null);

describe('the typed-value rules (mvp.typed_values)', () => {
  it('gives no_fact with no row for the key', () => {
    expect(quantityValue(PROTEIN, [])).toEqual(gap('no_fact'));
  });

  it('gives not_reported for the status unknown and withheld for the status withheld', () => {
    expect(quantityValue(PROTEIN, [row(23, 'g', 'unknown')])).toEqual(gap('not_reported'));
    expect(quantityValue(WITHANOLIDES, [row(null, '%', 'withheld')])).toEqual(gap('withheld'));
  });

  it('keeps the value for the grades ok, warn and bad', () => {
    for (const status of ['ok', 'warn', 'bad']) expect(quantityValue(PROTEIN, [row(23, 'g', status)])).toEqual(fact(amount(23, 'g')));
  });

  it('gives not_reported for a row with no number', () => {
    expect(quantityValue(PROTEIN, [row(null, 'g')])).toEqual(gap('not_reported'));
  });

  it('gives unit_mismatch when the unit is not the canonical unit, and converts no unit', () => {
    expect(quantityValue(PROTEIN, [row(23000, 'mg')])).toEqual(gap('unit_mismatch'));
    expect(quantityValue(SERVINGS, [row(1, 'capsule')])).toEqual(gap('unit_mismatch'));
  });

  it('counts a row with no unit only for the canonical unit 1', () => {
    expect(quantityValue(SERVINGS, [row(2, null)])).toEqual(fact(amount(2, '1')));
    expect(quantityValue(SERVINGS, [row(2, '1')])).toEqual(fact(amount(2, '1')));
    expect(quantityValue(PROTEIN, [row(23, null)])).toEqual(gap('unit_mismatch'));
  });

  it('reads a ratio in % as the number out of 100, and a ratio in 1 as the number out of 1', () => {
    expect(quantityValue(WITHANOLIDES, [row(5, '%')])).toEqual(fact({ shape: 'ratio', a: 5, b: 100 }));
    expect(quantityValue(EPA_TO_DHA, [row(1.5, null)])).toEqual(fact({ shape: 'ratio', a: 1.5, b: 1 }));
  });

  it('reads a span as the number of days, never below 0', () => {
    expect(quantityValue(COURSE, [row(30, 'd')])).toEqual(fact({ shape: 'span', days: 30 }));
    expect(quantityValue(COURSE, [row(-1, 'd')])).toEqual(gap('shape_mismatch'));
  });

  it('counts a flag only for the numbers 0 and 1', () => {
    expect(quantityValue(FSSAI, [row(0, null)])).toEqual(fact({ shape: 'flag', on: false }));
    expect(quantityValue(FSSAI, [row(1, null)])).toEqual(fact({ shape: 'flag', on: true }));
    expect(quantityValue(FSSAI, [row(2, null)])).toEqual(gap('shape_mismatch'));
  });

  it('gives a choice no typed value, because its code is only in the display text', () => {
    expect(quantityValue(SOURCE, [row(null, null, 'warn')])).toEqual(gap('shape_mismatch'));
    expect(quantityValue(SOURCE, [row(1, null)])).toEqual(gap('shape_mismatch'));
    expect(quantityValue(SOURCE, [row(null, null, 'unknown')])).toEqual(gap('not_reported'));
  });

  it('counts two or more rows only when all give the same value, else conflict', () => {
    expect(quantityValue(PROTEIN, [row(23, 'g', 'ok'), row(23, 'g', 'warn')])).toEqual(fact(amount(23, 'g')));
    expect(quantityValue(PROTEIN, [row(23, 'g'), row(25, 'g')])).toEqual(gap('conflict'));
    expect(quantityValue(PROTEIN, [row(23, 'g'), row(null, 'g')])).toEqual(gap('conflict'));
  });
});

describe('typedValue by the source of the attribute', () => {
  const PACK_PRICE = attribute('price_per_pack', 'amount', 'paise', 'offer', 'per_size');
  const SERVING_PRICE = attribute('price_per_serving', 'amount', 'paise', 'offer', 'per_serving');
  const okPrice = { paise: paise(149900), status: 'ok' as const, age_h: 3 };

  it('fills the pack price only from a price with the status ok', () => {
    const value = (price: Parameters<typeof priceValue>[0]) => typedValue({ attribute: PACK_PRICE, rows: [], price, packPrice: attr('price_per_pack') });
    expect(value(okPrice)).toEqual(fact(amount(149900, 'paise')));
    expect(value({ ...okPrice, status: 'stale', age_h: 40 })).toEqual(gap('stale'));
    expect(value({ ...okPrice, status: 'delisted' })).toEqual(gap('no_fact'));
    expect(value({ ...okPrice, status: 'unresolved' })).toEqual(gap('no_fact'));
    expect(value(null)).toEqual(gap('no_fact'));
  });

  it('gives each other offer attribute and each computed attribute not_computed', () => {
    expect(typedValue({ attribute: SERVING_PRICE, rows: [], price: okPrice, packPrice: attr('price_per_pack') })).toEqual(gap('not_computed'));
    expect(typedValue({ attribute: PACK_PRICE, rows: [], price: okPrice, packPrice: null })).toEqual(gap('not_computed'));
    expect(typedValue({ attribute: attribute('epa_per_day_mg', 'amount', 'mg', 'computed'), rows: [row(500, 'mg')], price: null, packPrice: null })).toEqual(gap('not_computed'));
  });

  it('reads the quantity rows for a fact or a pack attribute, and gives no_fact for an unknown attribute', () => {
    const servingsPerPack = attribute('servings_per_pack', 'amount', '1', 'pack');
    expect(typedValue({ attribute: servingsPerPack, rows: [row(240, null)], price: null, packPrice: null })).toEqual(fact(amount(240, '1')));
    expect(typedValue({ attribute: undefined, rows: [row(240, null)], price: null, packPrice: null })).toEqual(gap('no_fact'));
  });

  it('binds the price to an offer amount in paise per pack size only', () => {
    expect(isPackPrice(attribute('price_per_pack', 'amount', 'paise', 'offer', 'per_size'))).toBe(true);
    expect(isPackPrice(attribute('price_per_serving', 'amount', 'paise', 'offer', 'per_serving'))).toBe(false);
    expect(isPackPrice(attribute('mrp_per_pack', 'amount', 'paise', 'fact', 'per_size'))).toBe(false);
  });
});

describe('checkTyped and rankNumber', () => {
  const atLeast = (num: number): Constraint => ({ attribute: attr('protein_per_serving_g'), op: 'gte', value: amount(num, 'g'), need: 'must' });

  it('checks a known value with checkConstraint, and keeps the reason of an unknown one', () => {
    expect(checkTyped(atLeast(20), fact(amount(23, 'g')))).toEqual({ attribute: 'protein_per_serving_g', outcome: 'meets' });
    expect(checkTyped(atLeast(25), fact(amount(23, 'g')))).toEqual({ attribute: 'protein_per_serving_g', outcome: 'fails' });
    expect(checkTyped(atLeast(25), gap('unit_mismatch'))).toEqual({ attribute: 'protein_per_serving_g', outcome: 'unknown', reason: 'unit_mismatch' });
  });

  it('ranks on an amount, a ratio as a fraction and a span in days, and on nothing else', () => {
    expect(rankNumber(fact(amount(23, 'g')))).toBe(23);
    expect(rankNumber(fact({ shape: 'ratio', a: 5, b: 100 }))).toBe(0.05);
    expect(rankNumber(fact({ shape: 'span', days: 30 }))).toBe(30);
    expect(rankNumber(fact({ shape: 'flag', on: true }))).toBe(null);
    expect(rankNumber(gap('no_fact'))).toBe(null);
  });
});
