import { describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';
import { newDirectAttachment, type DirectAttachment } from '../../src/direct/attachment';
import { directTurnStatus } from '../../src/direct/resume';
import { closeLapsedDirectSockets, nextAlarmAt, scheduleNextAlarm } from '../../src/direct/scheduler';
import { runTurn } from '../../src/llm/tool_loop';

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
      const outcome = await runTurn(ctx, env, 't1', OWNER, 'lapse-turn');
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

  it('stores a caught model error as a failed turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('failed-outcome'));
    const ai = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      throw new Error('synthetic test AI unavailable');
    });
    const status = await runInDurableObject(stub, async (instance, ctx) => {
      seedTurn(ctx, 'failed-outcome');
      await instance.alarm();
      return directTurnStatus(new ChatStore(ctx.storage), 't1');
    });
    ai.mockRestore();
    expect(status).toBe('failed');
  });
});
