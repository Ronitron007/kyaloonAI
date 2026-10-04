import { describe, expect, it } from 'vitest';
import {
  getCapabilityContract,
  parseContract,
  validateControlResult,
  validateToolResultForCall,
  type PageSnapshot,
  type PersistedCall,
  type SchemaName,
} from '../../src/agent-contracts';
import { CALL_A, CONTRACTS, EXAMPLE_A, RESULT_A, SETTINGS, SPEC, TASK_ID, UUID_A, UUID_B, UUID_C } from './samples';

function errorsOf(name: SchemaName, value: unknown) {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
}

const PAGE: PageSnapshot = {
  observation: EXAMPLE_A.split('\n').slice(0, 12).join('\n'),
  stage: 'product',
  url: 'https://shop.example/p/whey',
  tab: { index: 0, count: 1 },
  signals: { cart_count: 1, price_inr: 2499, out_of_stock: false },
  observation_meta: { format: 1, truncated: false, omitted_items: 0 },
};

const HANDOFF = { status_line: 'Asking you to sign in', kind: 'login', reason: 'The store needs your account.' } as const;

describe('control tool schemas (spec 8)', () => {
  it('start_purchase_task takes the strict empty object', () => {
    expect(parseContract('StartPurchaseTaskInput', {}).ok).toBe(true);
    expect(errorsOf('StartPurchaseTaskInput', { task_id: TASK_ID })).toEqual([{ code: 'unknown_key', path: '', rule: 'shape.StartPurchaseTaskInput.$' }]);
  });

  it('confirm_listing bounds the evidence and the observed strings', () => {
    expect(parseContract('ConfirmListingInput', { status_line: 'Checking the pack', verdict: 'exact', evidence: 'Title says 2 lb', observed: { pack: '2 lb' } }).ok).toBe(true);
    expect(parseContract('ConfirmListingInput', { status_line: 'x', verdict: 'exact', evidence: '' }).ok).toBe(false);
    expect(parseContract('ConfirmListingInput', { status_line: 'x', verdict: 'exact', evidence: 'e', observed: { seller: '' } }).ok).toBe(false);
  });

  it('request_handoff: approval exactly for kind approval, host exactly for outside_host', () => {
    expect(parseContract('RequestHandoffInput', HANDOFF).ok).toBe(true);
    expect(errorsOf('RequestHandoffInput', { ...HANDOFF, kind: 'approval' })).toContainEqual({ code: 'invalid_type', path: '/approval', rule: 'shape.RequestHandoffInput.approval' });
    expect(errorsOf('RequestHandoffInput', { ...HANDOFF, approval: 'substitute' })).toContainEqual({ code: 'unknown_key', path: '/approval', rule: 'shape.RequestHandoffInput.approval' });
    expect(errorsOf('RequestHandoffInput', { ...HANDOFF, kind: 'outside_host' })).toContainEqual({ code: 'invalid_type', path: '/host', rule: 'shape.RequestHandoffInput.host' });
    expect(parseContract('RequestHandoffInput', { ...HANDOFF, kind: 'outside_host', host: 'pay.example' }).ok).toBe(true);
    expect(errorsOf('RequestHandoffInput', { ...HANDOFF, host: 'pay.example' })).toContainEqual({ code: 'unknown_key', path: '/host', rule: 'shape.RequestHandoffInput.host' });
  });

  it('request_handoff: target_ref for cart_cta, stuck and a commit-method approval only', () => {
    expect(errorsOf('RequestHandoffInput', { ...HANDOFF, kind: 'cart_cta' })).toContainEqual({ code: 'invalid_type', path: '/target_ref', rule: 'shape.RequestHandoffInput.target_ref' });
    expect(parseContract('RequestHandoffInput', { ...HANDOFF, kind: 'stuck', target_ref: 12 }).ok).toBe(true);
    expect(parseContract('RequestHandoffInput', { ...HANDOFF, kind: 'approval', approval: 'commit_method_selected', target_ref: 9 }).ok).toBe(true);
    expect(errorsOf('RequestHandoffInput', { ...HANDOFF, kind: 'approval', approval: 'commit_method_selected' })).toContainEqual(
      { code: 'invalid_type', path: '/target_ref', rule: 'shape.RequestHandoffInput.target_ref' },
    );
    expect(errorsOf('RequestHandoffInput', { ...HANDOFF, target_ref: 3 })).toContainEqual({ code: 'unknown_key', path: '/target_ref', rule: 'shape.RequestHandoffInput.target_ref' });
  });

  it('stop_at_payment bounds the lines and the money', () => {
    const line = { title: 'Example Whey 2 lb', quantity: 1, unit_price_inr: 2499, line_total_inr: 2499 };
    const input = { summary_line: 'Ready for you to pay', lines: [line], total_inr: 2548, fees_inr: 49 };
    expect(parseContract('StopAtPaymentInput', input).ok).toBe(true);
    expect(parseContract('StopAtPaymentInput', { ...input, lines: Array.from({ length: 11 }, () => line) }).ok).toBe(false);
    expect(parseContract('StopAtPaymentInput', { ...input, lines: [{ ...line, quantity: 6 }] }).ok).toBe(false);
    expect(parseContract('StopAtPaymentInput', { ...input, total_inr: 2548.555 }).ok).toBe(false);
    expect(parseContract('StopAtPaymentInput', { ...input, coupon: '' }).ok).toBe(false);
  });

  it('abort_task codes and reasons follow spec 8.5', () => {
    expect(parseContract('AbortTaskInput', { code: 'price_over_cap', reason: 'Every store is above the cap.' }).ok).toBe(true);
    expect(parseContract('AbortTaskInput', { code: 'internal_error', reason: 'x' }).ok).toBe(false);
    expect(parseContract('AbortTaskResult', { task_status: 'failed', code: 'site_blocked' }).ok).toBe(true);
  });

  it('every buying tool has a registry row with its schemas', () => {
    expect(getCapabilityContract('start_purchase_task')).toMatchObject({ role: 'human', release: 'buying_v1', result: 'StartPurchaseTaskResult' });
    for (const name of ['confirm_listing', 'request_handoff', 'stop_at_payment']) {
      expect(getCapabilityContract(name)).toMatchObject({ role: 'device', continuation: 'same_run', wait: { kind: 'heartbeat', ms: 1_800_000 } });
    }
    expect(getCapabilityContract('abort_task')).toMatchObject({ role: 'server', input: 'AbortTaskInput', result: 'AbortTaskResult' });
  });
});

describe('control results (I10)', () => {
  const phone = { source: 'phone', tool_use_id: 'toolu_1' } as const;

  it('auto_accepted is legal only for an exact verdict', () => {
    const input = { status_line: 'Checking the pack', verdict: 'different_pack', evidence: 'Shows 1 lb' } as const;
    expect(validateControlResult('confirm_listing', input, { ...phone, decision: 'auto_accepted' })).toEqual([{ code: 'context_mismatch', path: '/decision', rule: 'I10' }]);
    expect(validateControlResult('confirm_listing', input, { ...phone, decision: 'user_accepted' })).toEqual([]);
    expect(validateControlResult('confirm_listing', { ...input, verdict: 'exact' }, { ...phone, decision: 'auto_accepted' })).toEqual([]);
  });

  it('a handoff outcome must fit its kind, and resolved returns a page', () => {
    expect(validateControlResult('request_handoff', HANDOFF, { ...phone, outcome: 'approved', user_ms: 10 })).toContainEqual({ code: 'context_mismatch', path: '/outcome', rule: 'I10' });
    expect(validateControlResult('request_handoff', HANDOFF, { ...phone, outcome: 'resolved', user_ms: 10 })).toContainEqual({ code: 'context_mismatch', path: '/page', rule: 'I10' });
    expect(validateControlResult('request_handoff', HANDOFF, { ...phone, outcome: 'resolved', user_ms: 10, page: PAGE })).toEqual([]);
    expect(validateControlResult('request_handoff', HANDOFF, { ...phone, outcome: 'cancelled', user_ms: 0 })).toEqual([]);
  });

  it('host_approved appears exactly for an approved outside_host and equals the host', () => {
    const input = { ...HANDOFF, kind: 'outside_host', host: 'pay.example' } as const;
    expect(validateControlResult('request_handoff', input, { ...phone, outcome: 'approved', user_ms: 5, host_approved: 'pay.example' })).toEqual([]);
    expect(validateControlResult('request_handoff', input, { ...phone, outcome: 'approved', user_ms: 5 })).toContainEqual({ code: 'context_mismatch', path: '/host_approved', rule: 'I10' });
    expect(validateControlResult('request_handoff', input, { ...phone, outcome: 'approved', user_ms: 5, host_approved: 'evil.example' })).toContainEqual(
      { code: 'context_mismatch', path: '/host_approved', rule: 'I10' },
    );
    expect(validateControlResult('request_handoff', input, { ...phone, outcome: 'declined', user_ms: 5, host_approved: 'pay.example' })).toContainEqual(
      { code: 'context_mismatch', path: '/host_approved', rule: 'I10' },
    );
  });

  it('confirmation appears exactly with confirmation_seen and has stage confirmation', () => {
    const input = { summary_line: 'Ready for you to pay', lines: [{ title: 'Whey', quantity: 1, unit_price_inr: 2499, line_total_inr: 2499 }], total_inr: 2499 };
    expect(validateControlResult('stop_at_payment', input, { ...phone, outcome: 'confirmation_seen' })).toContainEqual({ code: 'context_mismatch', path: '/confirmation', rule: 'I10' });
    expect(validateControlResult('stop_at_payment', input, { ...phone, outcome: 'confirmation_seen', confirmation: PAGE })).toContainEqual(
      { code: 'context_mismatch', path: '/confirmation/stage', rule: 'I10' },
    );
    expect(validateControlResult('stop_at_payment', input, { ...phone, outcome: 'user_says_ordered', confirmation: PAGE })).toContainEqual(
      { code: 'context_mismatch', path: '/confirmation', rule: 'I10' },
    );
    expect(validateControlResult('stop_at_payment', input, { ...phone, outcome: 'abandoned' })).toEqual([]);
  });

  it('a started result must match its grant', () => {
    const grant = { request_id: UUID_A, executor_id: UUID_B, target_id: 't1', settings: SETTINGS, contracts: CONTRACTS };
    const started = { ...phone, status: 'started', contracts: CONTRACTS, settings: SETTINGS, target_id: 't1', page: PAGE } as const;
    expect(validateControlResult('start_purchase_task', {}, started, { grant, spec: SPEC })).toEqual([]);
    expect(validateControlResult('start_purchase_task', {}, started, { spec: SPEC })).toContainEqual({ code: 'context_mismatch', path: '/status', rule: 'I10' });
    expect(validateControlResult('start_purchase_task', {}, { ...started, target_id: 't2' }, { grant, spec: SPEC })).toContainEqual(
      { code: 'context_mismatch', path: '/target_id', rule: 'I10' },
    );
    expect(validateControlResult('start_purchase_task', {}, { ...started, settings: { ...SETTINGS, max_total_inr: 4000 } }, { grant, spec: SPEC })).toContainEqual(
      { code: 'context_mismatch', path: '/settings', rule: 'I10' },
    );
    const offScope = { ...PAGE, url: 'https://other.example/p/whey', observation: PAGE.observation.replace('host="shop.example"', 'host="other.example"') };
    expect(validateControlResult('start_purchase_task', {}, { ...started, page: offScope }, { grant, spec: SPEC })).toContainEqual(
      { code: 'context_mismatch', path: '/page/url', rule: 'I10' },
    );
  });
});

describe('result admission (spec 10.1)', () => {
  const mcqCall: PersistedCall = {
    tool_use_id: 'toolu_q',
    name: 'show_multiple_choice_questions',
    input: { title: 'Diet', questions: [{ question_text: 'Diet?', options: ['veg', 'non-veg'] }] },
  };
  const mcqFrame = (json: unknown, outer = 'toolu_q') => ({
    type: 'tool_result',
    turn_id: UUID_C,
    tool_use_id: outer,
    content: [{ type: 'tool_result', tool_use_id: outer, content: [{ type: 'json', json }] }],
  });
  const stepCall: PersistedCall = { tool_use_id: 'toolu_a', name: 'browser_step', input: CALL_A, task_id: TASK_ID, executor_id: UUID_B, contracts: CONTRACTS };
  const stepFrame = (json: unknown, agent = { task_id: TASK_ID, executor_id: UUID_B }) => ({
    type: 'tool_result',
    turn_id: UUID_C,
    tool_use_id: 'toolu_a',
    agent,
    content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: [{ type: 'json', json }] }],
  });

  it('accepts a valid MCQ answer and a valid step result', () => {
    expect(validateToolResultForCall(mcqFrame({ answers: [{ question_text: 'Diet?', selected: ['veg'] }] }), mcqCall).ok).toBe(true);
    expect(validateToolResultForCall(stepFrame(RESULT_A), stepCall).ok).toBe(true);
  });

  it('checks the MCQ answer against the persisted card (I02) under the payload pointer', () => {
    const result = validateToolResultForCall(mcqFrame({ answers: [{ question_text: 'Diet?', selected: ['vegan'] }] }), mcqCall);
    expect(result).toEqual({ ok: false, stage: 'payload', errors: [{ code: 'context_mismatch', path: '/content/0/content/0/json/answers/0/selected/0', rule: 'I02' }] });
  });

  it('a phone cannot send a data-tool result, a display ack or another call', () => {
    const search: PersistedCall = { tool_use_id: 'toolu_q', name: 'search_products', input: {} };
    expect(validateToolResultForCall(mcqFrame({ answers: [] }), search)).toEqual({ ok: false, stage: 'identity', errors: [{ code: 'context_mismatch', path: '/tool_use_id', rule: 'I01' }] });
    const display: PersistedCall = { tool_use_id: 'toolu_q', name: 'render_products', input: { products: [{ id: 'p1' }] } };
    expect(validateToolResultForCall(mcqFrame({ answers: [] }), display).ok).toBe(false);
    expect(validateToolResultForCall(mcqFrame({ answers: [{ question_text: 'Diet?', selected: [] }] }, 'toolu_other'), mcqCall)).toEqual({
      ok: false,
      stage: 'identity',
      errors: [{ code: 'context_mismatch', path: '/tool_use_id', rule: 'I01' }],
    });
  });

  it('a buying result needs agent, and an MCQ result must not have one', () => {
    expect(validateToolResultForCall({ ...mcqFrame({ answers: [{ question_text: 'Diet?', selected: [] }] }), agent: { task_id: TASK_ID, executor_id: UUID_B } }, mcqCall).ok).toBe(false);
    const { agent: _agent, ...noAgent } = stepFrame(RESULT_A);
    expect(validateToolResultForCall(noAgent, stepCall).ok).toBe(false);
  });

  it('a phone cannot forge a server result or another executor', () => {
    const forged = { source: 'server', tool_use_id: 'toolu_a', cause: 'no_response', note: 'Outcome unknown. Observe before any action.', created_at: '2026-10-04T09:00:00Z' };
    expect(validateToolResultForCall(stepFrame(forged), stepCall).ok).toBe(false);
    expect(validateToolResultForCall(stepFrame(RESULT_A, { task_id: TASK_ID, executor_id: UUID_A }), stepCall)).toEqual({
      ok: false,
      stage: 'identity',
      errors: [{ code: 'context_mismatch', path: '/agent/executor_id', rule: 'I12' }],
    });
    expect(validateToolResultForCall(stepFrame(RESULT_A, { task_id: 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2G', executor_id: UUID_B }), stepCall)).toEqual({
      ok: false,
      stage: 'identity',
      errors: [{ code: 'context_mismatch', path: '/agent/task_id', rule: 'I01' }],
    });
  });

  it('the payload tool id must match the call (I01)', () => {
    expect(validateToolResultForCall(stepFrame({ ...RESULT_A, tool_use_id: 'toolu_other' }), stepCall)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([{ code: 'context_mismatch', path: '/content/0/content/0/json/tool_use_id', rule: 'I01' }]),
    });
  });

  it('checks the step result against the persisted call (I04) under the payload pointer', () => {
    const shorter: PersistedCall = { ...stepCall, input: { ...CALL_A, actions: CALL_A.actions.slice(0, 2) } };
    expect(validateToolResultForCall(stepFrame(RESULT_A), shorter)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([{ code: 'context_mismatch', path: '/content/0/content/0/json/results', rule: 'I04' }]),
    });
  });

  it('refuses a frame over 64 KiB', () => {
    const padded = { ...mcqFrame({ answers: [{ question_text: 'Diet?', selected: [] }] }), turn_id: UUID_C };
    const big = { ...padded, content: [{ ...padded.content[0], content: [{ type: 'json', json: { answers: [{ question_text: 'x'.repeat(70_000), selected: [] }] } }] }] };
    expect(validateToolResultForCall(big, mcqCall).ok).toBe(false);
  });
});
