import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { directTurnStatus, replayFrames, stableResumeSeq } from '../../src/direct/resume';
import {
  DISPLAY_EFFECT_TOOL_NAMES,
  HUMAN_INPUT_TOOL_NAMES,
  INTERNAL_TOOL_NAMES,
} from '../../src/llm/tool_specs';
import { LEGACY_DATA_TOOL_NAMES } from '../../src/wire/public-content';

function first(names: ReadonlySet<string>): string {
  const name = [...names][0];
  if (name === undefined) throw new Error('empty tool set');
  return name;
}

const HUMAN = first(HUMAN_INPUT_TOOL_NAMES);
const DATA = first(LEGACY_DATA_TOOL_NAMES);
const INTERNAL = first(INTERNAL_TOOL_NAMES);
const DISPLAY = first(DISPLAY_EFFECT_TOOL_NAMES);

async function inChat<T>(name: string, run: (store: ChatStore, ledger: CallLedger, ctx: DurableObjectState) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  return runInDurableObject(stub, async (_, ctx) => run(new ChatStore(ctx.storage), new CallLedger(ctx.storage), ctx));
}

/** Sets a run state directly. These tests read the projection, not the transitions. */
function setStatus(ctx: DurableObjectState, turnId: string, status: string, pending: string | null = null): void {
  ctx.storage.sql.exec('UPDATE turn_runs SET status = ?, pending_tool_use_id = ? WHERE turn_id = ?', status, pending, turnId);
}

function row(store: ChatStore, seq: number, role: 'user' | 'assistant', content: unknown[], turnId?: string): void {
  store.insertMessage({ seq, role, content_json: JSON.stringify(content), created_at: seq, turn_id: turnId ?? null });
}

const text = (value: string) => ({ type: 'text', text: value });

describe('stableResumeSeq', () => {
  it('is 0 for an empty chat and the max replayable seq when every turn is finished', async () => {
    expect(await inChat('stable-1', (store) => stableResumeSeq(store))).toBe(0);
    const settled = await inChat('stable-2', (store, _ledger, ctx) => {
      row(store, 1, 'user', [text('q')], 't1');
      row(store, 2, 'assistant', [text('a')]);
      store.createPendingTurnRun({ turn_id: 't1', user_id: 'u', chat_id: 'c', now: 1 });
      setStatus(ctx, 't1', 'completed');
      return stableResumeSeq(store);
    });
    expect(settled).toBe(2);
  });

  it('stays before the trigger of an unfinished turn, even when rows above it exist', async () => {
    const result = await inChat('stable-3', (store) => {
      row(store, 1, 'user', [text('q1')], 't1');
      row(store, 2, 'assistant', [text('a1')]);
      row(store, 3, 'user', [text('q2')], 't2');
      row(store, 4, 'assistant', [text('partial')]);
      store.createPendingTurnRun({ turn_id: 't2', user_id: 'u', chat_id: 'c', now: 3 });
      return stableResumeSeq(store);
    });
    expect(result).toBe(2);
  });
});

describe('directTurnStatus', () => {
  it('maps every stored state of a turn', async () => {
    const statuses = await inChat('status-1', (store, ledger, ctx) => {
      row(store, 1, 'user', [text('a')], 't-pending');
      row(store, 2, 'user', [text('b')], 't-running');
      row(store, 3, 'user', [text('c')], 't-done');
      row(store, 4, 'user', [text('d')], 't-failed');
      row(store, 5, 'user', [text('e')], 't-legacy');
      row(store, 6, 'user', [text('f')], 't-human');
      row(store, 7, 'assistant', [{ type: 'tool_use', id: 'mcq-1', name: HUMAN, input: {} }]);
      row(store, 8, 'user', [text('g')], 't-data');
      row(store, 9, 'assistant', [{ type: 'tool_use', id: 'data-1', name: DATA, input: {} }]);
      // Claim t-running while it is the only pending run. The claim order is created_at, then turn_id.
      store.createPendingTurnRun({ turn_id: 't-running', user_id: 'u', chat_id: 'c', now: 1 });
      store.claimNextRunnable(2);
      for (const id of ['t-pending', 't-done', 't-failed', 't-human', 't-data']) {
        store.createPendingTurnRun({ turn_id: id, user_id: 'u', chat_id: 'c', now: 3 });
      }
      setStatus(ctx, 't-done', 'completed');
      setStatus(ctx, 't-failed', 'failed');
      setStatus(ctx, 't-human', 'waiting_frontend_tool', 'mcq-1');
      setStatus(ctx, 't-data', 'waiting_frontend_tool', 'data-1');
      return ['t-unknown', 't-pending', 't-running', 't-done', 't-failed', 't-legacy', 't-human', 't-data']
        .map((id) => directTurnStatus(store, ledger, id));
    });
    expect(statuses).toEqual(['not_found', 'pending', 'running', 'completed', 'failed', 'completed', 'waiting_input', 'running']);
  });
});

describe('replayFrames', () => {
  it('replays the public projection above the cursor in the legacy frame shapes', async () => {
    const replay = await inChat('replay-1', (store, ledger) => {
      row(store, 1, 'user', [text('q')], 't1');
      row(store, 2, 'assistant', [
        text('Here are options.'),
        { type: 'tool_use', id: 'show-1', name: DISPLAY, input: { a: 1 } },
        { type: 'tool_use', id: 'internal-1', name: INTERNAL, input: {} },
        { type: 'agent_activity', tool_use_id: 'internal-1', name: INTERNAL, label: 'Working', status: 'complete' },
      ]);
      row(store, 3, 'user', [{ type: 'tool_result', tool_use_id: 'internal-1', content: [text('secret')] }]);
      return replayFrames(store, ledger, 1);
    });
    expect(replay).toEqual({
      replayedThrough: 2,
      frames: [
        { type: 'block_end', seq: 2, block: text('Here are options.') },
        { type: 'tool_use', seq: 2, block: { type: 'tool_use', id: 'show-1', name: DISPLAY, input: { a: 1 } } },
        { type: 'agent_activity', seq: 2, block: { type: 'agent_activity', tool_use_id: 'internal-1', name: INTERNAL, label: 'Working', status: 'complete' } },
      ],
    });
  });

  it('replays nothing and keeps the cursor when no row is above it', async () => {
    const replay = await inChat('replay-2', (store, ledger) => {
      row(store, 1, 'user', [text('q')], 't1');
      return replayFrames(store, ledger, 1);
    });
    expect(replay).toEqual({ frames: [], replayedThrough: 1 });
  });
});
