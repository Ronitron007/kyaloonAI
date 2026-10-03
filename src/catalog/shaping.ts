// Row shaping for the catalog tools, ported from RealDose
// api/src/tools/executors.ts:139-170 (89e2ad46). Two rules exist in both repos
// on purpose (spec 2026-10-03 §6.2): the score scale and the Amazon tag.
// tests/catalog/fixtures/realdose-parity.json pins the output to RealDose's.

type Row = Record<string, unknown>;

export interface ShapeOptions {
  affiliateTag: string;
  // On when get_prices is in the tool list (release D). The tools still
  // filter and sort on price. Only the payload loses the numbers.
  stripPrices: boolean;
}

// Quick-tier products have final_score = null (screen only, no rubric score
// yet). `score` carries a readable placeholder so the model never reads the
// null as "no score".
export const QUICK_SCORE_NOTE = 'null (Initial verdict — quick screen, full evaluation pending)';

// R35: with get_prices on, product rows in chat carry no price.
export const PRICE_FIELDS = [
  'price_inr',
  'normalized_unit_price',
  'price_unit',
  'median_unit_price',
  'p25_unit_price',
  'p75_unit_price',
] as const;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function scoreScale(version: unknown): 5 | 10 {
  return version === 'v3' ? 10 : 5;
}

function withScoreAnnotation(row: Row): Row {
  if (row.tier === 'quick') return { ...row, score: QUICK_SCORE_NOTE };
  if (row.final_score === null || row.final_score === undefined) return { ...row, score: row.final_score };
  return { ...row, score: row.final_score, score_scale: scoreScale(row.rubric_version) };
}

export function parseBuyLinks(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function applyAffiliateTags(links: unknown[], tag: string): unknown[] {
  if (tag === '') return links;
  return links.map((link) => {
    if (!isRow(link) || typeof link.url !== 'string' || link.url === '') return link;
    const url = link.url;
    if (!url.includes('amazon.in') && !url.includes('amazon.com')) return link;
    const sep = url.includes('?') ? '&' : '?';
    return { ...link, url: `${url}${sep}tag=${tag}` };
  });
}

function withoutPrices(row: Row): Row {
  const out: Row = { ...row };
  for (const field of PRICE_FIELDS) delete out[field];
  if (Array.isArray(out.buy_links)) {
    out.buy_links = out.buy_links.map((link: unknown) => {
      if (!isRow(link)) return link;
      const { price_inr: _price, ...rest } = link;
      return rest;
    });
  }
  return out;
}

export function shapeProductRow(row: Row, opts: ShapeOptions): Row {
  const links = applyAffiliateTags(parseBuyLinks(row.buy_links), opts.affiliateTag);
  const shaped = withScoreAnnotation({ ...row, buy_links: links });
  return opts.stripPrices ? withoutPrices(shaped) : shaped;
}

export function asLegacyEvaluation(row: Row | undefined): Row | null {
  if (row === undefined) return null;
  return { ...row, legacy: true };
}
