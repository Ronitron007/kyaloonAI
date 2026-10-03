import { describe, it, expect } from 'vitest';
import {
  CATALOG_TEXT_PARSERS,
  parsePgDate,
  parsePgInt8,
  parsePgNumeric,
  parsePgTimestamp,
  parsePgTimestamptz,
} from '../../src/catalog/pg_types';

// PostgREST serializes rows with to_json. These parsers make pg text output
// match that JSON, so the catalog tools hand the model the same values.
describe('catalog pg type parsers', () => {
  it('parses numeric as a JSON number', () => {
    expect(parsePgNumeric('8.60')).toBe(8.6);
    expect(parsePgNumeric('0.6000')).toBe(0.6);
    expect(parsePgNumeric('12')).toBe(12);
  });

  it('parses int8 as a JSON number', () => {
    expect(parsePgInt8('42')).toBe(42);
  });

  it('keeps a date as its ISO text', () => {
    expect(parsePgDate('2026-09-01')).toBe('2026-09-01');
  });

  it('formats timestamptz like to_json', () => {
    expect(parsePgTimestamptz('2026-09-01 12:34:56.789+00')).toBe('2026-09-01T12:34:56.789+00:00');
    expect(parsePgTimestamptz('2026-09-01 12:34:56+05:30')).toBe('2026-09-01T12:34:56+05:30');
    expect(parsePgTimestamptz('2026-09-01 12:34:56.123456-07')).toBe('2026-09-01T12:34:56.123456-07:00');
    expect(parsePgTimestamptz('infinity')).toBe('infinity');
  });

  it('formats timestamp without zone like to_json', () => {
    expect(parsePgTimestamp('2026-09-01 12:34:56')).toBe('2026-09-01T12:34:56');
    expect(parsePgTimestamp('2026-09-01 12:34:56.5')).toBe('2026-09-01T12:34:56.5');
  });

  it('registers parsers for numeric, int8, date and both timestamps', () => {
    expect(Object.keys(CATALOG_TEXT_PARSERS).map(Number).sort((a, b) => a - b))
      .toEqual([20, 1082, 1114, 1184, 1700]);
    expect(CATALOG_TEXT_PARSERS[1700]?.('4.25')).toBe(4.25);
    expect(CATALOG_TEXT_PARSERS[1082]?.('2026-09-01')).toBe('2026-09-01');
  });
});
