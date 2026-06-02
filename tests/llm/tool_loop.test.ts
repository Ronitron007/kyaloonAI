import { describe, it, expect, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { dispatchInternalTool, runTurn, type DispatchCtx } from '../../src/llm/tool_loop';
import type { ToolUseBlock } from '../../src/llm/translator';
import type { AgentActivityBlock, ServerFrame } from '../../src/wire/frames';

function fakeStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(enc.encode(`data: ${chunk}\n\n`));
      }
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

function captureSend(server: WebSocket, out: ServerFrame[]): void {
  const orig = server.send.bind(server);
  server.send = ((msg: string | ArrayBuffer | ArrayBufferView) => {
    if (typeof msg === 'string') out.push(JSON.parse(msg) as ServerFrame);
    return orig(msg);
  }) as typeof server.send;
}

describe('dispatchInternalTool', () => {
  it('routes get_chat_state to local SQL', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-1'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'tool-loop-chat-1', 'u1', '{"primary_goal":"energy"}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      const block: ToolUseBlock = { type: 'tool_use', id: 'tu1', name: 'get_chat_state', input: {} };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: ctx.storage,
        user_id: 'u1',
        chat_id: 'tool-loop-chat-1',
        turn_id: 'turn-1',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.result).toMatchObject({ primary_goal: 'energy' });
      }
    });
  });

  it('routes update_chat_state to local SQL with merge', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-2'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'tool-loop-chat-2', 'u2', '{}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      const block: ToolUseBlock = {
        type: 'tool_use',
        id: 'tu2',
        name: 'update_chat_state',
        input: { updates: { primary_goal: 'sleep', category_in_focus: 'magnesium' } },
      };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: ctx.storage,
        user_id: 'u2',
        chat_id: 'tool-loop-chat-2',
        turn_id: 'turn-2',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);
      const row = ctx.storage.sql.exec('SELECT state_json FROM chat_meta WHERE id=1').one();
      const state = JSON.parse(String(row['state_json'])) as Record<string, unknown>;

      expect(result.ok).toBe(true);
      expect(state.primary_goal).toBe('sleep');
      expect(state.category_in_focus).toBe('magnesium');
    });
  });

  it('soft-error wraps unknown internal tool names', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-3'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const block: ToolUseBlock = { type: 'tool_use', id: 'tu3', name: 'not_a_real_tool', input: {} };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: ctx.storage,
        user_id: 'u3',
        chat_id: 'tool-loop-chat-3',
        turn_id: 'turn-3',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/unknown.*tool/i);
      }
    });
  });

  it('records sanitized running and error activity for failing internal dispatch', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-activity-error'));
    await runInDurableObject(stub, async (_instance, _ctx) => {
      const activity: AgentActivityBlock[] = [];
      const block: ToolUseBlock = { type: 'tool_use', id: 'tu-err', name: 'get_chat_state', input: { secret: 'do not leak' } };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: undefined as unknown as DurableObjectStorage,
        user_id: 'u-err',
        chat_id: 'tool-loop-chat-activity-error',
        turn_id: 'turn-err',
        iteration: 1,
        recordActivity: (event) => activity.push(event),
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(false);
      expect(activity).toEqual([
        {
          type: 'agent_activity',
          tool_use_id: 'tu-err',
          name: 'get_chat_state',
          label: 'Checking chat context',
          status: 'running',
        },
        {
          type: 'agent_activity',
          tool_use_id: 'tu-err',
          name: 'get_chat_state',
          label: 'Checking chat context',
          status: 'error',
        },
      ]);
      expect(JSON.stringify(activity)).not.toContain('secret');
      if (!result.ok) {
        expect(JSON.stringify(activity)).not.toContain(result.error);
      }
    });
  });

  it('routes lookup_supplement_facts to the shared AI Search binding', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-4'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const search = vi.fn(async () => ({
        search_query: 'Supplement: melatonin\nAilment: sleep\nis melatonin useful for sleep onset?',
        chunks: [
          {
            id: 'facts-chunk-1',
            type: 'text',
            score: 0.88,
            text: 'Melatonin reduces sleep onset latency modestly in meta-analyses.',
            item: { key: 'facts/category-research/melatonin-research.md' },
            scoring_details: { reranking_score: 0.92 },
          },
        ],
      }));
      const block: ToolUseBlock = {
        type: 'tool_use',
        id: 'tu4',
        name: 'lookup_supplement_facts',
        input: { query: 'is melatonin useful for sleep onset?', supplement: 'melatonin', ailment: 'sleep' },
      };
      const dispatchCtx: DispatchCtx = {
        env: {
          ...env,
          AI_SEARCH_BINDING: { search },
        } as unknown as Env,
        storage: ctx.storage,
        user_id: 'u4',
        chat_id: 'tool-loop-chat-4',
        turn_id: 'turn-4',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(search).toHaveBeenCalledTimes(1);
        expect(result.result).toMatchObject({
          answer_brief: 'Melatonin reduces sleep onset latency modestly in meta-analyses.',
          key_points: ['Melatonin reduces sleep onset latency modestly in meta-analyses.'],
          sources: [
            {
              key: 'facts/category-research/melatonin-research.md',
              score: 0.88,
              reranking_score: 0.92,
            },
          ],
        });
      }
    });
  });

  it('routes lookup_safety to the shared AI Search binding with severity extraction', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-5'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const search = vi.fn(async () => ({
        search_query: 'Supplement: melatonin\nCondition hints: mental_health_medication\nI take fluvoxamine',
        chunks: [
          {
            id: 'safety-chunk-1',
            type: 'text',
            score: 0.79,
            text: '- **Severity:** high\n- **Rationale:** Fluvoxamine can increase melatonin exposure dramatically.',
            item: { key: 'safety/melatonin.md' },
            scoring_details: { reranking_score: 0.84 },
          },
        ],
      }));
      const block: ToolUseBlock = {
        type: 'tool_use',
        id: 'tu5',
        name: 'lookup_safety',
        input: { supplement: 'melatonin', user_context: 'I take fluvoxamine' },
      };
      const dispatchCtx: DispatchCtx = {
        env: {
          ...env,
          AI_SEARCH_BINDING: { search },
        } as unknown as Env,
        storage: ctx.storage,
        user_id: 'u5',
        chat_id: 'tool-loop-chat-5',
        turn_id: 'turn-5',
        iteration: 1,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(search).toHaveBeenCalledTimes(1);
        expect(result.result).toMatchObject({
          answer_brief: '- **Severity:** high\n- **Rationale:** Fluvoxamine can increase melatonin exposure dramatically.',
          safety_flags: [
            '- **Severity:** high\n- **Rationale:** Fluvoxamine can increase melatonin exposure dramatically.',
          ],
          severity_max: 'high',
          sources: [
            {
              key: 'safety/melatonin.md',
              score: 0.79,
              reranking_score: 0.84,
            },
          ],
        });
      }
    });
  });
});

describe('runTurn — error envelope', () => {
  it('emits error{internal_error} + turn_end when the trigger row is missing', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('rt-missing-trigger'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'rt-missing-trigger', 'u', '{}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'rt-missing-trigger' });

      const out: ServerFrame[] = [];
      captureSend(server, out);

      await runTurn(ctx, env, 'nonexistent-turn-id', 'u', 'rt-missing-trigger', 'turn');

      expect(out.map((frame) => frame.type)).toEqual(['error', 'turn_end']);
      const errFrame = out.find((frame) => frame.type === 'error');
      expect(errFrame).toMatchObject({
        type: 'error',
        code: 'internal_error',
        turn_id: 'nonexistent-turn-id',
      });
      const endFrame = out.find((frame) => frame.type === 'turn_end');
      expect(endFrame).toMatchObject({
        type: 'turn_end',
        turn_id: 'nonexistent-turn-id',
        seq: 0,
      });
    });
  });

});

describe('runTurn — iteration body', () => {
  it('pure text response: 1 iteration, persists assistant row, emits turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-text'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-text', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 'tt')`,
        JSON.stringify([{ type: 'text', text: 'hi' }]),
        now,
      );

      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => fakeStreamFromChunks([
        JSON.stringify({
          choices: [{
            delta: { role: 'assistant', content: 'hello back', reasoning_content: 'rsn' },
            finish_reason: 'stop',
            index: 0,
          }],
        }),
      ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>);

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'iter-text' });

      const out: ServerFrame[] = [];
      captureSend(server, out);

      await runTurn(ctx, env, 'tt', 'u', 'iter-text', 'turn');

      expect(aiSpy).toHaveBeenCalledTimes(1);
      expect(aiSpy.mock.calls[0]?.[1]).toMatchObject({
        chat_template_kwargs: { thinking: false },
      });
      const rows = ctx.storage.sql.exec(
        "SELECT seq, role, turn_id, content_json FROM messages WHERE role='assistant' ORDER BY seq",
      ).toArray();
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]!['seq'])).toBe(2);
      expect(rows[0]!['turn_id']).toBeNull();
      const blocks = JSON.parse(String(rows[0]!['content_json'])) as Array<{ type: string; text?: string }>;
      expect(blocks.some((block) => block.type === 'text' && block.text === 'hello back')).toBe(true);
      expect(out.some((frame) => frame.type === 'turn_end' && frame.seq === 2)).toBe(true);

      aiSpy.mockRestore();
    });
  });

  it('model-driven clarification: emits the MCQ tool_use and waits, LLM is called', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-model-mcq'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-model-mcq', 'u-model-mcq', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u-model-mcq')).getProfile('u-model-mcq');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-model-mcq')`,
        // This phrasing matched the OLD heuristic — pre-removal the LLM is never
        // called (intercept short-circuits), so this test is red until removal.
        JSON.stringify([{ type: 'text', text: 'what supplements should I take' }]),
        now,
      );

      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => fakeStreamFromChunks([
        JSON.stringify({
          choices: [{
            delta: {
              role: 'assistant',
              content: null,
              reasoning_content: null,
              tool_calls: [{
                id: 'mcq-model-1',
                type: 'function',
                index: 0,
                function: {
                  name: 'show_multiple_choice_questions',
                  arguments: JSON.stringify({
                    title: 'What should we optimize for?',
                    questions: [{
                      question_text: 'What are you trying to improve first?',
                      options: ['Sleep', 'Stress', 'Energy'],
                      multi_select: false,
                    }],
                  }),
                },
              }],
            },
            finish_reason: 'tool_calls',
            index: 0,
          }],
        }),
      ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>);

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u-model-mcq', chat_id: 'iter-model-mcq' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      const outcome = await runTurn(ctx, env, 't-model-mcq', 'u-model-mcq', 'iter-model-mcq', 'turn');

      expect(aiSpy).toHaveBeenCalled();
      expect(outcome).toEqual({ status: 'waiting_tool_result', tool_use_id: 'mcq-model-1' });
      const toolFrame = frames.find((frame) => frame.type === 'tool_use');
      expect(toolFrame).toMatchObject({
        type: 'tool_use',
        block: { type: 'tool_use', name: 'show_multiple_choice_questions', id: 'mcq-model-1' },
      });

      aiSpy.mockRestore();
    });
  });

  it('pure internal tool: dispatches + iterates; pure-text on iter 2 ends turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-internal'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-internal', 'u2', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u2')).getProfile('u2');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-int')`,
        JSON.stringify([{ type: 'text', text: 'check state' }]),
        now,
      );

      let callCount = 0;
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        callCount += 1;
        if (callCount === 1) {
          return fakeStreamFromChunks([
            JSON.stringify({
              choices: [{
                delta: {
                  role: 'assistant',
                  content: null,
                  reasoning_content: null,
                  tool_calls: [{
                    id: 'tu1',
                    type: 'function',
                    index: 0,
                    function: { name: 'get_chat_state', arguments: '{}' },
                  }],
                },
                finish_reason: 'tool_calls',
                index: 0,
              }],
            }),
          ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>;
        }
        return fakeStreamFromChunks([
          JSON.stringify({
            choices: [{
              delta: { role: 'assistant', content: 'state read', reasoning_content: null },
              finish_reason: 'stop',
              index: 0,
            }],
          }),
        ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>;
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u2', chat_id: 'iter-internal' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await runTurn(ctx, env, 't-int', 'u2', 'iter-internal', 'turn');

      expect(aiSpy).toHaveBeenCalledTimes(2);
      const rows = ctx.storage.sql.exec(
        'SELECT seq, role, content_json FROM messages ORDER BY seq',
      ).toArray();
      expect(rows).toHaveLength(4);
      expect(rows[1]!['role']).toBe('assistant');
      expect(rows[2]!['role']).toBe('user');
      expect(rows[3]!['role']).toBe('assistant');
      const activityFrames = frames.filter((frame) => frame.type === 'agent_activity');
      expect(activityFrames).toEqual([
        {
          type: 'agent_activity',
          seq: 2,
          block: {
            type: 'agent_activity',
            tool_use_id: 'tu1',
            name: 'get_chat_state',
            label: 'Checking chat context',
            status: 'running',
          },
        },
        {
          type: 'agent_activity',
          seq: 2,
          block: {
            type: 'agent_activity',
            tool_use_id: 'tu1',
            name: 'get_chat_state',
            label: 'Checking chat context',
            status: 'complete',
          },
        },
      ]);
      const firstAssistantBlocks = JSON.parse(String(rows[1]!['content_json'])) as Array<Record<string, unknown>>;
      expect(firstAssistantBlocks.filter((block) => block['type'] === 'agent_activity')).toEqual([
        {
          type: 'agent_activity',
          tool_use_id: 'tu1',
          name: 'get_chat_state',
          label: 'Checking chat context',
          status: 'running',
        },
        {
          type: 'agent_activity',
          tool_use_id: 'tu1',
          name: 'get_chat_state',
          label: 'Checking chat context',
          status: 'complete',
        },
      ]);
      expect(JSON.stringify(activityFrames)).not.toContain('input');
      expect(JSON.stringify(activityFrames)).not.toContain('result');

      aiSpy.mockRestore();
    });
  });

  it('loads the user profile once per turn and reuses it across iterations', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-profile-once'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-profile-once', 'u-profile-once', '{}', ?, ?)`,
        now,
        now,
      );
      const getProfile = vi.fn(async () => ({
        ok: true as const,
        profile: {
          id: 1,
          user_id: 'u-profile-once',
          data_json: '{"goals":["sleep"]}',
          pending_json: '{}',
          last_updated_at: now,
          last_updated_by: null,
        },
      }));
      const testEnv = {
        ...env,
        USER_DO: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn(() => ({
            getProfile,
            updateProfile: vi.fn(),
          })),
        },
      } as unknown as Env;
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-profile-once')`,
        JSON.stringify([{ type: 'text', text: 'check state' }]),
        now,
      );

      let callCount = 0;
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        callCount += 1;
        if (callCount === 1) {
          return fakeStreamFromChunks([
            JSON.stringify({
              choices: [{
                delta: {
                  role: 'assistant',
                  content: null,
                  reasoning_content: null,
                  tool_calls: [{
                    id: 'tu-profile-once',
                    type: 'function',
                    index: 0,
                    function: { name: 'get_chat_state', arguments: '{}' },
                  }],
                },
                finish_reason: 'tool_calls',
                index: 0,
              }],
            }),
          ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>;
        }
        return fakeStreamFromChunks([
          JSON.stringify({
            choices: [{
              delta: { role: 'assistant', content: 'state read', reasoning_content: null },
              finish_reason: 'stop',
              index: 0,
            }],
          }),
        ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>;
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u-profile-once', chat_id: 'iter-profile-once' });

      await runTurn(ctx, testEnv, 't-profile-once', 'u-profile-once', 'iter-profile-once', 'turn');

      expect(aiSpy).toHaveBeenCalledTimes(2);
      expect(getProfile).toHaveBeenCalledTimes(1);

      aiSpy.mockRestore();
    });
  });

  it('proxy data tool emits tool_use and waits for proxy tool_result', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-proxy-data'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-proxy-data', 'u-proxy', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u-proxy')).getProfile('u-proxy');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-proxy')`,
        JSON.stringify([{ type: 'text', text: 'find creatine' }]),
        now,
      );

      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => fakeStreamFromChunks([
        JSON.stringify({
          choices: [{
            delta: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'functions.search_products:0',
                type: 'function',
                index: 0,
                function: { name: 'search_products', arguments: '{"category":"creatine","limit":3}' },
              }],
            },
            finish_reason: 'tool_calls',
            index: 0,
          }],
        }),
      ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>);

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u-proxy', chat_id: 'iter-proxy-data' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      const outcome = await runTurn(ctx, env, 't-proxy', 'u-proxy', 'iter-proxy-data', 'turn');

      expect(outcome).toEqual({
        status: 'waiting_tool_result',
        tool_use_id: 'functions.search_products:0',
      });
      expect(aiSpy).toHaveBeenCalledTimes(1);
      expect(frames).toContainEqual(expect.objectContaining({
        type: 'tool_use',
        block: expect.objectContaining({ name: 'search_products' }),
      }));

      aiSpy.mockRestore();
    });
  });

  it('display effect emits tool_use and completes without waiting for a tool_result', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-display-effect'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-display-effect', 'u-display', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u-display')).getProfile('u-display');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-display')`,
        JSON.stringify([{ type: 'text', text: 'show these products' }]),
        now,
      );

      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => fakeStreamFromChunks([
        JSON.stringify({
          choices: [{
            delta: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'functions.show_product_recommendations:0',
                type: 'function',
                index: 0,
                function: {
                  name: 'show_product_recommendations',
                  arguments: '{"heading":"Top picks","products":[{"id":"p1","verdict":"Best value"}],"reasoning":"Good fit"}',
                },
              }],
            },
            finish_reason: 'tool_calls',
            index: 0,
          }],
        }),
      ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>);

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u-display', chat_id: 'iter-display-effect' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      const outcome = await runTurn(ctx, env, 't-display', 'u-display', 'iter-display-effect', 'turn');

      expect(outcome).toEqual({ status: 'completed' });
      expect(aiSpy).toHaveBeenCalledTimes(1);
      expect(frames).toContainEqual(expect.objectContaining({
        type: 'tool_use',
        block: expect.objectContaining({ name: 'show_product_recommendations' }),
      }));

      aiSpy.mockRestore();
    });
  });

  it('5-iter cap: emits error{iteration_cap_reached} + turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-cap'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-cap', 'u3', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u3')).getProfile('u3');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-cap')`,
        JSON.stringify([{ type: 'text', text: 'spin' }]),
        now,
      );

      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => fakeStreamFromChunks([
        JSON.stringify({
          choices: [{
            delta: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'tu',
                type: 'function',
                index: 0,
                function: { name: 'get_chat_state', arguments: '{}' },
              }],
            },
            finish_reason: 'tool_calls',
            index: 0,
          }],
        }),
      ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>);

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u3', chat_id: 'iter-cap' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await runTurn(ctx, env, 't-cap', 'u3', 'iter-cap', 'turn');

      expect(aiSpy).toHaveBeenCalledTimes(5);
      const errorFrame = frames.find((frame) => frame.type === 'error');
      expect(errorFrame).toMatchObject({ code: 'iteration_cap_reached' });
      expect(frames.filter((frame) => frame.type === 'turn_end')).toHaveLength(1);

      aiSpy.mockRestore();
    });
  });

  it('env.AI.run throws -> emits error{llm_unavailable} + turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-throw'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-throw', 'u4', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u4')).getProfile('u4');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-throw')`,
        JSON.stringify([{ type: 'text', text: 'hi' }]),
        now,
      );

      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        throw new Error('ECONNRESET: socket hang up');
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u4', chat_id: 'iter-throw' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await runTurn(ctx, env, 't-throw', 'u4', 'iter-throw', 'turn');

      const errorFrame = frames.find((frame) => frame.type === 'error');
      expect(errorFrame).toMatchObject({ code: 'llm_unavailable' });
      expect(frames.filter((frame) => frame.type === 'turn_end')).toHaveLength(1);

      aiSpy.mockRestore();
    });
  });
});
