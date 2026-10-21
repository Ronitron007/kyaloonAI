// The price and the pack of a card (`mvp.price`). One current_prices row gives the price, its
// status and its age: retailer amazon_in, is_primary (decisions.tsv, 2026-10-17). The pack binds
// only when the product has exactly one amazon_in listing, and that listing names a pack of the
// same product (rules.pack_binding of #46).

import { toPaise } from '../answer/money';
import { PackId } from '../answer/schema';
import type { Price } from '../answer/stored';

export const RETAILER = 'amazon_in';
export const PRICE_OK_HOURS = 12;
const HOUR_MS = 3_600_000;

/** The current_prices row as the find statement reads it. */
export type PriceRow = { price_inr: number | null; status: string; is_stale: boolean; observed_at: string };

/**
 * The price of a card at `now` (ms). A price is ok while its status is ok, the sweep has not marked
 * it stale and it is less than 12 hours old. A price observed after `now` has no age that code can
 * trust, so it is not ok (#58 review, price.future_observation_ok). A delisted or unresolved row
 * keeps its status and its last price. Any other row is stale. With no row, or a row with no price,
 * the card has no price.
 */
export function priceOf(row: PriceRow | null, now: number): Price | null {
  if (row === null || row.price_inr === null) return null;
  const paise = toPaise(row.price_inr);
  if (paise === null) return null;
  const observed = Date.parse(row.observed_at);
  const ageMs = Number.isNaN(observed) ? null : now - observed;
  const fresh = ageMs !== null && ageMs >= 0 && ageMs < PRICE_OK_HOURS * HOUR_MS;
  const status = row.status === 'ok' && !row.is_stale && fresh ? 'ok'
    : row.status === 'delisted' || row.status === 'unresolved' ? row.status
      : 'stale';
  // A database clock ahead of the Worker clock gives a small negative age.
  return { paise, status, age_h: ageMs === null ? null : Math.round(Math.max(0, ageMs) / (HOUR_MS / 10)) / 10 };
}

/** A pack of a product, as the find statement reads it. */
export type PackRow = { id: string; product_id: string; quantity: number; unit: string };

/** The pack of the card: the one amazon_in listing names a pack of the same product. The size is the quantity and the unit, such as "1 kg". */
export function packOf(productId: string, listings: readonly (string | null)[], packs: readonly PackRow[]): { id: PackId; size: string } | null {
  if (listings.length !== 1) return null;
  const [packId] = listings;
  const pack = packs.find((row) => row.id === packId && row.product_id === productId);
  const id = PackId.safeParse(pack?.id);
  if (pack === undefined || !id.success || !(pack.quantity > 0) || pack.unit.trim() === '') return null;
  return { id: id.data, size: `${pack.quantity} ${pack.unit}` };
}
