import { describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore, STALE_RUNNING_MS } from '../../src/database/chat-store';
import { newDirectAttachment, type DirectAttachment } from '../../src/direct/attachment';
import { directTurnStatus } from '../../src/direct/resume';
import { closeLapsedDirectSockets, nextAlarmAt, scheduleNextAlarm } from '../../src/direct/scheduler';
import { runTurn } from '../../src/llm/tool_loop';
import { HUMAN_INPUT_TOOL_NAMES } from '../../src/llm/tool_specs';
import { LEGACY_DATA_TOOL_NAMES } from '../../src/wire/public-content';

const OWNER = 'u-sched';

function direct(nowMs: number, change: Partial<DirectAttachment> = {}): DirectAttachment {
  const att = newDirectAttachment({ user_id: OWNER, session_id: 's-1', expires_at: Math.floor(nowMs / 1000) + 3600 }, 'c', 'conn-1', nowMs);
  return { ...att, resume_pending: false, ...change };
}

interface Watched { sent: string[]; closed: number[] }

function watch(ctx: DurableObjectState, attachment: object, onSend?: (message: string) => void): Watched {
  const { 1: server } = new WebSocketPair();
  ctx.acceptWebSocket(server);
  server.serializeAttachment(attachment);
  const watched: Watched = { sent: [], closed: [] };
  const send = server.send.bind(server);
  server.send = ((message: string | ArrayBuffer | ArrayBufferView) => {
    watched.sent.push(String(message));
    onSend?.(String(message));
    return send(message);
  }) as typeof server.send;
  const close = server.close.bind(server);
  server.close = ((code?: number, reason?: string) => {
    watched.closed.push(code ?? 0);
    return close(code, reason);
  }) as typeof server.close;
  return watched;
}

function seedTurn(ctx: DurableObjectState, chatId: string): void {
  const now = Date.now();
  ctx.storage.sql.exec(
    `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, ?, ?, ?)`,
    chatId, OWNER, now, now,
  );
  ctx.storage.sql.exec(
    `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (1, 'user', ?, ?, 't1')`,
    JSON.stringify([{ type: 'text', text: 'best omega-3?' }]), now,
  );
  new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: 't1', user_id: OWNER, chat_id: chatId, now });
}

function first(names: ReadonlySet<string>): string {
  const name = [...names][0];
  if (name === undefined) throw new Error('empty tool set');
  return name;
}

/** t1 waits on a call of toolName. t2 is queued behind it. */
function seedWaitingTurn(ctx: DurableObjectState, chatId: string, toolName: string): void {
  seedTurn(ctx, chatId);
  const store = new ChatStore(ctx.storage);
  const now = Date.now();
  ctx.storage.sql.exec(
    `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (2, 'assistant', ?, ?, NULL)`,
    JSON.stringify([{ type: 'tool_use', id: 'tool-1', name: toolName, input: {} }]), now,
  );
  ctx.storage.sql.exec(
    `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (3, 'user', ?, ?, 't2')`,
    JSON.stringify([{ type: 'text', text: 'and vitamin D?' }]), now,
  );
  const run = store.claimNextRunnable(now);
  if (run === undefined) throw new Error('no claim');
  store.enterWait('t1', run.lease_generation, 'tool-1', now + 600_000, now);
  store.createPendingTurnRun({ turn_id: 't2', user_id: OWNER, chat_id: chatId, now: now + 1 });
}

function runStatuses(ctx: DurableObjectState): Record<string, string> {
  const statuses: Record<string, string> = {};
  for (const row of ctx.storage.sql.exec('SELECT turn_id, status FROM turn_runs').toArray()) {
    statuses[String(row['turn_id'])] = String(row['status']);
  }
  return statuses;
}

function mockAIText(text: string) {
  const enc = new TextEncoder();
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${JSON.stringify({
        choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }],
      })}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }) as unknown as Awaited<ReturnType<typeof env.AI.run>>);
}

describe('nextAlarmAt', () => {
  it('takes the earliest of runnable work and the deadlines', () => {
    expect(nextAlarmAt({ now: 100, runnable: true, deadlines: [500] })).toBe(100);
    expect(nextAlarmAt({ now: 100, runnable: true, deadlines: [500, 50] })).toBe(50);
    expect(nextAlarmAt({ now: 100, runnable: false, deadlines: [300, 200] })).toBe(200);
    expect(nextAlarmAt({ now: 100, runnable: false, deadlines: [] })).toBeNull();
  });
});

describe('scheduleNextAlarm', () => {
  it('never moves the alarm later', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sched-later'));
    const alarm = await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      await ctx.storage.setAlarm(now + 1_000);
      watch(ctx, direct(now));
      await scheduleNextAlarm(ctx);
      return { set: now + 1_000, now: await ctx.storage.getAlarm() };
    });
    expect(alarm.now).toBe(alarm.set);
  });

  it('an expiry deadline does not push a runnable turn later', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sched-runnable'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      watch(ctx, direct(now));
      seedTurn(ctx, 'sched-runnable');
      await scheduleNextAlarm(ctx);
      return { now, alarm: await ctx.storage.getAlarm() };
    });
    expect(result.alarm).not.toBeNull();
    expect(result.alarm ?? Infinity).toBeLessThanOrEqual(result.now + 1_000);
  });
});

describe('closeLapsedDirectSockets', () => {
  it('closes an expired socket with 4401 and a late resume with 4408, and leaves the rest open', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sched-lapse'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      const expired = watch(ctx, direct(now, { expires_at: Math.floor(now / 1000) - 1 }));
      const late = watch(ctx, direct(now, { resume_pending: true, resume_deadline_at: now - 1 }));
      const healthy = watch(ctx, direct(now));
      const legacy = watch(ctx, { user_id: OWNER, chat_id: 'sched-lapse' });
      closeLapsedDirectSockets(ctx, now);
      return { expired: expired.closed, late: late.closed, healthy: healthy.closed, legacy: legacy.closed };
    });
    expect(result).toEqual({ expired: [4401], late: [4408], healthy: [], legacy: [] });
  });
});

describe('turns and direct sockets', () => {
  it('closes an expired socket on the next live frame and keeps the turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('lapse-turn'));
    const ai = mockAIText('Fish oil with EPA.');
    const result = await runInDurableObject(stub, async (_, ctx) => {
      seedTurn(ctx, 'lapse-turn');
      const expired = watch(ctx, direct(Date.now(), { expires_at: Math.floor(Date.now() / 1000) - 1 }));
      const claimed = new ChatStore(ctx.storage).claimNextRunnable(Date.now());
      if (claimed === undefined) throw new Error('no claim');
      const outcome = await runTurn(ctx, env, { turn_id: 't1', user_id: OWNER, chat_id: 'lapse-turn', lease_generation: claimed.lease_generation });
      const stored = ctx.storage.sql
        .exec("SELECT content_json FROM messages WHERE role = 'assistant'")
        .toArray()
        .map((row) => String(row['content_json']));
      return { outcome, sent: expired.sent, closed: expired.closed, stored };
    });
    ai.mockRestore();
    expect(result.outcome).toEqual({ status: 'completed' });
    expect(result.sent).toEqual([]);
    expect(result.closed).toEqual([4401]);
    expect(result.stored.some((json) => json.includes('Fish oil with EPA.'))).toBe(true);
  });

  it('sends the direct terminal turn_end only after the outcome is stored', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('terminal-order'));
    const ai = mockAIText('Magnesium glycinate.');
    const result = await runInDurableObject(stub, async (instance, ctx) => {
      seedTurn(ctx, 'terminal-order');
      let statusAtSend: string | undefined;
      const socket = watch(ctx, direct(Date.now()), (message) => {
        const frame = JSON.parse(message) as { type?: string; resume_seq?: number };
        if (frame.type === 'turn_end' && frame.resume_seq !== undefined) {
          statusAtSend = String(ctx.storage.sql.exec("SELECT status FROM turn_runs WHERE turn_id = 't1'").one()['status']);
        }
      });
      await instance.alarm();
      const frames = socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
      return { statusAtSend, terminal: frames.filter((frame) => frame['type'] === 'turn_end') };
    });
    ai.mockRestore();
    expect(result.statusAtSend).toBe('completed');
    expect(result.terminal).toHaveLength(1);
    expect(result.terminal[0]).toMatchObject({ turn_id: 't1', resume_seq: expect.any(Number) });
  });

  it('a caught model error is an infrastructure failure: the run retries with no turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('failed-outcome'));
    const ai = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      throw new Error('synthetic test AI unavailable');
    });
    const result = await runInDurableObject(stub, async (instance, ctx) => {
      seedTurn(ctx, 'failed-outcome');
      const socket = watch(ctx, direct(Date.now()));
      await instance.alarm();
      const run = ctx.storage.sql.exec("SELECT status, failure_count FROM turn_runs WHERE turn_id = 't1'").one();
      // Stop the retry. Its alarm would call the AI mock of a later test.
      ctx.storage.sql.exec("UPDATE turn_runs SET status = 'failed' WHERE turn_id = 't1'");
      await ctx.storage.deleteAlarm();
      return { run, frames: socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>) };
    });
    ai.mockRestore();
    expect(result.run).toEqual({ status: 'pending', failure_count: 1 });
    expect(result.frames.filter((frame) => frame['type'] === 'turn_end' || frame['type'] === 'error')).toEqual([]);
  });

  it('the third consecutive model error fails the run, then sends the fixed error and turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('failed-outcome-3'));
    const ai = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      throw new Error('synthetic test AI unavailable');
    });
    const result = await runInDurableObject(stub, async (instance, ctx) => {
      seedTurn(ctx, 'failed-outcome-3');
      ctx.storage.sql.exec("UPDATE turn_runs SET failure_count = 2 WHERE turn_id = 't1'");
      const socket = watch(ctx, direct(Date.now()));
      await instance.alarm();
      return {
        status: directTurnStatus(new ChatStore(ctx.storage), new CallLedger(ctx.storage), 't1'),
        frames: socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>),
      };
    });
    ai.mockRestore();
    expect(result.status).toBe('failed');
    const error = result.frames.find((frame) => frame['type'] === 'error');
    expect(error).toMatchObject({ code: 'llm_unavailable', message: 'The model is not available now. Try again.', turn_id: 't1' });
    expect(JSON.stringify(result.frames)).not.toContain('synthetic test AI unavailable');
    expect(result.frames.filter((frame) => frame['type'] === 'turn_end')).toHaveLength(1);
  });
});

describe('one wait rule for the alarm and the turn claim', () => {
  it('no alarm wake starts a queued turn while a human-input question waits', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wait-human'));
    const ai = mockAIText('This answer must wait.');
    const result = await runInDurableObject(stub, async (instance, ctx) => {
      seedWaitingTurn(ctx, 'wait-human', first(HUMAN_INPUT_TOOL_NAMES));
      watch(ctx, direct(Date.now()));
      await instance.alarm();
      return runStatuses(ctx);
    });
    const calls = ai.mock.calls.length;
    ai.mockRestore();
    expect(result).toEqual({ t1: 'waiting_frontend_tool', t2: 'pending' });
    expect(calls).toBe(0);
  });

  it('a leftover data-tool wait does not hold back the alarm for a queued turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wait-data'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      seedWaitingTurn(ctx, 'wait-data', first(LEGACY_DATA_TOOL_NAMES));
      const now = Date.now();
      await scheduleNextAlarm(ctx);
      return { now, alarm: await ctx.storage.getAlarm() };
    });
    expect(result.alarm).not.toBeNull();
    expect(result.alarm ?? Infinity).toBeLessThanOrEqual(result.now + 1_000);
  });

  it('sets the alarm for the recovery time of a turn that a reset left running', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sched-stale'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      seedTurn(ctx, 'sched-stale');
      const store = new ChatStore(ctx.storage);
      const claimedAt = Date.now();
      store.claimNextRunnable(claimedAt);
      watch(ctx, direct(claimedAt));
      await scheduleNextAlarm(ctx);
      const alarm = await ctx.storage.getAlarm();
      // Node 07 spec 9.2: at the alarm time, the lease of the run has expired, so recovery takes it.
      const expired = alarm === null ? [] : store.listExpiredLeases(alarm).map((run) => run.turn_id);
      return { claimedAt, alarm, expired };
    });
    expect(result.alarm).not.toBeNull();
    expect(result.alarm ?? Infinity).toBeLessThanOrEqual(result.claimedAt + STALE_RUNNING_MS);
    expect(result.expired).toEqual(['t1']);
  });
});
