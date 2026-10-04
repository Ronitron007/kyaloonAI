import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore, MAX_CONSECUTIVE_FAILURES, RUN_LEASE_MS } from '../../src/database/chat-store';

async function inStore<T>(name: string, run: (store: ChatStore, ledger: CallLedger, ctx: DurableObjectState) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  await stub.fetch(new Request('http://x/'));
  return runInDurableObject(stub, async (_, ctx) => run(new ChatStore(ctx.storage), new CallLedger(ctx.storage), ctx));
}

function pending(store: ChatStore, id: string, now: number): void {
  store.createPendingTurnRun({ turn_id: id, user_id: 'u', chat_id: 'c', now });
}

describe('run claims (spec 4.2 and 9.2)', () => {
  it('claims one run at a time and raises the generation', async () => {
    const result = await inStore('lease-claim', (store) => {
      pending(store, 'a', 1);
      pending(store, 'b', 2);
      const first = store.claimNextRunnable(10);
      const blocked = store.claimNextRunnable(11);
      return { first, blocked };
    });
    expect(result.first).toMatchObject({ turn_id: 'a', status: 'running', lease_generation: 1, lease_expires_at: 10 + RUN_LEASE_MS, attempt_count: 1 });
    expect(result.blocked).toBeUndefined();
  });

  it('does not claim while a run waits', async () => {
    const claimed = await inStore('lease-wait-block', (store) => {
      pending(store, 'a', 1);
      const a = store.claimNextRunnable(10);
      store.enterWait('a', a!.lease_generation, 'tu_1_0', 10_000, 20);
      pending(store, 'b', 30);
      return store.claimNextRunnable(40);
    });
    expect(claimed).toBeUndefined();
  });

  it('fences writes from an older generation', async () => {
    const result = await inStore('lease-fence', (store) => {
      pending(store, 'a', 1);
      const run = store.claimNextRunnable(10)!;
      store.recordFailure('a', run.lease_generation, 'lease_expired', 20);
      const again = store.claimNextRunnable(30)!;
      return {
        oldCurrent: store.isLeaseCurrent('a', run.lease_generation),
        newCurrent: store.isLeaseCurrent('a', again.lease_generation),
        oldFinish: store.finishRun('a', run.lease_generation, 'completed', null, 40),
        oldSteps: store.bumpModelSteps('a', run.lease_generation),
      };
    });
    expect(result).toEqual({ oldCurrent: false, newCurrent: true, oldFinish: false, oldSteps: undefined });
  });

  it('keeps the model step count across retries of one run', async () => {
    const steps = await inStore('lease-steps', (store) => {
      pending(store, 'a', 1);
      const one = store.claimNextRunnable(10)!;
      store.bumpModelSteps('a', one.lease_generation);
      store.bumpModelSteps('a', one.lease_generation);
      store.recordFailure('a', one.lease_generation, 'idle_timeout', 20);
      const two = store.claimNextRunnable(30)!;
      return store.bumpModelSteps('a', two.lease_generation);
    });
    expect(steps).toBe(3);
  });
});

describe('failure counting (spec 9.4)', () => {
  it('counts one failure for each generation, and three consecutive failures fail the run', async () => {
    const verdicts = await inStore('lease-fail', (store) => {
      pending(store, 'a', 1);
      const out: string[] = [];
      for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
        const run = store.claimNextRunnable(10 + i)!;
        out.push(store.recordFailure('a', run.lease_generation, 'idle_timeout', 20 + i));
        out.push(store.recordFailure('a', run.lease_generation, 'idle_timeout', 21 + i));
      }
      return { out, row: store.getTurnRun('a') };
    });
    expect(verdicts.out).toEqual(['retry', 'stale', 'retry', 'stale', 'failed', 'stale']);
    expect(verdicts.row).toMatchObject({ status: 'failed', failure_count: 3, attempt_count: 3, last_error: 'idle_timeout' });
  });

  it('forty successful device continuations do not exhaust the failure count', async () => {
    const row = await inStore('lease-forty', (store) => {
      pending(store, 'a', 1);
      for (let i = 0; i < 40; i++) {
        const run = store.claimNextRunnable(100 * i)!;
        store.enterWait('a', run.lease_generation, `tu_${i}_0`, 100 * i + 50, 100 * i + 1);
        store.leaveWait('a', `tu_${i}_0`, 'pending', null, 100 * i + 2);
      }
      return store.getTurnRun('a');
    });
    expect(row).toMatchObject({ status: 'pending', failure_count: 0, attempt_count: 40 });
  });

  it('success resets the count', async () => {
    const row = await inStore('lease-reset', (store) => {
      pending(store, 'a', 1);
      const one = store.claimNextRunnable(10)!;
      store.recordFailure('a', one.lease_generation, 'idle_timeout', 20);
      const two = store.claimNextRunnable(30)!;
      store.finishRun('a', two.lease_generation, 'completed', null, 40);
      return store.getTurnRun('a');
    });
    expect(row).toMatchObject({ status: 'completed', failure_count: 0 });
  });
});

describe('waits and deadlines (spec 6 and 10)', () => {
  it('lists expired waits and expired leases, and a legacy running row expires by updated_at', async () => {
    const result = await inStore('lease-expired', (store, _ledger, ctx) => {
      pending(store, 'w', 1);
      const w = store.claimNextRunnable(10)!;
      store.enterWait('w', w.lease_generation, 'tu_1_0', 500, 20);
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, attempt_count, created_at, updated_at)
         VALUES ('legacy', 'u', 'c', 'running', 'none', 1, 1, 1000)`,
      );
      return {
        waits: store.listExpiredWaits(500).map((r) => r.turn_id),
        early: store.listExpiredWaits(499).length,
        leases: store.listExpiredLeases(1000 + RUN_LEASE_MS).map((r) => r.turn_id),
        nextWait: store.nextWaitExpiry(),
        nextLease: store.nextLeaseExpiry(),
      };
    });
    expect(result).toEqual({ waits: ['w'], early: 0, leases: ['legacy'], nextWait: 500, nextLease: 1000 + RUN_LEASE_MS });
  });

  it('renews a wait to max(existing, now + extend), at most once in the gap', async () => {
    const result = await inStore('lease-renew', (store) => {
      pending(store, 'a', 1);
      const run = store.claimNextRunnable(10)!;
      store.enterWait('a', run.lease_generation, 'tu_1_0', 100_000, 20);
      const first = store.renewWait('a', 'tu_1_0', 1_000, 50_000, 20_000);
      const throttled = store.renewWait('a', 'tu_1_0', 5_000, 50_000, 20_000);
      const later = store.renewWait('a', 'tu_1_0', 30_000, 50_000, 20_000);
      const other = store.renewWait('a', 'tu_9_9', 60_000, 50_000, 20_000);
      return { first, throttled, later, other, row: store.getTurnRun('a') };
    });
    expect(result).toMatchObject({ first: 'renewed', throttled: 'throttled', later: 'renewed', other: 'not_waiting', row: { expires_at: 100_000, last_heartbeat_at: 30_000 } });
  });

  it('a result row refuses a turn_id that another row holds', async () => {
    await inStore('lease-result-row', (store) => {
      const seq = store.insertResultRow({ content_json: '[]x', turn_id: 'expiry:tu_1_0', created_at: 1 });
      expect(seq).toBeGreaterThan(0);
      expect(() => store.insertResultRow({ content_json: '[]y', turn_id: 'expiry:tu_1_0', created_at: 2 })).toThrow();
    });
  });
});
