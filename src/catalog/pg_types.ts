// pg parses rows differently from PostgREST, which serializes them with
// to_json. pg returns numeric and int8 as strings, and date and timestamps as
// Date objects. PostgREST returns JSON numbers and ISO strings. A final_score
// of "8.60" breaks every score_scale comparison, so the catalog client
// registers these parsers (spec 2026-10-03 §5.2).

export function parsePgNumeric(text: string): number {
  return Number(text);
}

export function parsePgInt8(text: string): number {
  return Number(text);
}

export function parsePgDate(text: string): string {
  return text;
}

// 'YYYY-MM-DD HH:MM:SS[.f]' → 'YYYY-MM-DDTHH:MM:SS[.f]'. 'infinity' stays.
export function parsePgTimestamp(text: string): string {
  return text.replace(' ', 'T');
}

// Also pads a whole-hour offset: '+00' → '+00:00', as to_json writes it.
export function parsePgTimestamptz(text: string): string {
  return parsePgTimestamp(text).replace(/([+-]\d{2})$/, '$1:00');
}

// Postgres type OIDs: int8 20, date 1082, timestamp 1114, timestamptz 1184, numeric 1700.
export const CATALOG_TEXT_PARSERS: Readonly<Record<number, (text: string) => unknown>> = {
  20: parsePgInt8,
  1082: parsePgDate,
  1114: parsePgTimestamp,
  1184: parsePgTimestamptz,
  1700: parsePgNumeric,
};
