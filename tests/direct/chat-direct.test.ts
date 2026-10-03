import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { DirectPrincipal } from '../../src/direct/auth';
import { buildDirectInternalRequest, type DirectAnnounce } from '../../src/durable-objects/chat-direct';
import { HUMAN_INPUT_TOOL_NAMES } from '../../src/llm/tool_specs';
import { LEGACY_DATA_TOOL_NAMES } from '../../src/wire/public-content';

const T1 = '66666666-6666-4666-8666-666666666661';
const T2 = '66666666-6666-4666-8666-666666666662';
const A = '77777777-7777-4777-8777-77777777777a';
const B = '77777777-7777-4777-8777-77777777777b';

function chatId(n: number): string {
  return `88888888-8888-4888-8888-${String(n).padStart(12, '0')}`;
}

function principal(userId: string, secondsLeft = 3600): DirectPrincipal {
  return { user_id: userId, session_id: '99999999-9999-4999-8999-999999999999', expires_at: Math.floor(Date.now() / 1000) + secondsLeft };
}

function first(names: ReadonlySet<string>): string {
  const name = [...names][0];
  if (name === undefined) throw new Error('empty tool set');
  return name;
}

class Client {
  readonly frames: Array<Record<string, unknown>> = [];
  closeCode: number | null = null;

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
    });
    ws.addEventListener('close', (event) => {
      this.closeCode = event.code;
    });
  }

  send(frame: unknown): void {
    this.ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  types(): unknown[] {
    return this.frames.map((frame) => frame['type']);
  }

  async waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error(`timed out; frames: ${JSON.stringify(this.frames)}; close: ${this.closeCode}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async resume(lastSeq = 0, turnId?: string): Promise<void> {
    await this.waitFor(() => this.types().includes('session_ready'));
    this.send(turnId === undefined ? { type: 'resume', last_seq: lastSeq } : { type: 'resume', last_seq: lastSeq, turn_id: turnId });
    await this.waitFor(() => this.types().includes('resume_complete'));
  }
}

async function connect(id: string, who: DirectPrincipal, announce: DirectAnnounce | null = null): Promise<{ status: number; client: Client | null }> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  const upgrade = new Request('https://chat.test/v1/chat/ws', { headers: { Upgrade: 'websocket' } });
  const response = await stub.fetch(buildDirectInternalRequest(id, who, announce, upgrade));
  return { status: response.status, client: response.webSocket ? new Client(response.webSocket) : null };
}

async function mustConnect(id: string, who: DirectPrincipal, announce: DirectAnnounce | null = null): Promise<Client> {
  const { status, client } = await connect(id, who, announce);
  if (client === null) throw new Error(`expected 101, got ${status}`);
  return client;
}

async function sql<T>(id: string, run: (ctx: DurableObjectState) => T): Promise<T> {
  return runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => run(ctx));
}

async function seedOwned(id: string, owner: string, rows: Array<{ seq: number; role: 'user' | 'assistant'; content: unknown[]; turn_id?: string }>): Promise<void> {
  await sql(id, (ctx) => {
    const now = Date.now();
    ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, ?, ?, ?)`,
      id, owner, now, now,
    );
    for (const row of rows) {
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (?, ?, ?, ?, ?)`,
        row.seq, row.role, JSON.stringify(row.content), now, row.turn_id ?? null,
      );
    }
  });
}

async function settleTurns(id: string): Promise<void> {
  const start = Date.now();
  for (;;) {
    const active = await sql(id, (ctx) => Number(ctx.storage.sql.exec(
      "SELECT COUNT(*) AS c FROM turn_runs WHERE status IN ('pending', 'running')",
    ).one()['c']));
    if (active === 0) return;
    if (Date.now() - start > 4000) throw new Error('turn did not settle');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function aiOff() {
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => {
    throw new Error('synthetic test AI unavailable');
  });
}

const text = (value: string) => ({ type: 'text', text: value });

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
    const human = first(HUMAN_INPUT_TOOL_NAMES);
    await seedOwned(id, A, [
      { seq: 1, role: 'user', content: [text('help me pick')], turn_id: T1 },
      { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: 'mcq-1', name: human, input: {} }] },
    ]);
    await sql(id, (ctx) => ctx.storage.sql.exec(
      `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, 'waiting_frontend_tool', 'none', 'mcq-1', 1, 1, 1)`,
      T1, A, id,
    ));
    const client = await mustConnect(id, principal(A));
    await client.resume(2);
    client.send({
      type: 'tool_result',
      turn_id: T2,
      tool_use_id: 'mcq-1',
      content: [{ type: 'tool_result', tool_use_id: 'mcq-1', content: [{ type: 'json', json: { answers: [] } }] }],
    });
    await settleTurns(id);
    const runs = await sql(id, (ctx) => ctx.storage.sql.exec('SELECT turn_id, status FROM turn_runs ORDER BY created_at').toArray());
    expect(runs.map((run) => run['turn_id'])).toEqual([T1, T2]);
    expect(runs[0]?.['status']).toBe('completed');
  });
});
