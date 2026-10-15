import { z } from 'zod/v4';
import { toPaise as roundToPaise } from '../agent-contracts';

export const Paise = z.number().int().min(0).brand<'Paise'>();
export type Paise = z.infer<typeof Paise>;

export function toPaise(rupees: number): Paise | null {
  const parsed = Paise.safeParse(roundToPaise(rupees));
  return parsed.success ? parsed.data : null;
}

export function rupeesOf(paise: Paise): number {
  return paise / 100;
}

const WHOLE = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const WITH_PAISE = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatRupees(paise: Paise): string {
  return `₹${(paise % 100 === 0 ? WHOLE : WITH_PAISE).format(rupeesOf(paise))}`;
}
