import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger, type NewCall } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { closeCall, repairOpenCalls } from '../../src/llm/closure';
import { synthesizeResult } from '../../src/llm/server-outcomes';

const NOW = 1_000;

function newCall(id: string, index: number, extra: Partial<NewCall> = {}): NewCall {
  return {
    tool_use_id: id, run_id: 'run-1', assistant_seq: 2, tool_index: index, tool_name: 'show_multiple_choice_questions',
    capability_kind: 'human', continuation: 'new_run', input_digest: 'sha256:' + '0'.repeat(64), input_valid: true,
    contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null, ...extra,
  };
}

async function setup<T>(name: string, body: (store: ChatStore, ledger: CallLedger, ctx: DurableObjectState) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => {
    const store = new ChatStore(ctx.storage);
    const ledger = new CallLedger(ctx.storage);
    store.createPendingTurnRun({ turn_id: 'run-1', user_id: 'u', chat_id: 'c', now: 1 });
    const claimed = store.claimNextRunnable(2)!;
    ledger.insertCalls([newCall('tu_2_0', 0)], 3);
    ledger.markIssued('tu_2_0', 3);
    store.enterWait('run-1', claimed.lease_generation, 'tu_2_0', 10_000, 4);
    return ctx.storage.transactionSync(() => body(store, ledger, ctx));
  });
}

describe('closeCall (spec 8.1)', () => {
  it('commits the result row, the closure and the continuation together', async () => {
    const out = await setup('close-accept', (store, ledger) => {
      const result = closeCall(store, ledger, {
        tool_use_id: 'tu_2_0',
        outcome: { kind: 'accepted', content_json: '[{"type":"tool_result","tool_use_id":"tu_2_0","content":[]}]', digest: 'sha256:' + '1'.repeat(64) },
        result_turn_id: '11111111-1111-4111-8111-111111111111',
        continuation: { kind: 'new_run', turn_id: '11111111-1111-4111-8111-111111111111', user_id: 'u', chat_id: 'c', complete_run_id: 'run-1' },
        now: NOW,
      });
      return { result, call: ledger.get('tu_2_0'), old: store.getTurnRun('run-1'), next: store.getTurnRun('11111111-1111-4111-8111-111111111111') };
    });
    expect(out.result).toEqual({ closed: true, result_seq: expect.any(Number) });
    expect(out.call).toMatchObject({ status: 'closed', outcome_kind: 'accepted', result_seq: (out.result as { result_seq: number }).result_seq });
    expect(out.old).toMatchObject({ status: 'completed', pending_tool_use_id: null });
    expect(out.next).toMatchObject({ status: 'pending' });
  });

  it('the losing path changes nothing and reads the winner', async () => {
    const out = await setup('close-race', (store, ledger) => {
      const expiry = synthesizeResult({ tool_use_id: 'tu_2_0', tool_name: 'show_multiple_choice_questions', call_input: {}, cause: 'no_response', issued: true, now: NOW });
      const first = closeCall(store, ledger, {
        tool_use_id: 'tu_2_0', outcome: { kind: 'synthetic', result: expiry }, result_turn_id: 'expiry:tu_2_0',
        continuation: { kind: 'new_run', turn_id: 'expiry:tu_2_0', user_id: 'u', chat_id: 'c', complete_run_id: 'run-1' }, now: NOW,
      });
      const rows = store.maxAllocatedSeq();
      const second = closeCall(store, ledger, {
        tool_use_id: 'tu_2_0', outcome: { kind: 'accepted', content_json: '[]', digest: null }, result_turn_id: 'answer',
        continuation: { kind: 'new_run', turn_id: 'answer', user_id: 'u', chat_id: 'c', complete_run_id: 'run-1' }, now: NOW + 1,
      });
      return { first, second, rowsBefore: rows, rowsAfter: store.maxAllocatedSeq(), answerRun: store.getTurnRun('answer') };
    });
    expect(out.first.closed).toBe(true);
    expect(out.second).toMatchObject({ closed: false, winner: { outcome_kind: 'synthetic', outcome_cause: 'no_response' } });
    expect(out.rowsAfter).toBe(out.rowsBefore);
    expect(out.answerRun).toBeUndefined();
  });

  it('an ack_only closure writes no result row', async () => {
    const out = await setup('close-ack', (store, ledger) => {
      ledger.insertCalls([newCall('tu_2_1', 1, { tool_name: 'render_products', capability_kind: 'display', continuation: 'ack_only' })], NOW);
      const before = store.maxAllocatedSeq();
      const result = closeCall(store, ledger, { tool_use_id: 'tu_2_1', outcome: { kind: 'ack_only' }, result_turn_id: null, continuation: { kind: 'none' }, now: NOW });
      return { result, before, after: store.maxAllocatedSeq(), call: ledger.get('tu_2_1') };
    });
    expect(out.result).toEqual({ closed: true, result_seq: null });
    expect(out.after).toBe(out.before);
    expect(out.call).toMatchObject({ outcome_kind: 'ack_only', result_seq: null });
  });
});

describe('repairOpenCalls (spec 8.1 and 9.3)', () => {
  it('closes prepared calls as not sent and issued calls as orphan_recovered, and keeps the persisted wait', async () => {
    const out = await setup('close-repair', (store, ledger) => {
      ledger.insertCalls([
        newCall('tu_2_1', 1, { tool_name: 'search_products', capability_kind: 'server', continuation: 'continue_loop' }),
        newCall('tu_2_2', 2, { tool_name: 'get_chat_state', capability_kind: 'server', continuation: 'continue_loop' }),
      ], NOW);
      ledger.markIssued('tu_2_1', NOW);
      const repaired = repairOpenCalls(store, ledger, 'run-1', 'tu_2_0', NOW);
      return { repaired, a: ledger.get('tu_2_1'), b: ledger.get('tu_2_2'), wait: ledger.get('tu_2_0') };
    });
    expect(out.repaired).toBe(2);
    expect(out.a).toMatchObject({ status: 'closed', outcome_cause: 'orphan_recovered' });
    expect(out.b).toMatchObject({ status: 'closed', outcome_cause: 'executor_unavailable' });
    expect(out.wait).toMatchObject({ status: 'open' });
  });
});
