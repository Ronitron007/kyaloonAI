// Node 14 "Page text and the system prompt section": the model copy of a phone result. The phone
// already replaces `<` and `{`. The Worker strips the characters that a reader cannot see.
import { OBSERVATION_OPEN, wrapObservationForModel } from '../agent-contracts';

/** Default-ignorable, BiDi control, private-use, tag and variation-selector characters, and the Hangul fillers. */
export const HIDDEN_CHARACTERS =
  /[\p{Default_Ignorable_Code_Point}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uE000-\uF8FF\u{F0000}-\u{10FFFF}\u{E0000}-\u{E007F}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u00AD\u034F\u115F\u1160\u3164\uFFA0]/gu;

/** The observation fields of each result, by tool. Each one gets its own wrapper and nonce. */
const OBSERVATION_FIELDS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  browser_step: [['observation']],
  start_purchase_task: [['page', 'observation']],
  request_handoff: [['page', 'observation']],
  stop_at_payment: [['confirmation', 'observation']],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Every string of `value` without the characters of `HIDDEN_CHARACTERS`. */
export function sanitizeStrings(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(HIDDEN_CHARACTERS, '');
  if (Array.isArray(value)) return value.map(sanitizeStrings);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeStrings(item)]));
  return value;
}

/** The page url fields of a result. A query string or a fragment can hold a session token or an OTP. */
const URL_FIELDS: readonly (readonly string[])[] = [['url'], ['page', 'url'], ['confirmation', 'url']];

function updateAt(value: unknown, path: readonly string[], update: (field: string) => string): unknown {
  const [head, ...rest] = path;
  if (head === undefined || !isRecord(value) || !(head in value)) return value;
  const field = value[head];
  if (rest.length > 0) return { ...value, [head]: updateAt(field, rest, update) };
  return typeof field === 'string' ? { ...value, [head]: update(field) } : value;
}

/** N14-D33: the sanitized payload with each observation field inside its own `<page-data>` wrapper, and each url with no query or fragment. */
export function modelCopy(tool_name: string, payload: unknown, nonce: () => string): unknown {
  let copy = sanitizeStrings(payload);
  for (const path of URL_FIELDS) copy = updateAt(copy, path, (url) => url.split(/[?#]/, 1)[0] ?? '');
  for (const path of OBSERVATION_FIELDS[tool_name] ?? []) {
    copy = updateAt(copy, path, (text) => (text.startsWith(OBSERVATION_OPEN) ? wrapObservationForModel(text, nonce()) : text));
  }
  return copy;
}
