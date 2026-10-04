import { describe, expect, it } from 'vitest';
import {
  SERVER_UNKNOWN_NOTE,
  STATUS_REASONS,
  getCapabilityContract,
  parseContract,
  validateBrowserStepForTask,
  validateResultOrder,
  validateServerToolResult,
  validateStepResultForCall,
  type ActionResult,
  type BrowserStep,
  type SchemaName,
} from '../../src/agent-contracts';
import { CALL_A, CALL_B, NOW, RESULT_A, RESULT_B, SPEC } from './samples';

function errorsOf(name: SchemaName, value: unknown) {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
}

const step = (...actions: unknown[]) => ({ status_line: 'Working on the cart', actions });

describe('actions (spec 7.2)', () => {
  it('accepts one example of each of the 12 action types', () => {
    const actions: unknown[] = [
      { type: 'click', ref: 3, expect: { kind: 'cart_count_delta', delta: 1 } },
      { type: 'input_text', ref: 4, text: '560001', expect: { kind: 'value_equals', ref: 4, value: '560001' } },
      { type: 'select_option', ref: 5, option_text: '2 lb' },
      { type: 'scroll', direction: 'down', screens: 1.5 },
      { type: 'scroll', ref: 9 },
      { type: 'scroll_to_text', text: 'Reviews' },
      { type: 'navigate', target_id: 't1' },
      { type: 'go_back' },
      { type: 'switch_tab', index: 2 },
      { type: 'wait_for', text_visible: 'Added', timeout_ms: 2000 },
      { type: 'wait_for', url_contains: '/cart', timeout_ms: 100 },
      { type: 'wait_for', ref_gone: 7, timeout_ms: 5000 },
      { type: 'extract', query: 'delivery date' },
      { type: 'screenshot' },
      { type: 'answer_dialog', accept: false },
      { type: 'answer_dialog', accept: true, text: 'yes' },
    ];
    for (const action of actions) expect(parseContract('Action', action)).toMatchObject({ ok: true });
  });

  it('scroll takes a direction or a ref, never both, and no screens with a ref', () => {
    expect(parseContract('Action', { type: 'scroll', direction: 'down', ref: 4 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'scroll', ref: 4, screens: 1 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'scroll', direction: 'down', screens: 0 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'scroll', direction: 'down', screens: 6 }).ok).toBe(false);
  });

  it('wait_for takes exactly one condition and 100..5,000 ms', () => {
    expect(parseContract('Action', { type: 'wait_for', text_visible: 'a', url_contains: 'b', timeout_ms: 500 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'wait_for', timeout_ms: 500 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'wait_for', text_visible: 'a', timeout_ms: 99 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'wait_for', text_visible: 'a', timeout_ms: 5001 }).ok).toBe(false);
  });

  it('answer_dialog text comes only with accept true', () => {
    expect(parseContract('Action', { type: 'answer_dialog', accept: false, text: 'x' }).ok).toBe(false);
  });

  it('an unknown action type reports invalid_type at the action', () => {
    expect(errorsOf('BrowserStep', step({ type: 'search', query: 'whey' }))).toEqual([
      { code: 'invalid_type', path: '/actions/0', rule: 'shape.BrowserStep.actions' },
    ]);
  });

  it('a bad field inside a known action reports that field', () => {
    expect(errorsOf('BrowserStep', step({ type: 'click', ref: 0 }))).toEqual([
      { code: 'out_of_bounds', path: '/actions/0/ref', rule: 'shape.BrowserStep.actions.ref' },
    ]);
  });

  it('bounds the action text fields', () => {
    expect(parseContract('Action', { type: 'input_text', ref: 1, text: 'x'.repeat(201) }).ok).toBe(false);
    expect(parseContract('Action', { type: 'extract', query: 'x'.repeat(301) }).ok).toBe(false);
    expect(parseContract('Action', { type: 'switch_tab', index: 3 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'screenshot', full_page: true }).ok).toBe(false);
    expect(parseContract('Expect', { kind: 'cart_count_delta', delta: 0 }).ok).toBe(false);
    expect(parseContract('Expect', { kind: 'cart_count_delta', delta: -5 }).ok).toBe(true);
    expect(parseContract('Expect', { kind: 'cart_count_delta', delta: 6 }).ok).toBe(false);
  });
});

describe('browser_step batches (I03)', () => {
  it('navigation sits last and answer_dialog sits first', () => {
    expect(errorsOf('BrowserStep', step({ type: 'go_back' }, { type: 'click', ref: 3 }))).toContainEqual(
      { code: 'invalid_format', path: '/actions/0', rule: 'I03' },
    );
    expect(errorsOf('BrowserStep', step({ type: 'click', ref: 3 }, { type: 'answer_dialog', accept: false }))).toContainEqual(
      { code: 'invalid_format', path: '/actions/1', rule: 'I03' },
    );
    expect(parseContract('BrowserStep', step({ type: 'answer_dialog', accept: false }, { type: 'click', ref: 3 }, { type: 'navigate', target_id: 't1' })).ok).toBe(true);
  });

  it('a batch has 1..4 actions with one screenshot and one extract at most', () => {
    expect(errorsOf('BrowserStep', step(...Array.from({ length: 5 }, () => ({ type: 'click', ref: 1 }))))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions', rule: 'shape.BrowserStep.actions' },
    );
    expect(errorsOf('BrowserStep', step({ type: 'screenshot' }, { type: 'screenshot' }))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions/1', rule: 'I03' },
    );
    expect(errorsOf('BrowserStep', step({ type: 'extract', query: 'a' }, { type: 'extract', query: 'b' }))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions/1', rule: 'I03' },
    );
    expect(parseContract('BrowserStep', { status_line: 'x'.repeat(61), actions: [{ type: 'go_back' }] }).ok).toBe(false);
  });

  it('a navigate target must be in the pinned task spec (I08)', () => {
    const navigate: BrowserStep = { status_line: 'Opening the store', actions: [{ type: 'navigate', target_id: 't9' }] };
    expect(validateBrowserStepForTask(navigate, SPEC)).toEqual([{ code: 'context_mismatch', path: '/actions/0/target_id', rule: 'I08' }]);
    expect(validateBrowserStepForTask({ ...navigate, actions: [{ type: 'navigate', target_id: 't1' }] }, SPEC)).toEqual([]);
  });
});

describe('action results (spec 7.3)', () => {
  const result = (fields: Partial<ActionResult>) => ({ index: 0, type: 'click', ref: 3, status: 'ok', ...fields });

  it('the reason map lists the spec pairs', () => {
    expect(STATUS_REASONS.ok).toEqual(['re_resolved']);
    expect(STATUS_REASONS.commit_blocked).toContain('order_dialog');
    expect(STATUS_REASONS.outcome_unknown).toContain('recovery_without_receipt');
    expect(STATUS_REASONS.not_run).not.toContain('recovery_without_receipt');
  });

  it('a reason must belong to its status, and only ok may omit it', () => {
    expect(parseContract('ActionResult', result({})).ok).toBe(true);
    expect(errorsOf('ActionResult', result({ status: 'not_run' }))).toContainEqual({ code: 'invalid_type', path: '/reason', rule: 'I04' });
    expect(errorsOf('ActionResult', result({ status: 'ok', reason: 'no_change' }))).toContainEqual({ code: 'invalid_format', path: '/reason', rule: 'I04' });
  });

  it('ref_hint comes with re_resolved, may come with covered, and nowhere else', () => {
    expect(errorsOf('ActionResult', result({ reason: 're_resolved' }))).toContainEqual({ code: 'invalid_type', path: '/ref_hint', rule: 'I04' });
    expect(parseContract('ActionResult', result({ reason: 're_resolved', ref_hint: 4 })).ok).toBe(true);
    expect(parseContract('ActionResult', result({ status: 'not_run', reason: 'covered', ref_hint: 9 })).ok).toBe(true);
    expect(errorsOf('ActionResult', result({ status: 'no_effect', reason: 'no_change', ref_hint: 9 }))).toContainEqual(
      { code: 'unknown_key', path: '/ref_hint', rule: 'I04' },
    );
  });

  it('a click cannot report timeout; a wait can', () => {
    expect(errorsOf('ActionResult', result({ status: 'timeout', reason: 'deadline' }))).toContainEqual({ code: 'invalid_format', path: '/status', rule: 'I04' });
    expect(parseContract('ActionResult', { index: 0, type: 'wait_for', status: 'timeout', reason: 'wait_expired' }).ok).toBe(true);
  });

  it('detail is one code-owned line of at most 200 units', () => {
    expect(parseContract('ActionResult', result({ detail: 'clicked after one retry' })).ok).toBe(true);
    expect(parseContract('ActionResult', result({ detail: 'x'.repeat(201) })).ok).toBe(false);
  });
});

describe('execution order (I05)', () => {
  const r = (status: ActionResult['status'], reason?: ActionResult['reason']): ActionResult => ({
    index: 0,
    type: 'click',
    ref: 1,
    status,
    ...(reason === undefined ? {} : { reason }),
  });

  it('an ok prefix, one stopping result and an after_* suffix pass', () => {
    expect(validateResultOrder([r('ok'), r('no_effect', 'expect_failed'), r('not_run', 'after_failure')])).toEqual([]);
    expect(validateResultOrder([r('ok'), r('aborted', 'user_stop'), r('aborted', 'user_stop')])).toEqual([]);
  });

  it('after_* cannot be index 0', () => {
    expect(validateResultOrder([r('not_run', 'after_failure')])).toEqual([{ code: 'invalid_format', path: '/results/0/reason', rule: 'I05' }]);
  });

  it('two stopping results fail', () => {
    expect(validateResultOrder([r('no_effect', 'no_change'), r('commit_blocked', 'cart_cta')])).toEqual([
      { code: 'invalid_format', path: '/results/1', rule: 'I05' },
    ]);
  });

  it('recovery may report several unknown outcomes after a durable ok prefix', () => {
    expect(validateResultOrder([r('ok'), r('outcome_unknown', 'app_restarted'), r('outcome_unknown', 'app_restarted')])).toEqual([]);
    expect(validateResultOrder([r('outcome_unknown', 'recovery_without_receipt'), r('outcome_unknown', 'recovery_without_receipt')])).toEqual([]);
  });

  it('an ok after a stop fails', () => {
    expect(validateResultOrder([r('not_run', 'covered'), r('ok')])).toEqual([{ code: 'invalid_format', path: '/results/1', rule: 'I05' }]);
  });
});

describe('step results (spec 7.3)', () => {
  it('the spec example A passes against its call', () => {
    expect(parseContract('StepResult', RESULT_A).ok).toBe(true);
    expect(validateStepResultForCall(CALL_A, RESULT_A)).toEqual([]);
    expect(validateStepResultForCall(CALL_B, RESULT_B)).toEqual([]);
  });

  it('results echo the call: count, type, ref and target_id (I04)', () => {
    expect(validateStepResultForCall({ ...CALL_A, actions: CALL_A.actions.slice(0, 2) }, RESULT_A)).toContainEqual(
      { code: 'context_mismatch', path: '/results', rule: 'I04' },
    );
    const otherRef: BrowserStep = { ...CALL_A, actions: [{ type: 'click', ref: 4102 }, { type: 'click', ref: 9999 }, { type: 'click', ref: 4125 }] };
    expect(validateStepResultForCall(otherRef, RESULT_A)).toContainEqual({ code: 'context_mismatch', path: '/results/1/ref', rule: 'I04' });
    const otherType: BrowserStep = { ...CALL_A, actions: [{ type: 'click', ref: 4102 }, { type: 'scroll', ref: 4120 }, { type: 'click', ref: 4125 }] };
    expect(validateStepResultForCall(otherType, RESULT_A)).toContainEqual({ code: 'context_mismatch', path: '/results/1/type', rule: 'I04' });
  });

  it('a result index must equal its position (I04)', () => {
    const swapped = { ...RESULT_A, results: [RESULT_A.results[1], RESULT_A.results[0], RESULT_A.results[2]] };
    expect(errorsOf('StepResult', swapped)).toContainEqual({ code: 'context_mismatch', path: '/results/0/index', rule: 'I04' });
  });

  it('rejected comes exactly with empty results (I04)', () => {
    expect(errorsOf('StepResult', { ...RESULT_A, results: [] })).toContainEqual({ code: 'context_mismatch', path: '/rejected', rule: 'I04' });
    expect(errorsOf('StepResult', { ...RESULT_A, rejected: { reason: 'invalid_call' } })).toContainEqual(
      { code: 'context_mismatch', path: '/rejected', rule: 'I04' },
    );
  });

  it('a step result from the phone cannot claim the server source', () => {
    expect(parseContract('StepResult', { ...RESULT_A, source: 'server' }).ok).toBe(false);
  });

  it('tab index stays below tab count', () => {
    const { source: _s, tool_use_id: _t, results: _r, timings: _m, ...snapshot } = RESULT_A;
    expect(parseContract('PageSnapshot', { ...snapshot, observation: '' , withheld: 'user_control', signals: {} }).ok).toBe(true);
    expect(errorsOf('PageSnapshot', { ...snapshot, observation: '', withheld: 'user_control', signals: {}, tab: { index: 1, count: 1 } }))
      .toContainEqual({ code: 'context_mismatch', path: '/tab/index', rule: 'I06' });
  });
});

describe('server outcomes (spec 7.4)', () => {
  const unknown = (reason: string) => CALL_A.actions.map((action, index) => ({
    index,
    type: action.type,
    ref: (action as { ref: number }).ref,
    status: 'outcome_unknown',
    reason,
  }));
  const server = (cause: string, extra: Record<string, unknown> = {}) => ({
    source: 'server',
    tool_use_id: 'toolu_a',
    cause,
    note: SERVER_UNKNOWN_NOTE,
    created_at: NOW,
    ...extra,
  });

  it('no_response gives one unknown outcome per action with the cause as reason', () => {
    const value = server('no_response', { results: unknown('no_response') });
    expect(parseContract('ServerToolResult', value).ok).toBe(true);
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, value as never)).toEqual([]);
  });

  it('missing actions or a wrong note fail', () => {
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('no_response', { results: unknown('no_response').slice(0, 1) }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/results', rule: 'I04' });
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('no_response', { results: unknown('no_response'), note: 'All good.' }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/note', rule: 'I04' });
  });

  it('the invalid-result note may carry the prefix', () => {
    const value = server('invalid_result', { results: unknown('invalid_result'), note: `The phone result was invalid. ${SERVER_UNKNOWN_NOTE}` });
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, value as never)).toEqual([]);
  });

  it('dropped_parallel marks every action not_run/not_sent', () => {
    const notSent = CALL_A.actions.map((action, index) => ({ index, type: action.type, ref: (action as { ref: number }).ref, status: 'not_run', reason: 'not_sent' }));
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('dropped_parallel', { results: notSent, note: 'Not sent.' }) as never)).toEqual([]);
  });

  it('invalid_input and no_targets have no results; no_targets only for Start', () => {
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('invalid_input', { note: 'The call input was invalid.' }) as never)).toEqual([]);
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('invalid_input', { results: unknown('no_response') }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/results', rule: 'I04' });
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('no_targets', { note: 'No targets.' }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/cause', rule: 'I04' });
  });

  it('executor_unavailable reports no_response for an issued call and not_sent for an unsent call', () => {
    const notSent = CALL_A.actions.map((action, index) => ({ index, type: action.type, ref: (action as { ref: number }).ref, status: 'not_run', reason: 'not_sent' }));
    const note = 'The phone was not available.';
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: unknown('no_response'), note }) as never)).toEqual([]);
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: notSent, note }) as never)).toEqual([]);
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: unknown('deadline'), note }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/results/0/reason', rule: 'I04' });
    const mixed = [unknown('no_response')[0], ...notSent.slice(1)];
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: mixed, note }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/results/1/status', rule: 'I04' });
  });

  it('the fixed unknown note binds device calls only', () => {
    const questions = { title: 'Pick one', questions: [{ question_text: 'Goal?', options: ['Sleep', 'Energy'] }] };
    const note = 'No answer arrived before the deadline.';
    expect(validateServerToolResult({ name: 'show_multiple_choice_questions', input: questions }, server('no_response', { note }) as never)).toEqual([]);
    expect(validateServerToolResult({ name: 'confirm_listing', input: {} }, server('no_response', { note }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/note', rule: 'I04' });
  });

  it('browser_step is a device capability in the registry', () => {
    expect(getCapabilityContract('browser_step')).toMatchObject({ role: 'device', input: 'BrowserStep', result: 'StepResult', continuation: 'same_run' });
  });
});
