import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runDurableObjectAlarm } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
import {
  A,
  QUESTION,
  T1,
  T2,
  aiOff,
  answerFrame,
  chatId,
  mustConnect,
  principal,
  seedQuestion,
  sql,
  type Client,
} from './kit';

afterEach(() => {
  vi.restoreAllMocks();
});

const CHAT = chatId(9401);

function abort(client: Client): void {
  client.send({ type: 'abort', turn_id: T1 });
}

async function ready(id: string): Promise<Client> {
  const client = await mustConnect(id, principal(A));
  await client.resume();
  return client;
}

async function pause(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function untilReply(client: Client): Promise<void> {
  await client.waitFor(() => client.closeCode !== null || client.frames.some((frame) => frame['type'] === 'abort_ack' || frame['type'] === 'error'));
  await pause(30);
}

function afterResume(client: Client): Array<Record<string, unknown>> {
  const at = client.frames.findIndex((frame) => frame['type'] === 'resume_complete');
  return at < 0 ? client.frames : client.frames.slice(at + 1);
}

describe('late answer after Stop', () => {
  it('a late valid answer after abort ended does not queue a continuation', async () => {
    const model = aiOff();
    await seedQuestion(CHAT, A);
    const client = await ready(CHAT);
    abort(client);
    await untilReply(client);
    expect(afterResume(client)[0]).toEqual({ type: 'abort_ack', turn_id: T1, state: 'ended' });
    client.send(answerFrame(T2));
    await client.waitFor(() => client.frames.some((frame) => frame['type'] === 'tool_result_ack' && frame['turn_id'] === T2));
    expect(client.frames.find((frame) => frame['type'] === 'tool_result_ack' && frame['turn_id'] === T2)).toMatchObject({
      disposition: 'late_recorded',
      tool_use_id: QUESTION,
      turn_id: T2,
    });
    const state = await sql(CHAT, (ctx) => {
      const call = new CallLedger(ctx.storage).get(QUESTION);
      const notes = Number(ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM messages WHERE content_json LIKE '%late_tool_result%'`).one()['c']);
      const continuation = Number(ctx.storage.sql.exec(`SELECT COUNT(*) AS c FROM turn_runs WHERE turn_id = ?`, T2).one()['c']);
      return {
        lateNoteSeq: call?.late_note_seq ?? null,
        lateRunId: call?.late_run_id ?? null,
        notes,
        continuation,
      };
    });
    expect(state.notes).toBe(1);
    expect(state.lateNoteSeq).toEqual(expect.any(Number));
    expect(state.lateRunId).toBeNull();
    expect(state.continuation).toBe(0);
    await sql(CHAT, async (ctx) => {
      await ctx.storage.setAlarm(Date.now() + 1);
    });
    await runDurableObjectAlarm(env.CHAT_DO.get(env.CHAT_DO.idFromName(CHAT)));
    expect(model).toHaveBeenCalledTimes(0);
  });
});
