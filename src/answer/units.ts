import { toPaise } from './money';
import { UnitCode } from './schema';

export const DAY = UnitCode.parse('d');

// Supplement labels count a month as 30 days ("a 30-day supply"). UCUM's mean month, 30.4375 d,
// would fail a 90-day pack on "at least 3 months".
const DAYS_PER_MONTH = 30;

type Convert = (num: number) => number | null;

/** For a field's canonical unit, the units that the model may write, and how code converts each one. */
const WRITTEN: Readonly<Record<string, Readonly<Record<string, Convert>>>> = {
  paise: { INR: (rupees) => toPaise(rupees) },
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
