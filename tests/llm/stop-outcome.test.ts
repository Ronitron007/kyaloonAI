import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { NO_BUYING, type BuyingHooks } from '../../src/buying/hooks';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore, RUN_LEASE_MS } from '../../src/database/chat-store';
import { recoverExpiredLeases } from '../../src/llm/recovery';
import { applyRunOutcome } from '../../src/llm/run-outcome';

async function inChat<T>(name: string, run: (ctx: DurableObjectState, store: ChatStore) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => run(ctx, new ChatStore(ctx.storage)));
}

describe('stopped run outcomes (I5b)', () => {
  it('applyRunOutcome ends a flagged infra_failed attempt as aborted', async () => {
    const seen: Array<{ id: string; end: string; now: number }> = [];
    const hooks: BuyingHooks = {
      ...NO_BUYING,
      onRunEnded: (_store, id, end, now) => {
        seen.push({ id, end, now });
      },
    };
    const out = await inChat('i5b-outcome', (ctx, store) => {
      store.createPendingTurnRun({ turn_id: 'a', user_id: 'u', chat_id: 'c', now: 1 });
      const claimed = store.claimNextRunnable(10);
      ctx.storage.sql.exec(
        'UPDATE turn_runs SET cancel_requested_at = ?, cancel_deadline_at = ?, failure_count = ? WHERE turn_id = ?',
        12,
        100,
        1,
        'a',
      );
      const end = store.transaction((tx) =>
        applyRunOutcome(
          tx,
          new CallLedger(ctx.storage),
          {
            turn_id: claimed?.turn_id ?? 'a',
            user_id: claimed?.user_id ?? 'u',
            chat_id: claimed?.chat_id ?? 'c',
            lease_generation: claimed?.lease_generation ?? 0,
          },
          { status: 'infra_failed', code: 'upstream_error' },
          40,
          hooks,
        ),
      );
      return { end, row: store.getTurnRun('a'), seen: [...seen] };
    });
    expect(out.end).toEqual({ kind: 'end', reason: 'aborted', error: null });
    expect(out.row).toMatchObject({ status: 'completed', last_error: 'stopped', failure_count: 1 });
    expect(out.seen).toEqual([{ id: 'a', end: 'stopped', now: 40 }]);
  });

  it('recoverExpiredLeases finalises a flagged expired lease once as aborted', async () => {
    const seen: string[] = [];
    const hooks: BuyingHooks = {
      ...NO_BUYING,
      onRunEnded: (_store, id, end, now) => {
        seen.push(`${id}:${end}:${now}`);
      },
    };
    const at = 10 + RUN_LEASE_MS;
    const out = await inChat('i5b-lease', (ctx, store) => {
      store.createPendingTurnRun({ turn_id: 'a', user_id: 'u', chat_id: 'c', now: 1 });
      store.claimNextRunnable(10);
      ctx.storage.sql.exec(
        'UPDATE turn_runs SET cancel_requested_at = ?, cancel_deadline_at = ?, failure_count = ? WHERE turn_id = ?',
        12,
        100,
        1,
        'a',
      );
      const first = recoverExpiredLeases(ctx, at, hooks);
      const mid = store.getTurnRun('a');
      const second = recoverExpiredLeases(ctx, at + 1, hooks);
      return { first, second, mid, seen: [...seen] };
    });
    expect(out.mid).toMatchObject({ status: 'completed', last_error: 'stopped', failure_count: 1 });
    expect([...out.first, ...out.second]).toEqual([
      { run_id: 'a', end: { kind: 'end', reason: 'aborted', error: null } },
    ]);
    expect(out.seen).toEqual([`a:stopped:${at}`]);
  });
});
