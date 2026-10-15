import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentTurnEndFrame } from '../../src/agent-contracts';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { callsReply } from '../llm/loop-kit';
import { settleTurns } from '../direct/kit';
import { CALL_A, RESULT_A } from '../contracts/samples';
import { DRIVING_RUN, buyingChat, deliveries, deviceResult, exchange, fresh, inChat, modelSaysDone, nextDelivery, phone, runningTask, startResult, taskOf, type RunningTask } from './kit';

afterEach(() => vi.restoreAllMocks());

const step = () => callsReply([{ name: 'browser_step', args: CALL_A }]);

async function quiet(ms = 150): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function stepRows(r: RunningTask) {
  return inChat(r.id, (ctx) => new CallLedger(ctx.storage).listAll().filter((row) => row.tool_name === 'browser_step'));
}

async function resultBlocksFor(r: RunningTask, tool_use_id: string): Promise<number> {
  return inChat(r.id, (ctx) => new ChatStore(ctx.storage).listMessages()
    .flatMap((m) => JSON.parse(m.content_json) as Array<{ type: string; tool_use_id?: string }>)
    .filter((b) => b.type === 'tool_result' && b.tool_use_id === tool_use_id).length);
}

describe('a replayed click (Notion review focus: reconnect and replay)', () => {
  it('a reconnect redispatches the open browser_step once, with pending true and the same tool_use_id, and issues no second call', async () => {
    const r = await runningTask([step]);
    const block = await nextDelivery(r.client);
    const [issued] = await stepRows(r);
    expect(r.calls).toHaveLength(1);

    r.client.ws.close(1000, 'bye');
    const again = await phone(r.id, r.user);
    await again.waitFor(() => deliveries(again).length > 0);
    await quiet();

    expect(deliveries(again)).toHaveLength(1);
    expect(deliveries(again)[0]).toMatchObject({ block: { id: block.id, name: 'browser_step', input: CALL_A }, pending: true });
    expect(await stepRows(r)).toEqual([expect.objectContaining({ tool_use_id: block.id, status: 'open', issued_at: issued?.issued_at })]);
    expect(r.calls).toHaveLength(1);
    expect(await inChat(r.id, (ctx) => new ChatStore(ctx.storage).getTurnRun(DRIVING_RUN))).toMatchObject({ status: 'waiting_frontend_tool', pending_tool_use_id: block.id });

    const ack = await exchange(again, deviceResult(r.task_id, block.id, RESULT_A), ['tool_result_ack', 'error']);
    expect(ack).toMatchObject({ disposition: 'accepted' });
    await vi.waitFor(() => expect(r.calls).toHaveLength(2), { timeout: 3000 });
    await settleTurns(r.id);
  });

  it('the same result sent twice closes the call once and resumes the run once', async () => {
    const r = await runningTask([step, step]);
    const first = await nextDelivery(r.client);
    const frame = deviceResult(r.task_id, first.id, RESULT_A);
    const accepted = await exchange(r.client, frame, ['tool_result_ack', 'error']);
    expect(accepted).toMatchObject({ disposition: 'accepted' });
    const second = await nextDelivery(r.client, 2);
    const closedOnce = (await stepRows(r)).find((row) => row.tool_use_id === first.id);
    const taskBefore = await taskOf(r.id, r.task_id);

    const resent = await exchange(r.client, frame, ['tool_result_ack', 'error']);
    const newSubmission = await exchange(r.client, { ...frame, turn_id: crypto.randomUUID() }, ['tool_result_ack', 'error']);
    await quiet();

    expect(resent).toMatchObject({ type: 'tool_result_ack', disposition: 'duplicate', result_seq: accepted['result_seq'] });
    expect(newSubmission).toMatchObject({ type: 'tool_result_ack', disposition: 'duplicate', result_seq: accepted['result_seq'] });
    expect((await stepRows(r)).find((row) => row.tool_use_id === first.id)).toEqual(closedOnce);
    expect(await resultBlocksFor(r, first.id)).toBe(1);
    expect(r.calls).toHaveLength(2);
    expect(deliveries(r.client)).toHaveLength(2);
    expect(await inChat(r.id, (ctx) => new ChatStore(ctx.storage).getTurnRun(DRIVING_RUN))).toMatchObject({ status: 'waiting_frontend_tool', pending_tool_use_id: second.id });
    expect(await taskOf(r.id, r.task_id)).toMatchObject({ status: 'running', step_count: taskBefore?.step_count, revision: taskBefore?.revision });
    const submissions = new Set([frame.turn_id, newSubmission['turn_id']]);
    expect(r.client.frames.filter((f) => f['type'] === 'turn_end' && submissions.has(String(f['turn_id'])))).toEqual([]);
    expect(r.client.frames.filter((f) => f['type'] === 'turn_end' && !AgentTurnEndFrame.safeParse(f).success)).toEqual([]);
  });
});

describe('turn_end on a repeat (review 2026-10-15 item 7)', () => {
  it('a repeated Start result sends no turn_end for the driving run', async () => {
    const r = await runningTask([step]);
    await nextDelivery(r.client);
    const before = r.client.frames.length;
    const resent = await exchange(r.client, startResult(r.task, DRIVING_RUN), ['tool_result_ack', 'error']);
    expect(resent).toMatchObject({ type: 'tool_result_ack', disposition: 'duplicate' });
    const late = await exchange(r.client, startResult(r.task, crypto.randomUUID()), ['tool_result_ack', 'error']);
    expect(late).toMatchObject({ type: 'tool_result_ack' });
    await quiet();
    expect(r.client.frames.slice(before).filter((f) => f['type'] === 'turn_end')).toEqual([]);
    await settleTurns(r.id);
  });

  it('a repeated user_msg on a negotiated socket gets a turn_end with a reason', async () => {
    const { id, user } = fresh();
    await buyingChat(id, user);
    const client = await phone(id, user);
    modelSaysDone();
    const msg = { type: 'user_msg', turn_id: crypto.randomUUID(), content: [{ type: 'text', text: 'hello' }] };
    client.send(msg);
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'turn_end' && f['turn_id'] === msg.turn_id));
    await settleTurns(id);
    const before = client.frames.length;
    client.send(msg);
    await client.waitFor(() => client.frames.slice(before).some((f) => f['type'] === 'turn_end'));
    const ends = client.frames.slice(before).filter((f) => f['type'] === 'turn_end');
    expect(ends).toEqual([expect.objectContaining({ turn_id: msg.turn_id, reason: 'completed' })]);
    expect(ends.filter((f) => !AgentTurnEndFrame.safeParse(f).success)).toEqual([]);
  });
});
