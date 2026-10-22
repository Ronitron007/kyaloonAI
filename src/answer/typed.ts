// Typed values (`mvp.typed_values`). A constraint names an attribute. Its value comes from the
// source of the attribute: the quantity rows of the current eval whose key equals the attribute
// key (fact, pack), the price of the card (offer), or nothing yet (computed). These rules only read
// stated numbers and units. They convert no unit and judge nothing (RealDose invariant 11), so a
// value that the rules cannot read stays unknown, with its reason.

import { checkConstraint } from './check';
import { UnitCode, type AttributeCode, type Constraint } from './schema';
import type { ConstraintResult, FactState, Price, Shape, UnknownReason } from './stored';
import { DAY } from './units';

export const ATTRIBUTE_SOURCES = ['fact', 'pack', 'offer', 'computed'] as const;
export type AttributeSource = (typeof ATTRIBUTE_SOURCES)[number];

/** An active attribute: its shape and canonical unit say how a row reads, and its source says where the value lives. */
export type AttributeRow = {
  key: AttributeCode;
  label: string;
  shape: Shape;
  unit: UnitCode | null;
  /** The denominator as the vocabulary writes it, such as per_size or per_day. */
  denominator: string | null;
  source: AttributeSource;
};

/** The typed part of one quantity row of an eval, as the eval wrote it. */
export type QuantityRow = { num: number | null; unit: string | null; status: string | null };

/** A typed value is one stated number or flag: a valid fact with the comparator eq. */
export type ValidFact = Extract<FactState, { state: 'valid'; comparator: 'eq' }>;
export type Typed = { known: true; fact: ValidFact } | { known: false; reason: UnknownReason };

const PAISE = UnitCode.parse('paise');
const ONE = '1';

const unknown = (reason: UnknownReason): Typed => ({ known: false, reason });
const known = (value: ValidFact['value']): Typed => ({ known: true, fact: { state: 'valid', comparator: 'eq', value } });

/**
 * The value of one row. The statuses ok, warn and bad are grades of the eval, so they do not
 * change the value. A row with no unit counts only for the canonical unit 1. A choice, a step, a
 * range and a text have no typed value: the code of a choice is only in the display text.
 */
export function rowValue(attribute: Pick<AttributeRow, 'shape' | 'unit'>, row: QuantityRow): Typed {
  if (row.status === 'unknown') return unknown('not_reported');
  if (row.status === 'withheld') return unknown('withheld');
  if (attribute.shape !== 'amount' && attribute.shape !== 'ratio' && attribute.shape !== 'span' && attribute.shape !== 'flag') return unknown('shape_mismatch');
  if (row.num === null) return unknown('not_reported');
  if (!(row.unit === attribute.unit || (row.unit === null && attribute.unit === ONE))) return unknown('unit_mismatch');
  const num = row.num;
  if (!Number.isFinite(num)) return unknown('shape_mismatch');
  switch (attribute.shape) {
    case 'amount':
      return attribute.unit === null ? unknown('shape_mismatch') : known({ shape: 'amount', num, unit: attribute.unit });
    case 'ratio':
      if (attribute.unit === '%') return known({ shape: 'ratio', a: num, b: 100 });
      return attribute.unit === ONE ? known({ shape: 'ratio', a: num, b: 1 }) : unknown('shape_mismatch');
    case 'span':
      return attribute.unit === DAY && num >= 0 ? known({ shape: 'span', days: num }) : unknown('shape_mismatch');
    case 'flag':
      return num === 0 || num === 1 ? known({ shape: 'flag', on: num === 1 }) : unknown('shape_mismatch');
  }
}

const sameTyped = (a: Typed, b: Typed) => JSON.stringify(a) === JSON.stringify(b);

/** The value of the quantity rows of one eval for one attribute. Two or more rows count only when all give the same value. */
export function quantityValue(attribute: Pick<AttributeRow, 'shape' | 'unit'>, rows: readonly QuantityRow[]): Typed {
  const [first, ...rest] = rows.map((row) => rowValue(attribute, row));
  if (first === undefined) return unknown('no_fact');
  return rest.every((other) => sameTyped(other, first)) ? first : unknown('conflict');
}

/** The price of the card in paise. Only a price with the status ok decides. A stale price is old. Any other state names no current price. */
export function priceValue(price: Price | null): Typed {
  if (price?.status === 'ok') return known({ shape: 'amount', num: price.paise, unit: PAISE });
  return unknown(price?.status === 'stale' ? 'stale' : 'no_fact');
}

/**
 * The card price is the price of one pack, in paise. It fills only the offer attribute with that
 * meaning: an amount in paise per pack size. Each other offer attribute has no value yet
 * (#46 review, narrow.offer_binds_by_source).
 */
export function isPackPrice(attribute: Pick<AttributeRow, 'source' | 'shape' | 'unit' | 'denominator'>): boolean {
  return attribute.source === 'offer' && attribute.shape === 'amount' && attribute.unit === PAISE && attribute.denominator === 'per_size';
}

/** The typed value of an attribute for one product, by the source of the attribute. */
export function typedValue(input: {
  attribute: AttributeRow | undefined;
  rows: readonly QuantityRow[];
  price: Price | null;
  /** The one attribute that the card price fills, or null when no attribute or more than one has that meaning. */
  packPrice: AttributeCode | null;
}): Typed {
  const { attribute } = input;
  if (attribute === undefined) return unknown('no_fact');
  switch (attribute.source) {
    case 'fact':
    case 'pack':
      return quantityValue(attribute, input.rows);
    case 'offer':
      return attribute.key === input.packPrice ? priceValue(input.price) : unknown('not_computed');
    case 'computed':
      return unknown('not_computed');
  }
}

/** The check of one constraint on a typed value. A known value goes to checkConstraint as it is. */
export function checkTyped(constraint: Constraint, typed: Typed): ConstraintResult {
  if (!typed.known) return { attribute: constraint.attribute, outcome: 'unknown', reason: typed.reason };
  return checkConstraint({ constraint, facts: new Map([[constraint.attribute, typed.fact]]), implications: [] });
}

/** The number that an objective ranks on: an amount, a ratio as a fraction, or a span in days. */
export function rankNumber(typed: Typed): number | null {
  if (!typed.known) return null;
  const value = typed.fact.value;
  switch (value.shape) {
    case 'amount':
      return value.num;
    case 'ratio':
      return value.a / value.b;
    case 'span':
      return value.days;
    default:
      return null;
  }
}
