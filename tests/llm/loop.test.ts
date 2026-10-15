import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { HUMAN_WAIT_MS } from '../../src/agent-contracts';
import { runTurn } from '../../src/llm/tool_loop';
import type { ServerFrame } from '../../src/wire/frames';
import { MCQ_INPUT, callsReply, queueReplies, seedClaimedRun, textReply } from './loop-kit';

afterEach(() => vi.restoreAllMocks());

function socketFrames(ctx: DurableObjectState, onSend?: (frame: ServerFrame) => void): ServerFrame[] {
  const out: ServerFrame[] = [];
  const pair = new WebSocketPair();
  ctx.acceptWebSocket(pair[1]);
  pair[1].serializeAttachment({ v: 1, mode: 'legacy', user_id: 'u1', chat_id: 'c' });
  const send = pair[1].send.bind(pair[1]);
  pair[1].send = ((message: string) => {
    const frame = JSON.parse(message) as ServerFrame;
    onSend?.(frame);
    out.push(frame);
    return send(message);
  }) as typeof pair[1]['send'];
  return out;
}

async function inChat<T>(name: string, run: (ctx: DurableObjectState) => Promise<T>): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  return runInDurableObject(stub, async (_, ctx) => run(ctx));
}

describe('runTurn (node 07 spec 5 and 6)', () => {
  it('a text reply completes, and block_end follows the saved content', async () => {
    queueReplies(() => textReply('Hello'));
    const out = await inChat('loop-text', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-text');
      const frames = socketFrames(ctx, (frame) => {
        if (frame.type === 'block_end') {
          const row = new ChatStore(ctx.storage).listMessages().at(-1);
          expect(row?.content_json).toContain('Hello');
        }
      });
      const outcome = await runTurn(ctx, env, run);
      return { outcome, types: frames.map((f) => f.type) };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.types).toEqual(['turn_begin', 'delta', 'block_end']);
  });

  it('saves the question wait and its deadline before the question goes out (case 1)', async () => {
    queueReplies(() => callsReply([{ name: 'show_multiple_choice_questions', args: MCQ_INPUT }]));
    const out = await inChat('loop-mcq', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-mcq');
      let seenAtSend: unknown = null;
      socketFrames(ctx, (frame) => {
        if (frame.type === 'tool_use') {
          seenAtSend = {
            run: new ChatStore(ctx.storage).getTurnRun('turn-1'),
            call: new CallLedger(ctx.storage).get(frame.block.id),
          };
        }
      });
      const before = Date.now();
      const outcome = await runTurn(ctx, env, run);
      return { outcome, seenAtSend, before };
    });
    expect(out.outcome).toMatchObject({ status: 'waiting', role: 'human', tool_use_id: expect.stringMatching(/^tu_\d+_0$/) });
    const seen = out.seenAtSend as { run: { status: string; expires_at: number }; call: { status: string; dispatch_state: string } };
    expect(seen.run.status).toBe('waiting_frontend_tool');
    expect(seen.run.expires_at).toBeGreaterThanOrEqual(out.before + HUMAN_WAIT_MS);
    expect(seen.call).toMatchObject({ status: 'open', dispatch_state: 'issued' });
  });

  it('closes every call of a mixed batch, runs server calls one at a time in order, and sends no dropped card (case 13)', async () => {
    queueReplies(
      () => callsReply([
        { name: 'render_products', args: { products: [{ id: 'p1' }] } },
        { name: 'update_chat_state', args: { updates: { primary_goal: 'sleep' } } },
        { name: 'show_multiple_choice_questions', args: MCQ_INPUT },
        { name: 'steal_cookies', args: {} },
        { name: 'update_chat_state', args: { updates: { category_in_focus: 'magnesium' } } },
      ]),
      () => textReply('done'),
    );
    const out = await inChat('loop-mixed', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-mixed');
      const frames = socketFrames(ctx);
      const outcome = await runTurn(ctx, env, run);
      const calls = new CallLedger(ctx.storage).listAll().map((c) => [c.tool_name, c.status, c.outcome_kind, c.outcome_cause, c.dispatch_state]);
      return { outcome, calls, toolUses: frames.filter((f) => f.type === 'tool_use').length };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.calls).toEqual([
      ['render_products', 'closed', 'synthetic', 'dropped_parallel', 'prepared'],
      ['update_chat_state', 'closed', 'accepted', null, 'issued'],
      ['show_multiple_choice_questions', 'closed', 'synthetic', 'dropped_parallel', 'prepared'],
      ['steal_cookies', 'closed', 'synthetic', 'invalid_input', 'prepared'],
      ['update_chat_state', 'closed', 'accepted', null, 'issued'],
    ]);
    expect(out.toolUses).toBe(0);
  });

  it('commits the first server outcome before the second server call starts', async () => {
    queueReplies(
      () => callsReply([{ name: 'update_chat_state', args: { updates: { primary_goal: 'sleep' } } }, { name: 'update_chat_state', args: { updates: { category_in_focus: 'magnesium' } } }]),
      () => textReply('done'),
    );
    const out = await inChat('loop-sequential', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-sequential');
      const ledger = new CallLedger(ctx.storage);
      const seen: string[] = [];
      socketFrames(ctx, (frame) => {
        if (frame.type === 'agent_activity' && frame.block.status === 'running') {
          seen.push(ledger.listAll().map((c) => `${c.tool_name}:${c.status}`).join(','));
        }
      });
      await runTurn(ctx, env, run);
      return seen;
    });
    expect(out).toEqual(['update_chat_state:open,update_chat_state:open', 'update_chat_state:closed,update_chat_state:open']);
  });

  it('delivers display cards and closes them ack_only with no result row', async () => {
    queueReplies(() => callsReply([{ name: 'render_products', args: { products: [{ id: 'p1' }] } }]));
    const out = await inChat('loop-display', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-display');
      const frames = socketFrames(ctx);
      const outcome = await runTurn(ctx, env, run);
      return { outcome, frames, call: new CallLedger(ctx.storage).listAll()[0], rows: new ChatStore(ctx.storage).listMessages().length };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.call).toMatchObject({ outcome_kind: 'ack_only', result_seq: null });
    expect(out.frames.filter((f) => f.type === 'tool_use')).toHaveLength(1);
    expect(out.rows).toBe(2);
  });

  it('closes bad arguments as invalid_input and lets the model correct itself', async () => {
    const ai = queueReplies(() => callsReply([{ name: 'get_chat_state', args: '{"x":' }]), () => textReply('fixed'));
    const out = await inChat('loop-invalid', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-invalid');
      const outcome = await runTurn(ctx, env, run);
      return { outcome, call: new CallLedger(ctx.storage).listAll()[0] };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.call).toMatchObject({ outcome_cause: 'invalid_input', input_valid: false });
    const second = ai.mock.calls[1]?.[1] as { messages: Array<{ role: string; content: unknown }> };
    expect(second.messages.find((m) => m.role === 'tool')?.content).toMatch(/^Not run\. The call input is not valid/);
  });

  it('stops at the persisted step cap without a model call', async () => {
    const ai = queueReplies(() => textReply('never'));
    const outcome = await inChat('loop-cap', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-cap');
      ctx.storage.sql.exec(`UPDATE turn_runs SET model_steps = 5 WHERE turn_id = 'turn-1'`);
      return runTurn(ctx, env, run);
    });
    expect(outcome).toEqual({ status: 'limit', scope: 'chat' });
    expect(ai).not.toHaveBeenCalled();
  });

  it('a stale attempt writes no content (case 11)', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      await gate;
      return textReply('late') as unknown as Awaited<ReturnType<typeof env.AI.run>>;
    });
    const out = await inChat('loop-stale', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-stale');
      const pending = runTurn(ctx, env, run);
      ctx.storage.sql.exec(`UPDATE turn_runs SET lease_generation = lease_generation + 1 WHERE turn_id = 'turn-1'`);
      release();
      const outcome = await pending;
      return { outcome, rows: new ChatStore(ctx.storage).listMessages().length };
    });
    expect(out.outcome).toEqual({ status: 'stale' });
    expect(out.rows).toBe(1);
  });

  it('a malformed model event is an infrastructure failure with no ledger row', async () => {
    vi.spyOn(env.AI, 'run').mockImplementation(async () => new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[\n\n')); c.close(); },
    }) as unknown as Awaited<ReturnType<typeof env.AI.run>>);
    const out = await inChat('loop-malformed', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-malformed');
      return { outcome: await runTurn(ctx, env, run), calls: new CallLedger(ctx.storage).listAll().length };
    });
    expect(out).toEqual({ outcome: { status: 'infra_failed', code: 'malformed_event' }, calls: 0 });
  });

  it('a server call over its timeout closes as no_response and the loop goes on', async () => {
    queueReplies(() => callsReply([{ name: 'lookup_supplement_facts', args: { query: 'zinc' } }]), () => textReply('ok'));
    const hanging = { ...env, AI_SEARCH_BINDING: { search: () => new Promise(() => {}) } } as unknown as Env;
    const out = await inChat('loop-timeout', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-timeout');
      const outcome = await runTurn(ctx, hanging, run, { serverCallTimeoutMs: 30 });
      return { outcome, call: new CallLedger(ctx.storage).listAll()[0] };
    });
    expect(out.call).toMatchObject({ outcome_kind: 'synthetic', outcome_cause: 'no_response', dispatch_state: 'issued' });
  });
});

describe('setup calls before the first model step are bounded (spec 9.2)', () => {
  it('a hung profile read does not hold the run', async () => {
    queueReplies(() => textReply('Hello'));
    vi.spyOn(env.USER_DO, 'get').mockReturnValue({ getProfile: () => new Promise(() => {}) } as never);
    const outcome = await inChat('loop-hung-profile', async (ctx) => (
      runTurn(ctx, env, seedClaimedRun(ctx, 'loop-hung-profile'), { setupCallTimeoutMs: 50 })
    ));
    expect(outcome).toEqual({ status: 'completed' });
  });

  it('a hung routes read uses the default routes', async () => {
    queueReplies(() => textReply('Hello'));
    vi.spyOn(env.KV_CONFIG, 'get').mockImplementation((() => new Promise(() => {})) as never);
    const outcome = await inChat('loop-hung-routes', async (ctx) => (
      runTurn(ctx, env, seedClaimedRun(ctx, 'loop-hung-routes'), { setupCallTimeoutMs: 50 })
    ));
    expect(outcome).toEqual({ status: 'completed' });
  });

  it('a hung profile update skips the promotion and keeps the pending updates', async () => {
    queueReplies(() => textReply('Saved.'));
    vi.spyOn(env.USER_DO, 'get').mockReturnValue({
      getProfile: async () => ({ ok: true, profile: {} }),
      updateProfile: () => new Promise(() => {}),
    } as never);
    const out = await inChat('loop-hung-update', async (ctx) => {
      const run = seedClaimedRun(ctx, 'loop-hung-update', 'turn-1', 'yes, save it');
      ctx.storage.sql.exec(`UPDATE chat_meta SET state_json = ? WHERE id = 1`, JSON.stringify({ pending_profile_updates: { age: 34 } }));
      const outcome = await runTurn(ctx, env, run, { setupCallTimeoutMs: 50 });
      const state = JSON.parse(String(ctx.storage.sql.exec(`SELECT state_json FROM chat_meta WHERE id = 1`).one()['state_json'])) as Record<string, unknown>;
      return { outcome, pending: state['pending_profile_updates'] };
    });
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.pending).toEqual({ age: 34 });
  });
});
