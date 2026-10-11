import { describe, expect, it } from 'vitest';
import { SERVER_UNKNOWN_NOTE, validateServerToolResult } from '../../src/agent-contracts';
import { NOTES, invalidInputNote, renderSyntheticForModel, synthesizeResult } from '../../src/llm/server-outcomes';

const STEP = { status_line: 'Adding the pack to the cart', actions: [{ type: 'click', ref: 4102 }, { type: 'click', ref: 4120 }] };
const NOW = Date.parse('2026-10-04T09:00:00Z');

describe('synthetic outcomes follow node 06 section 7.4', () => {
  it('every cause gives a result that passes validateServerToolResult', () => {
    const cases = [
      { tool_name: 'browser_step', call_input: STEP, cause: 'no_response', issued: true },
      { tool_name: 'browser_step', call_input: STEP, cause: 'orphan_recovered', issued: true },
      { tool_name: 'browser_step', call_input: STEP, cause: 'cancel_timeout', issued: true },
      { tool_name: 'browser_step', call_input: STEP, cause: 'invalid_result', issued: true },
      { tool_name: 'browser_step', call_input: STEP, cause: 'dropped_parallel', issued: false },
      { tool_name: 'browser_step', call_input: STEP, cause: 'no_running_task', issued: false },
      { tool_name: 'browser_step', call_input: STEP, cause: 'executor_unavailable', issued: true },
      { tool_name: 'browser_step', call_input: STEP, cause: 'executor_unavailable', issued: false },
      { tool_name: 'browser_step', call_input: { actions: 'bad' }, cause: 'invalid_input', issued: false },
      { tool_name: 'show_multiple_choice_questions', call_input: {}, cause: 'no_response', issued: true },
      { tool_name: 'show_multiple_choice_questions', call_input: {}, cause: 'invalid_result', issued: true },
      { tool_name: 'search_products', call_input: {}, cause: 'orphan_recovered', issued: true },
      { tool_name: 'render_products', call_input: {}, cause: 'dropped_parallel', issued: false },
    ] as const;
    for (const c of cases) {
      const result = synthesizeResult({ tool_use_id: 'tu_4_0', ...c, now: NOW });
      expect(validateServerToolResult({ name: c.tool_name, input: c.call_input }, result), `${c.tool_name} ${c.cause}`).toEqual([]);
    }
  });

  it('an issued browser_step that the executor never answered is unknown with no_response', () => {
    const result = synthesizeResult({ tool_use_id: 'tu_4_0', tool_name: 'browser_step', call_input: STEP, cause: 'executor_unavailable', issued: true, now: NOW });
    expect(result.results?.map((r) => [r.status, r.reason])).toEqual([['outcome_unknown', 'no_response'], ['outcome_unknown', 'no_response']]);
  });

  it('a result echoes the target_id of a navigate by target, and nothing for a URL or selector form', () => {
    const urlStep = { status_line: 'Opening the cart', actions: [{ type: 'click', selector: 'a.cart' }, { type: 'navigate', url: 'https://blinkit.com/cart' }] };
    const byUrl = synthesizeResult({ tool_use_id: 'tu_4_0', tool_name: 'browser_step', call_input: urlStep, cause: 'no_response', issued: true, now: NOW });
    expect(byUrl.results).toEqual([
      { index: 0, type: 'click', status: 'outcome_unknown', reason: 'no_response' },
      { index: 1, type: 'navigate', status: 'outcome_unknown', reason: 'no_response' },
    ]);
    expect(validateServerToolResult({ name: 'browser_step', input: urlStep }, byUrl)).toEqual([]);
    const targetStep = { status_line: 'Opening the store', actions: [{ type: 'navigate', target_id: 't1' }] };
    const byTarget = synthesizeResult({ tool_use_id: 'tu_4_1', tool_name: 'browser_step', call_input: targetStep, cause: 'no_response', issued: true, now: NOW });
    expect(byTarget.results).toEqual([{ index: 0, type: 'navigate', target_id: 't1', status: 'outcome_unknown', reason: 'no_response' }]);
    expect(validateServerToolResult({ name: 'browser_step', input: targetStep }, byTarget)).toEqual([]);
  });

  it('a result echoes ref for the ref form and target_id for navigate or new_tab by target, and nothing else (release 4 spec 6.2)', () => {
    const forms = {
      status_line: 'Opening the store',
      actions: [
        { type: 'hover', ref: 3 },
        { type: 'click', x: 10, y: 20 },
        { type: 'press_key', key: 'Enter', selector: 'input.pin' },
        { type: 'new_tab', target_id: 't1' },
      ],
    };
    const result = synthesizeResult({ tool_use_id: 'tu_4_2', tool_name: 'browser_step', call_input: forms, cause: 'no_response', issued: true, now: NOW });
    expect(result.results).toStrictEqual([
      { index: 0, type: 'hover', ref: 3, status: 'outcome_unknown', reason: 'no_response' },
      { index: 1, type: 'click', status: 'outcome_unknown', reason: 'no_response' },
      { index: 2, type: 'press_key', status: 'outcome_unknown', reason: 'no_response' },
      { index: 3, type: 'new_tab', target_id: 't1', status: 'outcome_unknown', reason: 'no_response' },
    ]);
    expect(validateServerToolResult({ name: 'browser_step', input: forms }, result)).toEqual([]);
    const byUrl = { status_line: 'Opening a tab', actions: [{ type: 'new_tab', url: 'https://blinkit.com/' }] };
    const unsent = synthesizeResult({ tool_use_id: 'tu_4_3', tool_name: 'browser_step', call_input: byUrl, cause: 'dropped_parallel', issued: false, now: NOW });
    expect(unsent.results).toStrictEqual([{ index: 0, type: 'new_tab', status: 'not_run', reason: 'not_sent' }]);
    expect(validateServerToolResult({ name: 'browser_step', input: byUrl }, unsent)).toEqual([]);
  });

  it('an expired human wait says that no answer arrived', () => {
    const result = synthesizeResult({ tool_use_id: 'tu_4_0', tool_name: 'show_multiple_choice_questions', call_input: {}, cause: 'no_response', issued: true, now: NOW });
    expect(result.note).toBe(NOTES.human_no_response);
    expect(result.note).not.toBe(SERVER_UNKNOWN_NOTE);
  });

  it('the invalid-input note names declared paths only and stays within 500 units', () => {
    const note = invalidInputNote(Array.from({ length: 200 }, (_, i) => `/questions/${i}/options`));
    expect(note.length).toBeLessThanOrEqual(500);
    expect(note.startsWith('Not run. The call input is not valid at /questions/0/options')).toBe(true);
  });

  it('the model reads a browser_step outcome as a [last] section and any other outcome as its note', () => {
    const step = synthesizeResult({ tool_use_id: 'tu_4_0', tool_name: 'browser_step', call_input: STEP, cause: 'no_response', issued: true, now: NOW });
    expect(renderSyntheticForModel(step, 'browser_step')).toMatch(/^\[last\]/);
    const search = synthesizeResult({ tool_use_id: 'tu_4_1', tool_name: 'search_products', call_input: {}, cause: 'orphan_recovered', issued: true, now: NOW });
    expect(renderSyntheticForModel(search, 'search_products')).toBe(NOTES.server_orphan);
  });
});
