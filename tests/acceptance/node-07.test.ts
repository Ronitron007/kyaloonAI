import { afterEach, describe, expect, it, vi } from 'vitest';
import { abortAllDurableObjects, env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { parseContract } from '../../src/agent-contracts';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { A, T1, T2, answerFrame, chatId, mustConnect, principal, seedQuestion, settleTurns, sql, text } from '../direct/kit';
import { MCQ_INPUT, callsReply, queueReplies, textReply } from '../llm/loop-kit';

afterEach(() => vi.restoreAllMocks());

const SECRET = 'otp-492817-zz';

function stub(id: string) {
  return env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
}

describe('crash points (case 2)', () => {
  it('a crash after an external side effect and before its outcome never repeats the call', async () => {
    let fetches = 0;
    const hang = vi.fn(async () => { fetches += 1; return new Promise<Response>(() => {}); });
    queueReplies(() => callsReply([{ name: 'recommend_stack', args: { goal_id: 'sleep' } }]), () => textReply('done'));
    const id = chatId(1000);
    await seedOwned(id);
    const client = await mustConnect(id, principal(A));
    await client.resume(0);
    vi.spyOn(globalThis, 'fetch').mockImplementation(hang as never);
    client.send({ type: 'user_msg', turn_id: T1, content: [text('build me a sleep stack')] });
    await vi.waitFor(() => expect(fetches).toBe(1), { timeout: 4000 });
    await abortAllDurableObjects();
    await sql(id, (ctx) => ctx.storage.sql.exec(`UPDATE turn_runs SET lease_expires_at = 0 WHERE status = 'running'`));
    await runDurableObjectAlarm(stub(id));
    await settleTurns(id);
    const call = await sql(id, (ctx) => new CallLedger(ctx.storage).listAll().find((c) => c.tool_name === 'recommend_stack'));
    expect(call).toMatchObject({ outcome_kind: 'synthetic', outcome_cause: 'orphan_recovered' });
    expect(fetches).toBe(1);
  });

  it('a crash after an accepted answer and before the claim runs the continuation once', async () => {
    const ai = queueReplies(() => textReply('Great, sleep it is.'));
    const id = chatId(1001);
    await seedQuestion(id, A);
    const client = await mustConnect(id, principal(A));
    await client.resume(2);
    await runInDurableObject(stub(id), async (_, ctx) => { await ctx.storage.deleteAlarm(); });
    client.send(answerFrame(T2));
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'tool_result_ack'));
    await abortAllDurableObjects();
    await runDurableObjectAlarm(stub(id));
    await settleTurns(id);
    await runDurableObjectAlarm(stub(id));
    expect(ai).toHaveBeenCalledTimes(1);
  });

  it('a crash after the commit and before the ACK gives duplicate on retry, with no new run', async () => {
    vi.spyOn(env.AI, 'run').mockImplementation(() => new Promise(() => {}));
    const id = chatId(1002);
    await seedQuestion(id, A);
    const first = await mustConnect(id, principal(A));
    await first.resume(2);
    first.send(answerFrame(T2));
    await vi.waitFor(async () => expect(await sql(id, (ctx) => new CallLedger(ctx.storage).getReceipt(T2))).toBeDefined());
    await abortAllDurableObjects();
    const runsBefore = await sql(id, (ctx) => ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM turn_runs`).one()['c']);
    const second = await mustConnect(id, principal(A));
    await second.resume(2);
    second.send(answerFrame(T2));
    await second.waitFor(() => second.frames.some((f) => f['type'] === 'tool_result_ack'));
    expect(second.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'duplicate' });
    expect(await sql(id, (ctx) => ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM turn_runs`).one()['c'])).toBe(runsBefore);
  });

  it('a crash after the issued marker keeps the question wait and its card', async () => {
    const id = chatId(1003);
    await seedQuestion(id, A);
    await abortAllDurableObjects();
    const client = await mustConnect(id, principal(A));
    await client.resume(0, T1);
    expect(client.frames.find((f) => f['type'] === 'tool_use')).toMatchObject({ seq: 2, block: { name: 'show_multiple_choice_questions' } });
    expect(client.frames.find((f) => f['type'] === 'resume_complete')).toMatchObject({ turn: { turn_id: T1, status: 'waiting_input' } });
  });
});

describe('privacy of logs (case 21)', () => {
  it('no seeded secret reaches a log line in a whole tool loop', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error(`upstream said ${SECRET}`); });
    queueReplies(
      () => callsReply([{ name: 'lookup_supplement_facts', args: { query: SECRET } }, { name: 'recommend_stack', args: { goal_id: 'sleep', avoid: [SECRET] } }]),
      () => callsReply([{ name: 'get_chat_state', args: `{"${SECRET}":` }]),
      () => textReply(`I will not repeat ${SECRET}.`),
    );
    const id = chatId(1004);
    await seedOwned(id);
    const client = await mustConnect(id, principal(A));
    await client.resume(0);
    client.send({ type: 'user_msg', turn_id: T1, content: [text(`my code is ${SECRET}`)] });
    // The run starts after the socket frame lands. Wait for its end, or the check reads no log at all.
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'turn_end' && f['turn_id'] === T1), 8000);
    await settleTurns(id);
    expect(lines.some((line) => line.includes('tool_call_invalid'))).toBe(true);
    expect(lines.join('\n')).not.toContain(SECRET);
  });
});

describe('ordinary chat without negotiation (case 19)', () => {
  it('streams, asks, takes an answer and resumes with direct v1 frames only', async () => {
    queueReplies(
      () => callsReply([{ name: 'show_multiple_choice_questions', args: MCQ_INPUT }]),
      () => textReply('Sleep it is.'),
    );
    const id = chatId(1005);
    await seedOwned(id);
    const client = await mustConnect(id, principal(A));
    await client.resume(0);
    client.send({ type: 'user_msg', turn_id: T1, content: [text('help me pick')] });
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'turn_end' && f['turn_id'] === T1));
    const question = client.frames.find((f) => f['type'] === 'tool_use') as { block: { id: string } };
    client.send({ ...answerFrame(T2), tool_use_id: question.block.id, content: [{ type: 'tool_result', tool_use_id: question.block.id, content: [{ type: 'json', json: { answers: [{ question_text: 'What is your goal?', selected: ['Sleep'] }] } }] }] });
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'turn_end' && f['turn_id'] === T2));
    const controls = new Set(['session_ready', 'resume_begin', 'resume_complete']);
    for (const frame of client.frames) {
      if (controls.has(String(frame['type']))) continue;
      expect(parseContract('ChatServerFrame', frame).ok, JSON.stringify(frame)).toBe(true);
    }
    expect(client.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'accepted' });
  });
});

async function seedOwned(id: string): Promise<void> {
  await sql(id, (ctx) => new ChatStore(ctx.storage).initChatMeta(id, A, Date.now()));
}
