import { describe, it, expect } from 'vitest';
import { CatalogQueryError, catalogGetTypeParser, toCatalogQueryError } from '../../src/catalog/db';

describe('catalog db client', () => {
  it('uses the catalog parsers for numeric and date', () => {
    expect(catalogGetTypeParser(1700, 'text')('8.60')).toBe(8.6);
    expect(catalogGetTypeParser(1082, 'text')('2026-09-01')).toBe('2026-09-01');
  });

  it('keeps the pg defaults for every other type', () => {
    expect(catalogGetTypeParser(23, 'text')('42')).toBe(42); // int4
    expect(catalogGetTypeParser(16, 'text')('t')).toBe(true); // bool
    expect(catalogGetTypeParser(3802, 'text')('{"a":1}')).toEqual({ a: 1 }); // jsonb
    expect(catalogGetTypeParser(1009, 'text')('{a,b}')).toEqual(['a', 'b']); // text[]
  });

  it('classifies a client or statement timeout as timeout', () => {
    expect(toCatalogQueryError(new Error('Query read timeout')).kind).toBe('timeout');
    expect(toCatalogQueryError(new Error('Connection terminated due to connection timeout')).kind).toBe('timeout');
    expect(toCatalogQueryError(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })).kind)
      .toBe('timeout');
  });

  it('classifies every other failure as db_error', () => {
    const err = toCatalogQueryError(new Error('permission denied for materialized view llm_products'));
    expect(err).toBeInstanceOf(CatalogQueryError);
    expect(err.kind).toBe('db_error');
    expect(err.message).toContain('permission denied');
    expect(toCatalogQueryError('boom').kind).toBe('db_error');
  });

  it('passes an existing CatalogQueryError through', () => {
    const original = new CatalogQueryError('timeout', 'slow');
    expect(toCatalogQueryError(original)).toBe(original);
  });
});
