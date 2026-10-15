const NOT_AFTER_A_LETTER = String.raw`(?<![\p{L}\p{N}.,])(?<!\p{L}-)`;
const GROUPED_DIGITS = String.raw`\d+(?:,\d+)*(?:\.\d+)?`;
const NOT_CUT_SHORT = String.raw`(?!\d|[,.]\d)`;
const NUMBER = new RegExp(`${NOT_AFTER_A_LETTER}${GROUPED_DIGITS}${NOT_CUT_SHORT}`, 'gu');
const INDIAN_GROUPS = /^\d{1,2}(?:,\d{2})*,\d{3}$/;
const WESTERN_GROUPS = /^\d{1,3}(?:,\d{3})+$/;
const FOREIGN_DIGIT = /(?![0-9])\p{Nd}/u;

export interface NumbersRead {
  numbers: number[];
  foreign_digits: boolean;
}

export function numbersIn(text: string): NumbersRead {
  const numbers: number[] = [];
  for (const [token] of text.matchAll(NUMBER)) {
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
