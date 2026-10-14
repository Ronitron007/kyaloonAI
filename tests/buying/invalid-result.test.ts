import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallLedger } from '../../src/database/call-ledger';
import { callsReply } from '../llm/loop-kit';
import { settleTurns } from '../direct/kit';
import { CALL_A, RESULT_A } from '../contracts/samples';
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

/** A browser_step that waits on the phone. After its result the model sends `then`. */
async function waiting(then: Array<() => ReadableStream<Uint8Array>> = []): Promise<{ r: RunningTask; tool_use_id: string }> {
  const r = await runningTask([STEP, ...then]);
  const block = await nextDelivery(r.client);
  return { r, tool_use_id: block.id };
}

async function rowOf(r: RunningTask, tool_use_id: string) {
  return inChat(r.id, (ctx) => new CallLedger(ctx.storage).get(tool_use_id));
}

/** Notion test 5 follows spec 7.5: one invalid_result close, a rejected ACK, and the same run resumes. */
async function expectInvalidResult(payload: unknown): Promise<RunningTask> {
  const { r, tool_use_id } = await waiting();
  const frame = deviceResult(r.task_id, tool_use_id, payload as Record<string, unknown>);
  const ack = await exchange(r.client, frame, ['tool_result_ack', 'error']);
  expect(ack).toMatchObject({ type: 'tool_result_ack', disposition: 'rejected', code: 'invalid_tool_result' });
  const closed = await rowOf(r, tool_use_id);
  expect(closed).toMatchObject({ status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'invalid_result' });
  // The same frame again replays the stored rejection. The call closed once.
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
    // The resumed run issues the next device call, which needs a running task.
    expect(await nextDelivery(r.client, 2)).toMatchObject({ name: 'browser_step' });
    expect((await taskOf(r.id, r.task_id))?.status).toBe('running');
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
