import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_TOOL_ROUTES,
  TOOL_ROUTES_KEY,
  answerEngineOn,
  disabledTools,
  loadToolRoutes,
  parseToolRoutes,
} from '../../src/llm/tool_routes';

const ANSWER_TOOLS = ['get_category_context', 'find_products', 'publish_answer'];

function fakeKv(get: () => Promise<string | null>): KVNamespace {
  return { get: vi.fn(get) } as unknown as KVNamespace;
}

describe('parseToolRoutes (T-K11)', () => {
  it('uses the spec defaults when the key is absent', () => {
    expect(parseToolRoutes(null)).toEqual({ routes: DEFAULT_TOOL_ROUTES, problems: [] });
    expect(DEFAULT_TOOL_ROUTES).toEqual({
      search_products: 'worker', get_product_detail: 'worker', compare_products: 'worker',
      recommend_stack: 'http', qc_deliverable_products: 'http', get_prices: 'http', get_buy_targets: 'http',
      get_category_context: 'disabled', find_products: 'disabled', publish_answer: 'disabled',
    });
  });

  it('moves one catalog tool to http and keeps the others', () => {
    const { routes, problems } = parseToolRoutes('{"search_products":"http"}');
    expect(routes.search_products).toBe('http');
    expect(routes.get_product_detail).toBe('worker');
    expect(problems).toEqual([]);
  });

  it('disables an external tool', () => {
    const { routes } = parseToolRoutes('{"recommend_stack":"disabled"}');
    expect(disabledTools(routes)).toEqual(['recommend_stack', ...ANSWER_TOOLS]);
  });

  it('disables get_buy_targets (the kill switch reaches the buying lookup)', () => {
    const { routes, problems } = parseToolRoutes('{"get_buy_targets":"disabled"}');
    expect(disabledTools(routes)).toEqual(['get_buy_targets', ...ANSWER_TOOLS]);
    expect(problems).toEqual([]);
  });

  it('rejects worker for an external tool and keeps its default', () => {
    const { routes, problems } = parseToolRoutes('{"recommend_stack":"worker","compare_products":42}');
    expect(routes.recommend_stack).toBe('http');
    expect(routes.compare_products).toBe('worker');
    expect(problems).toHaveLength(2);
  });

  it('falls back to defaults for text that is not a JSON object', () => {
    for (const raw of ['not json', '[]', '"http"', 'null']) {
      const { routes, problems } = parseToolRoutes(raw);
      expect(routes).toEqual(DEFAULT_TOOL_ROUTES);
      expect(problems).toHaveLength(1);
    }
  });

  it('ignores a key for a tool it does not route', () => {
    expect(parseToolRoutes('{"foo":"disabled","get_chat_state":"disabled"}')).toEqual({
      routes: DEFAULT_TOOL_ROUTES,
      problems: [],
    });
  });

  it('lists only the answer-engine tools as disabled by default', () => {
    expect(disabledTools(DEFAULT_TOOL_ROUTES)).toEqual(ANSWER_TOOLS);
  });
});

describe('the answer-engine group (mvp.wiring, the switch)', () => {
  it('turns each tool on with worker, and keeps the other routes', () => {
    const { routes, problems } = parseToolRoutes('{"get_category_context":"worker","find_products":"worker","publish_answer":"worker"}');
    expect(problems).toEqual([]);
    expect(disabledTools(routes)).toEqual([]);
    expect(routes.search_products).toBe('worker');
  });

  it('refuses http or any other value for them, and keeps them off', () => {
    const { routes, problems } = parseToolRoutes('{"find_products":"http","publish_answer":true,"get_category_context":"on"}');
    expect(disabledTools(routes)).toEqual(ANSWER_TOOLS);
    expect(problems).toHaveLength(3);
  });

  it('keeps them off when the key is absent, the JSON is bad or the KV read throws', async () => {
    expect(disabledTools(parseToolRoutes(null).routes)).toEqual(ANSWER_TOOLS);
    expect(disabledTools(parseToolRoutes('{bad').routes)).toEqual(ANSWER_TOOLS);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(disabledTools(await loadToolRoutes(fakeKv(async () => { throw new Error('kv down'); })))).toEqual(ANSWER_TOOLS);
    log.mockRestore();
  });
});

describe('loadToolRoutes', () => {
  it('reads the tool_routes key', async () => {
    const kv = fakeKv(async () => '{"qc_deliverable_products":"disabled"}');
    const routes = await loadToolRoutes(kv);
    expect(routes.qc_deliverable_products).toBe('disabled');
    expect(kv.get).toHaveBeenCalledWith(TOOL_ROUTES_KEY);
  });

  it('logs a malformed value and uses the defaults', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const routes = await loadToolRoutes(fakeKv(async () => '{bad'));
    expect(routes).toEqual(DEFAULT_TOOL_ROUTES);
    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toContain('tool_routes_invalid');
    log.mockRestore();
  });

  it('uses the defaults when the KV read throws', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const routes = await loadToolRoutes(fakeKv(async () => { throw new Error('kv down'); }));
    expect(routes).toEqual(DEFAULT_TOOL_ROUTES);
    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toContain('tool_routes_read_failed');
    log.mockRestore();
  });
});

describe('answerEngineOn (mvp.wiring, the old product path and the prompt)', () => {
  it('is on only when all three answer-engine tools run in the Worker', () => {
    expect(answerEngineOn(parseToolRoutes('{"get_category_context":"worker","find_products":"worker","publish_answer":"worker"}').routes)).toBe(true);
    expect(answerEngineOn(parseToolRoutes('{"get_category_context":"worker","find_products":"worker","publish_answer":"worker","get_buy_targets":"disabled"}').routes)).toBe(true);
  });

  it('is off with no entry, a bad entry, a failed read, or any of the three off', async () => {
    expect(answerEngineOn(DEFAULT_TOOL_ROUTES)).toBe(false);
    expect(answerEngineOn(parseToolRoutes('{bad').routes)).toBe(false);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(answerEngineOn(await loadToolRoutes(fakeKv(async () => { throw new Error('kv down'); })))).toBe(false);
    log.mockRestore();
    for (const off of ANSWER_TOOLS) {
      const routes = parseToolRoutes(JSON.stringify(Object.fromEntries(ANSWER_TOOLS.map((tool) => [tool, tool === off ? 'disabled' : 'worker'])))).routes;
      expect(answerEngineOn(routes), off).toBe(false);
    }
  });
});
