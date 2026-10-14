import { describe, it, expect } from 'vitest';
import { fakeCatalogDb } from '../catalog/fake_db';
import { CatalogQueryError, type CatalogDb } from '../../src/catalog/db';
import { ToolCallError } from '../../src/realdose_api/client';
import { DEFAULT_TOOL_ROUTES, type ToolRoutes } from '../../src/llm/tool_routes';
import {
  dispatchServerTool,
  redactPersistedToolInputs,
  serverToolExecutor,
  type ServerToolDeps,
} from '../../src/llm/server_tools';
import type { ContentBlock, ToolUseBlock } from '../../src/llm/translator';
import { dispatchInternalTool } from '../../src/llm/tool_loop';

const CTX = { user_id: 'u-1', chat_id: 'c-1', turn_id: 't-1' };

function deps(over: { db?: CatalogDb; routes?: ToolRoutes; respond?: (url: string, init: RequestInit) => Response } = {}) {
  const requests: Array<{ url: string; body: unknown }> = [];
  let opened = 0;
  const catalog = fakeCatalogDb({ products: [] });
  const d: ServerToolDeps = {
    routes: over.routes ?? DEFAULT_TOOL_ROUTES,
    openCatalogDb: () => {
      opened += 1;
      return over.db ?? catalog.db;
    },
    realdose: {
      baseUrl: 'https://api.kyaloon.test',
      secret: 'test-secret',
      now: () => 1_791_043_200_000,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return over.respond?.(String(url), init ?? {})
          ?? new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      }) as typeof fetch,
    },
    shape: { affiliateTag: '', stripPrices: false },
  };
  return { d, requests, catalog, opened: () => opened };
}

function use(name: string, input: object = {}): ToolUseBlock {
  return { type: 'tool_use', id: `functions.${name}:0`, name, input };
}

async function failure(promise: Promise<unknown>): Promise<ToolCallError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ToolCallError) return err;
    throw err;
  }
  throw new Error('expected a ToolCallError');
}

describe('dispatchServerTool', () => {
  it('runs a catalog tool in the Worker on its own CatalogDb and closes it', async () => {
    const { d, requests, catalog, opened } = deps();
    const out = await dispatchServerTool(use('search_products', { category: 'creatine' }), CTX, d);
    expect(out).toEqual({ result: { products: [], total: 0 }, executor: 'catalog_db' });
    expect(opened()).toBe(1);
    expect(catalog.queries).toHaveLength(1);
    expect(catalog.isClosed()).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it('sends a catalog tool to the RealDose soak route when tool_routes says http', async () => {
    const { d, requests, opened } = deps({ routes: { ...DEFAULT_TOOL_ROUTES, get_product_detail: 'http' } });
    const out = await dispatchServerTool(use('get_product_detail', { product_id: 'p' }), CTX, d);
    expect(out).toEqual({ result: { ok: true }, executor: 'realdose_api', httpStatus: 200 });
    expect(opened()).toBe(0);
    expect(requests).toEqual([{
      url: 'https://api.kyaloon.test/internal/chat-tools/get_product_detail',
      body: { input: { product_id: 'p' }, context: { ...CTX, tool_use_id: 'functions.get_product_detail:0' } },
    }]);
  });

  it('sends an external tool to its RealDose route with the call context', async () => {
    const { d, requests } = deps();
    const out = await dispatchServerTool(use('recommend_stack', { goal_id: 'sleep' }), CTX, d);
    expect(out.executor).toBe('realdose_api');
    expect(requests[0]?.body).toEqual({
      input: { goal_id: 'sleep' },
      context: { ...CTX, tool_use_id: 'functions.recommend_stack:0' },
    });
  });

  it('refuses a disabled tool with the friendly text and no call', async () => {
    const { d, requests, opened } = deps({ routes: { ...DEFAULT_TOOL_ROUTES, recommend_stack: 'disabled', search_products: 'disabled' } });
    const stack = await failure(dispatchServerTool(use('recommend_stack'), CTX, d));
    expect(stack.outcome).toBe('disabled');
    expect(stack.modelText).toBe('Stack builder temporarily unavailable');
    const search = await failure(dispatchServerTool(use('search_products'), CTX, d));
    expect(search.modelText).toBe('Product search temporarily unavailable');
    expect(requests).toHaveLength(0);
    expect(opened()).toBe(0);
  });

  it('maps a catalog query timeout to a tool error and still closes the connection', async () => {
    const broken = fakeCatalogDb({ error: new CatalogQueryError('timeout', 'Query read timeout') });
    const { d } = deps({ db: broken.db });
    const err = await failure(dispatchServerTool(use('compare_products', {
      product_ids: ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'],
    }), CTX, d));
    expect(err.outcome).toBe('timeout');
    expect(err.modelText).toBe('Product search temporarily unavailable');
    expect(err.message).toBe('Query read timeout');
    expect(broken.isClosed()).toBe(true);
  });

  it('maps any other catalog failure to internal_error with the friendly text', async () => {
    const db: CatalogDb = {
      query: async () => { throw new TypeError('boom'); },
      close: async () => undefined,
    };
    const { d } = deps({ db });
    const err = await failure(dispatchServerTool(use('search_products'), CTX, d));
    expect(err.outcome).toBe('internal_error');
    expect(err.modelText).toBe('Product search temporarily unavailable');
  });

  it('passes a RealDose failure through as a ToolCallError', async () => {
    const { d } = deps({ respond: () => new Response('{}', { status: 503 }) });
    const err = await failure(dispatchServerTool(use('qc_deliverable_products'), CTX, d));
    expect(err.outcome).toBe('api_5xx');
    expect(err.httpStatus).toBe(503);
  });
});

describe('serverToolExecutor', () => {
  it('names the executor a route uses', () => {
    expect(serverToolExecutor('search_products', DEFAULT_TOOL_ROUTES)).toBe('catalog_db');
    expect(serverToolExecutor('search_products', { ...DEFAULT_TOOL_ROUTES, search_products: 'http' })).toBe('realdose_api');
    expect(serverToolExecutor('recommend_stack', DEFAULT_TOOL_ROUTES)).toBe('realdose_api');
  });
});

describe('redactPersistedToolInputs (T-K12)', () => {
  it('nulls lat and lon in a stored qc_deliverable_products input, in a copy', () => {
    const original = use('qc_deliverable_products', { category: 'creatine', lat: 12.97, lon: 77.59 });
    const blocks: ContentBlock[] = [{ type: 'text', text: 'checking' }, original];
    const stored = redactPersistedToolInputs(blocks);
    expect(stored[1]).toEqual({ ...original, input: { category: 'creatine', lat: null, lon: null } });
    expect(original.input).toEqual({ category: 'creatine', lat: 12.97, lon: 77.59 });
    expect(stored[0]).toBe(blocks[0]);
  });

  it('leaves an input that is not an object as is, without throwing', () => {
    const odd = { type: 'tool_use', id: 'q', name: 'qc_deliverable_products', input: '28.41,77.07' } as unknown as ContentBlock;
    expect(redactPersistedToolInputs([odd])).toEqual([odd]);
  });

  it('leaves a qc call without coordinates, and every other tool, as is', () => {
    const noLocation = use('qc_deliverable_products', { category: 'creatine' });
    const other = use('search_products', { lat: 1 });
    expect(redactPersistedToolInputs([noLocation, other])).toEqual([noLocation, other]);
  });
});

describe('dispatchInternalTool with an input that is not an object', () => {
  it('resolves to one tool error and never rejects', async () => {
    const { d } = deps();
    const block = { type: 'tool_use', id: 'functions.qc_deliverable_products:0', name: 'qc_deliverable_products', input: null } as unknown as ToolUseBlock;
    const result = await dispatchInternalTool(block, {
      env: {} as Env,
      storage: undefined as unknown as DurableObjectStorage,
      user_id: 'u', chat_id: 'c', turn_id: 't', iteration: 1, isCurrent: () => true,
      serverTools: { ...d, routes: { ...d.routes, qc_deliverable_products: 'disabled' } },
    });
    expect(result).toEqual({ ok: false, tool_use_id: block.id, error: 'Quick-delivery check temporarily unavailable' });
  });
});

