import { INR, TEXT_UNITS } from './units';

const DIGITS = String.raw`\d+(?:,\d+)*(?:\.\d+)?|\.\d+`;
const NOT_CUT_SHORT = String.raw`(?!\d|[,.]\d)`;
// A currency word before a price, glued to the digits or not: "₹999", "Rs.999", "INR999".
const CURRENCY = String.raw`(?<currency>₹|(?<![\p{L}\p{N}])(?:rs\.?|inr))\s?`;
// Other digits start a number only outside a word, so "B12", "CoQ10" and "Omega-3" are names. An abbreviation dot also starts one: "No.2".
const START = String.raw`(?<![\p{L}\p{N}.,])(?<!\p{L}-)|(?<=\p{L}\.)`;
const NUMBER = new RegExp(`(?:${CURRENCY}|${START})(?<number>${DIGITS})${NOT_CUT_SHORT}`, 'giu');
const INDIAN_GROUPS = /^\d{1,2}(?:,\d{2})*,\d{3}$/;
const WESTERN_GROUPS = /^\d{1,3}(?:,\d{3})+$/;
const FOREIGN_DIGIT = /(?![0-9])\p{Nd}/u;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const UNIT_WORDS = [...TEXT_UNITS.keys()].filter((word) => /\p{L}/u.test(word)).sort((a, b) => b.length - a.length).map(escapeRegExp);
const UNIT_AFTER = new RegExp(String.raw`^[\s-]?(?:%|(?:${UNIT_WORDS.join('|')})(?![\p{L}\p{N}]))`, 'iu');

/** One number as the text writes it. `unit` is the unit that a card shows, with the value in it: "3 months" is 90 in d. */
export type NumberRead = { value: number; unit: string | null; text: string };

export interface NumbersRead {
  numbers: NumberRead[];
  foreign_digits: boolean;
}

function valuesOf(token: string): { value: number; part: string }[] {
  const [whole = '', fraction] = token.split('.');
  if (!whole.includes(',') || INDIAN_GROUPS.test(whole) || WESTERN_GROUPS.test(whole)) return [{ value: Number(token.replaceAll(',', '')), part: token }];
  const parts = whole.split(',');
  return parts.map((part, index) => {
    const written = index === parts.length - 1 && fraction !== undefined ? `${part}.${fraction}` : part;
    return { value: Number(written), part: written };
  });
}

export function numbersIn(text: string): NumbersRead {
  const numbers: NumberRead[] = [];
  for (const match of text.matchAll(NUMBER)) {
    const end = match.index + match[0].length;
    const priced = match.groups?.['currency'] !== undefined;
    const after = priced ? null : UNIT_AFTER.exec(text.slice(end));
    const unit = priced ? { unit: INR, factor: 1 } : after === null ? undefined : TEXT_UNITS.get(after[0].replace(/^[\s-]/, '').toLowerCase());
    const source = text.slice(match.index, end + (after?.[0].length ?? 0));
    const values = valuesOf(match.groups?.['number'] ?? '');
    for (const { value, part } of values) {
      numbers.push({
        value: unit === undefined ? value : value * unit.factor,
        unit: unit?.unit ?? null,
        text: values.length === 1 ? source : part,
      });
    }
  }
  return { numbers, foreign_digits: FOREIGN_DIGIT.test(text) };
}
