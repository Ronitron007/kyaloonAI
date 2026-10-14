import { OBSERVATION_OPEN, wrapObservationForModel } from '../agent-contracts';
import { isRecord } from './record';

export const HIDDEN_CHARACTERS =
  /[\p{Default_Ignorable_Code_Point}\uE000-\uF8FF\u{F0000}-\u{10FFFF}]/gu;

const OBSERVATION_FIELDS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  browser_step: [['observation']],
  start_purchase_task: [['page', 'observation']],
  request_handoff: [['page', 'observation']],
  stop_at_payment: [['confirmation', 'observation']],
};

export function sanitizeStrings(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(HIDDEN_CHARACTERS, '');
  if (Array.isArray(value)) return value.map(sanitizeStrings);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeStrings(item)]));
  return value;
}

const URL_FIELDS: readonly (readonly string[])[] = [['url'], ['page', 'url'], ['confirmation', 'url']];

function updateAt(value: unknown, path: readonly string[], update: (field: string) => string): unknown {
  const [head, ...rest] = path;
  if (head === undefined || !isRecord(value) || !(head in value)) return value;
  const field = value[head];
  if (rest.length > 0) return { ...value, [head]: updateAt(field, rest, update) };
  return typeof field === 'string' ? { ...value, [head]: update(field) } : value;
}

function redactUrl(url: string): string {
  return url.split(/[?#]/, 1)[0] ?? '';
}

export function modelCopy(tool_name: string, payload: unknown, nonce: () => string): unknown {
  let copy = sanitizeStrings(payload);
  for (const path of URL_FIELDS) copy = updateAt(copy, path, redactUrl);
  for (const path of OBSERVATION_FIELDS[tool_name] ?? []) {
    copy = updateAt(copy, path, (text) => (text.startsWith(OBSERVATION_OPEN) ? wrapObservationForModel(text, nonce()) : text));
  }
  return copy;
}
