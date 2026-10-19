// Node 07 spec 13: a closed allowlist. A field outside the list, a non-primitive value and a long
// string never reach the log. No message text, tool input, result, page, token, stack or error text.
// The only lists are the short catalog id lists of ALLOWED_LISTS.
import { getCapabilityContract } from '../agent-contracts';
import { getCapabilityDefinition } from './tool_specs';

type LogScalar = string | number | boolean | null;
export type LogValue = LogScalar | LogScalar[];

const ALLOWED: ReadonlySet<string> = new Set([
  'chat_id', 'user_id', 'run_id', 'turn_id', 'tool_use_id', 'task_id', 'connection_id', 'request_id',
  'tool', 'executor', 'capability', 'generation', 'attempt', 'step', 'iteration', 'count', 'failures',
  'duration_ms', 'latency_ms', 'outcome', 'code', 'status', 'http_status', 'deadline_at', 'model',
  'ai_gateway_log_id', 'after_seq', 'resume_seq', 'frames', 'turn_status', 'disposition', 'reason', 'nested_call',
  'input_tokens', 'output_tokens', 'cost_micro_usd', 'estimated', 'query_matches',
]);
// Lists of catalog collection ids with their scores (get_category_context, `context.operability`).
// They hold catalog data only, never message text. Each element passes the scalar rule.
const ALLOWED_LISTS: ReadonlySet<string> = new Set(['name_top', 'product_top', 'returned']);
const MAX_STRING = 128;
const MAX_LIST = 10;

function scalar(value: unknown): value is LogScalar {
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
    || (typeof value === 'string' && value.length <= MAX_STRING);
}

export function logFields(fields: Record<string, unknown>): Record<string, LogValue> {
  const out: Record<string, LogValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (ALLOWED.has(key) && scalar(value)) out[key] = value;
    else if (ALLOWED_LISTS.has(key) && Array.isArray(value) && value.length <= MAX_LIST && value.every(scalar)) out[key] = value;
  }
  return out;
}

export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...logFields(fields) }));
}

/** A model can invent a tool name. Only a registry name reaches a log. */
export function registryToolName(name: string): string {
  return getCapabilityContract(name) !== undefined || getCapabilityDefinition(name) !== undefined ? name : 'unknown';
}
