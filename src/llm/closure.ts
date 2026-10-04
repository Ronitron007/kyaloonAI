// Node 07 spec 8.1: every normal, invalid, timeout, Stop and recovery path closes a call here.
// Call these functions inside ctx.storage.transactionSync. They hold no await.
import type { ServerToolResult } from '../agent-contracts';
import type { CallLedger, LedgerCall } from '../database/call-ledger';
import type { ChatStore } from '../database/chat-store';
import { syntheticResultBlock, synthesizeResult } from './server-outcomes';

export type ContinuationDecision =
  | { kind: 'none' }
  | { kind: 'resume_run'; run_id: string }
  | { kind: 'complete_run'; run_id: string }
  | { kind: 'fail_run'; run_id: string; code: string }
  | { kind: 'new_run'; turn_id: string; user_id: string; chat_id: string; complete_run_id: string | null };

export type CloseOutcome =
  | { kind: 'accepted'; content_json: string; digest: string | null }
  | { kind: 'synthetic'; result: ServerToolResult }
  | { kind: 'ack_only' };

export interface CloseCallInput {
  tool_use_id: string;
  outcome: CloseOutcome;
  result_turn_id: string | null;
  continuation: ContinuationDecision;
  now: number;
}

export type CloseCallResult = { closed: true; result_seq: number | null } | { closed: false; winner: LedgerCall | undefined };

/** A continuation that cannot apply rolls the whole transaction back. */
export class LostRace extends Error {}

export function closeCall(store: ChatStore, ledger: CallLedger, input: CloseCallInput): CloseCallResult {
  const outcome = input.outcome;
  const closed = ledger.close(input.tool_use_id, {
    outcome_kind: outcome.kind,
    outcome_cause: outcome.kind === 'synthetic' ? outcome.result.cause : null,
    result_digest: outcome.kind === 'accepted' ? outcome.digest : null,
  }, input.now);
  if (!closed) return { closed: false, winner: ledger.get(input.tool_use_id) };

  let resultSeq: number | null = null;
  if (outcome.kind !== 'ack_only') {
    const contentJson = outcome.kind === 'accepted' ? outcome.content_json : JSON.stringify([syntheticResultBlock(outcome.result)]);
    resultSeq = store.insertResultRow({ content_json: contentJson, turn_id: input.result_turn_id, created_at: input.now });
    ledger.setResultSeq(input.tool_use_id, resultSeq);
  }

  const next = input.continuation;
  const id = input.tool_use_id;
  switch (next.kind) {
    case 'none':
      break;
    case 'resume_run':
      if (!store.leaveWait(next.run_id, id, 'pending', null, input.now)) throw new LostRace('the waiting run moved');
      break;
    case 'complete_run':
      if (!store.leaveWait(next.run_id, id, 'completed', null, input.now)) throw new LostRace('the waiting run moved');
      break;
    case 'fail_run':
      if (!store.leaveWait(next.run_id, id, 'failed', next.code, input.now)) throw new LostRace('the waiting run moved');
      break;
    case 'new_run':
      if (next.complete_run_id !== null && !store.leaveWait(next.complete_run_id, id, 'completed', null, input.now)) {
        throw new LostRace('the waiting run moved');
      }
      if (!store.createPendingTurnRun({ turn_id: next.turn_id, user_id: next.user_id, chat_id: next.chat_id, now: input.now })) {
        throw new LostRace('the continuation run exists');
      }
      break;
  }
  return { closed: true, result_seq: resultSeq };
}

/**
 * Spec 9.3: close every open call of a dead run, except the persisted wait in `keep`.
 * A prepared call was never sent. An issued call may have run.
 */
export function repairOpenCalls(store: ChatStore, ledger: CallLedger, run_id: string, keep: string | null, now: number): number {
  let repaired = 0;
  for (const call of ledger.listOpenForRun(run_id)) {
    if (call.tool_use_id === keep) continue;
    const issued = call.dispatch_state === 'issued';
    const result = synthesizeResult({
      tool_use_id: call.tool_use_id,
      tool_name: call.tool_name,
      call_input: store.findToolUseInput(call.assistant_seq, call.tool_use_id),
      cause: issued ? 'orphan_recovered' : 'executor_unavailable',
      issued,
      now,
    });
    const out = closeCall(store, ledger, { tool_use_id: call.tool_use_id, outcome: { kind: 'synthetic', result }, result_turn_id: null, continuation: { kind: 'none' }, now });
    if (out.closed) repaired += 1;
  }
  return repaired;
}
