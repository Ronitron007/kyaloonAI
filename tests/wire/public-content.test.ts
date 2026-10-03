import { describe, it, expect } from 'vitest';
import {
  collectProjectionIndex,
  projectPublicContent,
  projectPublicMessages,
} from '../../src/wire/public-content';
import type { ContentBlock } from '../../src/wire/frames';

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
