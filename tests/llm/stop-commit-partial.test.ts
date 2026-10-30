import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { NO_BUYING, type BuyingHooks } from '../../src/buying/hooks';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { applyRunOutcome } from '../../src/llm/run-outcome';
import { runTurn } from '../../src/llm/tool_loop';
import type { ContentBlock } from '../../src/wire/frames';
import { queueReplies, seedClaimedRun, sse } from './loop-kit';

afterEach(() => {
  vi.restoreAllMocks();
});

function helloAndStateCall(): ReadableStream<Uint8Array> {
  return sse([{
    choices: [{
      index: 0,
      delta: {
        content: 'Hello world',
        tool_calls: [{
          index: 0,
          id: 'p0',
          function: {
            name: 'update_chat_state',
            arguments: JSON.stringify({ updates: { primary_goal: 'sleep' } }),
          },
        }],
      },
      finish_reason: 'tool_calls',
    }],
  }]);
}

async function inChat<T>(name: string, run: (ctx: DurableObjectState) => Promise<T>): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  return runInDurableObject(stub, async (_, ctx) => run(ctx));
}

describe('stop before commitBatch keeps the partial', () => {
  it('a stop flagged after a completed step keeps the partial and drops its tool call', async () => {
    queueReplies(() => helloAndStateCall());
    const out = await inChat('stop-commit-partial', async (ctx) => {
      const run = seedClaimedRun(ctx, 'stop-commit-partial');
      const hooks: BuyingHooks = {
        ...NO_BUYING,
        settleModelStep: (tx, _admission, _usage, _cost, now) => {
          tx.requestCancel(run.turn_id, now, 5000);
        },
      };
      const outcome = await runTurn(ctx, env, run, { hooks });
      const store = new ChatStore(ctx.storage);
      const end = store.transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now()));
      const reserved = ctx.storage.sql.exec<{ seq: number }>('SELECT seq FROM messages WHERE role = ? ORDER BY seq', 'assistant').toArray()[0];
      const assistant = store.listMessages().filter((row) => row.role === 'assistant').map((row) => JSON.parse(row.content_json) as ContentBlock[]);
      return {
        outcome,
        end,
        seq: reserved === undefined ? null : reserved.seq,
        assistant,
        calls: new CallLedger(ctx.storage).listAll().length,
        row: store.getTurnRun(run.turn_id),
      };
    });
    expect(out.outcome).toEqual({ status: 'stopped', seq: out.seq, partial: { text: 'Hello world', reasoning: '' } });
    expect(out.assistant).toEqual([[{ type: 'text', text: 'Hello world' }]]);
    expect(out.end).toEqual({ kind: 'end', reason: 'aborted', error: null });
    expect(out.row).toMatchObject({ status: 'completed', last_error: 'stopped' });
    expect(out.calls).toBe(0);
  });
});
