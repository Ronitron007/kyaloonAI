import { INR, MULTIPLIERS, TEXT_UNITS } from './units';

const DIGITS = String.raw`\d+(?:,\d+)*(?:\.\d+)?|\.\d+`;
const NOT_CUT_SHORT = String.raw`(?!\d|[,.]\d)`;
// A currency word before a price, glued to the digits or not: "₹999", "Rs.999", "INR999".
const CURRENCY = String.raw`(?<currency>₹|(?<![\p{L}\p{N}])(?:rs\.?|inr)) ?`;
// Other digits start a number only outside a word, so "B12", "CoQ10" and "Omega-3" are names. An abbreviation dot also starts one: "No.2".
const START = String.raw`(?<![\p{L}\p{N}.,])(?<!\p{L}-)|(?<=\p{L}\.)`;
const NUMBER = new RegExp(`(?:${CURRENCY}|${START})(?<number>${DIGITS})${NOT_CUT_SHORT}`, 'giu');
const MULTIPLIER = new RegExp(String.raw`^ ?(${[...MULTIPLIERS.keys()].join('|')})(?![\p{L}\p{N}])`, 'iu');
const WORD_AFTER = /^ ?(?:- ?)?(%|\p{L}+)/u;
const RANGE_DASH_OR_TO = /^(?: ?[-–] ?| to )$/iu;
const RANGE_AND = /^ and $/iu;
const BETWEEN_BEFORE = /(?:^|[^\p{L}])between $/iu;
const INDIAN_GROUPS = /^\d{1,2}(?:,\d{2})*,\d{3}$/;
const WESTERN_GROUPS = /^\d{1,3}(?:,\d{3})+$/;
const FOREIGN_DIGIT = /(?![0-9])\p{Nd}/u;

// Words that can follow a number without naming what it measures: "4 more", "1 is held", "3 of them", "the 2nd".
// Every other word after a number names its unit, so a word that is no known unit refuses the number.
const NOT_A_UNIT = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'has', 'have', 'had', 'do', 'does', 'did',
  'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must', 'of', 'to', 'in', 'on', 'at', 'by', 'for',
  'from', 'with', 'without', 'within', 'into', 'onto', 'out', 'over', 'under', 'above', 'below', 'per', 'than', 'as',
  'after', 'before', 'between', 'among', 'across', 'through', 'about', 'around', 'near', 'off', 'up', 'down', 'via', 'vs',
  'versus', 'like', 'plus', 'minus', 'and', 'or', 'but', 'nor', 'so', 'yet', 'if', 'then', 'because', 'while', 'when',
  'where', 'more', 'less', 'fewer', 'most', 'least', 'other', 'others', 'another', 'extra', 'each', 'every', 'all', 'both',
  'either', 'neither', 'some', 'any', 'no', 'not', 'only', 'just', 'same', 'such', 'this', 'that', 'these', 'those',
  'which', 'what', 'who', 'whose', 'it', 'its', 'they', 'them', 'their', 'we', 'us', 'our', 'you', 'your', 'he', 'she',
  'his', 'her', 'i', 'me', 'my', 'also', 'still', 'too', 'very', 'now', 'here', 'there', 'again', 'already', 'even',
  'st', 'nd', 'rd', 'th',
]);

// A word that names no unit can still come before one: "4 more grams" is 4 g. After a rate word, a unit or a time
// word makes a rate that no card value has: "3 a day", "2 per serving".
const NEXT_WORD = /^ (\p{L}+)/u;
const RATE_WORDS = new Set(['a', 'an', 'per', 'each', 'every']);
const TIME_WORDS = new Set([
  'daily', 'weekly', 'monthly', 'yearly', 'nightly', 'hourly', 'hour', 'hours', 'night', 'nights', 'morning', 'mornings', 'evening', 'evenings',
  'year', 'years',
]);
const LOOK_AHEAD_WORDS = 2;

type Reading = { kind: 'bare' } | { kind: 'unit'; unit: string; factor: number } | { kind: 'unknown_unit'; word: string };

/** One number as the text writes it. A unit holds the value in the unit that a card shows: "3 months" is 90 in d. */
export type NumberRead = { value: number; text: string } & (
  | { kind: 'bare' }
  | { kind: 'unit'; unit: string }
  | { kind: 'unknown_unit'; word: string }
);

export interface NumbersRead {
  numbers: NumberRead[];
  foreign_digits: boolean;
}

type Found = { start: number; numberEnd: number; end: number; digits: string; multiplier: number; reading: Reading };

function valuesOf(digits: string): { value: number; part: string }[] {
  const [whole = '', fraction] = digits.split('.');
  if (!whole.includes(',') || INDIAN_GROUPS.test(whole) || WESTERN_GROUPS.test(whole)) return [{ value: Number(digits.replaceAll(',', '')), part: digits }];
  const parts = whole.split(',');
  return parts.map((part, index) => {
    const written = index === parts.length - 1 && fraction !== undefined ? `${part}.${fraction}` : part;
    return { value: Number(written), part: written };
  });
}

function find(text: string, match: RegExpExecArray): Found {
  const numberEnd = match.index + match[0].length;
  const multiplied = MULTIPLIER.exec(text.slice(numberEnd));
  const multiplier = multiplied?.[1] === undefined ? 1 : (MULTIPLIERS.get(multiplied[1].toLowerCase()) ?? 1);
  const afterMultiplier = numberEnd + (multiplied?.[0].length ?? 0);
  const base = { start: match.index, numberEnd, digits: match.groups?.['number'] ?? '', multiplier };
  if (match.groups?.['currency'] !== undefined) return { ...base, end: afterMultiplier, reading: { kind: 'unit', unit: INR, factor: 1 } };
  const word = WORD_AFTER.exec(text.slice(afterMultiplier));
  const written = word?.[1];
  if (word === null || written === undefined) return { ...base, end: afterMultiplier, reading: { kind: 'bare' } };
  const end = afterMultiplier + word[0].length;
  if (NOT_A_UNIT.has(written.toLowerCase())) {
    const later = unitLater(text, end, written);
    return later === null ? { ...base, end: afterMultiplier, reading: { kind: 'bare' } } : { ...base, ...later };
  }
  const unit = TEXT_UNITS.get(written.toLowerCase());
  return { ...base, end, reading: unit === undefined ? { kind: 'unknown_unit', word: written } : { kind: 'unit', ...unit } };
}

/** The unit or rate that one or two words after `first`, a word that names no unit, give to the number. */
function unitLater(text: string, from: number, first: string): { end: number; reading: Reading } | null {
  const words = [first];
  let end = from;
  for (let step = 0; step < LOOK_AHEAD_WORDS; step += 1) {
    const next = NEXT_WORD.exec(text.slice(end));
    const written = next?.[1];
    if (next === null || written === undefined) return null;
    end += next[0].length;
    words.push(written);
    const lower = written.toLowerCase();
    const unit = TEXT_UNITS.get(lower);
    if ((unit !== undefined && RATE_WORDS.has(first.toLowerCase())) || TIME_WORDS.has(lower)) return { end, reading: { kind: 'unknown_unit', word: words.join(' ') } };
    if (unit !== undefined) return { end, reading: { kind: 'unit', ...unit } };
    if (!NOT_A_UNIT.has(lower)) return null;
  }
  return null;
}

/**
 * A range such as "5-24 g", "5 to 24 g", "between 5 and 24 g" or "₹1,500-2,000" reads both ends in the unit and
 * multiplier that one end names. A plain "and" also joins clauses ("₹2,000 and 1 is held"), so it makes a range
 * only when the first number is bare and the second names the unit.
 */
function joinRanges(text: string, found: Found[]): Map<Found, string> {
  const rangeText = new Map<Found, string>();
  found.forEach((low, i) => {
    const high = found[i + 1];
    if (high === undefined) return;
    const joiner = text.slice(low.end, high.start);
    const and = RANGE_AND.test(joiner);
    const bothWays = RANGE_DASH_OR_TO.test(joiner) || (and && BETWEEN_BEFORE.test(text.slice(0, low.start)));
    if (!bothWays && !(and && low.reading.kind === 'bare' && high.reading.kind !== 'bare')) return;
    if (low.reading.kind === 'bare') low.reading = high.reading;
    else if (high.reading.kind === 'bare') high.reading = low.reading;
    if (low.multiplier === 1) low.multiplier = high.multiplier;
    const both = text.slice(low.start, high.end);
    rangeText.set(low, both);
    rangeText.set(high, both);
  });
  return rangeText;
}

export function numbersIn(raw: string): NumbersRead {
  const text = raw.replace(/\s+/gu, ' ');
  const found = [...text.matchAll(NUMBER)].map((match) => find(text, match));
  const rangeText = joinRanges(text, found);
  const numbers = found.flatMap((each): NumberRead[] => {
    const values = valuesOf(each.digits);
    return values.map(({ value, part }) => {
      const scaled = value * each.multiplier;
      const written = rangeText.get(each) ?? (values.length === 1 ? text.slice(each.start, each.end) : part);
      switch (each.reading.kind) {
        case 'bare':
          return { kind: 'bare', value: scaled, text: written };
        case 'unit':
          return { kind: 'unit', value: scaled * each.reading.factor, unit: each.reading.unit, text: written };
        case 'unknown_unit':
          return { kind: 'unknown_unit', value: scaled, word: each.reading.word, text: written };
      }
    });
  });
  return { numbers, foreign_digits: FOREIGN_DIGIT.test(raw) };
}
