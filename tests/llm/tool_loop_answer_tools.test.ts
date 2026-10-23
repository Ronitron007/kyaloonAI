import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { parseContract } from '../../src/agent-contracts';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { FindStore } from '../../src/database/find-store';
import { announceRunEnd, applyRunOutcome, FIXED_ERRORS } from '../../src/llm/run-outcome';
import { ANSWER_ENGINE_ITERATION_CAP, ITERATION_CAP, runTurn, type ClaimedRun, type TurnDeps } from '../../src/llm/tool_loop';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import { DISPLAY_ACK, MISSING_RESULT, toOpenAI } from '../../src/llm/translator';
import { projectPublicMessages } from '../../src/wire/public-content';
import type { ServerFrame, ToolUseBlock } from '../../src/wire/frames';
import { ANSWER_ROUTES_ON, badAnswer, FIND_ARGS, findCatalog, GLYCINATE, goodAnswer, SWEETENER } from './answer-kit';
import { callsReply, queueReplies, seedClaimedRun, textReply } from './loop-kit';

// RealDose design 2026-10-21-find-products-mvp, `mvp.publish_answer` and `mvp.wiring`: the three
// tools inside ChatDO, from the model call to the stored find, the delivered card and the replay.

afterEach(() => vi.restoreAllMocks());

const ANSWER_TOOLS = ['get_category_context', 'find_products', 'publish_answer'];

function socketFrames(ctx: DurableObjectState): ServerFrame[] {
  const out: ServerFrame[] = [];
  const pair = new WebSocketPair();
  ctx.acceptWebSocket(pair[1]);
  pair[1].serializeAttachment({ v: 1, mode: 'legacy', user_id: 'u1', chat_id: 'c' });
  const send = pair[1].send.bind(pair[1]);
  pair[1].send = ((message: string) => {
    out.push(JSON.parse(message) as ServerFrame);
    return send(message);
  }) as typeof pair[1]['send'];
  return out;
}

async function inChat<T>(name: string, work: (ctx: DurableObjectState) => Promise<T>): Promise<T> {
  return runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(name)), async (_, ctx) => work(ctx));
}

const routesOn = { ...DEFAULT_TOOL_ROUTES, ...ANSWER_ROUTES_ON };
const deps = (over: Partial<TurnDeps> = {}): TurnDeps => ({ toolRoutes: routesOn, openCatalogDb: () => findCatalog().db, ...over });

const cards = (frames: readonly ServerFrame[]): ToolUseBlock[] =>
  frames.flatMap((frame) => (frame.type === 'tool_use' && frame.block.name === 'render_answer_card' ? [frame.block] : []));

function toolMessages(ctx: DurableObjectState) {
  const messages = toOpenAI({ history: new ChatStore(ctx.storage).listMessages(), calls: new CallLedger(ctx.storage).listAll(), systemPrompt: 's', state: {}, profile: {} });
  const names = new Map(messages.flatMap((message) => (message.role === 'assistant' ? (message.tool_calls ?? []).map((tc) => [tc.id, tc.function.name] as const) : [])));
  return messages.flatMap((message) => (message.role === 'tool' ? [{ name: names.get(message.tool_call_id), content: message.content }] : []));
}

/** Finishes the claimed run, then stores and claims the next turn of the chat. */
function nextTurn(ctx: DurableObjectState, done: ClaimedRun, turnId: string): ClaimedRun {
  const store = new ChatStore(ctx.storage);
  store.finishRun(done.turn_id, done.lease_generation, 'completed', null, Date.now());
  store.insertUserMessage({ turn_id: turnId, content_json: JSON.stringify([{ type: 'text', text: 'and without sweetener?' }]), created_at: Date.now() });
  store.createPendingTurnRun({ turn_id: turnId, user_id: 'u1', chat_id: done.chat_id, now: Date.now() });
  const run = store.claimNextRunnable(Date.now());
  if (run === undefined) throw new Error('no claim');
  return { turn_id: run.turn_id, user_id: run.user_id, chat_id: run.chat_id, lease_generation: run.lease_generation };
}

describe('the answer-engine tools in the tool loop', () => {
  it('with the default routes, the model is not offered the three tools', async () => {
    const ai = queueReplies(() => textReply('Hello'));
    await inChat('answer-loop-off', async (ctx) => {
      await runTurn(ctx, env, seedClaimedRun(ctx, 'answer-loop-off'), { toolRoutes: DEFAULT_TOOL_ROUTES });
    });
    const offered = (ai.mock.calls[0]?.[1] as { tools: Array<{ function: { name: string } }> }).tools.map((tool) => tool.function.name);
    expect(offered).toEqual(expect.arrayContaining(['search_products', 'render_products']));
    expect(offered.filter((name) => ANSWER_TOOLS.includes(name))).toEqual([]);
  });

  it('with the routes on, the model is offered the three tools with their zod schemas', async () => {
    const ai = queueReplies(() => textReply('Hello'));
    await inChat('answer-loop-on', async (ctx) => {
      await runTurn(ctx, env, seedClaimedRun(ctx, 'answer-loop-on'), { toolRoutes: routesOn });
    });
    const offered = (ai.mock.calls[0]?.[1] as { tools: Array<{ function: { name: string; parameters: { required?: string[] } } }> }).tools;
    expect(offered.filter((tool) => ANSWER_TOOLS.includes(tool.function.name)).map((tool) => [tool.function.name, tool.function.parameters.required])).toEqual([
      ['get_category_context', ['message', 'rewrite_terms']],
      ['find_products', ['collections', 'constraints', 'conditions', 'text', 'objective', 'tilts', 'mentions', 'unresolved']],
      ['publish_answer', ['find_id', 'headline', 'items', 'notes']],
    ]);
  });

  it('find_products then publish_answer: one stored find, one card that release 6 takes, and a replay with no missing result', async () => {
    const ai = queueReplies(
      () => callsReply([{ name: 'find_products', args: FIND_ARGS }]),
      () => callsReply([{ name: 'publish_answer', args: goodAnswer('tu_2_0') }]),
      () => textReply('Here is the pick.'),
    );
    const out = await inChat('answer-loop-publish', async (ctx) => {
      const frames = socketFrames(ctx);
      const outcome = await runTurn(ctx, env, seedClaimedRun(ctx, 'answer-loop-publish'), deps());
      const ledger = new CallLedger(ctx.storage);
      return {
        outcome,
        finds: ctx.storage.sql.exec('SELECT find_id, refusals FROM find_results').toArray(),
        cards: cards(frames),
        activity: frames.flatMap((frame) => (frame.type === 'agent_activity' ? [[frame.block.name, frame.block.status]] : [])),
        cardCall: ledger.get('tu_4_1'),
        replay: toolMessages(ctx),
        history: projectPublicMessages(new ChatStore(ctx.storage).listMessages(), ledger.listAll()),
      };
    });

    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.finds).toEqual([{ find_id: 'tu_2_0', refusals: 0 }]);
    expect(out.cards).toHaveLength(1);
    const [card] = out.cards;
    expect(card?.id).toBe('tu_4_1');
    const parsed = parseContract('RenderAnswerCardInput', card?.input);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.value).toMatchObject({
      find_id: 'tu_2_0',
      outcome: 'matches',
      headline: 'Magnesium Glycinate names no sweetener on its label.',
      items: [{
        product_id: GLYCINATE, rank: 1, lane: 'match', eval_final: 7.4, block: null,
        claims: [{ attribute: 'magnesium_per_serving_mg', value: { shape: 'amount', num: 250, unit: 'mg' } }],
        conditions: [{ id: SWEETENER, label: 'No artificial sweetener', need: 'must', verdict: 'meets', evidence: [{ criterion: 'additive_profile', text: 'The label names no sweetener.' }] }],
      }],
      left_out: [{ reason: 'not graded', count: 25 }],
    });
    expect(out.activity).toEqual([['find_products', 'running'], ['find_products', 'complete'], ['publish_answer', 'running'], ['publish_answer', 'complete']]);
    expect(out.cardCall).toMatchObject({ tool_name: 'render_answer_card', capability_kind: 'display', status: 'closed', outcome_kind: 'ack_only', assistant_seq: 4, tool_index: 1 });

    // The replay to the model (review.card_replay_cost): each call of the model has its result, and the card stays out.
    expect(out.replay.map((message) => message.name)).toEqual(['find_products', 'publish_answer']);
    expect(out.replay.map((message) => message.content)).not.toContain(MISSING_RESULT);
    expect(JSON.parse(out.replay[1]?.content ?? '{}')).toEqual({ published: true, outcome: 'matches', items: 1 });
    expect(ai).toHaveBeenCalledTimes(3);
    const sent = JSON.stringify((ai.mock.calls[2]?.[1] as { messages: unknown[] }).messages);
    expect(sent).toContain('"name":"publish_answer"');
    expect(sent).not.toContain('render_answer_card');
    expect(sent).not.toContain(MISSING_RESULT);
    expect(sent).not.toContain(DISPLAY_ACK);

    // The app history keeps the card and the activity lines, and none of the three server calls.
    const blocks = out.history.flatMap((message) => message.content);
    expect(blocks.flatMap((block) => (block.type === 'tool_use' ? [block.name] : []))).toEqual(['render_answer_card']);
    expect(blocks.some((block) => block.type === 'tool_result')).toBe(false);
  });

  it('a second turn with two refused publishes gets the fallback card', async () => {
    queueReplies(
      () => callsReply([{ name: 'find_products', args: FIND_ARGS }]),
      () => textReply('I found two products.'),
      () => callsReply([{ name: 'publish_answer', args: badAnswer('tu_2_0') }]),
      () => callsReply([{ name: 'publish_answer', args: badAnswer('tu_2_0') }]),
      () => textReply('Here are the top products.'),
    );
    const out = await inChat('answer-loop-fallback', async (ctx) => {
      const first = seedClaimedRun(ctx, 'answer-loop-fallback');
      await runTurn(ctx, env, first, deps());
      const frames = socketFrames(ctx);
      const outcome = await runTurn(ctx, env, nextTurn(ctx, first, 'turn-2'), deps());
      return { outcome, frames, refusals: new FindStore(ctx.storage).get('tu_2_0')?.refusals, replay: toolMessages(ctx) };
    });

    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.refusals).toBe(2);
    const delivered = cards(out.frames);
    expect(delivered).toHaveLength(1);
    const parsed = parseContract('RenderAnswerCardInput', delivered[0]?.input);
    expect(parsed.ok && [parsed.value.outcome, parsed.value.headline, parsed.value.items.map((item) => [item.product_id, item.conditions.map((c) => c.verdict)])]).toEqual([
      'unknown',
      'These products might fit, but some facts are not confirmed.',
      [[GLYCINATE, ['unknown']], ['1a000000-0000-4000-8000-000000000002', ['unknown']]],
    ]);
    const publishes = out.replay.filter((message) => message.name === 'publish_answer').map((message) => JSON.parse(message.content) as Record<string, unknown>);
    expect(publishes.map((result) => [result['published'], result['refusals'], result['fallback']])).toEqual([[false, 1, undefined], [true, undefined, true]]);
    expect(out.replay.map((message) => message.content)).not.toContain(MISSING_RESULT);
  });

  it('three malformed publishes reach the tool: each counts, the second gives the fallback card once, and the turn completes', async () => {
    const malformed = (change: object) => ({ ...goodAnswer('tu_2_0'), items: [{ ...goodAnswer('tu_2_0').items[0], ...change }] });
    queueReplies(
      () => callsReply([{ name: 'find_products', args: FIND_ARGS }]),
      () => callsReply([{ name: 'publish_answer', args: malformed({ verdicts: undefined }) }]),
      () => callsReply([{ name: 'publish_answer', args: malformed({ verdicts: [{ condition: SWEETENER, verdict: 'likely', evidence: [] }] }) }]),
      () => callsReply([{ name: 'publish_answer', args: malformed({ verdicts: undefined }) }]),
      () => textReply('Here are the top products.'),
    );
    const out = await inChat('answer-loop-malformed', async (ctx) => {
      const frames = socketFrames(ctx);
      const outcome = await runTurn(ctx, env, seedClaimedRun(ctx, 'answer-loop-malformed'), deps());
      return { outcome, frames, refusals: new FindStore(ctx.storage).get('tu_2_0')?.refusals, replay: toolMessages(ctx) };
    });

    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.refusals).toBe(3);
    const delivered = cards(out.frames);
    expect(delivered).toHaveLength(1);
    const parsed = parseContract('RenderAnswerCardInput', delivered[0]?.input);
    expect(parsed.ok && parsed.value.headline).toBe('These products might fit, but some facts are not confirmed.');
    const publishes = out.replay.filter((message) => message.name === 'publish_answer').map((message) => JSON.parse(message.content) as Record<string, unknown>);
    expect(publishes.map((result) => [result['published'], result['refusals'], result['fallback']])).toEqual([[false, 1, undefined], [true, undefined, true], [false, 3, undefined]]);
    expect(publishes[0]?.['failures']).toEqual([{ rule: 'input', detail: '/items/0/verdicts: Invalid input: expected array, received undefined' }]);
    expect(publishes[2]?.['note']).toBe('The fallback card of this find_id is already published. Fix each failure and call publish_answer again, or answer the shopper in text.');
  });

  it('a refusal count that moved before the close rolls the whole close back: the run is stale, and nothing is written', async () => {
    queueReplies(
      () => callsReply([{ name: 'find_products', args: FIND_ARGS }]),
      () => callsReply([{ name: 'publish_answer', args: badAnswer('tu_2_0') }]),
    );
    const out = await inChat('answer-loop-moved', async (ctx) => {
      // Another writer adds a refusal right after publish_answer reads the find, so its compare-and-set must fail.
      const read = FindStore.prototype.get;
      vi.spyOn(FindStore.prototype, 'get').mockImplementation(function (this: FindStore, find_id: string) {
        const stored = read.call(this, find_id);
        ctx.storage.sql.exec('UPDATE find_results SET refusals = refusals + 1 WHERE find_id = ?', find_id);
        return stored;
      });
      const frames = socketFrames(ctx);
      const outcome = await runTurn(ctx, env, seedClaimedRun(ctx, 'answer-loop-moved'), deps());
      return {
        outcome,
        frames,
        refusals: ctx.storage.sql.exec('SELECT refusals FROM find_results').toArray(),
        publish: new CallLedger(ctx.storage).get('tu_4_0'),
        stored: ctx.storage.sql.exec('SELECT content_json FROM messages').toArray().map((row) => String(row['content_json'])).join('\n'),
      };
    });

    expect(out.outcome).toEqual({ status: 'stale' });
    expect(out.refusals).toEqual([{ refusals: 1 }]);
    expect(out.publish).toMatchObject({ status: 'open', dispatch_state: 'issued', result_seq: null });
    expect(out.stored).not.toContain('"tool_use_id":"tu_4_0","content"');
    expect(out.stored).not.toContain('render_answer_card');
    expect(out.frames.filter((frame) => frame.type === 'agent_activity' && frame.block.status !== 'running').map((frame) => frame.type === 'agent_activity' && frame.block.name)).toEqual(['find_products']);
  });

  it('the worst malformed publish of 32 KiB: the refusal counts, and the stored result and the next request stay small (verify.error_list_unbounded)', async () => {
    const base = { find_id: 'tu_2_0', headline: 'One pick.', notes: [] };
    const fill = (item: unknown, size: number) => {
      const empty = JSON.stringify({ ...base, items: [] }).length;
      return { ...base, items: Array<unknown>(Math.floor((32_768 - empty) / size)).fill(item) };
    };
    // Zeros give one zod issue for each item. Empty objects give three, as no item has its three fields.
    const zeros = fill(0, 2);
    const objects = fill({}, 3);
    expect([JSON.stringify(zeros).length, JSON.stringify(objects).length].every((bytes) => bytes <= 32_768)).toBe(true);
    const ai = queueReplies(
      () => callsReply([{ name: 'find_products', args: FIND_ARGS }]),
      () => callsReply([{ name: 'publish_answer', args: zeros }]),
      () => callsReply([{ name: 'publish_answer', args: objects }]),
      () => textReply('Here are the top products.'),
    );
    const out = await inChat('answer-loop-worst', async (ctx) => {
      const outcome = await runTurn(ctx, env, seedClaimedRun(ctx, 'answer-loop-worst'), deps());
      const results = ['tu_4_0', 'tu_6_0'].map((id) => ctx.storage.sql.exec("SELECT content_json FROM messages WHERE role = 'user' AND content_json LIKE ?", `%"tool_use_id":"${id}"%`).toArray().map((row) => String(row['content_json'])));
      return { outcome, results, find: new FindStore(ctx.storage).get('tu_2_0') };
    });

    expect(out.outcome).toEqual({ status: 'completed' });
    expect(out.find).toMatchObject({ refusals: 2, fallback_sent: true });
    for (const rows of out.results) {
      expect(rows).toHaveLength(1);
      expect(rows[0]?.length).toBeLessThan(6_000);
    }
    const second = JSON.parse(JSON.parse(out.results[1]?.[0] ?? '[]')[0].content[0].text) as Record<string, unknown>;
    expect(second).toMatchObject({ published: true, fallback: true });
    const first = JSON.parse(JSON.parse(out.results[0]?.[0] ?? '[]')[0].content[0].text) as Record<string, unknown>;
    expect([first['refusals'], (first['failures'] as unknown[]).length, (first['more_failures'] as number) > 16_000]).toEqual([1, 20, true]);
    // Each later request holds the two inputs of 32 KiB, and the small results.
    const sizes = ai.mock.calls.map((callArgs) => JSON.stringify((callArgs[1] as { messages: unknown[] }).messages).length);
    expect(sizes.slice(2).every((bytes) => bytes < 120_000)).toBe(true);
  });

  it('a route group that is partly on offers none of the three tools (review.route_group)', async () => {
    const ai = queueReplies(() => textReply('Hello'));
    await inChat('answer-loop-partial', async (ctx) => {
      await runTurn(ctx, env, seedClaimedRun(ctx, 'answer-loop-partial'), { toolRoutes: { ...DEFAULT_TOOL_ROUTES, find_products: 'worker', publish_answer: 'worker' } });
    });
    const offered = (ai.mock.calls[0]?.[1] as { tools: Array<{ function: { name: string } }> }).tools.map((tool) => tool.function.name);
    expect(offered.filter((name) => ANSWER_TOOLS.includes(name))).toEqual([]);
  });
});

// review_wiring.step_cap: a turn with the answer engine on has ANSWER_ENGINE_ITERATION_CAP model steps. The flow takes
// 4 (get_category_context, find_products, publish_answer, the closing text). One find_products retry and one refused
// publish add 2. One step is spare.
describe('the step cap of a turn with the answer engine on', () => {
  const memoryCall = () => callsReply([{ name: 'update_chat_state', args: { updates: { primary_goal: 'sleep' } } }]);

  it('is 7 with the engine on and stays 5 with the engine off, and each cap has its own copy', () => {
    expect([ANSWER_ENGINE_ITERATION_CAP, ITERATION_CAP]).toEqual([7, 5]);
    expect(FIXED_ERRORS.answer_iteration_cap_reached).toBe(`agent did not produce a user-visible response in ${ANSWER_ENGINE_ITERATION_CAP} iterations`);
    expect(FIXED_ERRORS.iteration_cap_reached).toBe(`agent did not produce a user-visible response in ${ITERATION_CAP} iterations`);
  });

  it('the flow with one find_products retry, one refused publish and one memory call completes, with one card', async () => {
    const ai = queueReplies(
      () => callsReply([{ name: 'get_category_context', args: { message: 'magnesium with no sweetener', rewrite_terms: ['magnesium'] } }]),
      () => callsReply([{ name: 'find_products', args: { ...FIND_ARGS, objective: { kind: 'cheapest' } } }]),
      () => callsReply([{ name: 'find_products', args: FIND_ARGS }]),
      () => callsReply([{ name: 'publish_answer', args: badAnswer('tu_6_0') }]),
      () => callsReply([{ name: 'publish_answer', args: goodAnswer('tu_6_0') }]),
      memoryCall,
      () => textReply('Ask me about the dose next.'),
    );
    const out = await inChat('answer-cap-fits', async (ctx) => {
      const frames = socketFrames(ctx);
      const outcome = await runTurn(ctx, env, seedClaimedRun(ctx, 'answer-cap-fits'), deps());
      return { outcome, frames, replay: toolMessages(ctx) };
    });

    expect(out.outcome).toEqual({ status: 'completed' });
    expect(ai).toHaveBeenCalledTimes(ANSWER_ENGINE_ITERATION_CAP);
    expect(out.replay.map((message) => message.name)).toEqual(['get_category_context', 'find_products', 'find_products', 'publish_answer', 'publish_answer', 'update_chat_state']);
    const results = out.replay.map((message) => JSON.parse(message.content) as Record<string, unknown>);
    expect(Object.keys(results[1] ?? {})).toEqual(['errors']);
    expect([results[3]?.['published'], results[4]?.['published']]).toEqual([false, true]);
    expect(cards(out.frames)).toHaveLength(1);
  });

  it('one model step more ends the turn at the cap, with the copy of the engine cap on the closed code', async () => {
    const ai = queueReplies(...Array.from({ length: ANSWER_ENGINE_ITERATION_CAP + 1 }, () => memoryCall));
    const out = await inChat('answer-cap-over', async (ctx) => {
      const run = seedClaimedRun(ctx, 'answer-cap-over');
      const outcome = await runTurn(ctx, env, run, deps());
      const frames = socketFrames(ctx);
      const end = new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now()));
      announceRunEnd(ctx, run.turn_id, end);
      return { outcome, end, frames };
    });

    expect(ai).toHaveBeenCalledTimes(ANSWER_ENGINE_ITERATION_CAP);
    expect(out.outcome).toEqual({ status: 'limit', scope: 'answer' });
    expect(out.end).toEqual({ kind: 'end', reason: 'limit', error: 'answer_iteration_cap_reached' });
    expect(out.frames.find((frame) => frame.type === 'error')).toMatchObject({ code: 'iteration_cap_reached', message: FIXED_ERRORS.answer_iteration_cap_reached });
  });

  it('with the engine off, the cap stays at 5 steps, with the copy of today', async () => {
    const ai = queueReplies(...Array.from({ length: ITERATION_CAP + 1 }, () => memoryCall));
    const out = await inChat('answer-cap-off', async (ctx) => {
      const run = seedClaimedRun(ctx, 'answer-cap-off');
      const outcome = await runTurn(ctx, env, run, { toolRoutes: DEFAULT_TOOL_ROUTES });
      return { outcome, end: new ChatStore(ctx.storage).transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now())) };
    });

    expect(ai).toHaveBeenCalledTimes(ITERATION_CAP);
    expect(out.outcome).toEqual({ status: 'limit', scope: 'chat' });
    expect(out.end).toEqual({ kind: 'end', reason: 'limit', error: 'iteration_cap_reached' });
  });
});
