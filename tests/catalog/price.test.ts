import { describe, expect, it } from 'vitest';
import { packOf, priceOf, PRICE_OK_HOURS, type PackRow, type PriceRow } from '../../src/catalog/price';

const NOW = Date.parse('2026-10-21T02:00:00Z');
const row = (partial: Partial<PriceRow> = {}): PriceRow => ({ price_inr: 1299, status: 'ok', is_stale: false, observed_at: '2026-10-20T20:00:00+00:00', ...partial });

describe('priceOf (mvp.price)', () => {
  it('is ok while the status is ok, the sweep has not marked it stale and it is less than 12 hours old', () => {
    expect(PRICE_OK_HOURS).toBe(12);
    expect(priceOf(row(), NOW)).toEqual({ paise: 129900, status: 'ok', age_h: 6 });
    expect(priceOf(row({ observed_at: '2026-10-20T14:00:01+00:00' }), NOW)).toEqual({ paise: 129900, status: 'ok', age_h: 12 });
  });

  it('is stale at 12 hours and more, and when the sweep marked the row stale', () => {
    expect(priceOf(row({ observed_at: '2026-10-20T14:00:00+00:00' }), NOW)).toEqual({ paise: 129900, status: 'stale', age_h: 12 });
    expect(priceOf(row({ observed_at: '2026-10-09T14:00:00+00:00' }), NOW)).toEqual({ paise: 129900, status: 'stale', age_h: 276 });
    expect(priceOf(row({ is_stale: true }), NOW)).toEqual({ paise: 129900, status: 'stale', age_h: 6 });
  });

  it('keeps the status delisted or unresolved with the last price, and makes any other status stale', () => {
    expect(priceOf(row({ status: 'delisted' }), NOW)).toEqual({ paise: 129900, status: 'delisted', age_h: 6 });
    expect(priceOf(row({ status: 'unresolved', is_stale: true }), NOW)).toEqual({ paise: 129900, status: 'unresolved', age_h: 6 });
    expect(priceOf(row({ status: 'blocked' }), NOW)).toEqual({ paise: 129900, status: 'stale', age_h: 6 });
  });

  it('gives no price with no row, or with a row that holds no price', () => {
    expect(priceOf(null, NOW)).toBe(null);
    expect(priceOf(row({ price_inr: null }), NOW)).toBe(null);
  });

  it('makes a price observed after now stale, with the age 0, also 1 second after now', () => {
    expect(priceOf(row({ observed_at: '2027-01-01T00:00:00+00:00' }), NOW)).toEqual({ paise: 129900, status: 'stale', age_h: 0 });
    expect(priceOf(row({ observed_at: '2026-10-21T02:00:01+00:00' }), NOW)).toEqual({ paise: 129900, status: 'stale', age_h: 0 });
    expect(priceOf(row({ observed_at: '2026-10-21T02:00:00+00:00' }), NOW)).toEqual({ paise: 129900, status: 'ok', age_h: 0 });
  });

  it('makes a price stale, with no age, when its time does not read', () => {
    expect(priceOf(row({ observed_at: 'yesterday' }), NOW)).toEqual({ paise: 129900, status: 'stale', age_h: null });
  });
});

describe('packOf (rules.pack_binding)', () => {
  const PRODUCT = '1a000000-0000-4000-8000-000000000001';
  const OTHER = '1a000000-0000-4000-8000-000000000002';
  const PACK = '2b000000-0000-4000-8000-000000000001';
  const pack = (partial: Partial<PackRow> = {}): PackRow => ({ id: PACK, product_id: PRODUCT, quantity: 1, unit: 'kg', ...partial });

  it('binds the pack of the one amazon_in listing, with the quantity and the unit as the size', () => {
    expect(packOf(PRODUCT, [PACK], [pack()])).toEqual({ id: PACK, size: '1 kg' });
    expect(packOf(PRODUCT, [PACK], [pack({ quantity: 2.5, unit: 'kg' })])).toEqual({ id: PACK, size: '2.5 kg' });
  });

  it('binds no pack with two listings or none', () => {
    expect(packOf(PRODUCT, [PACK, PACK], [pack()])).toBe(null);
    expect(packOf(PRODUCT, [], [pack()])).toBe(null);
  });

  it('binds no pack when the listing names no pack, or a pack of another product', () => {
    expect(packOf(PRODUCT, [null], [pack()])).toBe(null);
    expect(packOf(PRODUCT, [PACK], [pack({ product_id: OTHER })])).toBe(null);
    expect(packOf(PRODUCT, [PACK], [])).toBe(null);
  });
});
