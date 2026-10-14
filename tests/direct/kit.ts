// Socket helpers for the direct-route tests. Moved from chat-direct.test.ts (node 07 Task 10).
import { vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { DirectPrincipal } from '../../src/direct/auth';
import { buildDirectInternalRequest, type DirectAnnounce } from '../../src/durable-objects/chat-direct';
import { HUMAN_WAIT_MS } from '../../src/agent-contracts';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { MCQ_INPUT } from '../llm/loop-kit';

export const T1 = '66666666-6666-4666-8666-666666666661';
export const T2 = '66666666-6666-4666-8666-666666666662';
export const A = '77777777-7777-4777-8777-77777777777a';
export const B = '77777777-7777-4777-8777-77777777777b';

export function chatId(n: number): string {
  return `88888888-8888-4888-8888-${String(n).padStart(12, '0')}`;
}

export function principal(userId: string, secondsLeft = 3600): DirectPrincipal {
  return { user_id: userId, session_id: '99999999-9999-4999-8999-999999999999', expires_at: Math.floor(Date.now() / 1000) + secondsLeft };
}

export function first(names: ReadonlySet<string>): string {
  const name = [...names][0];
  if (name === undefined) throw new Error('empty tool set');
  return name;
}

export class Client {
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

export async function connect(id: string, who: DirectPrincipal, announce: DirectAnnounce | null = null): Promise<{ status: number; client: Client | null }> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  const upgrade = new Request('https://chat.test/v1/chat/ws', { headers: { Upgrade: 'websocket' } });
  const response = await stub.fetch(buildDirectInternalRequest(id, who, announce, upgrade));
  return { status: response.status, client: response.webSocket ? new Client(response.webSocket) : null };
}

export async function mustConnect(id: string, who: DirectPrincipal, announce: DirectAnnounce | null = null): Promise<Client> {
  const { status, client } = await connect(id, who, announce);
  if (client === null) throw new Error(`expected 101, got ${status}`);
  return client;
}

export async function sql<T>(id: string, run: (ctx: DurableObjectState) => T): Promise<T> {
  return runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => run(ctx));
}

export async function seedOwned(id: string, owner: string, rows: Array<{ seq: number; role: 'user' | 'assistant'; content: unknown[]; turn_id?: string }>): Promise<void> {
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

export async function settleTurns(id: string): Promise<void> {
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

export function aiOff() {
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => {
    throw new Error('synthetic test AI unavailable');
  });
}

export const text = (value: string) => ({ type: 'text', text: value });

export const QUESTION = 'tu_2_0';

/** A chat whose run T1 waits on one valid question at assistant row 2. */
export async function seedQuestion(id: string, owner: string, expiresInMs = HUMAN_WAIT_MS): Promise<void> {
  await seedOwned(id, owner, [
    { seq: 1, role: 'user', content: [text('help me pick')], turn_id: T1 },
    { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: QUESTION, name: 'show_multiple_choice_questions', input: MCQ_INPUT }] },
  ]);
  await sql(id, (ctx) => {
    const store = new ChatStore(ctx.storage);
    const ledger = new CallLedger(ctx.storage);
    const now = Date.now();
    store.createPendingTurnRun({ turn_id: T1, user_id: owner, chat_id: id, now });
    const run = store.claimNextRunnable(now);
    if (run === undefined) throw new Error('no claim');
    ledger.insertCalls([{
      tool_use_id: QUESTION, run_id: T1, assistant_seq: 2, tool_index: 0, tool_name: 'show_multiple_choice_questions',
      capability_kind: 'human', continuation: 'new_run', input_digest: 'sha256:' + '0'.repeat(64), input_valid: true,
      contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null,
    }], now);
    ledger.markIssued(QUESTION, now);
    store.enterWait(T1, run.lease_generation, QUESTION, now + expiresInMs, now);
  });
}

export function answerFrame(turnId: string, selected: string[] = ['Sleep']) {
  return {
    type: 'tool_result', turn_id: turnId, tool_use_id: QUESTION,
    content: [{ type: 'tool_result', tool_use_id: QUESTION, content: [{ type: 'json', json: { answers: [{ question_text: 'What is your goal?', selected }] } }] }],
  };
}
