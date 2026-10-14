import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';

function refusedInTypes(store: ChatStore): void {
  // @ts-expect-error an async callback would commit before its await finishes
  store.transaction(async () => 1);
  // @ts-expect-error a returned promise would settle after the commit
  store.transaction(() => Promise.resolve(1));
}

describe('ChatStore.transaction', () => {
  it('takes a sync callback, returns its value, and refuses a promise in the types', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(`tx-types-${Date.now()}`));
    await stub.fetch(new Request('http://x/'));
    const out = await runInDurableObject(stub, async (_, ctx) => new ChatStore(ctx.storage).transaction((tx) => ({ rows: tx.listMessages().length })));
    expect(out).toEqual({ rows: 0 });
    expect(refusedInTypes).toBeTypeOf('function');
  });
});
