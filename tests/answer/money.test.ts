import { describe, expect, it } from 'vitest';
import { Paise, formatRupees, rupeesOf, toPaise } from '../../src/answer/money';

describe('money', () => {
  it('turns rupees as written into integer paise', () => {
    expect(toPaise(1849.5)).toBe(184950);
    expect(toPaise(19.99)).toBe(1999);
    expect(toPaise(2000)).toBe(200000);
  });

  it('gives the same paise as the node-06 toPaise, so a price compares the same in both modules', () => {
    expect([toPaise(1.005), toPaise(4.015), toPaise(10.075), toPaise(2548.55), toPaise(0.29)]).toEqual([100, 401, 1007, 254855, 29]);
  });

  it('refuses a negative or non-finite rupee amount', () => {
    expect(toPaise(-1)).toBeNull();
    expect(toPaise(Number.NaN)).toBeNull();
    expect(toPaise(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('refuses paise that are not a whole, non-negative number', () => {
    expect(Paise.safeParse(184950).success).toBe(true);
    expect(Paise.safeParse(1849.5).success).toBe(false);
    expect(Paise.safeParse(-100).success).toBe(false);
  });

  it('gives the display amount in rupees', () => {
    expect(rupeesOf(Paise.parse(184950))).toBe(1849.5);
    expect(rupeesOf(Paise.parse(200000))).toBe(2000);
  });

  it('formats rupees with Indian grouping, and paise only when there are some', () => {
    expect(formatRupees(Paise.parse(200000))).toBe('₹2,000');
    expect(formatRupees(Paise.parse(184950))).toBe('₹1,849.50');
    expect(formatRupees(Paise.parse(10000000))).toBe('₹1,00,000');
    expect(formatRupees(Paise.parse(123456789))).toBe('₹12,34,567.89');
    expect(formatRupees(Paise.parse(1))).toBe('₹0.01');
  });
});
