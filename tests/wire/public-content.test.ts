import { describe, it, expect } from 'vitest';
import {
  collectProjectionIndex,
  projectPublicContent,
  projectPublicMessages,
} from '../../src/wire/public-content';
import type { ContentBlock } from '../../src/wire/frames';
import type { LedgerCall } from '../../src/database/call-ledger';

type Row = { seq: number; role: 'user' | 'assistant'; content_json: string };

function row(seq: number, role: 'user' | 'assistant', blocks: unknown[]): Row {
  return { seq, role, content_json: JSON.stringify(blocks) };
}

// The shape the RealDose proxy sent back before Phase 1 (workerProxy.ts:211-229),
// stored by the Worker as a synthetic user row.
function proxyResult(id: string, isError = false): unknown {
  return {
    type: 'tool_result',
    tool_use_id: id,
    content: [{ type: 'json', json: isError ? { error: 'Product search temporarily unavailable' } : { products: [] } }],
    ...(isError ? { is_error: true } : {}),
  };
}

const SEARCH = { type: 'tool_use', id: 'functions.search_products:0', name: 'search_products', input: { category: 'creatine' } };

describe('projection rule L1 — legacy data-tool steps (T-K7)', () => {
  it('shows a legacy data tool_use with a good result as a complete agent_activity, in place', () => {
    const rows = [
      row(1, 'user', [{ type: 'text', text: 'find creatine' }]),
      row(2, 'assistant', [{ type: 'text', text: 'Looking.' }, SEARCH]),
      row(3, 'user', [proxyResult(SEARCH.id)]),
      row(4, 'assistant', [{ type: 'text', text: 'Here.' }]),
    ];
    expect(projectPublicMessages(rows)).toEqual([
      { seq: 1, role: 'user', content: [{ type: 'text', text: 'find creatine' }] },
      {
        seq: 2,
        role: 'assistant',
        content: [
          { type: 'text', text: 'Looking.' },
          { type: 'agent_activity', tool_use_id: SEARCH.id, name: 'search_products', label: 'Searching products', status: 'complete' },
        ],
      },
      { seq: 4, role: 'assistant', content: [{ type: 'text', text: 'Here.' }] },
    ]);
  });

  it('marks a legacy step error when its result is an error', () => {
    const rows = [row(2, 'assistant', [SEARCH]), row(3, 'user', [proxyResult(SEARCH.id, true)])];
    expect(projectPublicMessages(rows)).toEqual([{
      seq: 2,
      role: 'assistant',
      content: [{ type: 'agent_activity', tool_use_id: SEARCH.id, name: 'search_products', label: 'Searching products', status: 'error' }],
    }]);
  });

  it('marks a legacy step error when no result ever arrived', () => {
    const stack = { type: 'tool_use', id: 'functions.recommend_stack:0', name: 'recommend_stack', input: { goal_id: 'sleep' } };
    expect(projectPublicMessages([row(2, 'assistant', [stack])])).toEqual([{
      seq: 2,
      role: 'assistant',
      content: [{ type: 'agent_activity', tool_use_id: stack.id, name: 'recommend_stack', label: 'Building your stack', status: 'error' }],
    }]);
  });

  it('hides a data tool_use that already has agent_activity, and synthesizes nothing', () => {
    const activity = (status: string) => ({
      type: 'agent_activity', tool_use_id: SEARCH.id, name: 'search_products', label: 'Searching products', status,
    });
    const rows = [
      row(2, 'assistant', [SEARCH, activity('running'), activity('complete')]),
      row(3, 'user', [{ type: 'tool_result', tool_use_id: SEARCH.id, content: [{ type: 'text', text: '{}' }] }]),
    ];
    expect(projectPublicMessages(rows)).toEqual([
      { seq: 2, role: 'assistant', content: [activity('running'), activity('complete')] },
    ]);
  });

  it('keeps an old internal-tool tool_use hidden, as before', () => {
    const rows = [
      row(2, 'assistant', [{ type: 'tool_use', id: 'tu-state', name: 'get_chat_state', input: {} }]),
      row(3, 'user', [{ type: 'tool_result', tool_use_id: 'tu-state', content: [{ type: 'text', text: '{}' }] }]),
    ];
    expect(projectPublicMessages(rows)).toEqual([]);
  });

  it('keeps display and MCQ tool_use blocks visible', () => {
    const render = { type: 'tool_use', id: 'r1', name: 'render_products', input: { products: [{ id: 'p' }] } };
    expect(projectPublicMessages([row(2, 'assistant', [render])])).toEqual([
      { seq: 2, role: 'assistant', content: [render] },
    ]);
  });

  it('projects one row against an index built from every row (the resume path)', () => {
    const rows = [row(2, 'assistant', [SEARCH]), row(3, 'user', [proxyResult(SEARCH.id)])];
    const index = collectProjectionIndex(rows);
    const content = projectPublicContent(JSON.parse(rows[0]!.content_json) as ContentBlock[], index);
    expect(content).toEqual([
      { type: 'agent_activity', tool_use_id: SEARCH.id, name: 'search_products', label: 'Searching products', status: 'complete' },
    ]);
    expect(projectPublicContent(JSON.parse(rows[1]!.content_json) as ContentBlock[], index)).toEqual([]);
  });
});


function ledgerCall(id: string, name: string, extra: Partial<LedgerCall>): LedgerCall {
  return {
    tool_use_id: id, run_id: 'r', assistant_seq: 2, tool_index: 0, tool_name: name, capability_kind: 'display', continuation: 'ack_only',
    contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, input_digest: 'sha256:x', input_valid: true,
    status: 'closed', dispatch_state: 'prepared', opened_at: 1, issued_at: null, sent_at: null, closed_at: 1, outcome_kind: 'ack_only',
    outcome_cause: null, result_seq: null, result_digest: null, late_note_seq: null, late_digest: null, late_run_id: null, guard_verdict: null, ...extra,
  };
}

const SYNTHETIC = (id: string, cause: string) => ({
  type: 'tool_result', tool_use_id: id, is_error: true,
  content: [{ type: 'json', json: { source: 'server', tool_use_id: id, cause, note: 'n', created_at: '2026-10-04T09:00:00Z' } }],
});

describe('node 07 projection (spec 10 and 5.2)', () => {
  it('hides a call that never reached a client, and keeps a delivered card', () => {
    const rows = [
      row(2, 'assistant', [
        { type: 'tool_use', id: 'tu_2_0', name: 'render_products', input: { products: [] } },
        { type: 'tool_use', id: 'tu_2_1', name: 'render_products', input: {} },
      ]),
      row(3, 'user', [SYNTHETIC('tu_2_1', 'dropped_parallel')]),
    ];
    const calls = [
      ledgerCall('tu_2_0', 'render_products', {}),
      ledgerCall('tu_2_1', 'render_products', { tool_index: 1, outcome_kind: 'synthetic', outcome_cause: 'dropped_parallel', result_seq: 3 }),
    ];
    expect(projectPublicMessages(rows, calls)).toEqual([
      { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: 'tu_2_0', name: 'render_products', input: { products: [] } }] },
    ]);
  });

  it('keeps an expired question card and hides its server outcome and the late note', () => {
    const mcq = { type: 'tool_use', id: 'tu_2_0', name: 'show_multiple_choice_questions', input: { title: 'T', questions: [] } };
    const rows = [
      row(2, 'assistant', [mcq]),
      row(3, 'user', [SYNTHETIC('tu_2_0', 'no_response')]),
      row(4, 'user', [{ type: 'note', kind: 'late_tool_result', tool_use_id: 'tu_2_0', text: 'late' }]),
    ];
    const calls = [ledgerCall('tu_2_0', 'show_multiple_choice_questions', {
      capability_kind: 'human', continuation: 'new_run', dispatch_state: 'issued', outcome_kind: 'synthetic', outcome_cause: 'no_response', result_seq: 3, late_note_seq: 4,
    })];
    expect(projectPublicMessages(rows, calls)).toEqual([{ seq: 2, role: 'assistant', content: [mcq] }]);
  });

  it('shows a device call as activity and never its raw input or result', () => {
    const step = { type: 'tool_use', id: 'tu_2_0', name: 'browser_step', input: { status_line: 'Adding the pack to the cart', actions: [{ type: 'click', ref: 4102 }] } };
    const rows = [
      row(2, 'assistant', [step]),
      row(3, 'user', [{ type: 'tool_result', tool_use_id: 'tu_2_0', content: [{ type: 'json', json: { observation: '<<PAGE>>' } }] }]),
    ];
    const calls = [ledgerCall('tu_2_0', 'browser_step', { capability_kind: 'device', continuation: 'same_run', dispatch_state: 'issued', outcome_kind: 'accepted', result_seq: 3 })];
    expect(projectPublicMessages(rows, calls)).toEqual([{
      seq: 2, role: 'assistant',
      content: [{ type: 'agent_activity', tool_use_id: 'tu_2_0', name: 'browser_step', label: 'Adding the pack to the cart', status: 'complete' }],
    }]);
  });

  it('keeps the old projection for rows with no ledger', () => {
    const rows = [row(1, 'user', [{ type: 'text', text: 'hi' }])];
    expect(projectPublicMessages(rows, [])).toEqual(projectPublicMessages(rows));
  });
});
