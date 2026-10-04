import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore, RUN_LEASE_MS } from '../src/database/chat-store';
import { UserStore } from '../src/database/user-store';

describe('ChatStore', () => {
  it('hides atomic message seq assignment and turn_id dedup behind a readable API', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('store-chat-1'));

    await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);
      const now = Date.now();

      store.initChatMeta('store-chat-1', 'u-store', now);
      const inserted = store.insertUserMessage({
        turn_id: 'turn-1',
        content_json: JSON.stringify([{ type: 'text', text: 'hello' }]),
        created_at: now,
      });
      const dedup = store.insertUserMessage({
        turn_id: 'turn-1',
        content_json: JSON.stringify([{ type: 'text', text: 'retry' }]),
        created_at: now + 1,
      });

      expect(inserted).toEqual([
        { seq: 1, content_json: JSON.stringify([{ type: 'text', text: 'hello' }]) },
      ]);
      expect(dedup).toEqual([]);
      expect(store.replayAfter(0).map((row) => row.seq)).toEqual([1]);
    });
  });

  it('reserves assistant placeholders but keeps them out of replayable reads', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('store-chat-placeholder'));

    await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);

      store.insertUserMessage({
        turn_id: 'placeholder-user',
        content_json: JSON.stringify([{ type: 'text', text: 'hello' }]),
        created_at: 100,
      });
      const reserved = store.reserveAssistantRow(101);

      expect(reserved).toEqual({ seq: 2 });
      expect(store.maxAllocatedSeq()).toBe(2);
      expect(store.maxReplayableSeq()).toBe(1);
      expect(store.listMessages().map((row) => row.seq)).toEqual([1]);
      expect(store.replayAfter(0).map((row) => row.seq)).toEqual([1]);

      store.fillAssistantContent(2, JSON.stringify([{ type: 'text', text: 'done' }]));

      expect(store.maxReplayableSeq()).toBe(2);
      expect(store.listMessages().map((row) => row.seq)).toEqual([1, 2]);
      expect(store.replayAfter(0).map((row) => row.seq)).toEqual([1, 2]);
    });
  });

  it('refuses to load a clone into an already-initialized target (target_exists guard)', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('store-chat-clone-guard'));

    await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);

      // First load into a fresh target succeeds and seeds one message.
      const first = store.loadFromClone({
        chat_id: 'store-chat-clone-guard',
        owner_user_id: 'u-clone-owner',
        state_json: '{}',
        created_at: 100,
        last_msg_at: 200,
        messages: [
          { seq: 1, role: 'user', content_json: JSON.stringify([{ type: 'text', text: 'cloned' }]), created_at: 150, turn_id: 'turn-clone' },
        ],
      });
      expect(first).toBe(true);

      // Second load into the same (now-initialized) target is rejected — the
      // getMeta() guard fires — and does NOT append duplicate messages.
      const second = store.loadFromClone({
        chat_id: 'store-chat-clone-guard',
        owner_user_id: 'u-clone-owner',
        state_json: '{}',
        created_at: 300,
        last_msg_at: 400,
        messages: [
          { seq: 1, role: 'user', content_json: JSON.stringify([{ type: 'text', text: 'cloned again' }]), created_at: 350, turn_id: 'turn-clone-2' },
        ],
      });
      expect(second).toBe(false);
      expect(store.listMessages().map((row) => row.seq)).toEqual([1]);
    });
  });

  it('claims pending turn runs in created order and completes them', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('store-chat-runs-claim'));

    await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);

      expect(store.createPendingTurnRun({
        turn_id: 'run-a',
        user_id: 'u',
        chat_id: 'c',
        now: 100,
      })).toBe(true);
      expect(store.createPendingTurnRun({
        turn_id: 'run-b',
        user_id: 'u',
        chat_id: 'c',
        now: 200,
      })).toBe(true);
      expect(store.createPendingTurnRun({
        turn_id: 'run-a',
        user_id: 'u',
        chat_id: 'c',
        now: 300,
      })).toBe(false);

      const claimed = store.claimNextRunnable(400);

      expect(claimed?.turn_id).toBe('run-a');
      expect(claimed?.status).toBe('running');
      expect(claimed?.attempt_count).toBe(1);
      expect(claimed?.lease_generation).toBe(1);
      expect(store.getTurnRun('run-a')?.status).toBe('running');
      expect(store.hasPendingTurnRuns()).toBe(true);
      // Node 07: one run executes at a time.
      expect(store.claimNextRunnable(450)).toBeUndefined();

      expect(store.finishRun('run-a', claimed!.lease_generation, 'completed', null, 500)).toBe(true);

      expect(store.getTurnRun('run-a')?.status).toBe('completed');
      expect(store.claimNextRunnable(600)?.turn_id).toBe('run-b');
    });
  });

  it('records and resolves a frontend-tool wait', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('store-chat-runs-wait'));

    await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);

      store.createPendingTurnRun({
        turn_id: 'run-wait',
        user_id: 'u',
        chat_id: 'c',
        now: 100,
      });
      const run = store.claimNextRunnable(150);
      store.enterWait('run-wait', run!.lease_generation, 'tool-1', 10_000, 200);

      const waiting = store.getWaitingFrontendToolRun();

      expect(waiting?.turn_id).toBe('run-wait');
      expect(waiting?.pending_tool_use_id).toBe('tool-1');
      expect(waiting?.expires_at).toBe(10_000);
      expect(store.hasWaitingFrontendToolRun()).toBe(true);

      expect(store.leaveWait('run-wait', 'tool-1', 'completed', null, 250)).toBe(true);

      expect(store.getTurnRun('run-wait')?.status).toBe('completed');
      expect(store.hasWaitingFrontendToolRun()).toBe(false);
    });
  });

  it('lists running rows whose lease ended, also a row from before migration 6', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('store-chat-runs-stale'));

    await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);

      store.createPendingTurnRun({
        turn_id: 'retry-me',
        user_id: 'u',
        chat_id: 'c',
        now: 100,
      });
      store.claimNextRunnable(200);

      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (
          turn_id, user_id, chat_id, status, thinking_strategy,
          pending_tool_use_id, attempt_count, last_error,
          created_at, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        'fail-budget',
        'u',
        'c',
        'running',
        'turn',
        null,
        3,
        null,
        100,
        100,
        100,
      );

      // Node 07 spec 9.2: the lease end decides, not attempt_count. Task 13 recovery counts one failure each.
      expect(store.listExpiredLeases(200 + RUN_LEASE_MS - 1).map((run) => run.turn_id)).toEqual(['fail-budget']);
      expect(store.listExpiredLeases(10 * 60 * 1000).map((run) => run.turn_id)).toEqual(['fail-budget', 'retry-me']);
    });
  });
});

describe('UserStore', () => {
  it('hides chat index upsert details behind addChat', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('store-user-1'));

    await runInDurableObject(stub, async (_, ctx) => {
      const store = new UserStore(ctx.storage);

      store.addChat('c-1', { title: 'first', last_msg_at: 100, now: 90 });
      store.addChat('c-1', { title: 'ignored', last_msg_at: 200, now: 190 });

      expect(store.listChats()).toEqual([
        { chat_id: 'c-1', title: 'first', last_msg_at: 200, created_at: 90 },
      ]);
    });
  });

  it('fills a missing chat title without replacing an existing one', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('store-user-title-fill'));

    await runInDurableObject(stub, async (_, ctx) => {
      const store = new UserStore(ctx.storage);

      store.addChat('c-1', { last_msg_at: 100, now: 90 });
      store.addChat('c-1', { title: 'first real prompt', last_msg_at: 200, now: 190 });
      store.addChat('c-1', { title: 'later prompt should not replace it', last_msg_at: 300, now: 290 });

      expect(store.listChats()).toEqual([
        { chat_id: 'c-1', title: 'first real prompt', last_msg_at: 300, created_at: 90 },
      ]);
    });
  });
});
