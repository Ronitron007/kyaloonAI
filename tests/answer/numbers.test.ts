import { describe, expect, it } from 'vitest';
import { numbersIn } from '../../src/answer/numbers';

const read = (text: string) =>
  numbersIn(text).numbers.map((number) => [number.value, number.kind === 'unit' ? number.unit : number.kind === 'unknown_unit' ? `unknown:${number.word}` : null, number.text]);

describe('numbersIn', () => {
  it('reads Indian and Western grouping as one number', () => {
    expect(read('Under ₹2,000, from ₹1,849.')).toEqual([[2000, 'INR', '₹2,000'], [1849, 'INR', '₹1,849']]);
    expect(read('₹1,00,000 and ₹12,34,567.89 and 100,000')).toEqual([[100000, 'INR', '₹1,00,000'], [1234567.89, 'INR', '₹12,34,567.89'], [100000, null, '100,000']]);
  });

  it('reads decimals and the unit after a number, glued or spaced', () => {
    expect(read('2.5 g creatine, 24g protein, 0.5 mg, 80% protein, 2,000 IU, 50 mcg, 1 L')).toEqual([
      [2.5, 'g', '2.5 g'], [24, 'g', '24g'], [0.5, 'mg', '0.5 mg'], [80, '%', '80%'], [2000, '[IU]', '2,000 IU'], [50, 'ug', '50 mcg'], [1, 'L', '1 L'],
    ]);
    expect(read('₹1,849.50 per pack')).toEqual([[1849.5, 'INR', '₹1,849.50']]);
  });

  it('reads a span in days, weeks or months as days', () => {
    expect(read('a 30-day supply, 12 weeks, 3 months')).toEqual([[30, 'd', '30-day'], [84, 'd', '12 weeks'], [90, 'd', '3 months']]);
  });

  it('reads a pack count, a serving count, a CFU amount and a count of products in their own units', () => {
    expect(read('60 capsules, 30 servings, 2 scoops, 5 billion CFU, the top 5 picks')).toEqual([
      [60, '{count}', '60 capsules'], [30, '{serving}', '30 servings'], [2, '{serving}', '2 scoops'], [5000000000, '[CFU]', '5 billion CFU'], [5, 'products', '5 picks'],
    ]);
  });

  it('reads a word after a number that names no known unit as an unknown unit', () => {
    expect(read('1 lb, 2 oz, 5 gr, 5gr, 24 hours, 2x')).toEqual([
      [1, 'unknown:lb', '1 lb'], [2, 'unknown:oz', '2 oz'], [5, 'unknown:gr', '5 gr'], [5, 'unknown:gr', '5gr'], [24, 'unknown:hours', '24 hours'], [2, 'unknown:x', '2x'],
    ]);
  });

  it('reads a word that does not name what the number measures as no unit', () => {
    expect(read('4 more are over budget, 1 is held, 3 of them, the 2nd one')).toEqual([[4, null, '4'], [1, null, '1'], [3, null, '3'], [2, null, '2']]);
  });

  it('looks one or two words past a word that names no unit, for a unit or a time word', () => {
    expect(read('It has 4 more grams, take 3 a day, 2 per day, 1 each morning, 4 more days, 6 more of the g')).toEqual([
      [4, 'g', '4 more grams'], [3, 'unknown:a day', '3 a day'], [2, 'unknown:per day', '2 per day'], [1, 'unknown:each morning', '1 each morning'],
      [4, 'd', '4 more days'], [6, null, '6'],
    ]);
  });

  it('reads k, lakh, million and billion as multipliers', () => {
    expect(read('under 2k, ₹1.5 lakh, 2 million, 3K is the cap')).toEqual([[2000, null, '2k'], [150000, 'INR', '₹1.5 lakh'], [2000000, null, '2 million'], [3000, null, '3K']]);
  });

  it('reads any run of spaces as one space', () => {
    expect(read('5  g, Rs   999')).toEqual([[5, 'g', '5 g'], [999, 'INR', 'Rs 999']]);
  });

  it('reads both ends of a range in the unit that one end names', () => {
    expect(read('5-24 g, 5 – 24 mg, 3-5k, ₹1,500-2,000, 2-4 weeks, 5-10 lb')).toEqual([
      [5, 'g', '5-24 g'], [24, 'g', '5-24 g'], [5, 'mg', '5 – 24 mg'], [24, 'mg', '5 – 24 mg'], [3000, null, '3-5k'], [5000, null, '3-5k'],
      [1500, 'INR', '₹1,500-2,000'], [2000, 'INR', '₹1,500-2,000'], [14, 'd', '2-4 weeks'], [28, 'd', '2-4 weeks'], [5, 'unknown:lb', '5-10 lb'], [10, 'unknown:lb', '5-10 lb'],
    ]);
  });

  it('reads a range joined by "to" or "between … and" in the unit that one end names, both ways', () => {
    expect(read('5 to 24 g, between 5 and 24 mg, ₹1,500 to 2,000, between ₹1,500 and 2,000')).toEqual([
      [5, 'g', '5 to 24 g'], [24, 'g', '5 to 24 g'], [5, 'mg', '5 and 24 mg'], [24, 'mg', '5 and 24 mg'],
      [1500, 'INR', '₹1,500 to 2,000'], [2000, 'INR', '₹1,500 to 2,000'], [1500, 'INR', '₹1,500 and 2,000'], [2000, 'INR', '₹1,500 and 2,000'],
    ]);
  });

  it('reads "and" without "between" as a range only when the second number names the unit', () => {
    expect(read('5 and 24 g, ₹2,000 and 1 is held')).toEqual([[5, 'g', '5 and 24 g'], [24, 'g', '5 and 24 g'], [2000, 'INR', '₹2,000'], [1, null, '1']]);
  });

  it('reads a price after a currency word, glued to the digits or not, and a decimal with no leading zero', () => {
    expect(read('Rs.999, INR999, rs 1,849, INR 2,000, 999 rupees, Rs. 1,849.50 and a .5 g scoop')).toEqual([
      [999, 'INR', 'Rs.999'], [999, 'INR', 'INR999'], [1849, 'INR', 'rs 1,849'], [2000, 'INR', 'INR 2,000'], [999, 'INR', '999 rupees'],
      [1849.5, 'INR', 'Rs. 1,849.50'], [0.5, 'g', '.5 g'],
    ]);
  });

  it('reads a number after an abbreviation dot, but not a currency word inside another word', () => {
    expect(read('No.2 pick, approx.5 g, 6 days of use')).toEqual([[2, 'products', '2 pick'], [5, 'g', '5 g'], [6, 'd', '6 days']]);
  });

  it('reads each item of a comma list', () => {
    expect(read('picks 1,2,3')).toEqual([[1, null, '1'], [2, null, '2'], [3, null, '3']]);
  });

  it('skips digits that follow a letter, as in a name', () => {
    expect(read('Vitamin B12, D3, CoQ10, Omega-3 and vitamin B-12')).toEqual([]);
  });

  it('reads the word after a hyphen as the unit, so "30-day" is 30 d and "5-HTP" is an unknown unit', () => {
    expect(read('a 30-day supply of 5-HTP')).toEqual([[30, 'd', '30-day'], [5, 'unknown:HTP', '5-HTP']]);
  });

  it('reads a sentence period as the end of a number, and a dotted version as no number', () => {
    expect(read('Costs ₹2,000. Next')).toEqual([[2000, 'INR', '₹2,000']]);
    expect(read('release 12.5.3')).toEqual([]);
  });

  it('flags digits outside 0 to 9', () => {
    expect(numbersIn('₹२,००० only')).toEqual({ numbers: [], foreign_digits: true });
  });
});
