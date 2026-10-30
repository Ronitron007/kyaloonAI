import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';
import { newDirectAttachment } from '../../src/direct/attachment';
import { A, T1, T2, aiOff, chatId, principal, seedOwned, seedQuestion, sql, text } from './kit';

const T3 = '66666666-6666-4666-8666-666666666663';
const T4 = '66666666-6666-4666-8666-666666666664';

let seq = 9400;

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

async function openDirect(id: string): Promise<WebSocket> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  let server: WebSocket | undefined;
  await runInDurableObject(stub, async (_, ctx) => {
    const { 0: _client, 1: sock } = new WebSocketPair();
    void _client;
    ctx.acceptWebSocket(sock);
    const att = newDirectAttachment(principal(A), id, crypto.randomUUID(), Date.now());
    sock.serializeAttachment({ ...att, resume_pending: false, expires_at: 4_000_000_000 });
    server = sock;
  });
  if (server === undefined) throw new Error('socket missing');
  return server;
}

async function send(id: string, ws: WebSocket, frame: unknown): Promise<void> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  await runInDurableObject(stub, async (instance) => {
    await instance.webSocketMessage(ws, JSON.stringify(frame));
  });
}

async function seedRun(id: string, status: 'pending' | 'running'): Promise<void> {
  await seedOwned(id, A, [{ seq: 1, role: 'user', content: [text('hello')], turn_id: T1 }]);
  await sql(id, (ctx) => {
    const now = Date.now();
    new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: T1, user_id: A, chat_id: id, now });
    if (status === 'pending') return;
    ctx.storage.sql.exec(
      `UPDATE turn_runs SET status = 'running', started_at = ?, attempt_count = 1, lease_generation = 1, lease_expires_at = 9000000000000 WHERE turn_id = ?`,
      now,
      T1,
    );
  });
}

async function countTurn(id: string, turnId: string): Promise<number> {
  return sql(id, (ctx) => Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM messages WHERE turn_id = ?', turnId).one()['c']));
}

async function charged(key: string): Promise<boolean> {
  return runInDurableObject(env.USER_DO.get(env.USER_DO.idFromName(A)), (_, ctx) => {
    return ctx.storage.sql.exec('SELECT key FROM turn_charges WHERE key = ?', key).toArray().length === 1;
  });
}

describe('one live run on the direct socket', () => {
  it("rejects another socket's new turn while a run is running, keeps an identical retry, and prefers tool_pending", async () => {
    aiOff();
    const qid = nextId();
    await seedQuestion(qid, A);
    await sql(qid, (ctx) => {
      new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: T3, user_id: A, chat_id: qid, now: Date.now() });
    });
    const asking = await openDirect(qid);
    const asked = tap(asking);
    await send(qid, asking, { type: 'user_msg', turn_id: T4, content: [text('another question')] });
    expect(frames(asked).find((frame) => frame['type'] === 'error')).toMatchObject({ code: 'tool_pending', turn_id: T4 });

    const id = nextId();
    await seedRun(id, 'running');
    const first = await openDirect(id);
    const second = await openDirect(id);
    const echoed = tap(first);
    const rejected = tap(second);
    await send(id, first, { type: 'user_msg', turn_id: T1, content: [text('hello')] });
    expect(frames(echoed).filter((frame) => frame['type'] === 'error')).toEqual([]);
    expect(await countTurn(id, T1)).toBe(1);
    expect(await charged(`${id}:${T1}`)).toBe(false);

    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await send(id, second, { type: 'user_msg', turn_id: T2, content: [text('secret-omega-phrase')] });
    expect(frames(rejected).find((frame) => frame['type'] === 'error')).toMatchObject({ code: 'turn_busy', turn_id: T2 });
    expect(await openCount(id)).toBeGreaterThan(0);
    expect(await countTurn(id, T2)).toBe(0);
    expect(await charged(`${id}:${T2}`)).toBe(false);
    const lines = spy.mock.calls.map((call) => String(call[0]));
    expect(busy(lines)).toEqual([{ event: 'turn_busy_rejected', chat_id: id, run_id: T1 }]);
    expect(lines.join('\n')).not.toContain('secret-omega-phrase');
  });

  it('rejects a new turn while a run is pending', async () => {
    aiOff();
    const id = nextId();
    await seedRun(id, 'pending');
    const other = await openDirect(id);
    const sent = tap(other);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await send(id, other, { type: 'user_msg', turn_id: T2, content: [text('secret-omega-phrase')] });
    expect(frames(sent).find((frame) => frame['type'] === 'error')).toMatchObject({ code: 'turn_busy', turn_id: T2 });
    expect(await openCount(id)).toBeGreaterThan(0);
    expect(await countTurn(id, T2)).toBe(0);
    expect(await charged(`${id}:${T2}`)).toBe(false);
    const lines = spy.mock.calls.map((call) => String(call[0]));
    expect(busy(lines)).toEqual([{ event: 'turn_busy_rejected', chat_id: id, run_id: T1 }]);
    expect(lines.join('\n')).not.toContain('secret-omega-phrase');
  });

  it('rolls back the new turn when a run starts during chargeTurnOnce', async () => {
    aiOff();
    const id = nextId();
    await seedOwned(id, A, []);
    const sock = await openDirect(id);
    const sent = tap(sock);
    const charges: string[] = [];
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    await runInDurableObject(stub, async (instance, ctx) => {
      vi.spyOn(env.USER_DO, 'get').mockReturnValue({
        chargeTurnOnce: async (key: string) => {
          charges.push(key);
          const now = Date.now();
          new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: T1, user_id: A, chat_id: id, now });
          ctx.storage.sql.exec(
            `UPDATE turn_runs SET status = 'running', started_at = ?, attempt_count = 1, lease_generation = 1, lease_expires_at = 9000000000000 WHERE turn_id = ?`,
            now,
            T1,
          );
          return { ok: true, charged: true };
        },
        addChat: async () => undefined,
        checkThrottle: async () => ({ ok: true }),
        getProfile: async () => ({ ok: true, profile: {} }),
      } as never);
      await instance.webSocketMessage(sock, JSON.stringify({
        type: 'user_msg',
        turn_id: T2,
        content: [text('secret-omega-phrase')],
      }));
      expect(frames(sent).find((frame) => frame['type'] === 'error')).toMatchObject({ code: 'turn_busy', turn_id: T2 });
      expect(ctx.storage.sql.exec('SELECT turn_id FROM messages WHERE turn_id = ?', T2).toArray()).toHaveLength(0);
      expect(ctx.storage.sql.exec('SELECT turn_id FROM turn_runs WHERE turn_id = ?', T2).toArray()).toHaveLength(0);
    });
    expect(charges).toEqual([`${id}:${T2}`]);
  });
});
