import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';

async function inChat<T>(name: string, run: (store: ChatStore, ctx: DurableObjectState) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  return runInDurableObject(stub, async (_, ctx) => run(new ChatStore(ctx.storage), ctx));
}

/** Sets a run state directly. These tests read the cursor, not the transitions. */
function setStatus(ctx: DurableObjectState, turnId: string, status: string, pending: string | null = null): void {
  ctx.storage.sql.exec('UPDATE turn_runs SET status = ?, pending_tool_use_id = ? WHERE turn_id = ?', status, pending, turnId);
}

function seed(store: ChatStore, rows: Array<{ seq: number; role: 'user' | 'assistant'; turn_id?: string }>): void {
  for (const row of rows) {
    store.insertMessage({ seq: row.seq, role: row.role, content_json: '[{"type":"text","text":"x"}]', created_at: 1, turn_id: row.turn_id ?? null });
  }
}

describe('ChatStore.firstUnfinishedTriggerSeq', () => {
  it('is undefined when every turn is finished', async () => {
    const result = await inChat('first-unfinished-1', (store, ctx) => {
      seed(store, [{ seq: 1, role: 'user', turn_id: 't1' }, { seq: 2, role: 'assistant' }]);
      store.createPendingTurnRun({ turn_id: 't1', user_id: 'u', chat_id: 'c', now: 1 });
      setStatus(ctx, 't1', 'completed');
      return store.firstUnfinishedTriggerSeq();
    });
    expect(result).toBeUndefined();
  });

  it('gives the lowest trigger seq of a pending, running or waiting turn', async () => {
    const result = await inChat('first-unfinished-2', (store, ctx) => {
      seed(store, [
        { seq: 1, role: 'user', turn_id: 't1' },
        { seq: 2, role: 'assistant' },
        { seq: 3, role: 'user', turn_id: 't2' },
        { seq: 4, role: 'assistant' },
        { seq: 5, role: 'user', turn_id: 't3' },
      ]);
      store.createPendingTurnRun({ turn_id: 't1', user_id: 'u', chat_id: 'c', now: 1 });
      setStatus(ctx, 't1', 'completed');
      store.createPendingTurnRun({ turn_id: 't2', user_id: 'u', chat_id: 'c', now: 3 });
      setStatus(ctx, 't2', 'waiting_frontend_tool', 'mcq-1');
      store.createPendingTurnRun({ turn_id: 't3', user_id: 'u', chat_id: 'c', now: 5 });
      return store.firstUnfinishedTriggerSeq();
    });
    expect(result).toBe(3);
  });
});
