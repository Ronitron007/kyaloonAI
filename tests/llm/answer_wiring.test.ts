import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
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
  tools: Array<{ function: { name: string } }>;
  messages: Array<{ role: string; content: unknown }>;
}

/** Today's tool list: the answer-engine tools are off, and the old product path is on. */
const OFF_TOOLS = [
  'update_chat_state', 'update_user_profile', 'lookup_supplement_facts', 'lookup_safety',
  'recommend_stack', 'qc_deliverable_products', 'search_products', 'get_product_detail', 'compare_products',
  'render_products', 'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
  'show_supplement_suggestions', 'show_multiple_choice_questions',
];

/** The answer engine on: its three tools in, and search_products, render_products and show_product_recommendations out. */
const ON_TOOLS = [
  'update_chat_state', 'update_user_profile', 'lookup_supplement_facts', 'lookup_safety',
  'recommend_stack', 'qc_deliverable_products', 'get_product_detail', 'compare_products',
  'get_category_context', 'find_products', 'publish_answer',
  'show_product_detail', 'show_product_comparison', 'show_supplement_suggestions', 'show_multiple_choice_questions',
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

/** Runs one turn of a new chat with no toolRoutes dependency, so the turn reads KV, and returns the first model request. */
async function turnRequest(chat: string, deps: TurnDeps = {}): Promise<{ tools: string[]; system: string }> {
  const ai = queueReplies(() => textReply('Hello'));
  await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(chat)), async (_, ctx) => {
    await runTurn(ctx, env, seedClaimedRun(ctx, chat), deps);
  });
  const request = ai.mock.calls[0]?.[1] as unknown as ModelRequest;
  return {
    tools: request.tools.map((tool) => tool.function.name),
    system: String(request.messages.find((message) => message.role === 'system')?.content),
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
  });

  it('with find_products on and publish_answer off: each tool follows its own route, and the old path and the prompt stay as today', async () => {
    vi.spyOn(env.KV_CONFIG, 'get').mockResolvedValue(kvEntry({ ...ALL_ON, publish_answer: 'disabled' }) as never);
    const out = await turnRequest('wiring-partial');
    expect(out.tools).toEqual([
      'update_chat_state', 'update_user_profile', 'lookup_supplement_facts', 'lookup_safety',
      'recommend_stack', 'qc_deliverable_products', 'search_products', 'get_product_detail', 'compare_products',
      'get_category_context', 'find_products',
      'render_products', 'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
      'show_supplement_suggestions', 'show_multiple_choice_questions',
    ]);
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
});
