import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_TOOL_ROUTES,
  TOOL_ROUTES_KEY,
  disabledTools,
  loadToolRoutes,
  parseToolRoutes,
} from '../../src/llm/tool_routes';

function fakeKv(get: () => Promise<string | null>): KVNamespace {
  return { get: vi.fn(get) } as unknown as KVNamespace;
}

describe('parseToolRoutes (T-K11)', () => {
  it('uses the spec defaults when the key is absent', () => {
    expect(parseToolRoutes(null)).toEqual({ routes: DEFAULT_TOOL_ROUTES, problems: [] });
    expect(DEFAULT_TOOL_ROUTES).toEqual({
      search_products: 'worker', get_product_detail: 'worker', compare_products: 'worker',
      recommend_stack: 'http', qc_deliverable_products: 'http', get_prices: 'http', get_buy_targets: 'http',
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
    expect(disabledTools(routes)).toEqual(['recommend_stack']);
  });

  it('disables get_buy_targets (W10: the kill switch reaches the buying lookup)', () => {
    const { routes, problems } = parseToolRoutes('{"get_buy_targets":"disabled"}');
    expect(disabledTools(routes)).toEqual(['get_buy_targets']);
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

  it('lists no disabled tool by default', () => {
    expect(disabledTools(DEFAULT_TOOL_ROUTES)).toEqual([]);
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
