const DIGITS = String.raw`\d+(?:,\d+)*(?:\.\d+)?|\.\d+`;
const NOT_CUT_SHORT = String.raw`(?!\d|[,.]\d)`;
// A currency word before a price, glued to the digits or not: "₹999", "Rs.999", "INR999".
const CURRENCY = String.raw`(?:₹|(?<![\p{L}\p{N}])(?:rs\.?|inr))\s?`;
// Other digits start a number only outside a word, so "B12", "CoQ10" and "Omega-3" are names. An abbreviation dot also starts one: "No.2".
const START = String.raw`(?<![\p{L}\p{N}.,])(?<!\p{L}-)|(?<=\p{L}\.)`;
const NUMBER = new RegExp(`(?:${CURRENCY}|${START})(?<number>${DIGITS})${NOT_CUT_SHORT}`, 'giu');
const INDIAN_GROUPS = /^\d{1,2}(?:,\d{2})*,\d{3}$/;
const WESTERN_GROUPS = /^\d{1,3}(?:,\d{3})+$/;
const FOREIGN_DIGIT = /(?![0-9])\p{Nd}/u;

export interface NumbersRead {
  numbers: number[];
  foreign_digits: boolean;
}

export function numbersIn(text: string): NumbersRead {
  const numbers: number[] = [];
  for (const match of text.matchAll(NUMBER)) {
    const token = match.groups?.['number'] ?? '';
    const [whole = '', fraction] = token.split('.');
    if (!whole.includes(',') || INDIAN_GROUPS.test(whole) || WESTERN_GROUPS.test(whole)) {
      numbers.push(Number(token.replaceAll(',', '')));
      continue;
    }
    const parts = whole.split(',');
    parts.forEach((part, index) => {
      numbers.push(Number(index === parts.length - 1 && fraction !== undefined ? `${part}.${fraction}` : part));
    });
  }
  return { numbers, foreign_digits: FOREIGN_DIGIT.test(text) };
}
