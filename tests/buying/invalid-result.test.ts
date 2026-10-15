import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallLedger } from '../../src/database/call-ledger';
import { callsReply } from '../llm/loop-kit';
import { settleTurns } from '../direct/kit';
import { CALL_A, CALL_D, RESULT_A, RESULT_D } from '../contracts/samples';
import { DRIVING_RUN, deviceResult, exchange, inChat, nextDelivery, runningTask, taskOf, type ModelCall, type RunningTask } from './kit';

afterEach(() => vi.restoreAllMocks());

const FIVE_ACTIONS = {
  ...RESULT_A,
  results: [0, 1, 2, 3, 4].map((index) => ({ index, type: 'click', ref: 4102, status: 'ok' })),
};
const UNKNOWN_STATUS = { ...RESULT_A, results: [{ ...RESULT_A.results[0], status: 'maybe' }, ...RESULT_A.results.slice(1)] };

async function waitForCalls(calls: ModelCall[], count: number): Promise<void> {
  await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(count), { timeout: 3000 });
}

const STEP = () => callsReply([{ name: 'browser_step', args: CALL_A }]);
const PAYMENT = { summary_line: 'Ready for you to pay', lines: [{ title: 'Example Whey 2 lb', quantity: 1, unit_price_inr: 2499, line_total_inr: 2499 }], total_inr: 2499 };
const PAY = () => callsReply([{ name: 'stop_at_payment', args: PAYMENT }]);

async function waiting(then: Array<() => ReadableStream<Uint8Array>> = []): Promise<{ r: RunningTask; tool_use_id: string }> {
  const r = await runningTask([STEP, ...then]);
  const block = await nextDelivery(r.client);
  return { r, tool_use_id: block.id };
}

async function rowOf(r: RunningTask, tool_use_id: string) {
  return inChat(r.id, (ctx) => new CallLedger(ctx.storage).get(tool_use_id));
}

async function expectInvalidResult(payload: unknown): Promise<RunningTask> {
  const { r, tool_use_id } = await waiting();
  const frame = deviceResult(r.task_id, tool_use_id, payload as Record<string, unknown>);
  const ack = await exchange(r.client, frame, ['tool_result_ack', 'error']);
  expect(ack).toMatchObject({ type: 'tool_result_ack', disposition: 'rejected', code: 'invalid_tool_result' });
  const closed = await rowOf(r, tool_use_id);
  expect(closed).toMatchObject({ status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'invalid_result' });
  expect(await exchange(r.client, frame, ['tool_result_ack', 'error'])).toMatchObject({ disposition: 'rejected', result_seq: ack['result_seq'] });
  expect(await rowOf(r, tool_use_id)).toEqual(closed);
  await waitForCalls(r.calls, 2);
  expect(r.calls[1]?.metadata['turn_id']).toBe(DRIVING_RUN);
  return r;
}

describe('invalid device results (spec 7.5, Notion test 5)', () => {
  it('a StepResult with 5 actions closes once as invalid_result with a rejected ACK and the run resumes', async () => {
    const r = await expectInvalidResult(FIVE_ACTIONS);
    await settleTurns(r.id);
  });

  it('a StepResult with an unknown action status closes once as invalid_result', async () => {
    const r = await expectInvalidResult(UNKNOWN_STATUS);
    await settleTurns(r.id);
  });

  it('the task stays running after an invalid result', async () => {
    const { r, tool_use_id } = await waiting([STEP]);
    await exchange(r.client, deviceResult(r.task_id, tool_use_id, FIVE_ACTIONS), ['tool_result_ack']);
    expect(await nextDelivery(r.client, 2)).toMatchObject({ name: 'browser_step' });
    expect((await taskOf(r.id, r.task_id))?.status).toBe('running');
  });

  it('an invalid stop_at_payment result keeps the task at_payment, and only stop_at_payment issues again', async () => {
    const r = await runningTask([PAY, STEP, PAY]);
    const block = await nextDelivery(r.client);
    expect((await taskOf(r.id, r.task_id))?.status).toBe('at_payment');
    const ack = await exchange(r.client, deviceResult(r.task_id, block.id, { outcome: 'maybe_paid' }), ['tool_result_ack', 'error']);
    expect(ack).toMatchObject({ disposition: 'rejected' });
    expect((await taskOf(r.id, r.task_id))?.status).toBe('at_payment');
    expect(await nextDelivery(r.client, 2)).toMatchObject({ name: 'stop_at_payment' });
    const steps = await inChat(r.id, (ctx) => new CallLedger(ctx.storage).listAll().filter((row) => row.tool_name === 'browser_step'));
    expect(steps).toEqual([expect.objectContaining({ status: 'closed', outcome_cause: 'no_running_task', issued_at: null })]);
    expect((await taskOf(r.id, r.task_id))?.status).toBe('at_payment');
    await settleTurns(r.id);
  });

  it('after an invalid stop_at_payment result, a read-only browser_step issues, the task stays at_payment and a click after it is refused (N14-D52)', async () => {
    const READ = () => callsReply([{ name: 'browser_step', args: CALL_D }]);
    const r = await runningTask([PAY, READ, STEP, PAY]);
    const pay = await nextDelivery(r.client);
    await exchange(r.client, deviceResult(r.task_id, pay.id, { outcome: 'maybe_paid' }), ['tool_result_ack', 'error']);
    const read = await nextDelivery(r.client, 2);
    expect(read).toMatchObject({ name: 'browser_step', input: CALL_D });
    expect((await taskOf(r.id, r.task_id))?.status).toBe('at_payment');
    const ack = await exchange(r.client, deviceResult(r.task_id, read.id, RESULT_D), ['tool_result_ack', 'error']);
    expect(ack).toMatchObject({ type: 'tool_result_ack', disposition: 'accepted' });
    expect(await nextDelivery(r.client, 3)).toMatchObject({ name: 'stop_at_payment' });
    const steps = await inChat(r.id, (ctx) => new CallLedger(ctx.storage).listAll().filter((row) => row.tool_name === 'browser_step'));
    expect(steps.map((row) => row.outcome_cause ?? null)).toEqual([null, 'no_running_task']);
    expect((await taskOf(r.id, r.task_id))?.status).toBe('at_payment');
    await settleTurns(r.id);
  });

  it('abort_task ends a task at_payment', async () => {
    const r = await runningTask([PAY, () => callsReply([{ name: 'abort_task', args: { code: 'site_blocked', reason: 'The payment page broke.' } }])]);
    const block = await nextDelivery(r.client);
    await exchange(r.client, deviceResult(r.task_id, block.id, { outcome: 'maybe_paid' }), ['tool_result_ack', 'error']);
    await waitForCalls(r.calls, 3);
    expect(await taskOf(r.id, r.task_id)).toMatchObject({ status: 'failed', failure_code: 'site_blocked' });
    await settleTurns(r.id);
  });

  it('an envelope failure keeps the call open', async () => {
    const { r, tool_use_id } = await waiting();
    const { agent: _agent, ...noAgent } = deviceResult(r.task_id, tool_use_id, RESULT_A);
    const reply = await exchange(r.client, noAgent, ['tool_result_ack', 'error']);
    expect(reply).toMatchObject({ type: 'error', code: 'invalid_frame' });
    expect(await rowOf(r, tool_use_id)).toMatchObject({ status: 'open' });
    expect((await taskOf(r.id, r.task_id))?.status).toBe('running');
  });
});
