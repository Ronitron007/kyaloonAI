import { toPaise } from './money';
import { UnitCode } from './schema';

export const DAY = UnitCode.parse('d');
export const INR = 'INR';

// Supplement labels count a month as 30 days ("a 30-day supply"). UCUM's mean month, 30.4375 d,
// would fail a 90-day pack on "at least 3 months".
const DAYS_PER_MONTH = 30;

type Convert = (num: number) => number | null;

/** For a field's canonical unit, the units that the model may write, and how code converts each one. */
const WRITTEN: Readonly<Record<string, Readonly<Record<string, Convert>>>> = {
  paise: { [INR]: (rupees) => toPaise(rupees) },
  [DAY]: { [DAY]: (days) => days, wk: (weeks) => weeks * 7, mo: (months) => months * DAYS_PER_MONTH },
};

export function writtenUnitsOf(canonical: string): string[] {
  return Object.keys(WRITTEN[canonical] ?? { [canonical]: true });
}

/** The number in the canonical unit, or null when the unit or the value cannot convert. */
export function toCanonical(num: number, written: string, canonical: string): number | null {
  const table = WRITTEN[canonical];
  if (table === undefined) return written === canonical ? num : null;
  return table[written]?.(num) ?? null;
}

export type Displayed = { value: number; unit: string | null };

/** A value as the card shows it: paise show as rupees, and every other unit as it is. */
export function displayed(num: number, unit: string): Displayed {
  return unit === 'paise' ? { value: num / 100, unit: INR } : { value: num, unit };
}

/** The unit of a count of products: the products shown and each count left out. */
export const PRODUCTS = 'products';

const TEXT_UNIT_WORDS: readonly (readonly [readonly string[], string, number])[] = [
  [['g', 'gm', 'gms', 'gram', 'grams'], 'g', 1],
  [['mg', 'milligram', 'milligrams'], 'mg', 1],
  [['ug', 'mcg', 'µg', 'μg', 'microgram', 'micrograms'], 'ug', 1],
  [['kg', 'kgs', 'kilogram', 'kilograms'], 'kg', 1],
  [['iu'], '[IU]', 1],
  [['ml', 'millilitre', 'millilitres', 'milliliter', 'milliliters'], 'mL', 1],
  [['l', 'litre', 'litres', 'liter', 'liters'], 'L', 1],
  [['kcal', 'calorie', 'calories'], 'kcal', 1],
  [['%', 'percent'], '%', 1],
  [['d', 'day', 'days'], DAY, 1],
  [['wk', 'wks', 'week', 'weeks'], DAY, 7],
  [['mo', 'mos', 'month', 'months'], DAY, DAYS_PER_MONTH],
  [['rs', 'inr', 'rupee', 'rupees'], INR, 1],
  [['cfu'], '[CFU]', 1],
  [['capsule', 'capsules', 'cap', 'caps', 'tablet', 'tablets', 'tab', 'tabs', 'softgel', 'softgels', 'gummy', 'gummies', 'sachet', 'sachets', 'lozenge', 'lozenges'], '{count}', 1],
  [['serving', 'servings', 'scoop', 'scoops', 'dose', 'doses'], '{serving}', 1],
  [['product', 'products', 'pick', 'picks', 'option', 'options', 'item', 'items', 'choice', 'choices', 'result', 'results'], PRODUCTS, 1],
];

/** The lowercase words that name a unit after a number, with the unit that the card shows and the factor to it. */
export const TEXT_UNITS: ReadonlyMap<string, { unit: string; factor: number }> = new Map(
  TEXT_UNIT_WORDS.flatMap(([words, unit, factor]) => words.map((word) => [word, { unit, factor }] as const)),
);

/** The lowercase words that multiply the number before them: "2k" is 2000. */
export const MULTIPLIERS: ReadonlyMap<string, number> = new Map([
  ['k', 1e3], ['thousand', 1e3], ['lakh', 1e5], ['lakhs', 1e5], ['crore', 1e7], ['crores', 1e7], ['million', 1e6], ['billion', 1e9],
]);
