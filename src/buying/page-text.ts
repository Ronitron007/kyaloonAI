// Node 14 "Page text and the system prompt section": the model copy of a phone result. The phone
// already replaces `<` and `{`. The Worker strips the characters that a reader cannot see.
import { OBSERVATION_OPEN, wrapObservationForModel } from '../agent-contracts';

const HIDDEN = /[​-‏‪-‮⁠-⁩؜﻿-\u{F0000}-\u{10FFFF}\u{E0000}-\u{E007F}]/gu;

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

/** Every string of `value` without zero-width, BiDi, private-use and tag characters. */
export function sanitizeStrings(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(HIDDEN, '');
  if (Array.isArray(value)) return value.map(sanitizeStrings);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeStrings(item)]));
  return value;
}

function wrapAt(value: unknown, path: readonly string[], nonce: () => string): unknown {
  const [head, ...rest] = path;
  if (head === undefined || !isRecord(value) || !(head in value)) return value;
  const field = value[head];
  if (rest.length > 0) return { ...value, [head]: wrapAt(field, rest, nonce) };
  if (typeof field !== 'string' || !field.startsWith(OBSERVATION_OPEN)) return value;
  return { ...value, [head]: wrapObservationForModel(field, nonce()) };
}

/** N14-D33: the sanitized payload with each observation field inside its own `<page-data>` wrapper. */
export function modelCopy(tool_name: string, payload: unknown, nonce: () => string): unknown {
  let copy = sanitizeStrings(payload);
  for (const path of OBSERVATION_FIELDS[tool_name] ?? []) copy = wrapAt(copy, path, nonce);
  return copy;
}
