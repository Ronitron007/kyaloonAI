import { describe, it, expect, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { fakeCatalogDb } from '../catalog/fake_db';
import { CatalogQueryError, type CatalogDb } from '../../src/catalog/db';
import { runTurn, type TurnDeps } from '../../src/llm/tool_loop';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import type { ServerFrame } from '../../src/wire/frames';

type AiResult = Awaited<ReturnType<typeof env.AI.run>>;
interface Call { id: string; name: string; args: object }

function sse(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(`data: ${chunk}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

function toolCalls(calls: Call[]): ReadableStream<Uint8Array> {
  return sse([JSON.stringify({
    choices: [{
      delta: {
        role: 'assistant',
        content: null,
        tool_calls: calls.map((call, index) => ({
          id: call.id, type: 'function', index, function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      },
      finish_reason: 'tool_calls',
      index: 0,
    }],
  })]);
}

function text(value: string): ReadableStream<Uint8Array> {
  return sse([JSON.stringify({ choices: [{ delta: { role: 'assistant', content: value }, finish_reason: 'stop', index: 0 }] })]);
}

function mockAi(...streams: Array<() => ReadableStream<Uint8Array>>) {
  let call = 0;
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => {
    const next = streams[Math.min(call, streams.length - 1)]!;
    call += 1;
    return next() as unknown as AiResult;
  });
}

function capture(ctx: DurableObjectState, user_id: string, chat_id: string): ServerFrame[] {
  const { 1: server } = new WebSocketPair();
  ctx.acceptWebSocket(server);
  server.serializeAttachment({ user_id, chat_id });
  const frames: ServerFrame[] = [];
  const orig = server.send.bind(server);
  server.send = ((msg: string | ArrayBuffer | ArrayBufferView) => {
    if (typeof msg === 'string') frames.push(JSON.parse(msg) as ServerFrame);
    return orig(msg);
  }) as typeof server.send;
  return frames;
}

async function seedChat(ctx: DurableObjectState, chat_id: string, user_id: string, turn_id: string, question: string) {
  const now = Date.now();
  ctx.storage.sql.exec(
    `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
     VALUES (1, ?, ?, '{}', ?, ?)`,
    chat_id, user_id, now, now,
  );
  await env.USER_DO.get(env.USER_DO.idFromName(user_id)).getProfile(user_id);
  ctx.storage.sql.exec(
    `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (1, 'user', ?, ?, ?)`,
    JSON.stringify([{ type: 'text', text: question }]), now, turn_id,
  );
}

function fakeApi(respond: (tool: string, body: { input: Record<string, unknown> }) => Response = () =>
  new Response(JSON.stringify({ result: { goal_id: 'sleep', stack: [], blocked: [] } }), { status: 200 })) {
  const calls: Array<{ tool: string; body: { input: Record<string, unknown>; context: Record<string, unknown> } }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const tool = String(url).split('/').pop()!;
    const body = JSON.parse(String(init?.body)) as { input: Record<string, unknown>; context: Record<string, unknown> };
    calls.push({ tool, body });
    return respond(tool, body);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function syntheticToolResults(ctx: DurableObjectState): Array<Record<string, unknown>> {
  const rows = ctx.storage.sql.exec(
    "SELECT content_json FROM messages WHERE role = 'user' AND turn_id IS NULL ORDER BY seq",
  ).toArray();
  return rows.flatMap((row) => JSON.parse(String(row['content_json'])) as Array<Record<string, unknown>>);
}

function deps(over: Partial<TurnDeps> & { db?: CatalogDb } = {}): TurnDeps {
  const db = over.db ?? fakeCatalogDb({ products: [{ id: 'p1', product_name: 'Creatine', final_score: 8.6, rubric_version: 'v3', tier: 'full', buy_links: [] }] }).db;
  return {
    openCatalogDb: () => db,
    fetch: over.fetch ?? fakeApi().fetchImpl,
    now: () => 1_791_043_200_000,
    toolRoutes: over.toolRoutes ?? DEFAULT_TOOL_ROUTES,
  };
}

describe('runTurn — server-side data tools (no tool_rpc)', () => {
  it('T-K8/T-K9: two data tools in one iteration, two sockets: two dispatches, no tool_use frame, one turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('server-tools-parallel'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      await seedChat(ctx, 'server-tools-parallel', 'u-par', 't-par', 'creatine and a sleep stack');
      const catalog = fakeCatalogDb({ products: [{ id: 'p1', final_score: 8.6, rubric_version: 'v3', tier: 'full', buy_links: [] }] });
      const api = fakeApi();
      const ai = mockAi(
        () => toolCalls([
          { id: 'functions.search_products:0', name: 'search_products', args: { category: 'creatine' } },
          { id: 'functions.recommend_stack:1', name: 'recommend_stack', args: { goal_id: 'sleep' } },
        ]),
        () => text('Here you go.'),
      );
      const socketA = capture(ctx, 'u-par', 'server-tools-parallel');
      const socketB = capture(ctx, 'u-par', 'server-tools-parallel');

      const outcome = await runTurn(ctx, env, 't-par', 'u-par', 'server-tools-parallel', deps({ db: catalog.db, fetch: api.fetchImpl }));

      expect(outcome).toEqual({ status: 'completed' });
      expect(ai).toHaveBeenCalledTimes(2);
      expect(catalog.queries).toHaveLength(1);
      expect(api.calls.map((c) => c.tool)).toEqual(['recommend_stack']);
      expect(api.calls[0]!.body.context).toEqual({
        user_id: 'u-par', chat_id: 'server-tools-parallel', turn_id: 't-par', tool_use_id: 'functions.recommend_stack:1',
      });

      const results = syntheticToolResults(ctx);
      expect(results.map((r) => [r.type, r.tool_use_id, r.is_error])).toEqual([
        ['tool_result', 'functions.search_products:0', undefined],
        ['tool_result', 'functions.recommend_stack:1', undefined],
      ]);
      expect(JSON.parse(((results[0]!.content as Array<{ text: string }>)[0]!).text)).toMatchObject({ total: 1 });

      for (const frames of [socketA, socketB]) {
        expect(frames.filter((f) => f.type === 'tool_use')).toEqual([]);
        expect(frames.filter((f) => f.type === 'turn_begin')).toHaveLength(1);
        expect(frames.filter((f) => f.type === 'turn_end')).toHaveLength(1);
        const activity = frames.flatMap((f) => (f.type === 'agent_activity' ? [[f.block.name, f.block.label, f.block.status]] : []));
        expect(activity).toEqual(expect.arrayContaining([
          ['search_products', 'Searching products', 'running'],
          ['search_products', 'Searching products', 'complete'],
          ['recommend_stack', 'Building your stack', 'running'],
          ['recommend_stack', 'Building your stack', 'complete'],
        ]));
        expect(activity).toHaveLength(4);
      }
      ai.mockRestore();
    });
  });

  it('T-K12: stores lat/lon as null for qc_deliverable_products and still sends the real values', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('server-tools-qc'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      await seedChat(ctx, 'server-tools-qc', 'u-qc', 't-qc', 'creatine delivered near me');
      const api = fakeApi(() => new Response(JSON.stringify({ result: { products: [] } }), { status: 200 }));
      const log = vi.spyOn(console, 'log');
      const ai = mockAi(
        () => toolCalls([{ id: 'functions.qc_deliverable_products:0', name: 'qc_deliverable_products', args: { category: 'creatine', lat: 12.9716, lon: 77.5946 } }]),
        () => text('Done.'),
      );
      capture(ctx, 'u-qc', 'server-tools-qc');

      await runTurn(ctx, env, 't-qc', 'u-qc', 'server-tools-qc', deps({ fetch: api.fetchImpl }));

      expect(api.calls[0]!.body.input).toEqual({ category: 'creatine', lat: 12.9716, lon: 77.5946 });
      const stored = ctx.storage.sql.exec('SELECT content_json FROM messages').toArray().map((r) => String(r['content_json'])).join('\n');
      expect(stored).not.toContain('12.9716');
      expect(stored).not.toContain('77.5946');
      expect(stored).toContain('"lat":null');
      expect(log.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('12.9716');
      ai.mockRestore();
      log.mockRestore();
    });
  });

  it('removes a disabled tool from the tool list, and a call to it ends as a tool error', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('server-tools-disabled'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      await seedChat(ctx, 'server-tools-disabled', 'u-dis', 't-dis', 'stack for sleep');
      const api = fakeApi();
      const ai = mockAi(
        () => toolCalls([{ id: 'functions.recommend_stack:0', name: 'recommend_stack', args: { goal_id: 'sleep' } }]),
        () => text('The stack builder is down.'),
      );
      const frames = capture(ctx, 'u-dis', 'server-tools-disabled');

      await runTurn(ctx, env, 't-dis', 'u-dis', 'server-tools-disabled', deps({
        fetch: api.fetchImpl,
        toolRoutes: { ...DEFAULT_TOOL_ROUTES, recommend_stack: 'disabled' },
      }));

      const tools = (ai.mock.calls[0]![1] as { tools: Array<{ function: { name: string } }> }).tools.map((t) => t.function.name);
      expect(tools).not.toContain('recommend_stack');
      expect(tools).toContain('search_products');
      expect(api.calls).toHaveLength(0);
      expect(syntheticToolResults(ctx)).toEqual([{
        type: 'tool_result',
        tool_use_id: 'functions.recommend_stack:0',
        is_error: true,
        content: [{ type: 'text', text: 'Stack builder temporarily unavailable' }],
      }]);
      expect(frames.filter((f) => f.type === 'agent_activity').map((f) => f.type === 'agent_activity' && f.block.status))
        .toEqual(['running', 'error']);
      ai.mockRestore();
    });
  });

  it('turns a catalog query failure into a friendly tool error', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('server-tools-db-error'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      await seedChat(ctx, 'server-tools-db-error', 'u-dberr', 't-dberr', 'find creatine');
      const broken = fakeCatalogDb({ error: new CatalogQueryError('db_error', 'permission denied for materialized view llm_products') });
      const ai = mockAi(
        () => toolCalls([{ id: 'functions.search_products:0', name: 'search_products', args: {} }]),
        () => text('Search is down.'),
      );
      capture(ctx, 'u-dberr', 'server-tools-db-error');

      await runTurn(ctx, env, 't-dberr', 'u-dberr', 'server-tools-db-error', deps({ db: broken.db }));

      expect(syntheticToolResults(ctx)).toEqual([{
        type: 'tool_result',
        tool_use_id: 'functions.search_products:0',
        is_error: true,
        content: [{ type: 'text', text: 'Product search temporarily unavailable' }],
      }]);
      expect(broken.isClosed()).toBe(true);
      ai.mockRestore();
    });
  });

  it('logs tool_dispatch with user, tool_use_id, executor, outcome and HTTP status', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('server-tools-logs'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      await seedChat(ctx, 'server-tools-logs', 'u-log', 't-log', 'creatine, and a sleep stack');
      const api = fakeApi(() => new Response('{"error":"unavailable"}', { status: 503 }));
      const log = vi.spyOn(console, 'log');
      const ai = mockAi(
        () => toolCalls([
          { id: 'functions.search_products:0', name: 'search_products', args: {} },
          { id: 'functions.recommend_stack:1', name: 'recommend_stack', args: { goal_id: 'sleep' } },
        ]),
        () => text('ok'),
      );
      capture(ctx, 'u-log', 'server-tools-logs');

      await runTurn(ctx, env, 't-log', 'u-log', 'server-tools-logs', deps({ fetch: api.fetchImpl }));

      const dispatches = log.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes('"event":"tool_dispatch"'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(dispatches).toEqual(expect.arrayContaining([
        expect.objectContaining({
          tool: 'search_products', user_id: 'u-log', tool_use_id: 'functions.search_products:0',
          executor: 'catalog_db', outcome: 'ok',
        }),
        expect.objectContaining({
          tool: 'recommend_stack', user_id: 'u-log', tool_use_id: 'functions.recommend_stack:1',
          executor: 'realdose_api', outcome: 'api_5xx', http_status: 503,
        }),
      ]));
      ai.mockRestore();
      log.mockRestore();
    });
  });
});
