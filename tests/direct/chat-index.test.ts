import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';
import { INDEX_RETRY_DELAYS_MS, recordIndexIntent, syncChatIndex } from '../../src/direct/chat-index';
import { A, aiOff, chatId, mustConnect, principal, settleTurns, sql, text } from './kit';

afterEach(() => vi.restoreAllMocks());

describe('the chat index intent (spec 12)', () => {
  it('a slow addChat cannot strand a committed run (case 17)', async () => {
    aiOff();
    vi.spyOn(env.USER_DO, 'get').mockReturnValue({
      addChat: () => new Promise(() => {}),
      chargeTurnOnce: async () => ({ ok: true }),
      getProfile: async () => ({ ok: true, profile: {} }),
    } as never);
    const id = chatId(800);
    const client = await mustConnect(id, principal(A));
    await client.resume(0);
    client.send({ type: 'user_msg', turn_id: '66666666-6666-4666-8666-666666666661', content: [text('hi')] });
    await settleTurns(id);
    // The run settled while addChat still hangs. The intent stays for a later attempt.
    const intent = await sql(id, (ctx) => new ChatStore(ctx.storage).getIndexIntent());
    expect(intent).toBeDefined();
  });

  it('a failed addChat keeps the intent and backs off, a success clears it, and nothing charges again', async () => {
    const id = chatId(801);
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    await stub.fetch(new Request('http://x/'));
    const add = vi.fn().mockRejectedValueOnce(new Error('UserDO down')).mockResolvedValue(undefined);
    const charge = vi.fn();
    vi.spyOn(env.USER_DO, 'get').mockReturnValue({ addChat: add, chargeTurnOnce: charge } as never);
    const out = await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);
      store.initChatMeta(id, A, 1);
      ctx.storage.transactionSync(() => recordIndexIntent(store, { last_msg_at: 10, title: 'Sleep stack' }, 100));
      const first = await syncChatIndex(ctx, env, 100);
      const deferred = store.getIndexIntent();
      const early = await syncChatIndex(ctx, env, 100 + INDEX_RETRY_DELAYS_MS[0] - 1);
      const second = await syncChatIndex(ctx, env, 100 + INDEX_RETRY_DELAYS_MS[0]);
      return { first, deferred, early, second, after: store.getIndexIntent() };
    });
    expect(out).toMatchObject({ first: 'retry', deferred: { attempts: 1, next_attempt_at: 100 + INDEX_RETRY_DELAYS_MS[0] }, early: 'none', second: 'synced', after: undefined });
    expect(add).toHaveBeenNthCalledWith(1, id, { last_msg_at: 10, title: 'Sleep stack' });
    expect(add).toHaveBeenNthCalledWith(2, id, { last_msg_at: 10, title: 'Sleep stack' });
    expect(charge).not.toHaveBeenCalled();
  });

  it('a newer message during a retry keeps the newer intent (review focus 5)', async () => {
    const id = chatId(802);
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    await stub.fetch(new Request('http://x/'));
    const out = await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);
      store.initChatMeta(id, A, 1);
      ctx.storage.transactionSync(() => recordIndexIntent(store, { last_msg_at: 10, title: undefined }, 100));
      vi.spyOn(env.USER_DO, 'get').mockReturnValue({
        addChat: async () => { ctx.storage.transactionSync(() => recordIndexIntent(store, { last_msg_at: 20, title: undefined }, 101)); },
      } as never);
      await syncChatIndex(ctx, env, 100);
      return store.getIndexIntent();
    });
    expect(out).toMatchObject({ last_msg_at: 20, attempts: 0 });
  });
});
