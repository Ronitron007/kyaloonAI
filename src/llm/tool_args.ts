// Parses the model's tool-call arguments. Bad JSON never becomes {} (node 07 spec 11).
// Nothing about the text is logged (node 07 spec 13).

export type ParsedArguments =
  | { ok: true; input: Record<string, unknown> }
  | { ok: false; reason: 'invalid_json' | 'not_object' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Empty or blank text means a call with no arguments. */
export function parseToolArguments(raw: string): ParsedArguments {
  if (raw.trim() === '') return { ok: true, input: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  return isPlainObject(parsed) ? { ok: true, input: parsed } : { ok: false, reason: 'not_object' };
}
