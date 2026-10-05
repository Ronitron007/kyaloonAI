import { describe, expect, it } from 'vitest';
import { planBatch } from '../../src/llm/call-policy';
import type { CheckedCall } from '../../src/llm/validate-call';

function valid(id: string, role: 'server' | 'display' | 'human' | 'device'): CheckedCall {
  return { valid: true, tool_use_id: id, tool_index: 0, name: id, capability_kind: role, continuation: 'none', role, input: {} };
}
function invalid(id: string): CheckedCall {
  return { valid: false, tool_use_id: id, tool_index: 0, name: id, capability_kind: 'unknown', continuation: 'none', reason: 'unknown_tool', paths: [], input: {} };
}

describe('planBatch (spec 5.2)', () => {
  it('runs every valid server call in order and drops every other valid call', () => {
    expect(planBatch([valid('d1', 'display'), valid('s1', 'server'), valid('h1', 'human'), invalid('x'), valid('s2', 'server'), valid('v1', 'device')]))
      .toEqual({ server: ['s1', 's2'], wait: null, deliver: [], dropped: ['d1', 'h1', 'v1'], invalid: ['x'], continueModel: true });
  });

  it('with no server call, waits on the first human or device call and drops the rest', () => {
    expect(planBatch([valid('d1', 'display'), valid('v1', 'device'), valid('h1', 'human'), invalid('x')]))
      .toEqual({ server: [], wait: 'v1', deliver: [], dropped: ['d1', 'h1'], invalid: ['x'], continueModel: false });
  });

  it('delivers display calls and completes, or continues when an invalid call needs a correction', () => {
    expect(planBatch([valid('d1', 'display'), valid('d2', 'display')]))
      .toEqual({ server: [], wait: null, deliver: ['d1', 'd2'], dropped: [], invalid: [], continueModel: false });
    expect(planBatch([valid('d1', 'display'), invalid('x')]))
      .toEqual({ server: [], wait: null, deliver: ['d1'], dropped: [], invalid: ['x'], continueModel: true });
  });

  it('continues after invalid calls only, and completes with no call', () => {
    expect(planBatch([invalid('x')])).toEqual({ server: [], wait: null, deliver: [], dropped: [], invalid: ['x'], continueModel: true });
    expect(planBatch([])).toEqual({ server: [], wait: null, deliver: [], dropped: [], invalid: [], continueModel: false });
  });
});
