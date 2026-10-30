import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';

type CancelStore = ChatStore & {
  cancellation?(turn_id: string): number | null;
  requestCancel?(turn_id: string, now: number, deadlineMs: number): boolean;
  finishStopped?(turn_id: string, generation: number, now: number): boolean;
  stopPending?(turn_id: string, now: number): boolean;
  writePartialAssistant?(seq: number, content_json: string): boolean;
};

function stops(store: ChatStore): CancelStore {
  return store;
}

async function inStore<T>(name: string, run: (store: ChatStore, ctx: DurableObjectState) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => run(new ChatStore(ctx.storage), ctx));
}

function pending(store: ChatStore, id: string, now: number): void {
  store.createPendingTurnRun({ turn_id: id, user_id: 'u', chat_id: 'c', now });
}

describe('stop guards on turn_runs (I5b)', () => {
  it('requestCancel stamps a running run once and cancellation reads that stamp', async () => {
    const result = await inStore('i5b-request-cancel', (store) => {
      pending(store, 'a', 1);
      store.claimNextRunnable(20);
      const first = stops(store).requestCancel?.('a', 50, 1000);
      const second = stops(store).requestCancel?.('a', 99, 5000);
      return { first, second, read: stops(store).cancellation?.('a'), row: store.getTurnRun('a') };
    });
    expect(result.first).toBe(true);
    expect(result.second).toBe(false);
    expect(result.read).toBe(50);
    expect(result.row).toMatchObject({ status: 'running', cancel_requested_at: 50, cancel_deadline_at: 1050 });
  });

  it('requestCancel refuses a pending run and a run that is already flagged', async () => {
    const pendingResult = await inStore('i5b-refuse-pending', (store) => {
      pending(store, 'p', 1);
      return {
        pendingNo: stops(store).requestCancel?.('p', 10, 1000),
        pendingRead: stops(store).cancellation?.('p'),
        pendingRow: store.getTurnRun('p'),
      };
    });
    const flaggedResult = await inStore('i5b-refuse-flagged', (store, ctx) => {
      pending(store, 'a', 1);
      store.claimNextRunnable(20);
      ctx.storage.sql.exec(
        'UPDATE turn_runs SET cancel_requested_at = ?, cancel_deadline_at = ? WHERE turn_id = ?',
        15,
        40,
        'a',
      );
      return {
        again: stops(store).requestCancel?.('a', 30, 1000),
        flagged: store.getTurnRun('a'),
      };
    });
    expect(pendingResult.pendingNo).toBe(false);
    expect(pendingResult.pendingRead).toBe(null);
    expect(pendingResult.pendingRow).toMatchObject({ status: 'pending', cancel_requested_at: null, cancel_deadline_at: null });
    expect(flaggedResult.again).toBe(false);
    expect(flaggedResult.flagged).toMatchObject({ status: 'running', cancel_requested_at: 15, cancel_deadline_at: 40 });
  });

  it('claimNextRunnable skips a pending run whose cancel_requested_at is set', async () => {
    const result = await inStore('i5b-claim-skip', (store, ctx) => {
      pending(store, 'a', 1);
      ctx.storage.sql.exec(
        'UPDATE turn_runs SET cancel_requested_at = ?, cancel_deadline_at = ? WHERE turn_id = ?',
        5,
        100,
        'a',
      );
      const before = store.getTurnRun('a');
      const claimed = store.claimNextRunnable(10);
      return { claimed, before, after: store.getTurnRun('a') };
    });
    expect(result.claimed).toBeUndefined();
    expect(result.after).toEqual(result.before);
  });

  it('finishStopped completes a flagged running lease and clears wait and lease fields', async () => {
    const result = await inStore('i5b-finish-stopped', (store, ctx) => {
      pending(store, 'a', 1);
      const run = store.claimNextRunnable(10);
      ctx.storage.sql.exec(
        `UPDATE turn_runs
         SET cancel_requested_at = ?, cancel_deadline_at = ?, pending_tool_use_id = ?, expires_at = ?, lease_expires_at = ?
         WHERE turn_id = ?`,
        20,
        80,
        'tu_1_0',
        999,
        888,
        'a',
      );
      const generation = run?.lease_generation ?? 0;
      const wrong = stops(store).finishStopped?.('a', generation + 9, 39);
      const ok = stops(store).finishStopped?.('a', generation, 40);
      const again = stops(store).finishStopped?.('a', generation, 41);
      return { wrong, ok, again, row: store.getTurnRun('a') };
    });
    expect(result.wrong).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.again).toBe(false);
    expect(result.row).toMatchObject({
      status: 'completed',
      last_error: 'stopped',
      pending_tool_use_id: null,
      expires_at: null,
      lease_expires_at: null,
      cancel_requested_at: 20,
    });
  });

  it('finishStopped leaves an unflagged running run unchanged', async () => {
    const result = await inStore('i5b-finish-unflagged', (store) => {
      pending(store, 'a', 1);
      const run = store.claimNextRunnable(10);
      const ok = stops(store).finishStopped?.('a', run?.lease_generation ?? 0, 40);
      return { ok, row: store.getTurnRun('a') };
    });
    expect(result.ok).toBe(false);
    expect(result.row).toMatchObject({ status: 'running', last_error: null, cancel_requested_at: null });
  });

  it('stopPending completes a pending run as stopped and stamps cancel_requested_at', async () => {
    const result = await inStore('i5b-stop-pending', (store) => {
      pending(store, 'a', 1);
      const ok = stops(store).stopPending?.('a', 77);
      const again = stops(store).stopPending?.('a', 88);
      return { ok, again, row: store.getTurnRun('a'), claimed: store.claimNextRunnable(90) };
    });
    expect(result.ok).toBe(true);
    expect(result.again).toBe(false);
    expect(result.row).toMatchObject({ status: 'completed', last_error: 'stopped', cancel_requested_at: 77 });
    expect(result.claimed).toBeUndefined();
  });

  it('recordFailure finishes a flagged run as stopped without counting a failure', async () => {
    const result = await inStore('i5b-record-failure', (store, ctx) => {
      pending(store, 'a', 1);
      const run = store.claimNextRunnable(10);
      ctx.storage.sql.exec(
        'UPDATE turn_runs SET cancel_requested_at = ?, cancel_deadline_at = ?, failure_count = ? WHERE turn_id = ?',
        12,
        100,
        1,
        'a',
      );
      const verdict = store.recordFailure('a', run?.lease_generation ?? 0, 'idle_timeout', 20);
      return { verdict, row: store.getTurnRun('a'), claimed: store.claimNextRunnable(30) };
    });
    expect(result.verdict).toBe('stopped');
    expect(result.row).toMatchObject({
      status: 'completed',
      last_error: 'stopped',
      failure_count: 1,
      cancel_requested_at: 12,
    });
    expect(result.claimed).toBeUndefined();
  });

  it('writePartialAssistant writes an assistant row whose content is still empty', async () => {
    const partial = '[{"type":"text","text":"partial"}]';
    const result = await inStore('i5b-partial-empty', (store) => {
      const { seq } = store.reserveAssistantRow(1);
      const wrote = stops(store).writePartialAssistant?.(seq, partial);
      const again = stops(store).writePartialAssistant?.(seq, '[{"type":"text","text":"other"}]');
      return { wrote, again, content: store.getContentJson(seq) };
    });
    expect(result.wrote).toBe(true);
    expect(result.again).toBe(false);
    expect(result.content).toBe(partial);
  });

  it('writePartialAssistant returns false and keeps content already filled by commitBatch', async () => {
    const filled = '[{"type":"text","text":"kept"}]';
    const result = await inStore('i5b-partial-filled', (store) => {
      const { seq } = store.reserveAssistantRow(1);
      // commitBatch fills the reserved row through fillAssistantContent.
      store.fillAssistantContent(seq, filled);
      const wrote = stops(store).writePartialAssistant?.(seq, '[{"type":"text","text":"partial"}]');
      return { wrote, content: store.getContentJson(seq) };
    });
    expect(result.wrote).toBe(false);
    expect(result.content).toBe(filled);
  });
});
