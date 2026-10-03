import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { newDirectAttachment, type DirectAttachment, type LegacyAttachment } from '../../src/direct/attachment';
import { broadcastFrame, sendDecision } from '../../src/direct/broadcast';
import type { OutboundFrame } from '../../src/direct/frames';

const NOW = 1_800_000_000_000;
const OWNER = 'owner-1';
const delta: OutboundFrame = { type: 'delta', seq: 3, block: { type: 'text', text: 'x' } };
const legacyEnd: OutboundFrame = { type: 'turn_end', turn_id: 't1', seq: 3 };
const directEnd: OutboundFrame = { type: 'turn_end', turn_id: 't1', seq: 3, resume_seq: 3 };

function direct(userId: string, nowMs: number, change: Partial<DirectAttachment> = {}): DirectAttachment {
  const att = newDirectAttachment({ user_id: userId, session_id: 's-1', expires_at: Math.floor(nowMs / 1000) + 3600 }, 'c-1', 'conn-1', nowMs);
  return { ...att, resume_pending: false, ...change };
}

const legacy = (userId: string): LegacyAttachment => ({ mode: 'legacy', user_id: userId, chat_id: 'c-1' });

describe('sendDecision', () => {
  it.each([
    ['owner, live', direct(OWNER, NOW), delta, 'live', OWNER, 'send'],
    ['owner, replay while the resume is pending', direct(OWNER, NOW, { resume_pending: true }), delta, 'replay', OWNER, 'send'],
    ['owner, live while the resume is pending', direct(OWNER, NOW, { resume_pending: true }), delta, 'live', OWNER, 'skip'],
    ['expired, control', direct(OWNER, NOW, { expires_at: NOW / 1000 }), delta, 'control', OWNER, 'close_expired'],
    ['another user, live', direct('intruder', NOW), delta, 'live', OWNER, 'close_not_owner'],
    ['another user, control', direct('intruder', NOW), delta, 'control', OWNER, 'send'],
    ['unclaimed chat, live', direct(OWNER, NOW), delta, 'live', undefined, 'skip'],
    ['the legacy turn_end', direct(OWNER, NOW), legacyEnd, 'live', OWNER, 'skip'],
    ['the direct turn_end', direct(OWNER, NOW), directEnd, 'live', OWNER, 'send'],
    ['legacy owner, live', legacy(OWNER), delta, 'live', OWNER, 'send'],
    ['legacy other user, live', legacy('intruder'), delta, 'live', OWNER, 'skip'],
    ['legacy, unclaimed chat', legacy('intruder'), delta, 'live', undefined, 'send'],
    ['legacy, its turn_end', legacy(OWNER), legacyEnd, 'live', OWNER, 'send'],
  ] as const)('%s', (_name, att, frame, kind, owner, expected) => {
    expect(sendDecision(att, frame, kind, owner, NOW)).toBe(expected);
  });
});

describe('broadcastFrame', () => {
  it('sends to the owner, skips a pending socket, and closes expired and foreign direct sockets', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('broadcast-1'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, 'broadcast-1', ?, 1, 1)`,
        OWNER,
      );
      const now = Date.now();
      const watch = (attachment: object) => {
        const { 1: server } = new WebSocketPair();
        ctx.acceptWebSocket(server);
        server.serializeAttachment(attachment);
        const sent: string[] = [];
        const closed: number[] = [];
        const send = server.send.bind(server);
        server.send = ((message: string | ArrayBuffer | ArrayBufferView) => { sent.push(String(message)); return send(message); }) as typeof server.send;
        const close = server.close.bind(server);
        server.close = ((code?: number, reason?: string) => { closed.push(code ?? 0); return close(code, reason); }) as typeof server.close;
        return { sent, closed };
      };
      const owner = watch(direct(OWNER, now));
      const pending = watch(direct(OWNER, now, { resume_pending: true }));
      const expired = watch(direct(OWNER, now, { expires_at: Math.floor(now / 1000) - 1 }));
      const foreign = watch(direct('intruder', now));
      const legacyOwner = watch({ user_id: OWNER, chat_id: 'broadcast-1' });
      const legacyForeign = watch({ user_id: 'intruder', chat_id: 'broadcast-1' });
      const broken = watch({ v: 9 });
      broadcastFrame(ctx, delta);
      return { owner, pending, expired, foreign, legacyOwner, legacyForeign, broken };
    });
    expect(result.owner.sent).toHaveLength(1);
    expect(result.pending.sent).toHaveLength(0);
    expect(result.expired).toEqual({ sent: [], closed: [4401] });
    expect(result.foreign).toEqual({ sent: [], closed: [4403] });
    expect(result.legacyOwner.sent).toHaveLength(1);
    expect(result.legacyForeign.sent).toHaveLength(0);
    expect(result.broken.sent).toHaveLength(0);
  });

  it('sends a direct-only frame to direct sockets only', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('broadcast-2'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, 'broadcast-2', ?, 1, 1)`,
        OWNER,
      );
      const counts = { direct: 0, legacy: 0 };
      for (const [kind, attachment] of [['direct', direct(OWNER, Date.now())], ['legacy', { user_id: OWNER, chat_id: 'broadcast-2' }]] as const) {
        const { 1: server } = new WebSocketPair();
        ctx.acceptWebSocket(server);
        server.serializeAttachment(attachment);
        const send = server.send.bind(server);
        server.send = ((message: string | ArrayBuffer | ArrayBufferView) => { counts[kind] += 1; return send(message); }) as typeof server.send;
      }
      broadcastFrame(ctx, directEnd, 'live', 'direct');
      return counts;
    });
    expect(result).toEqual({ direct: 1, legacy: 0 });
  });
});
