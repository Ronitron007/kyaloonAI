import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger, type NewCall } from '../../src/database/call-ledger';
import { sha256Tagged } from '../../src/llm/hashing';

function call(id: string, index: number, extra: Partial<NewCall> = {}): NewCall {
  return {
    tool_use_id: id, run_id: 'run-1', assistant_seq: 3, tool_index: index, tool_name: 'get_chat_state',
    capability_kind: 'server', continuation: 'continue_loop', input_digest: 'sha256:' + '0'.repeat(64),
    input_valid: true, contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null, ...extra,
  };
}

async function inDo<T>(name: string, run: (ledger: CallLedger, ctx: DurableObjectState) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => run(new CallLedger(ctx.storage), ctx));
}

describe('sha256Tagged', () => {
  it('gives the node 06 Sha256 form', async () => {
    expect(await sha256Tagged('abc')).toBe('sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('CallLedger (spec 4.1)', () => {
  it('opens every call as prepared and keeps the response order', async () => {
    const rows = await inDo('ledger-insert', (ledger) => {
      ledger.insertCalls([call('tu_3_0', 0), call('tu_3_1', 1, { tool_name: 'render_products', capability_kind: 'display', continuation: 'ack_only' })], 100);
      return ledger.listOpenForRun('run-1');
    });
    expect(rows.map((r) => [r.tool_use_id, r.status, r.dispatch_state, r.opened_at])).toEqual([
      ['tu_3_0', 'open', 'prepared', 100],
      ['tu_3_1', 'open', 'prepared', 100],
    ]);
  });

  it('closes a call at most once, and the first outcome stays', async () => {
    const result = await inDo('ledger-close', (ledger) => {
      ledger.insertCalls([call('tu_3_0', 0)], 100);
      const first = ledger.close('tu_3_0', { outcome_kind: 'accepted', outcome_cause: null, result_digest: null }, 200);
      const second = ledger.close('tu_3_0', { outcome_kind: 'synthetic', outcome_cause: 'no_response', result_digest: null }, 300);
      return { first, second, row: ledger.get('tu_3_0') };
    });
    expect(result.first).toBe(true);
    expect(result.second).toBe(false);
    expect(result.row).toMatchObject({ status: 'closed', outcome_kind: 'accepted', outcome_cause: null, closed_at: 200 });
  });

  it('marks issued only from prepared and only while open', async () => {
    const result = await inDo('ledger-issue', (ledger) => {
      ledger.insertCalls([call('tu_3_0', 0)], 100);
      const issued = ledger.markIssued('tu_3_0', 150);
      const again = ledger.markIssued('tu_3_0', 160);
      ledger.close('tu_3_0', { outcome_kind: 'accepted', outcome_cause: null, result_digest: null }, 200);
      return { issued, again, row: ledger.get('tu_3_0') };
    });
    expect(result).toMatchObject({ issued: true, again: false, row: { dispatch_state: 'issued', issued_at: 150 } });
  });

  it('records one late note only, on a closed call', async () => {
    const result = await inDo('ledger-late', (ledger) => {
      ledger.insertCalls([call('tu_3_0', 0)], 100);
      const whileOpen = ledger.recordLateNote('tu_3_0', 9, 'sha256:a', null);
      ledger.close('tu_3_0', { outcome_kind: 'synthetic', outcome_cause: 'no_response', result_digest: null }, 200);
      const first = ledger.recordLateNote('tu_3_0', 9, 'sha256:a', 'late:tu_3_0');
      const second = ledger.recordLateNote('tu_3_0', 10, 'sha256:b', null);
      return { whileOpen, first, second, row: ledger.get('tu_3_0') };
    });
    expect(result).toMatchObject({ whileOpen: false, first: true, second: false, row: { late_note_seq: 9, late_digest: 'sha256:a', late_run_id: 'late:tu_3_0' } });
  });

  it('keys receipts by submission ID and refuses a second receipt for one ID', async () => {
    await inDo('ledger-receipt', (ledger) => {
      const receipt = { submission_id: 'abc', tool_use_id: 'tu_3_0', digest: 'sha256:a', disposition: 'accepted' as const, result_seq: 4, created_at: 1 };
      ledger.insertReceipt(receipt);
      expect(ledger.getReceipt('abc')).toEqual(receipt);
      expect(() => ledger.insertReceipt({ ...receipt, digest: 'sha256:b' })).toThrow(/UNIQUE|PRIMARY/);
    });
  });

  it('lists the open device calls', async () => {
    const ids = await inDo('ledger-device', (ledger) => {
      ledger.insertCalls([
        call('tu_5_0', 0, { assistant_seq: 5, tool_name: 'browser_step', capability_kind: 'device', continuation: 'same_run', task_id: 'task_x', executor_id: 'e' }),
        call('tu_5_1', 1, { assistant_seq: 5 }),
      ], 100);
      return ledger.listOpenDevice().map((row) => row.tool_use_id);
    });
    expect(ids).toEqual(['tu_5_0']);
  });
});
