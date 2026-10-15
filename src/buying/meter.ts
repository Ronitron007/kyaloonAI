import { DEFAULT_TASK_LIMITS, TaskSpec, utf8ByteLength, type BuyingClientToolName } from '../agent-contracts';
import type { TaskRow } from '../database/schemas/chat';
import type { ModelStepResult } from '../llm/model-step';
import type { TokenUsage } from './hooks';
import { holdsLock } from './transitions';

export const CLOSING_STEPS = 2;
export const PROJECTED_OUTPUT_TOKENS = 1024;
const BYTES_PER_TOKEN = 3;

// Cents keep the sum an integer, so the ceiling is exact. One USD per million tokens is one micro-USD per token.
const INPUT_CENTS_PER_MILLION_TOKENS = 95;
const OUTPUT_CENTS_PER_MILLION_TOKENS = 400;
const CENTS_PER_USD = 100;

export function priceMicroUsd(u: TokenUsage): number {
  return Math.ceil((u.input * INPUT_CENTS_PER_MILLION_TOKENS + u.output * OUTPUT_CENTS_PER_MILLION_TOKENS) / CENTS_PER_USD);
}

function tokensFor(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

export function projectedUsage(messages: unknown, tools: unknown): TokenUsage {
  const bytes = utf8ByteLength(JSON.stringify(messages)) + utf8ByteLength(JSON.stringify(tools));
  return { input: tokensFor(bytes), output: PROJECTED_OUTPUT_TOKENS, estimated: true };
}

/**
 * The usage to charge for one model step. A final usage is exact. Anything else is an estimate
 * that never goes under the projection for input, because a running usage can be a delta.
 */
export function chargedUsage(result: ModelStepResult, projected: TokenUsage): TokenUsage {
  const usage = result.kind === 'cancelled' ? null : result.usage;
  if (usage?.final === true) return { input: usage.input_tokens, output: usage.output_tokens, estimated: false };
  const seenInput = usage?.input_tokens ?? 0;
  const seenOutput = usage?.output_tokens ?? 0;
  if (result.kind !== 'completed') {
    return { input: Math.max(seenInput, projected.input), output: Math.max(seenOutput, projected.output), estimated: true };
  }
  const written = utf8ByteLength(result.text) + utf8ByteLength(result.reasoning)
    + result.calls.reduce((sum, call) => sum + utf8ByteLength(call.name) + utf8ByteLength(call.arguments), 0);
  return { input: Math.max(seenInput, projected.input), output: Math.max(seenOutput, tokensFor(written)), estimated: true };
}

export interface DeviceInterval {
  tool_name: string;
  issued_at: number;
  closed_at: number | null;
}

type DeviceToolName = Exclude<BuyingClientToolName, 'start_purchase_task'>;

const ACTIVE_ALLOWANCE_MS: ReadonlyMap<string, number> = new Map(Object.entries({
  browser_step: 120_000,
  confirm_listing: 0,
  request_handoff: 0,
  stop_at_payment: 0,
} satisfies Record<DeviceToolName, number>));

export function activeMs(running_since: number, device: readonly DeviceInterval[], now: number): number {
  let excluded = 0;
  for (const call of device) {
    const duration = Math.max(0, (call.closed_at ?? now) - call.issued_at);
    excluded += Math.max(0, duration - (ACTIVE_ALLOWANCE_MS.get(call.tool_name) ?? 0));
  }
  return now - running_since - excluded;
}

export type StepDecision = { admit: 'step' | 'closing' } | { refuse: 'steps' | 'minutes' | 'cost' | 'closing' };

function capsOf(row: TaskRow): { max_steps: number; max_active_minutes: number; max_cost_usd: number } {
  const spec = TaskSpec.safeParse(JSON.parse(row.spec_json));
  return spec.success ? spec.data.caps : DEFAULT_TASK_LIMITS;
}

export function decideStep(row: TaskRow, active_ms: number, reserve_micro_usd: number): StepDecision {
  const caps = capsOf(row);
  const overCost = row.cost_micro_usd + reserve_micro_usd > Math.round(caps.max_cost_usd * 1e6);
  if (!holdsLock(row.status)) {
    const noClosing = row.status === 'aborted' || row.failure_code === 'limit' || row.closing_steps >= CLOSING_STEPS || overCost;
    return noClosing ? { refuse: 'closing' } : { admit: 'closing' };
  }
  if (row.step_count >= caps.max_steps) return { refuse: 'steps' };
  if (active_ms >= caps.max_active_minutes * 60_000) return { refuse: 'minutes' };
  if (overCost) return { refuse: 'cost' };
  return { admit: 'step' };
}
