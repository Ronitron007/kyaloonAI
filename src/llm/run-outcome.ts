// Node 07 spec 9.4: one transaction records the outcome of an attempt. A terminal end goes out
// after the commit: the fixed error copy, then turn_end.
import type { AgentTurnEndFrame } from '../agent-contracts';
import type { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import { broadcastFrame, broadcastTurnEnd } from '../direct/broadcast';
import { stableResumeSeq } from '../direct/resume';
import { repairOpenCalls } from './closure';
import type { ClaimedRun, InfraFailureCode, RunTurnOutcome } from './tool_loop';

export const FIXED_ERRORS = {
  llm_timeout: 'The model took too long to answer. Try again.',
  llm_unavailable: 'The model is not available now. Try again.',
  internal_error: 'Something went wrong. Try again.',
  iteration_cap_reached: 'agent did not produce a user-visible response in 5 iterations',
} as const;

export type RunErrorCode = keyof typeof FIXED_ERRORS;
export type RunEnd = { kind: 'none' } | { kind: 'end'; reason: AgentTurnEndFrame['reason']; error: RunErrorCode | null };

const NONE: RunEnd = { kind: 'none' };

export function errorCodeFor(code: InfraFailureCode): RunErrorCode {
  if (code === 'first_byte_timeout' || code === 'idle_timeout' || code === 'total_timeout') return 'llm_timeout';
  return code === 'internal_error' ? 'internal_error' : 'llm_unavailable';
}

/** Call inside ctx.storage.transactionSync. A stale outcome changes nothing. */
export function applyRunOutcome(store: ChatStore, ledger: CallLedger, run: ClaimedRun, outcome: RunTurnOutcome, now: number): RunEnd {
  const id = run.turn_id;
  const gen = run.lease_generation;
  switch (outcome.status) {
    case 'completed':
      return store.finishRun(id, gen, 'completed', null, now) ? { kind: 'end', reason: 'completed', error: null } : NONE;
    case 'waiting':
      return { kind: 'end', reason: 'waiting_tool', error: null };
    case 'limit':
      if (!store.isLeaseCurrent(id, gen)) return NONE;
      repairOpenCalls(store, ledger, id, null, now);
      store.finishRun(id, gen, 'failed', 'iteration_cap_reached', now);
      return { kind: 'end', reason: 'limit', error: 'iteration_cap_reached' };
    case 'failed':
      if (!store.isLeaseCurrent(id, gen)) return NONE;
      repairOpenCalls(store, ledger, id, null, now);
      store.finishRun(id, gen, 'failed', outcome.code, now);
      return { kind: 'end', reason: 'error', error: 'internal_error' };
    case 'infra_failed': {
      if (!store.isLeaseCurrent(id, gen)) return NONE;
      // Spec 9.3: the next attempt must not see a dangling call of this one.
      repairOpenCalls(store, ledger, id, null, now);
      const verdict = store.recordFailure(id, gen, outcome.code, now);
      return verdict === 'failed' ? { kind: 'end', reason: 'error', error: errorCodeFor(outcome.code) } : NONE;
    }
    case 'stale':
      return NONE;
  }
}

/** Spec 6: the terminal frames go out only after the run state is committed. */
export function announceRunEnd(ctx: DurableObjectState, run_id: string, end: RunEnd): void {
  if (end.kind === 'none') return;
  const store = new ChatStore(ctx.storage);
  if (end.error !== null) broadcastFrame(ctx, { type: 'error', code: end.error, message: FIXED_ERRORS[end.error], turn_id: run_id });
  const seq = store.maxReplayableSeq();
  // The legacy terminal has no resume_seq. Direct sockets skip it and get their own.
  broadcastFrame(ctx, { type: 'turn_end', turn_id: run_id, seq });
  broadcastTurnEnd(ctx, { type: 'turn_end', turn_id: run_id, seq, resume_seq: stableResumeSeq(store) }, end.reason);
}
