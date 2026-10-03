import { describe, it, expect } from 'vitest';
import {
  FRIENDLY_TOOL_ERROR,
  HTTP_TOOL_TIMEOUT_MS,
  ToolCallError,
  callRealDoseTool,
  signChatToolRequest,
  type RealDoseClientConfig,
} from '../../src/realdose_api/client';

// Shared with RealDose api/tests/chat-tools/hmac.test.ts (spec T-K5 / T-R1).
const VECTOR = {
  secret: 'test-chat-tools-hmac-secret',
  ts: '1791043200000',
  path: '/internal/chat-tools/recommend_stack',
  body: '{"input":{"goal_id":"sleep","health_flags":["thyroid_med"]},"context":{"user_id":"u-vector","chat_id":"c-vector","turn_id":"t-vector","tool_use_id":"functions.recommend_stack:0"}}',
  signature: 'v1=94c14425835dbea90acd8feb557ec410ab96b322bf8be00f23365dc2ce168d42',
};
const CONTEXT = { user_id: 'u-vector', chat_id: 'c-vector', turn_id: 't-vector', tool_use_id: 'functions.recommend_stack:0' };
const INPUT = { goal_id: 'sleep', health_flags: ['thyroid_med'] };

interface Recorded { url: string; init: RequestInit }

function config(respond: (req: Recorded) => Promise<Response> | Response, extra: Partial<RealDoseClientConfig> = {}) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const req = { url: String(url), init: init ?? {} };
    calls.push(req);
    return respond(req);
  }) as typeof fetch;
  const cfg: RealDoseClientConfig = {
    baseUrl: 'https://api.kyaloon.test',
    secret: VECTOR.secret,
    fetch: fetchImpl,
    now: () => Number(VECTOR.ts),
    ...extra,
  };
  return { cfg, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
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

describe('signChatToolRequest', () => {
  it('signs the shared vector to the shared signature', async () => {
    expect(await signChatToolRequest(VECTOR.secret, VECTOR.ts, VECTOR.path, VECTOR.body)).toBe(VECTOR.signature);
  });
});

describe('callRealDoseTool', () => {
  it('sends one signed POST with the context and returns the result', async () => {
    const { cfg, calls } = config(() => json(200, { result: { goal_id: 'sleep', stack: [] } }));
    const out = await callRealDoseTool('recommend_stack', INPUT, CONTEXT, cfg);

    expect(out).toEqual({ result: { goal_id: 'sleep', stack: [] }, httpStatus: 200 });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe('https://api.kyaloon.test/internal/chat-tools/recommend_stack');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.body).toBe(VECTOR.body);
    const headers = new Headers(init.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-kyaloon-ts')).toBe(VECTOR.ts);
    expect(headers.get('x-kyaloon-signature')).toBe(VECTOR.signature);
    expect(headers.get('idempotency-key')).toBe('functions.recommend_stack:0');
  });

  it('passes an executor-level error payload through as data', async () => {
    const { cfg } = config(() => json(200, { result: { error: 'goal_id is required' } }));
    expect((await callRealDoseTool('recommend_stack', {}, CONTEXT, cfg)).result).toEqual({ error: 'goal_id is required' });
  });

  it('maps 400 to bad_input with the API message', async () => {
    const { cfg } = config(() => json(400, { error: 'input must be an object' }));
    const err = await failure(callRealDoseTool('recommend_stack', INPUT, CONTEXT, cfg));
    expect(err.outcome).toBe('bad_input');
    expect(err.modelText).toBe('Invalid input: input must be an object');
    expect(err.httpStatus).toBe(400);
  });

  it('maps 429 to rate_limited with a per-tool phrase', async () => {
    const { cfg } = config(() => json(429, { error: 'rate_limited' }));
    const stack = await failure(callRealDoseTool('recommend_stack', INPUT, CONTEXT, cfg));
    expect(stack.outcome).toBe('rate_limited');
    expect(stack.modelText).toBe('Too many stack builder requests right now. Try again in a minute.');
    const qc = await failure(callRealDoseTool('qc_deliverable_products', {}, CONTEXT, cfg));
    expect(qc.modelText).toBe('Too many quick-delivery check requests right now. Try again in a minute.');
  });

  it.each([
    [401, 'auth_failed'],
    [404, 'unknown_tool'],
    [500, 'api_5xx'],
    [502, 'api_5xx'],
    [503, 'api_5xx'],
    [302, 'unexpected_status'],
    [418, 'unexpected_status'],
  ] as const)('maps HTTP %i to %s with the friendly text', async (status, outcome) => {
    const { cfg } = config(() => json(status, { error: 'x' }));
    const err = await failure(callRealDoseTool('qc_deliverable_products', {}, CONTEXT, cfg));
    expect(err.outcome).toBe(outcome);
    expect(err.httpStatus).toBe(status);
    expect(err.modelText).toBe('Quick-delivery check temporarily unavailable');
  });

  it('maps a 200 without a result key, or with a non-JSON body, to bad_response', async () => {
    const noResult = config(() => json(200, { products: [] }));
    expect((await failure(callRealDoseTool('recommend_stack', INPUT, CONTEXT, noResult.cfg))).outcome).toBe('bad_response');
    const html = config(() => new Response('<html>', { status: 200 }));
    expect((await failure(callRealDoseTool('recommend_stack', INPUT, CONTEXT, html.cfg))).outcome).toBe('bad_response');
  });

  it('maps a fetch that throws to network', async () => {
    const { cfg } = config(() => { throw new TypeError('fetch failed'); });
    const err = await failure(callRealDoseTool('recommend_stack', INPUT, CONTEXT, cfg));
    expect(err.outcome).toBe('network');
    expect(err.modelText).toBe('Stack builder temporarily unavailable');
  });

  it('aborts at the timeout and maps it to timeout', async () => {
    const { cfg } = config(({ init }) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    }), { timeoutMs: 20 });
    const err = await failure(callRealDoseTool('recommend_stack', INPUT, CONTEXT, cfg));
    expect(err.outcome).toBe('timeout');
  });

  it('fails closed with auth_failed and no request when the secret is empty', async () => {
    const { cfg, calls } = config(() => json(200, { result: {} }), { secret: '' });
    expect((await failure(callRealDoseTool('recommend_stack', INPUT, CONTEXT, cfg))).outcome).toBe('auth_failed');
    expect(calls).toHaveLength(0);
  });

  it('maps a malformed base URL to network, with no request', async () => {
    const { cfg, calls } = config(() => json(200, { result: {} }), { baseUrl: 'not a url' });
    expect((await failure(callRealDoseTool('recommend_stack', INPUT, CONTEXT, cfg))).outcome).toBe('network');
    expect(calls).toHaveLength(0);
  });
});

describe('per-tool constants', () => {
  it('uses the spec timeouts', () => {
    expect(HTTP_TOOL_TIMEOUT_MS).toEqual({
      recommend_stack: 10_000, get_prices: 8_000, qc_deliverable_products: 20_000,
      search_products: 8_000, get_product_detail: 8_000, compare_products: 8_000,
    });
  });

  it('uses the spec friendly text', () => {
    expect(FRIENDLY_TOOL_ERROR).toEqual({
      search_products: 'Product search temporarily unavailable',
      get_product_detail: 'Product search temporarily unavailable',
      compare_products: 'Product search temporarily unavailable',
      recommend_stack: 'Stack builder temporarily unavailable',
      qc_deliverable_products: 'Quick-delivery check temporarily unavailable',
      get_prices: 'Price lookup temporarily unavailable',
    });
  });
});
