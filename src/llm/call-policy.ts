// Node 07 spec 5.2: a fixed policy for a response with more than one call. Pure.
import type { CheckedCall, ValidCall } from './validate-call';

export interface BatchPlan {
  /** Run these server calls one at a time, in response order. */
  server: string[];
  /** The one human or device call that the run waits on. */
  wait: string | null;
  /** Display calls: deliver, then close ack_only. */
  deliver: string[];
  /** Valid calls that the policy did not select: close dropped_parallel. */
  dropped: string[];
  /** Invalid or unknown calls: close invalid_input. */
  invalid: string[];
  /** Another model step follows this batch. */
  continueModel: boolean;
}

export function planBatch(calls: readonly CheckedCall[]): BatchPlan {
  const valid = calls.filter((call): call is ValidCall => call.valid);
  const invalid = calls.filter((call) => !call.valid).map((call) => call.tool_use_id);
  const server = valid.filter((call) => call.role === 'server').map((call) => call.tool_use_id);
  if (server.length > 0) {
    const dropped = valid.filter((call) => call.role !== 'server').map((call) => call.tool_use_id);
    return { server, wait: null, deliver: [], dropped, invalid, continueModel: true };
  }
  const waiting = valid.find((call) => call.role === 'human' || call.role === 'device');
  if (waiting !== undefined) {
    const dropped = valid.filter((call) => call.tool_use_id !== waiting.tool_use_id).map((call) => call.tool_use_id);
    return { server: [], wait: waiting.tool_use_id, deliver: [], dropped, invalid, continueModel: false };
  }
  const deliver = valid.filter((call) => call.role === 'display').map((call) => call.tool_use_id);
  return { server: [], wait: null, deliver, dropped: [], invalid, continueModel: invalid.length > 0 };
}
