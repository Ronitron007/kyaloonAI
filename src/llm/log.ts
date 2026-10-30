// Node 07 spec 13: a closed allowlist. A field outside the list, a non-primitive value and a long
// string never reach the log. No message text, tool input, result, page, token, stack or error text.
import { getCapabilityContract } from '../agent-contracts';
import { getCapabilityDefinition } from './tool_specs';

export type LogValue = string | number | boolean | null;

const ALLOWED: ReadonlySet<string> = new Set([
  'chat_id', 'user_id', 'run_id', 'turn_id', 'tool_use_id', 'task_id', 'connection_id', 'request_id',
  'tool', 'executor', 'capability', 'generation', 'attempt', 'step', 'iteration', 'count', 'failures',
  'duration_ms', 'latency_ms', 'outcome', 'code', 'status', 'state', 'http_status', 'deadline_at', 'model',
  'ai_gateway_log_id', 'after_seq', 'resume_seq', 'frames', 'turn_status', 'disposition', 'reason', 'nested_call',
  'input_tokens', 'output_tokens', 'cost_micro_usd', 'estimated',
  // config_invalid: the name of the var that failed to parse. Its value goes in `model`.
  'setting',
  // get_category_context: scores from 0 to 1, numbers only (`context.operability`).
  'best_score', 'cut_score', 'name_top_score', 'product_top_score',
  // find_products: counts only (`mvp.find_products`).
  'graded', 'checked', 'not_checked', 'conditions', 'evidence_rows',
  // publish_answer: counts only (`mvp.publish_answer`).
  'refusals', 'trimmed',
]);
const MAX_STRING = 128;

export function logFields(fields: Record<string, unknown>): Record<string, LogValue> {
  const out: Record<string, LogValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED.has(key)) continue;
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) out[key] = value;
    else if (typeof value === 'string' && value.length <= MAX_STRING) out[key] = value;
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
