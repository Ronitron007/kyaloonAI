import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
import { sha256Tagged } from '../../src/llm/hashing';
import { runTurn, type TurnDeps } from '../../src/llm/tool_loop';
import { ANSWER_ENGINE_SYSTEM_PROMPT, COMPLETE_SYSTEM_PROMPT, PRODUCT_SEARCH_SECTION } from '../../src/llm/system_prompt';
import { TOOL_ROUTES_KEY } from '../../src/llm/tool_routes';
import { CAPABILITY_DEFINITIONS } from '../../src/llm/tool_specs';
import { callsReply, queueReplies, seedClaimedRun, textReply } from './loop-kit';

// RealDose design 2026-10-21-find-products-mvp, `mvp.wiring` (the old product path, the prompt):
// the tool list and the system prompt that one turn sends to the model, for each state of the
// tool_routes KV entry. Each turn reads the routes from KV, as a deployed ChatDO does.

afterEach(() => vi.restoreAllMocks());

interface ModelRequest {
  tools: Array<{ function: { name: string; description: string } }>;
  messages: Array<{ role: string; content: unknown }>;
}

/** Today's tool list: the answer-engine tools are off, and the old product path is on. */
const OFF_TOOLS = [
  'update_chat_state', 'update_user_profile', 'lookup_supplement_facts', 'lookup_safety',
  'recommend_stack', 'qc_deliverable_products', 'search_products', 'get_product_detail', 'compare_products',
  'render_products', 'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
  'show_supplement_suggestions', 'show_multiple_choice_questions',
];

/**
 * The answer engine on: its three tools in, and the old product path out. That path is search_products,
 * render_products and show_product_recommendations of the design, and the two other product display tools
 * (review_wiring.detail_compare_path).
 */
const ON_TOOLS = [
  'update_chat_state', 'update_user_profile', 'lookup_supplement_facts', 'lookup_safety',
  'recommend_stack', 'qc_deliverable_products', 'get_product_detail', 'compare_products',
  'get_category_context', 'find_products', 'publish_answer',
  'show_supplement_suggestions', 'show_multiple_choice_questions',
];

/** The KV entry with the other routes as they are, and the three answer-engine routes as given. */
function kvEntry(answer: { get_category_context: string; find_products: string; publish_answer: string }): string {
  return JSON.stringify({
    search_products: 'worker', get_product_detail: 'worker', compare_products: 'worker',
    recommend_stack: 'http', qc_deliverable_products: 'http', get_prices: 'http', get_buy_targets: 'http',
    ...answer,
  });
}

const ALL_ON = { get_category_context: 'worker', find_products: 'worker', publish_answer: 'worker' };

/** Runs one turn of a new chat with no toolRoutes dependency, so the turn reads KV, and returns the first model request whole. */
async function fullRequest(chat: string, deps: TurnDeps = {}): Promise<ModelRequest> {
  const ai = queueReplies(() => textReply('Hello'));
  await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(chat)), async (_, ctx) => {
    await runTurn(ctx, env, seedClaimedRun(ctx, chat), deps);
  });
  // A second queueReplies in one test keeps the same spy, so the request of this turn is the last call.
  return ai.mock.lastCall?.[1] as unknown as ModelRequest;
}

/** The tool names, the system prompt and the tool list of the first model request of one turn. */
async function turnRequest(chat: string, deps: TurnDeps = {}): Promise<{ tools: string[]; system: string; toolList: ModelRequest['tools'] }> {
  const request = await fullRequest(chat, deps);
  return {
    tools: request.tools.map((tool) => tool.function.name),
    system: String(request.messages.find((message) => message.role === 'system')?.content),
    toolList: request.tools,
  };
}

/** Each tool name of the registry that a text names. */
function toolNamesIn(text: string): string[] {
  return CAPABILITY_DEFINITIONS.map((definition) => definition.name).filter((name) => new RegExp(`\\b${name}\\b`).test(text));
}

describe('one turn of the answer-engine switch (mvp.wiring)', () => {
  it('with no KV entry: the old product path, none of the three tools, and the prompt of today byte for byte', async () => {
    expect(await env.KV_CONFIG.get(TOOL_ROUTES_KEY)).toBeNull();
    const out = await turnRequest('wiring-no-entry');
    expect(out.tools).toEqual(OFF_TOOLS);
    expect(out.system).toBe(COMPLETE_SYSTEM_PROMPT);
    expect(out.system).not.toContain('# Product search');
  });

  it('with a KV read failure: the same tools and the same prompt as with no entry', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(env.KV_CONFIG, 'get').mockRejectedValue(new Error('kv down'));
    const out = await turnRequest('wiring-kv-down');
    expect(out.tools).toEqual(OFF_TOOLS);
    expect(out.system).toBe(COMPLETE_SYSTEM_PROMPT);
  });

  it('with the three routes on: the three tools and the section, and no tool of the old product path', async () => {
    vi.spyOn(env.KV_CONFIG, 'get').mockResolvedValue(kvEntry(ALL_ON) as never);
    const out = await turnRequest('wiring-on');
    expect(out.tools).toEqual(ON_TOOLS);
    expect(out.system).toBe(ANSWER_ENGINE_SYSTEM_PROMPT);
    expect(out.system.endsWith(`\n\n${PRODUCT_SEARCH_SECTION}`)).toBe(true);
    // The prompt names only tools that the turn offers.
    expect(toolNamesIn(out.system).filter((name) => !out.tools.includes(name))).toEqual([]);
    expect(toolNamesIn(out.system)).toEqual(expect.arrayContaining(['get_category_context', 'find_products', 'publish_answer', 'recommend_stack']));
    // Each offered tool names only tools that the turn offers, in its text and in its schema (review_wiring.tool_text).
    for (const tool of out.toolList) {
      expect(toolNamesIn(JSON.stringify(tool)).filter((name) => !out.tools.includes(name)), tool.function.name).toEqual([]);
    }
  });

  it('with find_products on and publish_answer off: none of the three tools, the old product path, and the prompt of today', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(env.KV_CONFIG, 'get').mockResolvedValue(kvEntry({ ...ALL_ON, publish_answer: 'disabled' }) as never);
    const out = await turnRequest('wiring-partial');
    expect(out.tools).toEqual(OFF_TOOLS);
    expect(out.system).toBe(COMPLETE_SYSTEM_PROMPT);
  });

  it('with the three routes on, a call to a tool of the old product path is refused and never runs', async () => {
    vi.spyOn(env.KV_CONFIG, 'get').mockResolvedValue(kvEntry(ALL_ON) as never);
    queueReplies(
      () => callsReply([{ name: 'search_products', args: { category: 'whey-protein' } }]),
      () => textReply('I could not search.'),
    );
    const openCatalogDb = vi.fn(() => { throw new Error('the catalog must not open'); });
    const calls = await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName('wiring-old-call')), async (_, ctx) => {
      await runTurn(ctx, env, seedClaimedRun(ctx, 'wiring-old-call'), { openCatalogDb });
      return new CallLedger(ctx.storage).listAll();
    });
    expect(calls.map((call) => [call.tool_name, call.input_valid, call.outcome_kind])).toEqual([['search_products', false, 'synthetic']]);
    expect(openCatalogDb).not.toHaveBeenCalled();
  });

  // The snapshot test of `mvp.tests` (the switch): the tool list of a turn, with the routes off and on. Each pin is
  // the sha256 of the tools as the model gets them. A change of a tool fails here. Review it, then update the literal.
  it('pins the tool list with the engine off and with the engine on', async () => {
    const off = await turnRequest('wiring-pin-off');
    vi.spyOn(env.KV_CONFIG, 'get').mockResolvedValue(kvEntry(ALL_ON) as never);
    const on = await turnRequest('wiring-pin-on');
    expect([off.toolList.length, await sha256Tagged(JSON.stringify(off.toolList))])
      .toEqual([15, 'sha256:622f2c505e0918a452839ea4ae8185cdc845e3c5c24d7bebff9d25cbab1e27ee']);
    expect([on.toolList.length, await sha256Tagged(JSON.stringify(on.toolList))])
      .toEqual([13, 'sha256:9cdb083f165654ec1448757296cbadcba36f86b5962cde17dad4be0a4d72e018']);
  });

  it('with the engine off, every KV state sends the request of a turn with no entry, byte for byte', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const base = JSON.stringify(await fullRequest('wiring-off-none'));
    const routes = ['get_category_context', 'find_products', 'publish_answer'] as const;
    const partial = [1, 2, 3, 4, 5, 6].map((mask) => Object.fromEntries(routes.map((route, i) => [route, (mask >> i) & 1 ? 'worker' : 'disabled'])));
    const states: Array<[string, () => void]> = [
      ['a failed read', () => vi.spyOn(env.KV_CONFIG, 'get').mockRejectedValue(new Error('kv down'))],
      ['a read that never ends', () => vi.spyOn(env.KV_CONFIG, 'get').mockReturnValue(new Promise(() => undefined) as never)],
      ['bad JSON', () => vi.spyOn(env.KV_CONFIG, 'get').mockResolvedValue('{"find_products":' as never)],
      ['all three disabled', () => vi.spyOn(env.KV_CONFIG, 'get').mockResolvedValue(kvEntry({ get_category_context: 'disabled', find_products: 'disabled', publish_answer: 'disabled' }) as never)],
      ...partial.map((group, i): [string, () => void] => [
        `partial group ${i + 1}: ${JSON.stringify(group)}`,
        () => vi.spyOn(env.KV_CONFIG, 'get').mockResolvedValue(kvEntry(group as Parameters<typeof kvEntry>[0]) as never),
      ]),
    ];
    for (const [name, arrange] of states) {
      vi.restoreAllMocks();
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      arrange();
      const chat = `wiring-off-${name.replace(/[^a-z0-9]+/gi, '-')}`;
      const request = JSON.stringify(await fullRequest(chat, name === 'a read that never ends' ? { setupCallTimeoutMs: 300 } : {}));
      expect(request, name).toBe(base);
    }
  });
});
