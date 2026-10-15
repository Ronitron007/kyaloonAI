import { describe, expect, it } from 'vitest';
import { numbersIn } from '../../src/answer/numbers';

describe('numbersIn', () => {
  it('reads Indian and Western grouping as one number', () => {
    expect(numbersIn('Under ₹2,000, from ₹1,849.')).toEqual({ numbers: [2000, 1849], foreign_digits: false });
    expect(numbersIn('₹1,00,000 and ₹12,34,567.89 and 100,000')).toEqual({ numbers: [100000, 1234567.89, 100000], foreign_digits: false });
  });

  it('reads decimals and numbers glued to a unit', () => {
    expect(numbersIn('2.5 g creatine, 24g protein, 0.5 mg')).toEqual({ numbers: [2.5, 24, 0.5], foreign_digits: false });
    expect(numbersIn('₹1,849.50 per pack')).toEqual({ numbers: [1849.5], foreign_digits: false });
  });

  it('reads both ends of a range and each item of a comma list', () => {
    expect(numbersIn('3-5 g, ₹1,500–₹2,000')).toEqual({ numbers: [3, 5, 1500, 2000], foreign_digits: false });
    expect(numbersIn('picks 1,2,3')).toEqual({ numbers: [1, 2, 3], foreign_digits: false });
  });

  it('skips digits that follow a letter, as in a name', () => {
    expect(numbersIn('Vitamin B12, D3, CoQ10, Omega-3 and vitamin B-12')).toEqual({ numbers: [], foreign_digits: false });
  });

  it('reads a price after a currency word, glued to the digits or not, and a decimal with no leading zero', () => {
    expect(numbersIn('Rs.999, INR999, rs 1,849, INR 2,000, ₹56.03, Rs. 1,849.50 and a .5 g scoop')).toEqual({
      numbers: [999, 999, 1849, 2000, 56.03, 1849.5, 0.5],
      foreign_digits: false,
    });
  });

  it('reads a number after an abbreviation dot, but not a currency word inside another word', () => {
    expect(numbersIn('No.2 pick, approx.5 g, 24 hours 6 days')).toEqual({ numbers: [2, 5, 24, 6], foreign_digits: false });
  });

  it('reads a number before a hyphen, because "30-day" is a quantity', () => {
    expect(numbersIn('a 30-day supply of 5-HTP')).toEqual({ numbers: [30, 5], foreign_digits: false });
  });

  it('reads ranks and counts', () => {
    expect(numbersIn('#1 pick, the 2nd one, top 3')).toEqual({ numbers: [1, 2, 3], foreign_digits: false });
  });

  it('reads a sentence period as the end of a number, and a dotted version as no number', () => {
    expect(numbersIn('Costs ₹2,000. Next')).toEqual({ numbers: [2000], foreign_digits: false });
    expect(numbersIn('release 12.5.3')).toEqual({ numbers: [], foreign_digits: false });
  });

  it('flags digits outside 0 to 9', () => {
    expect(numbersIn('₹२,००० only')).toEqual({ numbers: [], foreign_digits: true });
  });
});
