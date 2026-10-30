// Node 07 spec 9.4: one transaction records the outcome of an attempt. A terminal end goes out
// after the commit: the fixed error copy, then turn_end.
import type { AgentTurnEndFrame, ChatErrorCode } from '../agent-contracts';
import type { ContentBlock } from '../wire/frames';
import { NO_BUYING, type BuyingHooks } from '../buying/hooks';
import type { CallLedger } from '../database/call-ledger';
import { ChatStore, type TxChatStore } from '../database/chat-store';
import { broadcastFrame, broadcastTurnEnd } from '../direct/broadcast';
import { stableResumeSeq } from '../direct/resume';
import { repairOpenCalls } from './closure';
import type { ClaimedRun, InfraFailureCode, RunTurnOutcome } from './tool_loop';

export const FIXED_ERRORS = {
  llm_timeout: 'The model took too long to answer. Try again.',
  llm_unavailable: 'The model is not available now. Try again.',
  internal_error: 'Something went wrong. Try again.',
  iteration_cap_reached: 'agent did not produce a user-visible response in 5 iterations',
  // The cap of a turn with the answer engine on, ANSWER_ENGINE_ITERATION_CAP (review_wiring.step_cap).
  answer_iteration_cap_reached: 'agent did not produce a user-visible response in 7 iterations',
  task_limit: 'The purchase task reached its limit of steps, time or cost, so it stopped.',
} as const;

export type RunErrorCode = keyof typeof FIXED_ERRORS;

const WIRE_CODES: Readonly<Record<RunErrorCode, ChatErrorCode>> = {
  llm_timeout: 'llm_timeout',
  llm_unavailable: 'llm_unavailable',
  internal_error: 'internal_error',
  iteration_cap_reached: 'iteration_cap_reached',
  answer_iteration_cap_reached: 'iteration_cap_reached',
  task_limit: 'iteration_cap_reached',
};
export type RunEnd = { kind: 'none' } | { kind: 'end'; reason: AgentTurnEndFrame['reason']; error: RunErrorCode | null };

const NONE: RunEnd = { kind: 'none' };

export function errorCodeFor(code: InfraFailureCode): RunErrorCode {
  if (code === 'first_byte_timeout' || code === 'idle_timeout' || code === 'total_timeout') return 'llm_timeout';
  return code === 'internal_error' ? 'internal_error' : 'llm_unavailable';
}

export function applyRunOutcome(store: TxChatStore, ledger: CallLedger, run: ClaimedRun, outcome: RunTurnOutcome, now: number, hooks: BuyingHooks = NO_BUYING): RunEnd {
  const id = run.turn_id;
  const gen = run.lease_generation;
  switch (outcome.status) {
    case 'completed':
    case 'closing_spent':
      if (!store.finishRun(id, gen, 'completed', null, now)) return NONE;
      hooks.onRunEnded(store, id, 'completed', now);
      return { kind: 'end', reason: 'completed', error: null };
    case 'waiting':
      return { kind: 'end', reason: 'waiting_tool', error: null };
    case 'limit': {
      if (!store.isLeaseCurrent(id, gen)) return NONE;
      const error: RunErrorCode = outcome.scope === 'task' ? 'task_limit' : outcome.scope === 'answer' ? 'answer_iteration_cap_reached' : 'iteration_cap_reached';
      repairOpenCalls(store, ledger, id, null, now);
      store.finishRun(id, gen, 'failed', error, now);
      hooks.onRunEnded(store, id, 'limit', now);
      return { kind: 'end', reason: 'limit', error };
    }
    case 'failed':
      if (!store.isLeaseCurrent(id, gen)) return NONE;
      repairOpenCalls(store, ledger, id, null, now);
      store.finishRun(id, gen, 'failed', outcome.code, now);
      hooks.onRunEnded(store, id, 'failed', now);
      return { kind: 'end', reason: 'error', error: 'internal_error' };
    case 'infra_failed': {
      if (!store.isLeaseCurrent(id, gen)) return NONE;
      // Spec 9.3: the next attempt must not see a dangling call of this one.
      repairOpenCalls(store, ledger, id, null, now);
      const verdict = store.recordFailure(id, gen, outcome.code, now);
      if (verdict === 'stopped') {
        hooks.onRunEnded(store, id, 'stopped', now);
        return { kind: 'end', reason: 'aborted', error: null };
      }
      if (verdict !== 'failed') return NONE;
      hooks.onRunEnded(store, id, 'failed', now);
      return { kind: 'end', reason: 'error', error: errorCodeFor(outcome.code) };
    }
    case 'stale':
      return NONE;
    case 'stopped': {
      const partial = outcome.partial;
      if (outcome.seq !== null && partial !== null && (partial.text !== '' || partial.reasoning !== '')) {
        const blocks: ContentBlock[] = [];
        if (partial.reasoning !== '') blocks.push({ type: 'thinking', thinking: partial.reasoning });
        if (partial.text !== '') blocks.push({ type: 'text', text: partial.text });
        store.writePartialAssistant(outcome.seq, JSON.stringify(blocks));
      }
      repairOpenCalls(store, ledger, id, null, now);
      if (!store.finishStopped(id, gen, now)) return NONE;
      hooks.onRunEnded(store, id, 'stopped', now);
      return { kind: 'end', reason: 'aborted', error: null };
    }
  }
}

/** Spec 6: the terminal frames go out only after the run state is committed. */
export function announceRunEnd(ctx: DurableObjectState, run_id: string, end: RunEnd): void {
  if (end.kind === 'none') return;
  const store = new ChatStore(ctx.storage);
  if (end.error !== null) broadcastFrame(ctx, { type: 'error', code: WIRE_CODES[end.error], message: FIXED_ERRORS[end.error], turn_id: run_id });
  const seq = store.maxReplayableSeq();
  // The legacy terminal has no resume_seq. Direct sockets skip it and get their own.
  broadcastFrame(ctx, { type: 'turn_end', turn_id: run_id, seq });
  broadcastTurnEnd(ctx, { type: 'turn_end', turn_id: run_id, seq, resume_seq: stableResumeSeq(store) }, end.reason);
}
