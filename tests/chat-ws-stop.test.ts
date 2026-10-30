import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { STOP_CANCEL_TIMEOUT_MS } from '../src/agent-contracts';
import { CallLedger } from '../src/database/call-ledger';
import { ChatStore } from '../src/database/chat-store';
import { QUESTION, T1, T2, aiOff, chatId, seedOwned, seedQuestion, sql, text } from './direct/kit';

const T3 = '66666666-6666-4666-8666-666666666663';
const T4 = '66666666-6666-4666-8666-666666666664';

let seq = 9600;

function nextId(): string {
  seq += 1;
  return chatId(seq);
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Socket state is only readable inside the owning Durable Object. */
async function openCount(id: string): Promise<number> {
  return sql(id, (ctx) => ctx.getWebSockets().filter((socket) => socket.readyState === 1).length);
}

function tap(ws: WebSocket): string[] {
  const sent: string[] = [];
  const orig = ws.send.bind(ws);
  ws.send = ((data: string | ArrayBufferView | ArrayBuffer) => {
    sent.push(String(data));
    return orig(data);
  }) as typeof ws.send;
  return sent;
}

function frames(sent: string[]): Array<Record<string, unknown>> {
  return sent.map((line) => {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('frame');
    return parsed as Record<string, unknown>;
  });
}

function busy(lines: string[]): unknown[] {
  const found: unknown[] = [];
  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const event = parsed as { event?: unknown };
        if (event.event === 'turn_busy_rejected') found.push(parsed);
      }
    } catch {
      // not a log line
    }
  }
  return found;
}

async function openLegacy(id: string, userId: string): Promise<WebSocket> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  let server: WebSocket | undefined;
  await runInDurableObject(stub, async (_, ctx) => {
    const { 0: _client, 1: sock } = new WebSocketPair();
    void _client;
    ctx.acceptWebSocket(sock);
    sock.serializeAttachment({ v: 1, mode: 'legacy', user_id: userId, chat_id: id });
    server = sock;
  });
  if (server === undefined) throw new Error('socket missing');
  return server;
}

async function push(id: string, ws: WebSocket, frame: unknown): Promise<void> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  await runInDurableObject(stub, async (instance) => {
    await instance.webSocketMessage(ws, JSON.stringify(frame));
  });
}

async function own(id: string, userId: string): Promise<void> {
  await sql(id, (ctx) => {
    const now = Date.now();
    ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, ?, ?, ?)',
      id,
      userId,
      now,
      now,
    );
  });
}

async function seedRun(id: string, userId: string, status: 'pending' | 'running' | 'completed' | 'failed'): Promise<void> {
  await seedOwned(id, userId, [{ seq: 1, role: 'user', content: [text('hello')], turn_id: T1 }]);
  await sql(id, (ctx) => {
    const now = Date.now();
    new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: T1, user_id: userId, chat_id: id, now });
    if (status === 'pending') return;
    ctx.storage.sql.exec(
      `UPDATE turn_runs SET status = ?, started_at = ?, attempt_count = 1, lease_generation = 1, lease_expires_at = 9000000000000, last_error = ? WHERE turn_id = ?`,
      status,
      now,
      status === 'completed' || status === 'failed' ? 'done' : null,
      T1,
    );
  });
}

async function countTurn(id: string, turnId: string): Promise<number> {
  return sql(id, (ctx) => Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM messages WHERE turn_id = ?', turnId).one()['c']));
}

type TurnRow = {
  status: string;
  last_error: string | null;
  cancel_requested_at: number | null;
  cancel_deadline_at: number | null;
};

async function turn(id: string, turnId: string): Promise<TurnRow | undefined> {
  return sql(id, (ctx) => ctx.storage.sql.exec<TurnRow>(
    'SELECT status, last_error, cancel_requested_at, cancel_deadline_at FROM turn_runs WHERE turn_id = ?',
    turnId,
  ).toArray()[0]);
}

async function seedDevice(id: string, userId: string): Promise<void> {
  await seedOwned(id, userId, [
    { seq: 1, role: 'user', content: [text('buy this')], turn_id: T1 },
    { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: 'tu_9_0', name: 'browser_step', input: {} }] },
  ]);
  await sql(id, (ctx) => {
    const store = new ChatStore(ctx.storage);
    const ledger = new CallLedger(ctx.storage);
    const now = Date.now();
    store.createPendingTurnRun({ turn_id: T1, user_id: userId, chat_id: id, now });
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

describe('one live run on the legacy socket', () => {
  it('rejects a new legacy user_msg while a run is running, keeps an identical resend, and prefers tool_pending', async () => {
    aiOff();
    const qid = nextId();
    const qUser = 'legacy-mcq';
    await seedQuestion(qid, qUser);
    await sql(qid, (ctx) => {
      new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: T3, user_id: qUser, chat_id: qid, now: Date.now() });
    });
    const asking = await openLegacy(qid, qUser);
    const asked = tap(asking);
    await push(qid, asking, { type: 'user_msg', turn_id: T4, content: [text('another question')] });
    expect(frames(asked).find((frame) => frame['type'] === 'error')).toMatchObject({ code: 'tool_pending', turn_id: T4 });

    const id = nextId();
    const user = 'legacy-busy';
    await seedRun(id, user, 'running');
    const sock = await openLegacy(id, user);
    const sent = tap(sock);
    await push(id, sock, { type: 'user_msg', turn_id: T1, content: [text('hello')] });
    expect(frames(sent).filter((frame) => frame['type'] === 'error')).toEqual([]);
    expect(await countTurn(id, T1)).toBe(1);

    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await push(id, sock, { type: 'user_msg', turn_id: T2, content: [text('secret-omega-phrase')] });
    expect(frames(sent).find((frame) => frame['code'] === 'turn_busy')).toMatchObject({ type: 'error', code: 'turn_busy', turn_id: T2 });
    expect(await openCount(id)).toBeGreaterThan(0);
    expect(await countTurn(id, T2)).toBe(0);
    const lines = spy.mock.calls.map((call) => String(call[0]));
    expect(busy(lines)).toEqual([{ event: 'turn_busy_rejected', chat_id: id, run_id: T1 }]);
    expect(lines.join('\n')).not.toContain('secret-omega-phrase');
  });

  it('rejects a new legacy user_msg while a run is pending', async () => {
    aiOff();
    const id = nextId();
    const user = 'legacy-pending';
    await seedRun(id, user, 'pending');
    const sock = await openLegacy(id, user);
    const sent = tap(sock);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await push(id, sock, { type: 'user_msg', turn_id: T2, content: [text('secret-omega-phrase')] });
    expect(frames(sent).find((frame) => frame['type'] === 'error')).toMatchObject({ code: 'turn_busy', turn_id: T2 });
    expect(await openCount(id)).toBeGreaterThan(0);
    expect(await countTurn(id, T2)).toBe(0);
    const lines = spy.mock.calls.map((call) => String(call[0]));
    expect(busy(lines)).toEqual([{ event: 'turn_busy_rejected', chat_id: id, run_id: T1 }]);
    expect(lines.join('\n')).not.toContain('secret-omega-phrase');
  });

  it('rolls back a legacy user_msg when a run starts during the throttle await', async () => {
    aiOff();
    const id = nextId();
    const user = 'legacy-race';
    await own(id, user);
    const sock = await openLegacy(id, user);
    const sent = tap(sock);
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    await runInDurableObject(stub, async (instance, ctx) => {
      vi.spyOn(env.USER_DO, 'get').mockReturnValue({
        checkThrottle: async () => {
          const now = Date.now();
          new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: T1, user_id: user, chat_id: id, now });
          ctx.storage.sql.exec(
            `UPDATE turn_runs SET status = 'running', started_at = ?, attempt_count = 1, lease_generation = 1, lease_expires_at = 9000000000000 WHERE turn_id = ?`,
            now,
            T1,
          );
          return { ok: true };
        },
        addChat: async () => undefined,
        chargeTurnOnce: async () => ({ ok: true, charged: false }),
        getProfile: async () => ({ ok: true, profile: {} }),
      } as never);
      await instance.webSocketMessage(sock, JSON.stringify({
        type: 'user_msg',
        turn_id: T2,
        content: [text('secret-omega-phrase')],
      }));
      expect(frames(sent).find((frame) => frame['type'] === 'error')).toMatchObject({ code: 'turn_busy', turn_id: T2 });
      expect(ctx.storage.sql.exec('SELECT turn_id FROM messages WHERE turn_id = ?', T2).toArray()).toHaveLength(0);
    });
  });
});

describe('abort on the legacy socket', () => {
  it('answers an unknown abort with abort_ack and leaves the legacy socket open', async () => {
    const id = nextId();
    const user = 'legacy-unknown';
    await own(id, user);
    const ws = await openLegacy(id, user);
    const sent = tap(ws);
    await push(id, ws, { type: 'abort', turn_id: T2 });
    expect(frames(sent)).toContainEqual({ type: 'abort_ack', turn_id: T2, state: 'unknown' });
    expect(await openCount(id)).toBeGreaterThan(0);
    expect(await turn(id, T2)).toBeUndefined();
  });

  it('ends a pending legacy run with abort_ack ended', async () => {
    const id = nextId();
    const user = 'legacy-stop-pending';
    await seedRun(id, user, 'pending');
    const ws = await openLegacy(id, user);
    const sent = tap(ws);
    await push(id, ws, { type: 'abort', turn_id: T1 });
    expect(frames(sent)).toContainEqual({ type: 'abort_ack', turn_id: T1, state: 'ended' });
    expect(await openCount(id)).toBeGreaterThan(0);
    const row = await turn(id, T1);
    expect(row?.status).toBe('completed');
    expect(row?.last_error).toBe('stopped');
  });

  it('acks a running legacy run as stopping and leaves the socket open', async () => {
    const id = nextId();
    const user = 'legacy-stop-running';
    await seedRun(id, user, 'running');
    const ws = await openLegacy(id, user);
    const sent = tap(ws);
    await push(id, ws, { type: 'abort', turn_id: T1 });
    expect(frames(sent)).toContainEqual({ type: 'abort_ack', turn_id: T1, state: 'stopping' });
    expect(await openCount(id)).toBeGreaterThan(0);
    const row = await turn(id, T1);
    expect(row?.status).toBe('running');
    expect(row?.cancel_requested_at).not.toBeNull();
    expect(Number(row?.cancel_deadline_at) - Number(row?.cancel_requested_at)).toBe(STOP_CANCEL_TIMEOUT_MS);
  });

  it('acks an already ended legacy run with abort_ack ended', async () => {
    for (const status of ['completed', 'failed'] as const) {
      const id = nextId();
      const user = `legacy-ended-${status}`;
      await seedRun(id, user, status);
      const before = await turn(id, T1);
      const ws = await openLegacy(id, user);
      const sent = tap(ws);
      await push(id, ws, { type: 'abort', turn_id: T1 });
      expect(frames(sent)).toContainEqual({ type: 'abort_ack', turn_id: T1, state: 'ended' });
      expect(await openCount(id)).toBeGreaterThan(0);
      const after = await turn(id, T1);
      expect(after?.status).toBe(before?.status);
      expect(after?.last_error).toBe(before?.last_error);
    }
  });

  it('ends an open multiple-choice wait with abort_ack ended', async () => {
    const id = nextId();
    const user = 'legacy-mcq-stop';
    await seedQuestion(id, user);
    const ws = await openLegacy(id, user);
    const sent = tap(ws);
    await push(id, ws, { type: 'abort', turn_id: T1 });
    expect(frames(sent)).toContainEqual({ type: 'abort_ack', turn_id: T1, state: 'ended' });
    expect(await openCount(id)).toBeGreaterThan(0);
    const call = await sql(id, (ctx) => ctx.storage.sql.exec<{ status: string; outcome_kind: string | null; outcome_cause: string | null }>(
      'SELECT status, outcome_kind, outcome_cause FROM tool_calls WHERE tool_use_id = ?',
      QUESTION,
    ).toArray()[0]);
    expect(call).toMatchObject({ status: 'closed', outcome_kind: 'synthetic', outcome_cause: 'user_cancelled' });
    const row = await turn(id, T1);
    expect(row?.status).toBe('completed');
    expect(row?.last_error).toBe('stopped');
  });

  it('refuses a device wait with stop_refused and leaves the legacy socket open', async () => {
    const id = nextId();
    const user = 'legacy-device';
    await seedDevice(id, user);
    const ws = await openLegacy(id, user);
    const sent = tap(ws);
    await push(id, ws, { type: 'abort', turn_id: T1 });
    expect(frames(sent).find((frame) => frame['type'] === 'error')).toMatchObject({ code: 'stop_refused', turn_id: T1 });
    expect(frames(sent).some((frame) => frame['type'] === 'abort_ack')).toBe(false);
    expect(await openCount(id)).toBeGreaterThan(0);
    expect((await turn(id, T1))?.status).toBe('waiting_frontend_tool');
  });
});
