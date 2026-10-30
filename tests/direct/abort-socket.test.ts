import { afterEach, describe, expect, it, vi } from 'vitest';
import { STOP_CANCEL_TIMEOUT_MS } from '../../src/agent-contracts';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import {
  A,
  QUESTION,
  T1,
  aiOff,
  chatId,
  mustConnect,
  principal,
  seedOwned,
  seedQuestion,
  sql,
  text,
  type Client,
} from './kit';

afterEach(() => {
  vi.restoreAllMocks();
});

let chat = 810;

function nextChat(): string {
  chat += 1;
  return chatId(chat);
}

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

async function untilAcks(client: Client, count: number): Promise<void> {
  await client.waitFor(() => {
    const acks = client.frames.filter((frame) => frame['type'] === 'abort_ack').length;
    return client.closeCode !== null || acks >= count || client.frames.some((frame) => frame['type'] === 'error');
  });
  await pause(30);
}

function afterResume(client: Client): Array<Record<string, unknown>> {
  const at = client.frames.findIndex((frame) => frame['type'] === 'resume_complete');
  return at < 0 ? client.frames : client.frames.slice(at + 1);
}

type TurnRow = {
  status: string;
  last_error: string | null;
  cancel_requested_at: number | null;
  cancel_deadline_at: number | null;
};

async function turn(id: string): Promise<TurnRow | undefined> {
  return sql(id, (ctx) => ctx.storage.sql.exec<TurnRow>(
    'SELECT status, last_error, cancel_requested_at, cancel_deadline_at FROM turn_runs WHERE turn_id = ?',
    T1,
  ).toArray()[0]);
}

async function seedTerminal(id: string, status: 'running' | 'completed' | 'failed', lastError: string | null): Promise<void> {
  await seedOwned(id, A, [{ seq: 1, role: 'user', content: [text('hello')], turn_id: T1 }]);
  await sql(id, (ctx) => {
    const now = Date.now();
    new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: T1, user_id: A, chat_id: id, now });
    ctx.storage.sql.exec(
      'UPDATE turn_runs SET status = ?, last_error = ?, started_at = ?, attempt_count = 1, lease_generation = 1, lease_expires_at = ? WHERE turn_id = ?',
      status, lastError, now, now + 300_000, T1,
    );
  });
}

async function seedDeviceWait(id: string): Promise<void> {
  await seedOwned(id, A, [
    { seq: 1, role: 'user', content: [text('buy this')], turn_id: T1 },
    { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: 'tu_9_0', name: 'browser_step', input: {} }] },
  ]);
  await sql(id, (ctx) => {
    const store = new ChatStore(ctx.storage);
    const ledger = new CallLedger(ctx.storage);
    const now = Date.now();
    store.createPendingTurnRun({ turn_id: T1, user_id: A, chat_id: id, now });
    const run = store.claimNextRunnable(now);
    if (run === undefined) throw new Error('no claim');
    ledger.insertCalls([{
      tool_use_id: 'tu_9_0', run_id: T1, assistant_seq: 2, tool_index: 0, tool_name: 'browser_step',
      capability_kind: 'device', continuation: 'same_run', input_digest: 'sha256:' + '0'.repeat(64), input_valid: true,
      contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null,
    }], now);
    ledger.markIssued('tu_9_0', now);
    if (!store.enterWait(T1, run.lease_generation, 'tu_9_0', now + 600_000, now)) throw new Error('no wait');
  });
}

describe('direct abort', () => {
  it('answers abort with resume_pending and leaves the socket open', async () => {
    const client = await mustConnect(nextChat(), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    abort(client);
    await untilReply(client);
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'resume_pending', turn_id: T1 });
    expect(client.closeCode).toBeNull();
  });

  it('answers an unknown turn with abort_ack unknown and leaves the socket open', async () => {
    const id = nextChat();
    await seedOwned(id, A, [{ seq: 1, role: 'user', content: [text('secret-omega-phrase')], turn_id: T1 }]);
    const client = await ready(id);
    abort(client);
    await untilReply(client);
    expect(afterResume(client)).toEqual([{ type: 'abort_ack', turn_id: T1, state: 'unknown' }]);
    expect(client.closeCode).toBeNull();
  });

  it('ends a pending unclaimed run with abort_ack ended, one turn_end, and no model call', async () => {
    const model = aiOff();
    const id = nextChat();
    await seedOwned(id, A, [{ seq: 1, role: 'user', content: [text('hello')], turn_id: T1 }]);
    const client = await ready(id);
    await sql(id, (ctx) => {
      new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: T1, user_id: A, chat_id: id, now: Date.now() });
    });
    abort(client);
    await untilReply(client);
    const reply = afterResume(client);
    expect(reply.map((frame) => frame['type'])).toEqual(['abort_ack', 'turn_end']);
    expect(reply[0]).toEqual({ type: 'abort_ack', turn_id: T1, state: 'ended' });
    expect(client.frames.filter((frame) => frame['type'] === 'turn_end')).toHaveLength(1);
    expect(client.closeCode).toBeNull();
    const row = await turn(id);
    expect(row?.status).toBe('completed');
    expect(row?.last_error).toBe('stopped');
    expect(model).toHaveBeenCalledTimes(0);
  });

  it('acks a running run as stopping twice and keeps the first cancel stamp', async () => {
    const id = nextChat();
    await seedTerminal(id, 'running', null);
    const client = await ready(id);
    abort(client);
    await untilAcks(client, 1);
    const first = await turn(id);
    if (client.closeCode === null) {
      await pause(50);
      abort(client);
      await untilAcks(client, 2);
    }
    expect(client.frames.filter((frame) => frame['type'] === 'abort_ack').map((frame) => frame['state'])).toEqual(['stopping', 'stopping']);
    const second = await turn(id);
    expect(second?.status).toBe('running');
    expect(second?.cancel_requested_at).toBe(first?.cancel_requested_at);
    expect(Number(second?.cancel_deadline_at) - Number(second?.cancel_requested_at)).toBe(STOP_CANCEL_TIMEOUT_MS);
    expect(client.closeCode).toBeNull();
  });

  it('closes an open multiple-choice wait with abort_ack ended and one turn_end', async () => {
    const id = nextChat();
    await seedQuestion(id, A);
    const client = await ready(id);
    abort(client);
    await untilReply(client);
    expect(afterResume(client)[0]).toEqual({ type: 'abort_ack', turn_id: T1, state: 'ended' });
    expect(client.frames.filter((frame) => frame['type'] === 'turn_end')).toHaveLength(1);
    expect(client.closeCode).toBeNull();
    const call = await sql(id, (ctx) => ctx.storage.sql.exec<{ status: string; outcome_kind: string | null; outcome_cause: string | null }>(
      'SELECT status, outcome_kind, outcome_cause FROM tool_calls WHERE tool_use_id = ?',
      QUESTION,
    ).toArray()[0]);
    expect(call).toMatchObject({ status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'user_cancelled' });
    const row = await turn(id);
    expect(row?.status).toBe('completed');
    expect(row?.last_error).toBe('stopped');
    expect(row?.cancel_requested_at).not.toBeNull();
  });

  it('refuses a device wait with stop_refused and writes nothing', async () => {
    const id = nextChat();
    await seedDeviceWait(id);
    const before = await turn(id);
    const client = await ready(id);
    abort(client);
    await untilReply(client);
    expect(afterResume(client)).toEqual([
      expect.objectContaining({ type: 'error', code: 'stop_refused', turn_id: T1 }),
    ]);
    expect(client.closeCode).toBeNull();
    const after = await turn(id);
    expect(after?.status).toBe('waiting_frontend_tool');
    expect(after?.cancel_requested_at).toBe(before?.cancel_requested_at);
    const call = await sql(id, (ctx) => ctx.storage.sql.exec<{ status: string }>(
      'SELECT status FROM tool_calls WHERE tool_use_id = ?',
      'tu_9_0',
    ).toArray()[0]);
    expect(call?.status).toBe('open');
  });

  it('answers a settled run with abort_ack ended and one turn_end', async () => {
    for (const status of ['completed', 'failed'] as const) {
      const id = nextChat();
      await seedTerminal(id, status, status === 'failed' ? 'llm_timeout' : null);
      const client = await ready(id);
      abort(client);
      await untilReply(client);
      const reply = afterResume(client);
      expect(reply.map((frame) => frame['type'])).toEqual(['abort_ack', 'turn_end']);
      expect(reply[0]).toEqual({ type: 'abort_ack', turn_id: T1, state: 'ended' });
      expect(client.closeCode).toBeNull();
      const row = await turn(id);
      expect(row?.status).toBe(status);
      expect(row?.last_error).toBe(status === 'failed' ? 'llm_timeout' : null);
    }
  });

  it('logs turn_abort_requested with chat_id, run_id and state and no message content', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const id = nextChat();
    await seedOwned(id, A, [{ seq: 1, role: 'user', content: [text('secret-omega-phrase')], turn_id: T1 }]);
    const client = await ready(id);
    abort(client);
    await untilReply(client);
    const logged = lines.flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line);
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
        const row = value as Record<string, unknown>;
        return row['event'] === 'turn_abort_requested' ? [row] : [];
      } catch {
        return [];
      }
    });
    expect(logged).toEqual([{ event: 'turn_abort_requested', chat_id: id, run_id: T1, state: 'unknown' }]);
    expect(lines.join('\n')).not.toContain('secret-omega-phrase');
  });
});
