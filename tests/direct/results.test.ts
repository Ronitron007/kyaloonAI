import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
import { NO_BUYING } from '../../src/buying/hooks';
import { scheduleNextAlarm } from '../../src/direct/scheduler';
import { expireWaits } from '../../src/llm/recovery';
import { queueReplies, textReply } from '../llm/loop-kit';
import { A, QUESTION, T1, T2, aiOff, answerFrame, chatId, mustConnect, principal, seedQuestion, settleTurns, sql } from './kit';

const T3 = '66666666-6666-4666-8666-666666666663';

afterEach(() => vi.restoreAllMocks());

async function counts(id: string) {
  return sql(id, (ctx) => ({
    runs: Number(ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM turn_runs`).one()['c']),
    rows: Number(ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM messages`).one()['c']),
    receipts: Number(ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM tool_result_receipts`).one()['c']),
  }));
}

/** Waits for the ACK or the error of this submission. Other runs of the chat also send errors. */
async function answered(id: string, frame: { turn_id: string }) {
  const client = await mustConnect(id, principal(A));
  await client.resume(2);
  client.send(frame);
  await client.waitFor(() => client.frames.some((f) => (f['type'] === 'tool_result_ack' || f['type'] === 'error') && f['turn_id'] === frame.turn_id));
  return client;
}

describe('a valid answer (spec 7)', () => {
  it('commits the result, the new run and the receipt, then sends the accepted ACK', async () => {
    aiOff();
    const id = chatId(700);
    await seedQuestion(id, A);
    const client = await answered(id, answerFrame(T2));
    const ack = client.frames.find((f) => f['type'] === 'tool_result_ack');
    expect(ack).toMatchObject({ turn_id: T2, tool_use_id: QUESTION, disposition: 'accepted', result_seq: expect.any(Number) });
    const state = await sql(id, (ctx) => ({
      call: new CallLedger(ctx.storage).get(QUESTION),
      receipt: new CallLedger(ctx.storage).getReceipt(T2),
      runs: ctx.storage.sql.exec(`SELECT turn_id, status FROM turn_runs ORDER BY created_at`).toArray(),
    }));
    expect(state.call).toMatchObject({ status: 'closed', outcome_kind: 'accepted', result_seq: ack?.['result_seq'] });
    expect(state.receipt).toMatchObject({ disposition: 'accepted', result_seq: ack?.['result_seq'] });
    expect(state.runs[0]).toMatchObject({ turn_id: T1, status: 'completed' });
    expect(state.runs[1]?.['turn_id']).toBe(T2);
    await settleTurns(id);
  });
});

describe('retries and conflicts (spec 7, cases 3 and 4)', () => {
  it('the same ID and content gives duplicate, with no new row, run or charge', async () => {
    aiOff();
    const id = chatId(701);
    await seedQuestion(id, A);
    await answered(id, answerFrame(T2));
    await settleTurns(id);
    const before = await counts(id);
    const client = await answered(id, answerFrame(T2));
    expect(client.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'duplicate' });
    expect(await counts(id)).toEqual(before);
  });

  it('two concurrent equal submissions make one result and one run', async () => {
    aiOff();
    const id = chatId(702);
    await seedQuestion(id, A);
    const client = await mustConnect(id, principal(A));
    await client.resume(2);
    client.send(answerFrame(T2));
    client.send(answerFrame(T2));
    await client.waitFor(() => client.frames.filter((f) => f['type'] === 'tool_result_ack').length === 2);
    const acks = client.frames.filter((f) => f['type'] === 'tool_result_ack').map((f) => f['disposition']);
    expect(acks.sort()).toEqual(['accepted', 'duplicate']);
    const state = await sql(id, (ctx) => ({
      results: ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM messages WHERE turn_id = ?`, T2).one()['c'],
      runs: ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM turn_runs WHERE turn_id = ?`, T2).one()['c'],
    }));
    expect(state).toEqual({ results: 1, runs: 1 });
    await settleTurns(id);
  });

  it('a new ID with the same content gives duplicate, a dedup receipt and turn_end for the new ID', async () => {
    aiOff();
    const id = chatId(703);
    await seedQuestion(id, A);
    await answered(id, answerFrame(T2));
    await settleTurns(id);
    const client = await answered(id, answerFrame(T3));
    expect(client.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ turn_id: T3, disposition: 'duplicate' });
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'turn_end' && f['turn_id'] === T3));
    expect(await sql(id, (ctx) => new CallLedger(ctx.storage).getReceipt(T3))).toMatchObject({ disposition: 'duplicate' });
    expect(await sql(id, (ctx) => ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM turn_runs WHERE turn_id = ?`, T3).one()['c'])).toBe(0);
  });

  it('the same ID with other content is turn_conflict, and other content for an answered question changes nothing', async () => {
    aiOff();
    const id = chatId(704);
    await seedQuestion(id, A);
    await answered(id, answerFrame(T2));
    await settleTurns(id);
    const before = await counts(id);
    const same = await answered(id, answerFrame(T2, ['Energy']));
    expect(same.frames.find((f) => f['type'] === 'error' && f['turn_id'] === T2)).toMatchObject({ code: 'turn_conflict' });
    const other = await answered(id, answerFrame(T3, ['Energy']));
    expect(other.frames.find((f) => f['type'] === 'error' && f['turn_id'] === T3)).toMatchObject({ code: 'tool_pending' });
    expect(await counts(id)).toEqual(before);
  });
});

describe('invalid answers (spec 7 step 5, case 5)', () => {
  it('an invalid answer to an open question closes it once and keeps the rejection on retry', async () => {
    aiOff();
    const id = chatId(705);
    await seedQuestion(id, A);
    const first = await answered(id, answerFrame(T2, ['Pizza']));
    await first.waitFor(() => first.frames.some((f) => f['type'] === 'tool_result_ack') && first.frames.some((f) => f['type'] === 'error' && f['turn_id'] === T2));
    expect(first.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'rejected', code: 'invalid_tool_result' });
    expect(first.frames.find((f) => f['type'] === 'error' && f['turn_id'] === T2)).toMatchObject({ code: 'invalid_frame' });
    expect(first.closeCode).toBeNull();
    const second = await answered(id, answerFrame(T2, ['Pizza']));
    expect(second.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'rejected' });
    const call = await sql(id, (ctx) => new CallLedger(ctx.storage).get(QUESTION));
    expect(call).toMatchObject({ outcome_kind: 'synthetic', outcome_cause: 'invalid_result' });
    expect(await sql(id, (ctx) => ctx.storage.sql.exec(`SELECT status FROM turn_runs WHERE turn_id = ?`, T1).one()['status'])).toBe('completed');
  });

  it('a malformed envelope closes the socket and writes nothing', async () => {
    const id = chatId(706);
    await seedQuestion(id, A);
    const before = await counts(id);
    const client = await mustConnect(id, principal(A));
    await client.resume(2);
    const frame = answerFrame(T2);
    frame.content[0]!.tool_use_id = 'tu_9_9';
    client.send(frame);
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1008);
    expect(await counts(id)).toEqual(before);
  });
});

describe('late answers (spec 8.3, case 6, review focus 1)', () => {
  it('an answer after expiry records one note, one late continuation and the late ACK', async () => {
    aiOff();
    const id = chatId(707);
    await seedQuestion(id, A, -1);
    await sql(id, (ctx) => expireWaits(ctx, Date.now(), NO_BUYING));
    const client = await answered(id, answerFrame(T2));
    expect(client.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'late_recorded' });
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'turn_end' && f['turn_id'] === T2));
    const again = await answered(id, answerFrame(T3));
    expect(again.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'late_recorded' });
    const other = await answered(id, answerFrame('66666666-6666-4666-8666-666666666664', ['Energy']));
    expect(other.frames.find((f) => f['type'] === 'error' && f['turn_id'] === '66666666-6666-4666-8666-666666666664')).toMatchObject({ code: 'tool_pending' });
    const state = await sql(id, (ctx) => ({
      call: new CallLedger(ctx.storage).get(QUESTION),
      notes: ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM messages WHERE content_json LIKE '%late_tool_result%'`).one()['c'],
      late: ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM turn_runs WHERE turn_id = ?`, T2).one()['c'],
    }));
    // The late continuation runs under the first submission ID (final review).
    expect(state.call).toMatchObject({ outcome_kind: 'synthetic', outcome_cause: 'no_response', late_run_id: T2 });
    expect(state).toMatchObject({ notes: 1, late: 1 });
    await settleTurns(id);
  });

  it('the late reply streams in the turn of its submission, so the phone shows it live', async () => {
    queueReplies(() => textReply('No answer came, so I will wait.'), () => textReply('Thanks, sleep it is.'));
    const id = chatId(712);
    await seedQuestion(id, A, -1);
    await sql(id, async (ctx) => {
      expireWaits(ctx, Date.now(), NO_BUYING);
      await scheduleNextAlarm(ctx);
    });
    await settleTurns(id);
    const client = await answered(id, answerFrame(T2));
    await client.waitFor(() => client.frames.some((f) => f['type'] === 'turn_end' && f['turn_id'] === T2));
    const keys = client.frames.map((f) => `${String(f['type'])}:${String(f['turn_id'] ?? '')}`);
    expect(client.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'late_recorded' });
    const ack = keys.indexOf(`tool_result_ack:${T2}`);
    const begin = keys.indexOf(`turn_begin:${T2}`);
    const end = keys.indexOf(`turn_end:${T2}`);
    expect(begin).toBeGreaterThan(ack);
    expect(end).toBeGreaterThan(begin);
    expect(client.frames.slice(begin, end).find((f) => f['type'] === 'block_end')).toMatchObject({ block: { type: 'text', text: 'Thanks, sleep it is.' } });
    expect(await sql(id, (ctx) => new CallLedger(ctx.storage).get(QUESTION)?.late_run_id)).toBe(T2);
  });

  it('an invalid late answer makes no note', async () => {
    const id = chatId(708);
    await seedQuestion(id, A, -1);
    await sql(id, (ctx) => expireWaits(ctx, Date.now(), NO_BUYING));
    const client = await answered(id, answerFrame(T2, ['Pizza']));
    expect(client.frames.find((f) => f['type'] === 'tool_result_ack')).toMatchObject({ disposition: 'rejected' });
    expect(await sql(id, (ctx) => new CallLedger(ctx.storage).get(QUESTION)?.late_note_seq)).toBeNull();
  });

  it('an answer and its expiry give one outcome in either order', async () => {
    aiOff();
    const first = chatId(709);
    await seedQuestion(first, A);
    await answered(first, answerFrame(T2));
    // The answer won. A deadline that passes later finds no waiting run.
    await sql(first, (ctx) => {
      ctx.storage.sql.exec('UPDATE turn_runs SET expires_at = 1 WHERE expires_at IS NOT NULL');
      expireWaits(ctx, Date.now(), NO_BUYING);
    });
    expect(await sql(first, (ctx) => new CallLedger(ctx.storage).get(QUESTION))).toMatchObject({ outcome_kind: 'accepted', late_note_seq: null });
    const second = chatId(710);
    await seedQuestion(second, A, -1);
    await sql(second, (ctx) => expireWaits(ctx, Date.now(), NO_BUYING));
    await answered(second, answerFrame(T2));
    expect(await sql(second, (ctx) => new CallLedger(ctx.storage).get(QUESTION))).toMatchObject({ outcome_kind: 'synthetic', late_note_seq: expect.any(Number) });
  });
});

describe('unknown calls', () => {
  it('an unknown call ID changes nothing and does not echo the ID', async () => {
    const id = chatId(711);
    await seedQuestion(id, A);
    const before = await counts(id);
    const frame = answerFrame(T2);
    frame.tool_use_id = 'tu_9_9';
    frame.content[0]!.tool_use_id = 'tu_9_9';
    const client = await answered(id, frame);
    const error = client.frames.find((f) => f['type'] === 'error' && f['turn_id'] === T2);
    expect(error).toMatchObject({ code: 'tool_pending' });
    expect(JSON.stringify(error)).not.toContain('tu_9_9');
    expect(await counts(id)).toEqual(before);
  });
});
