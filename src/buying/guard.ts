import { boundedAwait } from '../llm/bounded';
import type { GuardVerdict, TaskFacts } from './hooks';

export interface DeviceCallGuard {
  review(call: { name: string; input: Record<string, unknown> }, task: TaskFacts): Promise<GuardVerdict>;
}

export const ALLOW_ALL: DeviceCallGuard = { review: async () => ({ decision: 'allow' }) };

export const GUARD_TIMEOUT_MS = 5_000;

export async function reviewDeviceCall(
  guard: DeviceCallGuard, call: { name: string; input: Record<string, unknown> }, task: TaskFacts, timeoutMs: number, tick?: () => void,
): Promise<GuardVerdict> {
  try {
    const read = await boundedAwait(guard.review(call, task), { timeoutMs, ...(tick === undefined ? {} : { tick }) });
    return read.kind === 'value' ? read.value : { decision: 'deny', code: 'guard_timeout' };
  } catch {
    return { decision: 'deny', code: 'guard_error' };
  }
}
