// Node 07 spec 9.3 and 14: what the shared alarm repairs before it claims new work. Each step is
// idempotent: a second pass over the same state changes nothing.
import { FINAL_TASK_STATUSES, HUMAN_WAIT_MS, canonicalJson, validateToolInput, type JsonValue } from '../agent-contracts';
import type { BuyingHooks } from '../buying/hooks';
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import type { TurnRun } from '../database/schemas/chat';
import { closeForCancelTimeout } from '../direct/agent';
import { closeCall, repairOpenCalls, type ContinuationDecision } from './closure';
import { sha256Tagged } from './hashing';
import { logEvent } from './log';
import type { RunEnd } from './run-outcome';
import { synthesizeResult } from './server-outcomes';
import { isHumanInputTool } from './tool_specs';

export interface RecoveryEnd {
  run_id: string;
  end: RunEnd;
}

type Adoption =
  | { kind: 'keep' }
  | { kind: 'fail'; run: TurnRun; code: string }
  | { kind: 'adopt'; run: TurnRun; tool_use_id: string; seq: number; tool_index: number; name: string; input: unknown };

function planAdoption(store: ChatStore, ledger: CallLedger, run: TurnRun): Adoption {
  const id = run.pending_tool_use_id;
  if (id !== null && ledger.get(id) !== undefined) return { kind: 'keep' };
  if (id === null) return { kind: 'fail', run, code: 'legacy_wait_without_call' };
  const uses = store.findToolUses(id);
  const use = uses[0];
  if (use === undefined) return { kind: 'fail', run, code: 'legacy_wait_without_call' };
  if (uses.length > 1) return { kind: 'fail', run, code: 'legacy_wait_ambiguous' };
  // Spec 14: a historical server-data wait keeps its one-time failure. It never becomes phone work.
  if (!isHumanInputTool(use.name)) return { kind: 'fail', run, code: 'legacy proxy tool wait' };
  if (store.hasToolResultFor(id)) return { kind: 'fail', run, code: 'legacy_wait_contradicted' };
  return { kind: 'adopt', run, tool_use_id: id, seq: use.seq, tool_index: use.tool_index, name: use.name, input: use.input };
}

async function applyAdoption(ctx: DurableObjectState, plan: Adoption, now: number): Promise<void> {
  if (plan.kind === 'keep') return;
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  if (plan.kind === 'fail') {
    const failed = ctx.storage.transactionSync(() => store.failWaitingRun(plan.run.turn_id, plan.code, now));
    if (failed) logEvent('legacy_wait_failed', { chat_id: plan.run.chat_id, run_id: plan.run.turn_id, code: plan.code });
    return;
  }
  const digest = await sha256Tagged(canonicalJson({ name: plan.name, input: plan.input as JsonValue }));
  ctx.storage.transactionSync(() => {
    const fresh = store.getTurnRun(plan.run.turn_id);
    if (fresh?.status !== 'waiting_frontend_tool' || fresh.pending_tool_use_id !== plan.tool_use_id) return;
    if (ledger.get(plan.tool_use_id) !== undefined) return;
    ledger.insertCalls([{
      tool_use_id: plan.tool_use_id, run_id: fresh.turn_id, assistant_seq: plan.seq, tool_index: plan.tool_index,
      tool_name: plan.name, capability_kind: 'human', continuation: 'new_run', input_digest: digest,
      input_valid: validateToolInput(plan.name, plan.input).ok, contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null,
    }], fresh.updated_at);
    ledger.markIssued(plan.tool_use_id, fresh.updated_at);
    // The fixed deadline counts from the old wait. A deploy does not give it ten more minutes.
    store.setWaitDeadline(fresh.turn_id, plan.tool_use_id, fresh.updated_at + HUMAN_WAIT_MS);
  });
}

export async function adoptLegacyWaits(ctx: DurableObjectState, now: number): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  for (const run of store.listWaitingRuns()) await applyAdoption(ctx, planAdoption(store, ledger, run), now);
}

export async function adoptLegacyWaitFor(ctx: DurableObjectState, tool_use_id: string, now: number): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  const run = store.listWaitingRuns().find((candidate) => candidate.pending_tool_use_id === tool_use_id);
  if (run !== undefined) await applyAdoption(ctx, planAdoption(store, ledger, run), now);
}

/** Spec 8.2: one closure for each expired wait. The continuation depends on the capability. */
export function expireWaits(ctx: DurableObjectState, now: number, hooks: BuyingHooks): void {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  for (const run of store.listExpiredWaits(now)) {
    ctx.storage.transactionSync(() => {
      const fresh = store.getTurnRun(run.turn_id);
      if (fresh?.status !== 'waiting_frontend_tool' || fresh.expires_at === null || fresh.expires_at > now || fresh.pending_tool_use_id === null) return;
      const call = ledger.get(fresh.pending_tool_use_id);
      if (call === undefined || call.status !== 'open') {
        store.failWaitingRun(fresh.turn_id, 'wait_without_open_call', now);
        return;
      }
      const result = synthesizeResult({
        tool_use_id: call.tool_use_id, tool_name: call.tool_name,
        call_input: store.findToolUseInput(call.assistant_seq, call.tool_use_id), cause: 'no_response', issued: true, now,
      });
      const stopped = hooks.cancellation(store, fresh.turn_id) !== null;
      let continuation: ContinuationDecision;
      let resultTurnId: string | null = null;
      if (call.capability_kind === 'device') {
        const task = call.task_id === null ? null : hooks.taskFacts(store, call.task_id);
        // N14-D22: an expired handoff resumes the run, so the model can explain. onCallClosed then expires the task.
        const resume = task !== null && !FINAL_TASK_STATUSES.includes(task.status) && !stopped;
        continuation = resume ? { kind: 'resume_run', run_id: fresh.turn_id } : { kind: 'complete_run', run_id: fresh.turn_id };
      } else if (call.tool_name === 'start_purchase_task' || stopped) {
        // Start expiry finalizes the task through node 14. Stop wins over any continuation.
        continuation = { kind: 'complete_run', run_id: fresh.turn_id };
      } else {
        resultTurnId = `expiry:${call.tool_use_id}`;
        continuation = { kind: 'new_run', turn_id: resultTurnId, user_id: fresh.user_id, chat_id: fresh.chat_id, complete_run_id: fresh.turn_id };
      }
      const out = closeCall(store, ledger, { tool_use_id: call.tool_use_id, outcome: { kind: 'synthetic', result }, result_turn_id: resultTurnId, continuation, now });
      if (out.closed && (call.capability_kind === 'device' || call.tool_name === 'start_purchase_task')) {
        const closed = ledger.get(call.tool_use_id);
        if (closed !== undefined) hooks.onCallClosed(store, closed, { kind: 'synthetic', cause: 'no_response' }, now);
      }
      logEvent('wait_expired', { chat_id: fresh.chat_id, run_id: fresh.turn_id, tool_use_id: call.tool_use_id, capability: call.capability_kind });
    });
  }
}

/** Spec 9.2: an expired lease is recovered once. Its open calls close before the run requeues. A final failure ends the task. */
export function recoverExpiredLeases(ctx: DurableObjectState, now: number, hooks: BuyingHooks): RecoveryEnd[] {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  const ends: RecoveryEnd[] = [];
  for (const run of store.listExpiredLeases(now)) {
    const end = ctx.storage.transactionSync((): RunEnd => {
      const fresh = store.getTurnRun(run.turn_id);
      if (fresh?.status !== 'running') return { kind: 'none' };
      repairOpenCalls(store, ledger, fresh.turn_id, null, now);
      const verdict = store.recordFailure(fresh.turn_id, fresh.lease_generation, 'lease_expired', now);
      if (verdict !== 'failed') return { kind: 'none' };
      hooks.onRunEnded(store, fresh.turn_id, 'failed', now);
      return { kind: 'end', reason: 'error', error: 'internal_error' };
    });
    logEvent('lease_recovered', { chat_id: run.chat_id, run_id: run.turn_id, generation: run.lease_generation, outcome: end.kind === 'end' ? 'failed' : 'retry' });
    if (end.kind === 'end') ends.push({ run_id: run.turn_id, end });
  }
  return ends;
}

/** Spec 10: a Stop whose cancel deadline passed closes the open device call as cancel_timeout. */
export function expireCancellations(ctx: DurableObjectState, now: number, hooks: BuyingHooks): void {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  for (const run of store.listWaitingRuns()) {
    const stop = hooks.cancellation(store, run.turn_id);
    if (stop === null || stop.deadline_at > now) continue;
    ctx.storage.transactionSync(() => closeForCancelTimeout(store, ledger, run.turn_id, now, hooks));
  }
}

export async function runRecovery(ctx: DurableObjectState, now: number, hooks: BuyingHooks): Promise<RecoveryEnd[]> {
  await adoptLegacyWaits(ctx, now);
  expireWaits(ctx, now, hooks);
  expireCancellations(ctx, now, hooks);
  return recoverExpiredLeases(ctx, now, hooks);
}
