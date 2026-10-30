import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { NO_BUYING, type BuyingHooks } from '../../src/buying/hooks';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { runModelStep, type ModelStepInput } from '../../src/llm/model-step';
import { applyRunOutcome } from '../../src/llm/run-outcome';
import { recoverExpiredLeases } from '../../src/llm/recovery';
import { runTurn, type ClaimedRun } from '../../src/llm/tool_loop';
import type { StreamSink } from '../../src/llm/stream';
import type { ContentBlock } from '../../src/wire/frames';
import { callsReply, queueReplies, seedClaimedRun, textReply } from './loop-kit';

afterEach(() => vi.restoreAllMocks());

const enc = new TextEncoder();

function sseDelta(delta: Record<string, unknown>): Uint8Array {
  return enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
}

/** Fence ticks every few milliseconds. Idle and total stay long so a stop wins. */
const FAST_FENCE = { firstByteMs: 40, idleMs: 2_000, totalMs: 5_000 };

function sink(): StreamSink {
  return { emit: () => {}, iterSeq: 7, setIterSeq: () => {} };
}

async function inChat<T>(name: string, run: (ctx: DurableObjectState) => Promise<T> | T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  return runInDurableObject(stub, async (_, ctx) => run(ctx));
}

function blocksOf(content_json: string): ContentBlock[] {
  return JSON.parse(content_json) as ContentBlock[];
}

describe('runModelStep: a stop keeps the partial', () => {
  it('a cancelled step releases held text and keeps reasoning assembled so far', async () => {
    let pulls = 0;
    let current = true;
    const open: ModelStepInput['open'] = async () => new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(sseDelta({ reasoning: 'because ' }));
          return;
        }
        if (pulls === 2) {
          controller.enqueue(sseDelta({ content: 'Hello wor' }));
          return;
        }
        current = false;
        return new Promise(() => {});
      },
    });
    const result = await runModelStep({
      open,
      sink: sink(),
      assistantSeq: 7,
      limits: FAST_FENCE,
      isCurrent: () => current,
    });
    expect(result).toEqual({ kind: 'cancelled', text: 'Hello wor', reasoning: 'because ' });
  });
});

describe('runTurn: stop ends the attempt', () => {
  it('a stop during a stalled step saves the partial and finishes the run stopped', async () => {
    const seen: string[] = [];
    const hooks: BuyingHooks = {
      ...NO_BUYING,
      onRunEnded: (_store, id, end) => { seen.push(`${id}:${end}`); },
    };
    const out = await inChat('stop-partial', async (ctx) => {
      const run = seedClaimedRun(ctx, 'stop-partial');
      const store = new ChatStore(ctx.storage);
      let sent = false;
      vi.spyOn(env.AI, 'run').mockImplementation(async () => new ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(sseDelta({ content: 'Hello wor' }));
            return;
          }
          store.requestCancel(run.turn_id, Date.now(), 5000);
          return new Promise(() => {});
        },
      }) as unknown as Awaited<ReturnType<typeof env.AI.run>>);
      const outcome = await runTurn(ctx, env, run, { streamLimits: FAST_FENCE });
      const end = store.transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now(), hooks));
      const assistant = store.listMessages().filter((row) => row.role === 'assistant');
      return { outcome, end, row: store.getTurnRun(run.turn_id), assistant, seen: [...seen] };
    });
    expect(out.outcome).toEqual({ status: 'stopped', seq: expect.any(Number), partial: { text: 'Hello wor', reasoning: '' } });
    expect(out.end).toEqual({ kind: 'end', reason: 'aborted', error: null });
    expect(out.row).toMatchObject({ status: 'completed', last_error: 'stopped' });
    expect(out.assistant.map((row) => blocksOf(row.content_json))).toEqual([[{ type: 'text', text: 'Hello wor' }]]);
    expect(out.seen).toEqual(['turn-1:stopped']);
  });

  it('a step that finishes with no stop flag completes and leaves last_error null', async () => {
    queueReplies(() => textReply('Hello'));
    const out = await inChat('stop-complete', async (ctx) => {
      const run = seedClaimedRun(ctx, 'stop-complete');
      const outcome = await runTurn(ctx, env, run);
      const store = new ChatStore(ctx.storage);
      const end = store.transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now()));
      return { outcome, end, row: store.getTurnRun(run.turn_id) };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.end).toEqual({ kind: 'end', reason: 'completed', error: null });
    expect(out.row).toMatchObject({ status: 'completed', last_error: null });
  });

  it('a cancelled step with a lost lease and no stop flag stays stale', async () => {
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => { started = resolve; });
    vi.spyOn(env.AI, 'run').mockImplementation(async () => new ReadableStream({
      pull() {
        started();
        return new Promise(() => {});
      },
    }) as unknown as Awaited<ReturnType<typeof env.AI.run>>);
    const out = await inChat('stop-lost-lease', async (ctx) => {
      const run = seedClaimedRun(ctx, 'stop-lost-lease');
      const pending = runTurn(ctx, env, run, { streamLimits: FAST_FENCE });
      await startedP;
      ctx.storage.sql.exec(`UPDATE turn_runs SET lease_generation = lease_generation + 1 WHERE turn_id = ?`, run.turn_id);
      const outcome = await pending;
      const store = new ChatStore(ctx.storage);
      const end = store.transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now()));
      return { outcome, end, status: store.getTurnRun(run.turn_id)?.status };
    });
    expect(out.outcome).toEqual({ status: 'stale' });
    expect(out.end).toEqual({ kind: 'none' });
    expect(out.status).toBe('running');
  });

  it('a stop flagged before the model step ends stopped with no partial and no model call', async () => {
    const ai = queueReplies(() => textReply('should-not-run'));
    const out = await inChat('stop-before-step', async (ctx) => {
      const run = seedClaimedRun(ctx, 'stop-before-step');
      const store = new ChatStore(ctx.storage);
      store.requestCancel(run.turn_id, Date.now(), 5000);
      const outcome = await runTurn(ctx, env, run, { streamLimits: FAST_FENCE });
      return { outcome, messages: store.listMessages().map((row) => row.role) };
    });
    expect(out.outcome).toEqual({ status: 'stopped', seq: null, partial: null });
    expect(ai).not.toHaveBeenCalled();
    expect(out.messages).toEqual(['user']);
  });

  it('a failed lease renewal after the stop flag ends stopped with no partial', async () => {
    const ai = queueReplies(() => textReply('should-not-run'));
    vi.spyOn(ChatStore.prototype, 'renewLease').mockImplementation(function (this: ChatStore, turn_id: string, _generation: number, now: number) {
      this.requestCancel(turn_id, now, 5000);
      return false;
    });
    const outcome = await inChat('stop-renew', async (ctx) => runTurn(ctx, env, seedClaimedRun(ctx, 'stop-renew'), { streamLimits: FAST_FENCE }));
    expect(outcome).toEqual({ status: 'stopped', seq: null, partial: null });
    expect(ai).not.toHaveBeenCalled();
  });

  it('a stop flagged during a server call ends stopped with no partial', async () => {
    queueReplies(() => callsReply([{ name: 'update_chat_state', args: { updates: { primary_goal: 'sleep' } } }]));
    const original = ChatStore.prototype.renewLease;
    let calls = 0;
    vi.spyOn(ChatStore.prototype, 'renewLease').mockImplementation(function (this: ChatStore, turn_id: string, generation: number, now: number) {
      calls += 1;
      if (calls >= 2) {
        this.requestCancel(turn_id, now, 5000);
        return false;
      }
      return original.call(this, turn_id, generation, now);
    });
    const outcome = await inChat('stop-server', async (ctx) => runTurn(ctx, env, seedClaimedRun(ctx, 'stop-server'), { streamLimits: FAST_FENCE }));
    expect(outcome).toEqual({ status: 'stopped', seq: null, partial: null });
  });

  it('a stop flagged in settleModelStep keeps the full reply on the reserved seq and is never re-queued', async () => {
    queueReplies(() => textReply('FULL REPLY'));
    const out = await inChat('stop-commit', async (ctx) => {
      const run = seedClaimedRun(ctx, 'stop-commit');
      const hooks: BuyingHooks = {
        ...NO_BUYING,
        settleModelStep: (tx, _admission, _usage, _cost, now) => {
          tx.requestCancel(run.turn_id, now, 5000);
        },
      };
      const outcome = await runTurn(ctx, env, run, { hooks, streamLimits: FAST_FENCE });
      const store = new ChatStore(ctx.storage);
      const end = store.transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now()));
      const again = recoverExpiredLeases(ctx, Date.now() + 60_000, NO_BUYING);
      const assistant = store.listMessages().filter((row) => row.role === 'assistant');
      return {
        outcome,
        end,
        row: store.getTurnRun(run.turn_id),
        claim: store.claimNextRunnable(Date.now())?.turn_id,
        again,
        texts: store.listMessages().map((row) => row.content_json),
        seq: assistant[0]?.seq ?? null,
      };
    });
    expect(out.outcome).toEqual({ status: 'stopped', seq: out.seq, partial: { text: 'FULL REPLY', reasoning: '' } });
    expect(out.end).toEqual({ kind: 'end', reason: 'aborted', error: null });
    expect(out.row).toMatchObject({ status: 'completed', last_error: 'stopped' });
    expect(out.claim).toBeUndefined();
    expect(out.again).toEqual([]);
    expect(out.texts.join('\n')).toContain('FULL REPLY');
  });
});

describe('applyRunOutcome: stopped', () => {
  async function stoppedRun<T>(name: string, run: (ctx: DurableObjectState, store: ChatStore, claimed: ClaimedRun) => T): Promise<T> {
    return inChat(name, (ctx) => {
      const claimed = seedClaimedRun(ctx, name);
      const store = new ChatStore(ctx.storage);
      return run(ctx, store, claimed);
    });
  }

  it('writes a thinking block and a text block, then ends the run aborted', async () => {
    const seen: Array<{ id: string; end: string; now: number }> = [];
    const hooks: BuyingHooks = {
      ...NO_BUYING,
      onRunEnded: (_store, id, end, now) => { seen.push({ id, end, now }); },
    };
    const out = await stoppedRun('stop-apply', (ctx, store, run) => {
      store.requestCancel(run.turn_id, 20, 5000);
      const seq = store.reserveAssistantRow(30).seq;
      const end = store.transaction((tx) => applyRunOutcome(
        tx,
        new CallLedger(ctx.storage),
        run,
        { status: 'stopped', seq, partial: { text: 'Hello wor', reasoning: 'because' } },
        40,
        hooks,
      ));
      const assistant = store.listMessages().filter((row) => row.role === 'assistant');
      return { end, row: store.getTurnRun(run.turn_id), assistant, seen: [...seen] };
    });
    expect(out.end).toEqual({ kind: 'end', reason: 'aborted', error: null });
    expect(out.row).toMatchObject({ status: 'completed', last_error: 'stopped' });
    expect(out.assistant.map((row) => blocksOf(row.content_json))).toEqual([[
      { type: 'thinking', thinking: 'because' },
      { type: 'text', text: 'Hello wor' },
    ]]);
    expect(out.seen).toEqual([{ id: 'turn-1', end: 'stopped', now: 40 }]);
  });

  it('does not fill the assistant row when the partial is empty', async () => {
    const out = await stoppedRun('stop-empty', (ctx, store, run) => {
      store.requestCancel(run.turn_id, 20, 5000);
      const seq = store.reserveAssistantRow(30).seq;
      const end = store.transaction((tx) => applyRunOutcome(
        tx,
        new CallLedger(ctx.storage),
        run,
        { status: 'stopped', seq, partial: { text: '', reasoning: '' } },
        40,
      ));
      return { end, roles: store.listMessages().map((row) => row.role), row: store.getTurnRun(run.turn_id) };
    });
    expect(out.end).toEqual({ kind: 'end', reason: 'aborted', error: null });
    expect(out.roles).toEqual(['user']);
    expect(out.row).toMatchObject({ status: 'completed', last_error: 'stopped' });
  });

  it('returns none when the stop cannot commit on this generation', async () => {
    const seen: string[] = [];
    const hooks: BuyingHooks = {
      ...NO_BUYING,
      onRunEnded: (_store, id, end) => { seen.push(`${id}:${end}`); },
    };
    const out = await stoppedRun('stop-stale-gen', (ctx, store, run) => {
      store.requestCancel(run.turn_id, 20, 5000);
      const end = store.transaction((tx) => applyRunOutcome(
        tx,
        new CallLedger(ctx.storage),
        { ...run, lease_generation: run.lease_generation + 9 },
        { status: 'stopped', seq: null, partial: null },
        40,
        hooks,
      ));
      return { end, status: store.getTurnRun(run.turn_id)?.status, seen: [...seen] };
    });
    expect(out.end).toEqual({ kind: 'none' });
    expect(out.status).toBe('running');
    expect(out.seen).toEqual([]);
  });
});
