import { describe, expect, it } from 'vitest';
import {
  decideAgentAgreement,
  decideDeliveryHandling,
  decideExecutorAuthorization,
  decideSubmission,
  deriveDeviceActivity,
  parseContract,
  submissionDigestInput,
  validateDeliveryCase,
  validateExecutorAuthorizationCase,
  validateNegotiationCase,
  validateSubmissionCase,
  type DeliveryCase,
  type ExecutorAuthorizationCase,
  type NegotiationCase,
  type SchemaName,
  type SubmissionCase,
} from '../../src/agent-contracts';
import { CALL_A, CONTRACTS, RESULT_A, SETTINGS, SPEC, TASK_ID, UUID_A, UUID_B, UUID_C } from './samples';

function errorsOf(name: SchemaName, value: unknown) {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
}

const OTHER = { ...CONTRACTS, hash: `sha256:${'e'.repeat(64)}` };
const HELLO = { protocol: 1, contracts: CONTRACTS, executor_id: UUID_B };
const DIGEST_1 = `sha256:${'1'.repeat(64)}`;
const DIGEST_2 = `sha256:${'2'.repeat(64)}`;

describe('negotiation (spec 9.1, I11)', () => {
  const server = { buying_enabled: true, contracts: CONTRACTS };

  it('the agent resume carries a hello, and the v1 resume refuses one', () => {
    expect(parseContract('AgentResume', { type: 'resume', last_seq: 3, agent: HELLO }).ok).toBe(true);
    expect(parseContract('DirectResume', { type: 'resume', last_seq: 3, agent: HELLO }).ok).toBe(false);
    expect(parseContract('AgentClientFrame', { type: 'resume', last_seq: 3, agent: HELLO }).ok).toBe(true);
  });

  it('ready needs an exact name, major and hash match', () => {
    expect(decideAgentAgreement({ server, hello: HELLO })).toEqual({ advertised: true, agreement: { status: 'ready', contracts: CONTRACTS }, device_calls: true });
    expect(decideAgentAgreement({ server, hello: { ...HELLO, contracts: OTHER } })).toEqual({
      advertised: true,
      agreement: { status: 'contract_mismatch', contracts: CONTRACTS },
      device_calls: false,
    });
    expect(decideAgentAgreement({ server, hello: { ...HELLO, contracts: { ...CONTRACTS, major: 2 } } }).agreement?.status).toBe('contract_mismatch');
  });

  it('an unknown agent protocol fails negotiation but keeps the socket frame valid', () => {
    expect(parseContract('AgentHello', { ...HELLO, protocol: 2 }).ok).toBe(true);
    expect(decideAgentAgreement({ server, hello: { ...HELLO, protocol: 2 } }).agreement?.status).toBe('contract_mismatch');
  });

  it('a disabled environment advertises nothing, and a client without hello gets nothing', () => {
    expect(decideAgentAgreement({ server: { ...server, buying_enabled: false }, hello: HELLO })).toEqual({ advertised: false, agreement: null, device_calls: false });
    expect(decideAgentAgreement({ server })).toEqual({ advertised: true, agreement: null, device_calls: false });
  });

  it('a task pinned to another hash, or a native mismatch, stops device calls', () => {
    expect(decideAgentAgreement({ server, hello: HELLO, pinned: OTHER }).device_calls).toBe(false);
    expect(decideAgentAgreement({ server, hello: HELLO, native: OTHER }).device_calls).toBe(false);
  });

  it('a case with the wrong decision fails I11', () => {
    const wrong: NegotiationCase = { server, hello: { ...HELLO, contracts: OTHER }, decision: { advertised: true, agreement: { status: 'ready', contracts: CONTRACTS }, device_calls: true } };
    expect(validateNegotiationCase(wrong)).toEqual([
      { code: 'context_mismatch', path: '/decision/agreement', rule: 'I11' },
      { code: 'context_mismatch', path: '/decision/device_calls', rule: 'I11' },
    ]);
    expect(parseContract('NegotiationCase', { ...wrong, decision: decideAgentAgreement(wrong) }).ok).toBe(true);
  });

  it('the buying resume_complete carries the agreement and the task', () => {
    const done = { type: 'resume_complete', replayed_through: 9, resume_seq: 8, turn: null, agent: { status: 'ready', contracts: CONTRACTS }, task: null };
    expect(parseContract('AgentResumeComplete', done).ok).toBe(true);
    const { task: _task, ...noTask } = done;
    expect(parseContract('AgentResumeComplete', noTask).ok).toBe(false);
    expect(parseContract('AgentServerFrame', done).ok).toBe(true);
  });
});

describe('executor authorization (spec 9.2, 10.1, I12)', () => {
  const base: ExecutorAuthorizationCase = {
    action: 'submit_result',
    submitter: { owner: true, buying_ready: true, executor_id: UUID_B, connection_id: UUID_C },
    call: { phase: 'device', state: 'pending', granted: true },
    binding: { executor_id: UUID_B, connection_id: UUID_C },
    original_executor_id: UUID_B,
    decision: 'allow',
  };

  it('only the bound executor and connection may answer a pending device call', () => {
    expect(decideExecutorAuthorization(base)).toBe('allow');
    expect(decideExecutorAuthorization({ ...base, submitter: { ...base.submitter, executor_id: UUID_A } })).toBe('deny');
    expect(decideExecutorAuthorization({ ...base, submitter: { ...base.submitter, connection_id: UUID_A } })).toBe('deny');
    expect(decideExecutorAuthorization({ ...base, submitter: { ...base.submitter, owner: false } })).toBe('deny');
  });

  it('a late report for a closed call checks the original executor only', () => {
    const closed = { ...base, call: { ...base.call, state: 'closed' as const }, binding: null };
    expect(decideExecutorAuthorization({ ...closed, submitter: { ...base.submitter, connection_id: UUID_A } })).toBe('allow');
    expect(decideExecutorAuthorization({ ...closed, submitter: { ...base.submitter, executor_id: UUID_A } })).toBe('deny');
  });

  it('any buying-ready owner may cancel a Start before the grant, and only the executor after it', () => {
    const start = { ...base, action: 'cancel_start' as const, call: { phase: 'start' as const, state: 'pending' as const, granted: false }, binding: null };
    expect(decideExecutorAuthorization({ ...start, submitter: { ...base.submitter, executor_id: UUID_A } })).toBe('allow');
    expect(decideExecutorAuthorization({ ...start, submitter: { ...base.submitter, buying_ready: false } })).toBe('deny');
    const granted = { ...start, call: { ...start.call, granted: true }, binding: base.binding };
    expect(decideExecutorAuthorization({ ...granted, submitter: { ...base.submitter, executor_id: UUID_A } })).toBe('deny');
    expect(decideExecutorAuthorization(granted)).toBe('allow');
  });

  it('a case with the wrong decision fails I12', () => {
    expect(validateExecutorAuthorizationCase({ ...base, submitter: { ...base.submitter, executor_id: UUID_A } })).toEqual([
      { code: 'context_mismatch', path: '/decision', rule: 'I12' },
    ]);
  });
});

describe('submission idempotency (spec 10.1, I13)', () => {
  const base: SubmissionCase = {
    submission: { turn_id: UUID_C, digest: DIGEST_1 },
    stored: null,
    turn_id_taken: false,
    call: { state: 'pending', accepted_digest: null, late_digest: null },
    payload_valid: true,
    decision: { ack: 'accepted', error: null, new_row: true, receipt: true },
  };
  const none = { new_row: false, receipt: false };

  it('decides each row of the admission table', () => {
    expect(decideSubmission(base)).toEqual({ ack: 'accepted', error: null, new_row: true, receipt: true });
    expect(decideSubmission({ ...base, payload_valid: false })).toEqual({ ack: 'rejected', error: 'invalid_tool_result', new_row: true, receipt: true });
    expect(decideSubmission({ ...base, stored: { digest: DIGEST_1, ack: 'accepted' } })).toEqual({ ack: 'duplicate', error: null, ...none });
    expect(decideSubmission({ ...base, stored: { digest: DIGEST_1, ack: 'duplicate' } })).toEqual({ ack: 'duplicate', error: null, ...none });
    expect(decideSubmission({ ...base, stored: { digest: DIGEST_1, ack: 'late_recorded' } })).toEqual({ ack: 'late_recorded', error: null, ...none });
    expect(decideSubmission({ ...base, stored: { digest: DIGEST_1, ack: 'rejected' } })).toEqual({ ack: 'rejected', error: 'invalid_tool_result', ...none });
    expect(decideSubmission({ ...base, stored: { digest: DIGEST_2, ack: 'accepted' } })).toEqual({ ack: null, error: 'turn_conflict', ...none });
    expect(decideSubmission({ ...base, turn_id_taken: true })).toEqual({ ack: null, error: 'turn_conflict', ...none });
    const accepted = { ...base, call: { state: 'accepted' as const, accepted_digest: DIGEST_1, late_digest: null } };
    expect(decideSubmission(accepted)).toEqual({ ack: 'duplicate', error: null, new_row: false, receipt: true });
    expect(decideSubmission({ ...accepted, submission: { turn_id: UUID_A, digest: DIGEST_2 } })).toEqual({ ack: null, error: 'result_conflict', ...none });
    const late = { ...base, call: { state: 'closed_by_server' as const, accepted_digest: null, late_digest: null } };
    expect(decideSubmission(late)).toEqual({ ack: 'late_recorded', error: null, new_row: true, receipt: true });
    expect(decideSubmission({ ...late, call: { ...late.call, late_digest: DIGEST_1 } })).toEqual({ ack: 'late_recorded', error: null, new_row: false, receipt: true });
    expect(decideSubmission({ ...late, call: { ...late.call, late_digest: DIGEST_2 } })).toEqual({ ack: null, error: 'result_conflict', ...none });
    expect(decideSubmission({ ...late, payload_valid: false })).toEqual({ ack: 'rejected', error: 'invalid_tool_result', ...none });
  });

  it('a case with the wrong decision fails I13', () => {
    expect(validateSubmissionCase({ ...base, stored: { digest: DIGEST_2, ack: 'accepted' } })).toEqual([
      { code: 'context_mismatch', path: '/decision/ack', rule: 'I13' },
      { code: 'context_mismatch', path: '/decision/error', rule: 'I13' },
      { code: 'context_mismatch', path: '/decision/new_row', rule: 'I13' },
      { code: 'context_mismatch', path: '/decision/receipt', rule: 'I13' },
    ]);
  });

  it('the digest input excludes the submission id and the connection', () => {
    const frame = (turnId: string, executor: string) => ({
      type: 'tool_result' as const,
      turn_id: turnId,
      tool_use_id: 'toolu_a',
      agent: { task_id: TASK_ID, executor_id: executor },
      content: [{ type: 'tool_result' as const, tool_use_id: 'toolu_a', content: [{ type: 'json' as const, json: RESULT_A }] }] as const,
    });
    const first = submissionDigestInput(frame(UUID_A, UUID_B.toUpperCase()));
    expect(first).toBe(submissionDigestInput(frame(UUID_C, UUID_B)));
    expect(first.startsWith('{"executor_id":"7c9e6679-7425-40de-944b-e07fc1f90ae7","result":{')).toBe(true);
  });
});

describe('device delivery (spec 9.3, 10.3, I14)', () => {
  const base: DeliveryCase = { source: 'live', pending: false, ledger: null, decision: { handling: 'execute', reason: null } };

  it('decides each phone row of the recovery matrix', () => {
    expect(decideDeliveryHandling({ ...base, source: 'history' })).toEqual({ handling: 'display_only', reason: null });
    expect(decideDeliveryHandling(base)).toEqual({ handling: 'execute', reason: null });
    const ledger = { receipt: true, result: false, same_process: true, input_matches: true };
    expect(decideDeliveryHandling({ ...base, ledger })).toEqual({ handling: 'attach', reason: null });
    expect(decideDeliveryHandling({ ...base, pending: true, ledger: { ...ledger, result: true } })).toEqual({ handling: 'resend_cached', reason: null });
    expect(decideDeliveryHandling({ ...base, pending: true, ledger: { ...ledger, same_process: false } })).toEqual({ handling: 'observe_unknown', reason: null });
    expect(decideDeliveryHandling({ ...base, pending: true })).toEqual({ handling: 'observe_unknown', reason: 'recovery_without_receipt' });
    expect(decideDeliveryHandling({ ...base, ledger: { ...ledger, input_matches: false } })).toEqual({ handling: 'conflict', reason: null });
  });

  it('a case that executes history fails I14', () => {
    expect(validateDeliveryCase({ ...base, source: 'history' })).toEqual([{ code: 'context_mismatch', path: '/decision/handling', rule: 'I14' }]);
  });

  const delivery = {
    type: 'tool_use',
    seq: 7,
    block: { type: 'tool_use', id: 'toolu_a', name: 'browser_step', input: CALL_A },
    agent: { task_id: TASK_ID, executor_id: UUID_B, connection_id: UUID_C, contracts: CONTRACTS },
  };

  it('a device delivery names a device tool with a valid input', () => {
    expect(parseContract('DeviceDelivery', delivery).ok).toBe(true);
    expect(parseContract('DeviceDelivery', { ...delivery, pending: true }).ok).toBe(true);
    expect(errorsOf('DeviceDelivery', { ...delivery, block: { ...delivery.block, name: 'render_products' } })).toContainEqual(
      { code: 'context_mismatch', path: '/block/name', rule: 'I14' },
    );
    expect(errorsOf('DeviceDelivery', { ...delivery, block: { ...delivery.block, input: { status_line: 'x', actions: [] } } })).toContainEqual(
      { code: 'out_of_bounds', path: '/block/input/actions', rule: 'shape.BrowserStep.actions' },
    );
  });

  it('a plain tool_use frame never carries a device call, and replay is display only', () => {
    const { agent: _agent, ...plain } = delivery;
    expect(errorsOf('AgentToolUseFrame', plain)).toContainEqual({ code: 'context_mismatch', path: '/block/name', rule: 'I14' });
    const card = { type: 'tool_use', seq: 3, block: { type: 'tool_use', id: 'toolu_c', name: 'render_products', input: { products: [{ id: 'p1' }] } }, replay: true };
    expect(parseContract('AgentToolUseFrame', card).ok).toBe(true);
    expect(parseContract('AgentServerFrame', card).ok).toBe(true);
    expect(parseContract('ChatServerFrame', card).ok).toBe(false);
  });

  it('device activity uses the status_line and never the raw input', () => {
    expect(deriveDeviceActivity({ type: 'tool_use', id: 'toolu_a', name: 'browser_step', input: CALL_A }, 'running')).toEqual({
      type: 'agent_activity',
      tool_use_id: 'toolu_a',
      name: 'browser_step',
      label: CALL_A.status_line,
      status: 'running',
    });
    const payment = { summary_line: 'Ready for you to pay', lines: [{ title: 'Whey', quantity: 1, unit_price_inr: 2499, line_total_inr: 2499 }], total_inr: 2499 };
    expect(deriveDeviceActivity({ type: 'tool_use', id: 'toolu_p', name: 'stop_at_payment', input: payment }, 'complete').label).toBe('Ready for you to pay');
    expect(deriveDeviceActivity({ type: 'tool_use', id: 'toolu_x', name: 'browser_step', input: {} }, 'error').label).toBe('Working in the store');
  });
});

describe('frames and directions (spec 9.2, 9.3, 10.1)', () => {
  it('heartbeat and abort go app to Worker only; cancel_step and queued go Worker to app only', () => {
    expect(parseContract('AgentClientFrame', { type: 'heartbeat', task_id: TASK_ID }).ok).toBe(true);
    expect(parseContract('AgentServerFrame', { type: 'heartbeat', task_id: TASK_ID }).ok).toBe(false);
    expect(parseContract('AgentClientFrame', { type: 'abort', turn_id: UUID_A }).ok).toBe(true);
    expect(parseContract('AgentServerFrame', { type: 'abort', turn_id: UUID_A }).ok).toBe(false);
    expect(parseContract('AgentServerFrame', { type: 'cancel_step', task_id: TASK_ID, tool_use_id: 'toolu_a' }).ok).toBe(true);
    expect(parseContract('AgentClientFrame', { type: 'cancel_step', task_id: TASK_ID, tool_use_id: 'toolu_a' }).ok).toBe(false);
    expect(parseContract('AgentServerFrame', { type: 'queued', turn_id: UUID_A, position: 1 }).ok).toBe(true);
    expect(parseContract('AgentServerFrame', { type: 'queued', turn_id: UUID_A, position: 0 }).ok).toBe(false);
  });

  it('the negotiated client union refuses render_ack', () => {
    expect(parseContract('AgentClientFrame', { type: 'render_ack', tool_use_id: 'toolu_a' }).ok).toBe(false);
  });

  it('task_start and task_start_granted carry the target, settings and hash', () => {
    const request = { type: 'task_start', request_id: UUID_A, task_id: TASK_ID, tool_use_id: 'toolu_s', executor_id: UUID_B, contracts: CONTRACTS, target_id: 't1', settings: SETTINGS };
    expect(parseContract('AgentClientFrame', request).ok).toBe(true);
    const granted = { ...request, type: 'task_start_granted', connection_id: UUID_C, expires_at: 1_790_000_600_000, replayed: false };
    expect(parseContract('AgentServerFrame', granted).ok).toBe(true);
    expect(parseContract('TaskStartRequest', { ...request, settings: { ...SETTINGS, max_total_inr: 100_000.01 } }).ok).toBe(false);
  });

  it('an ACK has code exactly when it is rejected', () => {
    const ack = { type: 'tool_result_ack', turn_id: UUID_C, tool_use_id: 'toolu_a', disposition: 'accepted', result_seq: 12 };
    expect(parseContract('ToolResultAck', ack).ok).toBe(true);
    expect(errorsOf('ToolResultAck', { ...ack, code: 'invalid_tool_result' })).toEqual([{ code: 'unknown_key', path: '/code', rule: 'shape.ToolResultAck.code' }]);
    expect(errorsOf('ToolResultAck', { ...ack, disposition: 'rejected', result_seq: null })).toEqual([{ code: 'invalid_type', path: '/code', rule: 'shape.ToolResultAck.code' }]);
    expect(parseContract('ToolResultAck', { ...ack, disposition: 'rejected', result_seq: null, code: 'invalid_tool_result' }).ok).toBe(true);
  });

  it('buying error frames add the buying codes and the echo fields', () => {
    expect(parseContract('BuyingErrorFrame', { type: 'error', code: 'task_busy', message: 'Another task is running.', request_id: UUID_A }).ok).toBe(true);
    expect(parseContract('AgentServerFrame', { type: 'error', code: 'executor_mismatch', message: 'This phone does not run the task.', task_id: TASK_ID }).ok).toBe(true);
    expect(parseContract('BuyingErrorFrame', { type: 'error', code: 'nope', message: 'x' }).ok).toBe(false);
  });

  it('task_state and the buying turn_end follow spec 9.3', () => {
    const task = {
      task_id: TASK_ID, revision: 1, contracts: CONTRACTS, status: 'created', spec: SPEC, settings: null, step_count: 0,
      active_run_id: null, executor: null, pending: { tool_use_id: 'toolu_s', name: 'start_purchase_task', phase: 'start', expires_at: 1_790_000_600_000 },
    };
    expect(parseContract('TaskStateFrame', { type: 'task_state', task }).ok).toBe(true);
    expect(parseContract('AgentServerFrame', { type: 'turn_end', turn_id: UUID_A, seq: 9, resume_seq: 8, reason: 'waiting_tool' }).ok).toBe(true);
    expect(parseContract('AgentTurnEndFrame', { type: 'turn_end', turn_id: UUID_A, seq: 9, resume_seq: 8, reason: 'paused' }).ok).toBe(false);
  });
});
