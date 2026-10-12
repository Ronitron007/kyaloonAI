import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { HUMAN_INPUT_TOOL_NAMES } from '../../src/llm/tool_specs';
import { LEGACY_DATA_TOOL_NAMES } from '../../src/wire/public-content';
import { T1, T2, A, B, chatId, principal, first, Client, connect, mustConnect, sql, seedOwned, settleTurns, aiOff, text, seedQuestion, answerFrame } from './kit';
import { queueReplies, textReply } from '../llm/loop-kit';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('direct accept', () => {
  it('sends session_ready first, and nothing else before the resume', async () => {
    const client = await mustConnect(chatId(1), principal(A));
    await client.waitFor(() => client.frames.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.types()).toEqual(['session_ready']);
    expect(client.frames[0]).toMatchObject({ protocol: 1, connection_id: expect.any(String), expires_at: expect.any(Number) });
  });

  it('refuses another user on a claimed chat with 404, and an expired token with 401', async () => {
    await seedOwned(chatId(2), A, []);
    expect((await connect(chatId(2), principal(B))).status).toBe(404);
    expect((await connect(chatId(2), principal(A, -1))).status).toBe(401);
  });

  it('refuses a fourth open socket of the same owner with 429', async () => {
    for (let i = 0; i < 3; i++) await mustConnect(chatId(3), principal(A));
    expect((await connect(chatId(3), principal(A))).status).toBe(429);
  });

  it('sends chat_meta of a fork right after session_ready', async () => {
    await seedOwned(chatId(4), A, [{ seq: 1, role: 'user', content: [text('q')], turn_id: T1 }]);
    const client = await mustConnect(chatId(4), principal(A), { title: 'Sleep' });
    await client.waitFor(() => client.frames.length >= 2);
    expect(client.types()).toEqual(['session_ready', 'chat_meta']);
    expect(client.frames[1]).toMatchObject({ chat_id: chatId(4), title: 'Sleep', version: 1 });
  });
});

describe('direct resume', () => {
  it('gives an empty replay and not_found for an unclaimed chat', async () => {
    const client = await mustConnect(chatId(10), principal(A));
    await client.resume(0, T1);
    expect(client.frames.slice(1)).toEqual([
      { type: 'resume_begin', after_seq: 0 },
      { type: 'resume_complete', replayed_through: 0, resume_seq: 0, turn: { turn_id: T1, status: 'not_found' } },
    ]);
  });

  it('clamps the cursor to the stable boundary and replays the unfinished turn', async () => {
    await seedOwned(chatId(11), A, [
      { seq: 1, role: 'user', content: [text('q1')], turn_id: T1 },
      { seq: 2, role: 'assistant', content: [text('a1')] },
      { seq: 3, role: 'user', content: [text('q2')], turn_id: T2 },
      { seq: 4, role: 'assistant', content: [text('partial')] },
    ]);
    await sql(chatId(11), (ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, attempt_count, created_at, updated_at)
         VALUES (?, ?, ?, 'completed', 'none', 1, 1, 1), (?, ?, ?, 'running', 'none', 1, ?, ?)`,
        T1, A, chatId(11), T2, A, chatId(11), Date.now(), Date.now(),
      );
    });
    const client = await mustConnect(chatId(11), principal(A));
    await client.resume(4, T2);
    expect(client.frames.slice(1)).toEqual([
      { type: 'resume_begin', after_seq: 2 },
      { type: 'block_end', seq: 3, block: text('q2') },
      { type: 'block_end', seq: 4, block: text('partial') },
      { type: 'resume_complete', replayed_through: 4, resume_seq: 2, turn: { turn_id: T2, status: 'running' } },
    ]);
  });

  it('sends invalid_cursor for a cursor past the end of the chat', async () => {
    await seedOwned(chatId(12), A, [{ seq: 1, role: 'user', content: [text('q')], turn_id: T1 }]);
    const client = await mustConnect(chatId(12), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    client.send({ type: 'resume', last_seq: 99 });
    await client.waitFor(() => client.types().includes('error'));
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'invalid_cursor' });
  });

  it('refuses a message before the resume', async () => {
    const client = await mustConnect(chatId(13), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    client.send({ type: 'user_msg', turn_id: T1, content: [text('hi')] });
    await client.waitFor(() => client.types().includes('error'));
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'resume_pending', turn_id: T1 });
  });
});

describe('direct user_msg', () => {
  it('claims an unclaimed chat, echoes the row, and makes one run and one charge', async () => {
    aiOff();
    const id = chatId(20);
    const client = await mustConnect(id, principal(A));
    await client.resume();
    client.send({ type: 'user_msg', turn_id: T1, content: [text('best omega-3?')] });
    await client.waitFor(() => client.frames.some((frame) => frame['type'] === 'block_end'));
    await settleTurns(id);
    const stored = await sql(id, (ctx) => ({
      owner: String(ctx.storage.sql.exec('SELECT owner_user_id FROM chat_meta').one()['owner_user_id']),
      runs: Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_runs').one()['c']),
    }));
    expect(stored).toEqual({ owner: A, runs: 1 });
    expect(client.frames.find((frame) => frame['type'] === 'block_end')).toEqual({ type: 'block_end', seq: 1, block: text('best omega-3?') });
    const chats = await env.USER_DO.get(env.USER_DO.idFromName(A)).listChats();
    expect(chats.map((chat) => chat.chat_id)).toContain(id);
  });

  it('gives the model the ids of the mentioned products and categories', async () => {
    const ai = queueReplies(() => textReply('ok'));
    const id = chatId(24);
    const client = await mustConnect(id, principal(A));
    await client.resume();
    const whey = { id: '3f2b8c1e-5d4a-4b7e-9c2f-1a2b3c4d5e6f', type: 'product', label: 'Example Whey' };
    const creatine = { id: 'creatine', type: 'category', label: 'Creatine' };
    client.send({ type: 'user_msg', turn_id: T1, content: [text('Is @Example Whey better than @Creatine?'), { type: 'mentions', v: 1, items: [whey, creatine, whey] }] });
    await client.waitFor(() => client.frames.some((frame) => frame['type'] === 'block_end'));
    await settleTurns(id);
    const input = ai.mock.calls[0]?.[1] as { messages: Array<{ role: string; content: unknown }> };
    const user = input.messages.find((message) => message.role === 'user')?.content as Array<{ type: 'text'; text: string }>;
    expect(user.slice(0, 2)).toEqual([
      { type: 'text', text: 'Is @Example Whey better than @Creatine?' },
      {
        type: 'text',
        text: '<mentions>\n[{"type":"product","id":"3f2b8c1e-5d4a-4b7e-9c2f-1a2b3c4d5e6f","label":"Example Whey"},{"type":"category","id":"creatine","label":"Creatine"}]\n</mentions>',
      },
    ]);
  });

  it('evicts the sockets of other users when a message claims the chat', async () => {
    aiOff();
    const id = chatId(21);
    const owner = await mustConnect(id, principal(A));
    const other = await mustConnect(id, principal(B));
    await owner.resume();
    await other.resume();
    owner.send({ type: 'user_msg', turn_id: T1, content: [text('mine')] });
    await other.waitFor(() => other.closeCode !== null);
    await owner.waitFor(() => owner.frames.some((frame) => frame['type'] === 'block_end'));
    await settleTurns(id);
    expect(other.closeCode).toBe(4403);
    expect(other.frames.some((frame) => frame['type'] === 'block_end')).toBe(false);
  });

  it('an exact retry makes no second run or charge', async () => {
    aiOff();
    const id = chatId(22);
    const client = await mustConnect(id, principal(A));
    await client.resume();
    const terminals = () => client.frames.filter((frame) => frame['type'] === 'turn_end' && frame['resume_seq'] !== undefined).length;
    client.send({ type: 'user_msg', turn_id: T1, content: [text('hi')] });
    await client.waitFor(() => terminals() === 1);
    await settleTurns(id);
    client.send({ type: 'user_msg', turn_id: T1, content: [text('hi')] });
    await client.waitFor(() => terminals() === 2);
    const runs = await sql(id, (ctx) => Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_runs').one()['c']));
    // User A also has charges from other tests in this file, so count only the key of this chat.
    const charges = await runInDurableObject(env.USER_DO.get(env.USER_DO.idFromName(A)), async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_charges WHERE key = ?', `${id}:${T1}`).one()['c']));
    expect({ runs, charges }).toEqual({ runs: 1, charges: 1 });
  });

  it('the same turn id with other content is a conflict', async () => {
    aiOff();
    const id = chatId(23);
    const client = await mustConnect(id, principal(A));
    await client.resume();
    client.send({ type: 'user_msg', turn_id: T1, content: [text('hi')] });
    await client.waitFor(() => client.frames.some((frame) => frame['type'] === 'block_end'));
    client.send({ type: 'user_msg', turn_id: T1, content: [text('bye')] });
    await client.waitFor(() => client.frames.some((frame) => frame['code'] === 'turn_conflict'));
    await settleTurns(id);
  });
});

describe('direct frame limits', () => {
  it('answers a malformed frame with invalid_frame and closes with 1008', async () => {
    const client = await mustConnect(chatId(30), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    client.send({ type: 'user_msg', turn_id: T1, content: [{ type: 'tool_use', id: 'x', name: 'search_products', input: {} }] });
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1008);
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'invalid_frame' });
  });

  it('closes with 1009 for a frame over 64 KiB', async () => {
    const client = await mustConnect(chatId(31), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    client.send('x'.repeat(65_537));
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1009);
  });

  it('closes with 1009 after 60 frames in a minute', async () => {
    const client = await mustConnect(chatId(32), principal(A));
    await client.resume();
    // The resume counts as frame 1. A tool_result on an unclaimed chat gets an error and keeps the socket open.
    for (let i = 0; i < 60; i++) client.send({ type: 'tool_result', turn_id: T1, tool_use_id: 'x', content: [] });
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1009);
  });
});

describe('direct tool_result', () => {
  it('closes with 1008 when a native client sends the result of a data tool', async () => {
    const id = chatId(40);
    const data = first(LEGACY_DATA_TOOL_NAMES);
    await seedOwned(id, A, [
      { seq: 1, role: 'user', content: [text('find whey')], turn_id: T1 },
      { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: 'data-1', name: data, input: {} }] },
    ]);
    await sql(id, (ctx) => ctx.storage.sql.exec(
      `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, 'waiting_frontend_tool', 'none', 'data-1', 1, 1, 1)`,
      T1, A, id,
    ));
    const client = await mustConnect(id, principal(A));
    await client.resume(2);
    client.send({ type: 'tool_result', turn_id: T2, tool_use_id: 'data-1', content: [{ type: 'tool_result', tool_use_id: 'data-1', content: [] }] });
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1008);
  });

  it('accepts the answer to the open question as a new turn', async () => {
    aiOff();
    const id = chatId(41);
    // Node 07: the question and the answer pass node 06, so admission accepts the answer.
    await seedQuestion(id, A);
    const client = await mustConnect(id, principal(A));
    await client.resume(2);
    client.send(answerFrame(T2));
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'tool_result_ack'));
    await settleTurns(id);
    const runs = await sql(id, (ctx) => ctx.storage.sql.exec('SELECT turn_id, status FROM turn_runs ORDER BY created_at').toArray());
    expect(runs.map((run) => run['turn_id'])).toEqual([T1, T2]);
    expect(runs[0]?.['status']).toBe('completed');
  });
});
