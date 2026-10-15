import { describe, expect, it } from 'vitest';
import { numbersIn } from '../../src/answer/numbers';

const read = (text: string) => numbersIn(text).numbers.map(({ value, unit, text: written }) => [value, unit, written]);

describe('numbersIn', () => {
  it('reads Indian and Western grouping as one number', () => {
    expect(read('Under ₹2,000, from ₹1,849.')).toEqual([[2000, 'INR', '₹2,000'], [1849, 'INR', '₹1,849']]);
    expect(read('₹1,00,000 and ₹12,34,567.89 and 100,000')).toEqual([[100000, 'INR', '₹1,00,000'], [1234567.89, 'INR', '₹12,34,567.89'], [100000, null, '100,000']]);
  });

  it('reads decimals and the unit after a number, glued or spaced', () => {
    expect(read('2.5 g creatine, 24g protein, 0.5 mg, 80% protein, 2,000 IU, 50 mcg')).toEqual([
      [2.5, 'g', '2.5 g'], [24, 'g', '24g'], [0.5, 'mg', '0.5 mg'], [80, '%', '80%'], [2000, '[IU]', '2,000 IU'], [50, 'ug', '50 mcg'],
    ]);
    expect(read('₹1,849.50 per pack')).toEqual([[1849.5, 'INR', '₹1,849.50']]);
  });

  it('reads a span in days, weeks or months as days, and a word that only starts like a unit as no unit', () => {
    expect(read('a 30-day supply, 12 weeks, 3 months, 5 doses')).toEqual([[30, 'd', '30-day'], [84, 'd', '12 weeks'], [90, 'd', '3 months'], [5, null, '5']]);
  });

  it('reads a price after a currency word, glued to the digits or not, and a decimal with no leading zero', () => {
    expect(read('Rs.999, INR999, rs 1,849, INR 2,000, 999 rupees, Rs. 1,849.50 and a .5 g scoop')).toEqual([
      [999, 'INR', 'Rs.999'], [999, 'INR', 'INR999'], [1849, 'INR', 'rs 1,849'], [2000, 'INR', 'INR 2,000'], [999, 'INR', '999 rupees'],
      [1849.5, 'INR', 'Rs. 1,849.50'], [0.5, 'g', '.5 g'],
    ]);
  });

  it('reads a number after an abbreviation dot, but not a currency word inside another word', () => {
    expect(read('No.2 pick, approx.5 g, 24 hours 6 days')).toEqual([[2, null, '2'], [5, 'g', '5 g'], [24, null, '24'], [6, 'd', '6 days']]);
  });

  it('reads both ends of a range and each item of a comma list', () => {
    expect(read('3-5 g, ₹1,500–₹2,000')).toEqual([[3, null, '3'], [5, 'g', '5 g'], [1500, 'INR', '₹1,500'], [2000, 'INR', '₹2,000']]);
    expect(read('picks 1,2,3')).toEqual([[1, null, '1'], [2, null, '2'], [3, null, '3']]);
  });

  it('skips digits that follow a letter, as in a name', () => {
    expect(read('Vitamin B12, D3, CoQ10, Omega-3 and vitamin B-12')).toEqual([]);
  });

  it('reads a number before a hyphen, because "30-day" is a quantity', () => {
    expect(read('a 30-day supply of 5-HTP')).toEqual([[30, 'd', '30-day'], [5, null, '5']]);
  });

  it('reads ranks and counts as bare numbers', () => {
    expect(read('#1 pick, the 2nd one, top 3')).toEqual([[1, null, '1'], [2, null, '2'], [3, null, '3']]);
  });

  it('reads a sentence period as the end of a number, and a dotted version as no number', () => {
    expect(read('Costs ₹2,000. Next')).toEqual([[2000, 'INR', '₹2,000']]);
    expect(read('release 12.5.3')).toEqual([]);
  });

  it('flags digits outside 0 to 9', () => {
    expect(numbersIn('₹२,००० only')).toEqual({ numbers: [], foreign_digits: true });
  });
});
