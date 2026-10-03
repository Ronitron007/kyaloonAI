import { describe, it, expect } from 'vitest';
import parity from './fixtures/realdose-parity.json';
import {
  PRICE_FIELDS,
  QUICK_SCORE_NOTE,
  applyAffiliateTags,
  asLegacyEvaluation,
  parseBuyLinks,
  scoreScale,
  shapeProductRow,
  type ShapeOptions,
} from '../../src/catalog/shaping';

type Row = Record<string, unknown>;
interface ParityCase { name: string; tool: string; products: Row[]; evaluations: Row[]; output: Record<string, unknown> }
const cases = parity.cases as unknown as ParityCase[];
const shape: ShapeOptions = { affiliateTag: parity.affiliate_tag, stripPrices: false };

describe('shaping parity with the RealDose executors', () => {
  for (const c of cases.filter((x) => x.tool === 'search_products')) {
    it(`search rows: ${c.name}`, () => {
      const products = (c.output.products ?? []) as Row[];
      expect(c.products.map((row) => shapeProductRow(row, shape))).toEqual(products);
    });
  }

  for (const c of cases.filter((x) => x.tool === 'get_product_detail' && 'product' in x.output)) {
    it(`detail row: ${c.name}`, () => {
      expect(shapeProductRow(c.products[0]!, shape)).toEqual(c.output.product);
      expect(asLegacyEvaluation(c.evaluations[0])).toEqual(c.output.evaluation);
    });
  }
});

describe('shaping rules', () => {
  it('reads the score scale from rubric_version', () => {
    expect(scoreScale('v3')).toBe(10);
    expect(scoreScale('v2')).toBe(5);
    expect(scoreScale(null)).toBe(5);
  });

  it('annotates a quick-tier row with the placeholder note and no scale', () => {
    const out = shapeProductRow({ id: 'q', final_score: null, tier: 'quick', rubric_version: 'quick-v1', buy_links: [] }, shape);
    expect(out.score).toBe(QUICK_SCORE_NOTE);
    expect(out).not.toHaveProperty('score_scale');
  });

  it('parses buy_links given as an array, a JSON string, null, or an empty string', () => {
    expect(parseBuyLinks([{ url: 'x' }])).toEqual([{ url: 'x' }]);
    expect(parseBuyLinks('[{"url":"x"}]')).toEqual([{ url: 'x' }]);
    expect(parseBuyLinks(null)).toEqual([]);
    expect(parseBuyLinks('')).toEqual([]);
  });

  it('tags amazon.in and amazon.com links only, with ? or &', () => {
    expect(applyAffiliateTags([
      { url: 'https://www.amazon.in/dp/A' },
      { url: 'https://amazon.com/dp/B?th=1' },
      { url: 'https://brand.example/x' },
      { url: null },
    ], 'tag-21')).toEqual([
      { url: 'https://www.amazon.in/dp/A?tag=tag-21' },
      { url: 'https://amazon.com/dp/B?th=1&tag=tag-21' },
      { url: 'https://brand.example/x' },
      { url: null },
    ]);
  });

  it('leaves links untouched when the tag is empty', () => {
    const links = [{ url: 'https://www.amazon.in/dp/A' }];
    expect(applyAffiliateTags(links, '')).toEqual(links);
  });

  it('keeps prices when stripPrices is off', () => {
    const out = shapeProductRow(cases[0]!.products[0]!, shape);
    expect(out.price_inr).toBe(899);
    expect((out.buy_links as Row[])[0]).toHaveProperty('price_inr', 899);
  });

  it('drops every price field, and buy_links[].price_inr, when stripPrices is on', () => {
    const detail = cases.find((c) => c.tool === 'get_product_detail')!.products[0]!;
    const out = shapeProductRow(detail, { ...shape, stripPrices: true });
    for (const field of PRICE_FIELDS) expect(out).not.toHaveProperty(field);
    for (const link of out.buy_links as Row[]) expect(link).not.toHaveProperty('price_inr');
    expect(out.final_score).toBe(8.6);
    expect(out.score_scale).toBe(10);
  });

  it('marks an evaluation as legacy and keeps a missing one null', () => {
    expect(asLegacyEvaluation({ product_id: 'p' })).toEqual({ product_id: 'p', legacy: true });
    expect(asLegacyEvaluation(undefined)).toBeNull();
  });
});
