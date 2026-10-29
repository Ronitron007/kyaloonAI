import { describe, it, expect, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';
import { errorCodeFor } from '../../src/llm/run-outcome';
import { dispatchInternalTool, runTurn, type ClaimedRun, type DispatchCtx } from '../../src/llm/tool_loop';
import type { ToolUseBlock } from '../../src/llm/translator';
import type { AgentActivityBlock, ServerFrame } from '../../src/wire/frames';
import { callsReply, queueReplies, seedClaimedRun, sse, textReply } from './loop-kit';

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

/** A pending run for the seeded trigger row, then the claim (node 07: runTurn takes a claimed run). */
function claim(ctx: DurableObjectState, turnId: string, userId: string, chatId: string): ClaimedRun {
  const store = new ChatStore(ctx.storage);
  store.createPendingTurnRun({ turn_id: turnId, user_id: userId, chat_id: chatId, now: Date.now() });
  const run = store.claimNextRunnable(Date.now());
  if (run === undefined) throw new Error('no claim');
  return { turn_id: run.turn_id, user_id: run.user_id, chat_id: run.chat_id, lease_generation: run.lease_generation };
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
        isCurrent: () => true,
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
        isCurrent: () => true,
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
        isCurrent: () => true,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        // Node 07: an unexpected error gives the model fixed text, never the raw message.
        expect(result.error).toBe('The tool failed. Try again or answer without it.');
      }
    });
  });

  it('a failing dispatch returns fixed text and never the input', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tool-loop-chat-activity-error'));
    await runInDurableObject(stub, async (_instance, _ctx) => {
      const block: ToolUseBlock = { type: 'tool_use', id: 'tu-err', name: 'get_chat_state', input: { secret: 'do not leak' } };
      const dispatchCtx: DispatchCtx = {
        env,
        storage: undefined as unknown as DurableObjectStorage,
        user_id: 'u-err',
        chat_id: 'tool-loop-chat-activity-error',
        turn_id: 'turn-err',
        iteration: 1,
        isCurrent: () => true,
      };

      const result = await dispatchInternalTool(block, dispatchCtx);

      // Node 07: the loop records the activity around the call. Dispatch records none.
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain('do not leak');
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
        isCurrent: () => true,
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
        isCurrent: () => true,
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
  it('a missing trigger row is a permanent failure with no frame', async () => {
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

      const outcome = await runTurn(ctx, env, claim(ctx, 'nonexistent-turn-id', 'u', 'rt-missing-trigger'));

      // Node 07: a missing trigger is a permanent failure. ChatDO sends the error and turn_end after its commit.
      expect(outcome).toEqual({ status: 'failed', code: 'internal_error' });
      expect(out).toEqual([]);
    });
  });

});

describe('runTurn — iteration body', () => {
  it('pure text response: 1 iteration, persists assistant row, sends block_end', async () => {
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

      await runTurn(ctx, env, claim(ctx, 'tt', 'u', 'iter-text'));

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
      // Node 07: block_end follows the saved content. ChatDO sends turn_end after the run is stored.
      expect(out.some((frame) => frame.type === 'block_end' && frame.seq === 2)).toBe(true);

      aiSpy.mockRestore();
    });
  });

  // Rohan (2026-10-29): text streams live. A reasoning leak shows for a moment, then the text block_end replaces it.
  it('reasoning in content before a close tag: the deltas stream, and the block_end and the saved text hold only the answer', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-think-leak'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-think-leak', 'u', '{}', ?, ?)`,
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
      const parts = ['The cart did not load.', '</think>Blinkit did not', ' show the cart.'];
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => fakeStreamFromChunks(parts.map((content, i) => JSON.stringify({
        choices: [{ delta: { content }, finish_reason: i === parts.length - 1 ? 'stop' : null, index: 0 }],
      }))) as unknown as Awaited<ReturnType<typeof env.AI.run>>);

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'iter-think-leak' });
      const out: ServerFrame[] = [];
      captureSend(server, out);

      await runTurn(ctx, env, claim(ctx, 'tt', 'u', 'iter-think-leak'));

      const textOf = (type: 'delta' | 'block_end') => out.flatMap((f) => (f.type === type && f.seq === 2 && f.block.type === 'text' ? [f.block.text] : []));
      expect(textOf('delta')).toEqual(parts);
      expect(textOf('block_end')).toEqual(['Blinkit did not show the cart.']);
      const row = ctx.storage.sql.exec("SELECT content_json FROM messages WHERE role='assistant'").one();
      expect(JSON.parse(String(row['content_json']))).toEqual([
        { type: 'thinking', thinking: 'The cart did not load.' },
        { type: 'text', text: 'Blinkit did not show the cart.' },
      ]);

      aiSpy.mockRestore();
    });
  });

  // 11 of 16 leaks in the buying fixture results have no text after the close tag. An empty text block_end clears the bubble.
  it('reasoning, a close tag and a tool call with no text: a live empty text block_end follows the deltas, and the row and the replay have no text', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-think-call'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-think-call', 'u', '{}', ?, ?)`,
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
      const parts = ['The goal is sleep.', ' I will save it.</think>'];
      const call = { index: 0, id: 'p0', function: { name: 'update_chat_state', arguments: JSON.stringify({ updates: { primary_goal: 'sleep' } }) } };
      const aiSpy = queueReplies(
        () => sse([...parts.map((content) => ({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })), { choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] }]),
        () => textReply('Saved.'),
      );

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'iter-think-call' });
      const out: ServerFrame[] = [];
      captureSend(server, out);

      await runTurn(ctx, env, claim(ctx, 'tt', 'u', 'iter-think-call'));

      const textAt2 = out.flatMap((f) => ((f.type === 'delta' || f.type === 'block_end') && f.seq === 2 && f.block.type === 'text' ? [[f.type, f.block.text]] : []));
      expect(textAt2).toEqual([['delta', parts[0]], ['delta', parts[1]], ['block_end', '']]);
      const row = ctx.storage.sql.exec("SELECT content_json FROM messages WHERE seq = 2").one();
      const saved = JSON.parse(String(row['content_json'])) as Array<{ type: string }>;
      expect(saved[0]).toEqual({ type: 'thinking', thinking: 'The goal is sleep. I will save it.' });
      expect(saved.filter((block) => block.type === 'text')).toEqual([]);

      out.length = 0;
      await instance.webSocketMessage(server, JSON.stringify({ type: 'resume', last_seq: 0 }));
      const replayed = out.filter((f) => f.type === 'block_end' && f.block.type === 'text').map((f) => (f.type === 'block_end' && f.block.type === 'text' ? f.block.text : null));
      expect(replayed).toEqual(['hi', 'Saved.']);

      aiSpy.mockRestore();
    });
  });

  it('a tool call with no streamed text gets no empty text block_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-call-only'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'iter-call-only', 'u', '{}', ?, ?)`,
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
      const aiSpy = queueReplies(
        () => callsReply([{ name: 'update_chat_state', args: { updates: { primary_goal: 'sleep' } } }]),
        () => textReply('Saved.'),
      );

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'iter-call-only' });
      const out: ServerFrame[] = [];
      captureSend(server, out);

      await runTurn(ctx, env, claim(ctx, 'tt', 'u', 'iter-call-only'));

      const textEnds = out.flatMap((f) => (f.type === 'block_end' && f.block.type === 'text' ? [[f.seq, f.block.text]] : []));
      expect(textEnds).toEqual([[4, 'Saved.']]);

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

      const outcome = await runTurn(ctx, env, claim(ctx, 't-model-mcq', 'u-model-mcq', 'iter-model-mcq'));

      expect(aiSpy).toHaveBeenCalled();
      expect(outcome).toEqual({ status: 'waiting', role: 'human', tool_use_id: 'tu_2_0' });
      const toolFrame = frames.find((frame) => frame.type === 'tool_use');
      expect(toolFrame).toMatchObject({
        type: 'tool_use',
        block: { type: 'tool_use', name: 'show_multiple_choice_questions', id: 'tu_2_0' },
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
                    function: { name: 'update_chat_state', arguments: '{"updates":{"primary_goal":"sleep"}}' },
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

      await runTurn(ctx, env, claim(ctx, 't-int', 'u2', 'iter-internal'));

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
            tool_use_id: 'tu_2_0',
            name: 'update_chat_state',
            label: 'Updating chat context',
            status: 'running',
          },
        },
        {
          type: 'agent_activity',
          seq: 2,
          block: {
            type: 'agent_activity',
            tool_use_id: 'tu_2_0',
            name: 'update_chat_state',
            label: 'Updating chat context',
            status: 'complete',
          },
        },
      ]);
      const firstAssistantBlocks = JSON.parse(String(rows[1]!['content_json'])) as Array<Record<string, unknown>>;
      expect(firstAssistantBlocks.filter((block) => block['type'] === 'agent_activity')).toEqual([
        {
          type: 'agent_activity',
          tool_use_id: 'tu_2_0',
          name: 'update_chat_state',
          label: 'Updating chat context',
          status: 'running',
        },
        {
          type: 'agent_activity',
          tool_use_id: 'tu_2_0',
          name: 'update_chat_state',
          label: 'Updating chat context',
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
                    function: { name: 'update_chat_state', arguments: '{"updates":{"primary_goal":"sleep"}}' },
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

      await runTurn(ctx, testEnv, claim(ctx, 't-profile-once', 'u-profile-once', 'iter-profile-once'));

      expect(aiSpy).toHaveBeenCalledTimes(2);
      expect(getProfile).toHaveBeenCalledTimes(1);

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

      const outcome = await runTurn(ctx, env, claim(ctx, 't-display', 'u-display', 'iter-display-effect'));

      expect(outcome).toEqual({ status: 'completed' });
      expect(aiSpy).toHaveBeenCalledTimes(1);
      expect(frames).toContainEqual(expect.objectContaining({
        type: 'tool_use',
        block: expect.objectContaining({ name: 'show_product_recommendations' }),
      }));

      aiSpy.mockRestore();
    });
  });

  it('5-iter cap: the persisted step count stops the run with limit', async () => {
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
                function: { name: 'update_chat_state', arguments: '{"updates":{"primary_goal":"sleep"}}' },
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

      const outcome = await runTurn(ctx, env, claim(ctx, 't-cap', 'u3', 'iter-cap'));

      // Node 07: the persisted step count stops the sixth call. ChatDO sends the error and turn_end.
      expect(aiSpy).toHaveBeenCalledTimes(5);
      expect(outcome).toEqual({ status: 'limit', scope: 'chat' });

      aiSpy.mockRestore();
    });
  });

  it('env.AI.run throws: an upstream failure, with no raw error text', async () => {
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

      const outcome = await runTurn(ctx, env, claim(ctx, 't-throw', 'u4', 'iter-throw'));

      // Node 07: an upstream failure is an infrastructure failure. The raw error text never leaves.
      expect(outcome).toEqual({ status: 'infra_failed', code: 'upstream_error' });
      expect(JSON.stringify(frames)).not.toContain('ECONNRESET');

      aiSpy.mockRestore();
    });
  });
});

describe('runTurn — the chat model setting (node 14 spec, The chat model setting)', () => {
  const GLM = '@cf/zai-org/glm-5.3-flash';

  function withChatModel(value: string | undefined): Env {
    return { ...env, CHAT_MODEL: value } as unknown as Env;
  }

  function logged(spy: { mock: { calls: unknown[][] } }, event: string): Array<Record<string, unknown>> {
    return spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>).filter((entry) => entry['event'] === event);
  }

  async function turn(chatId: string, turnEnv: Env) {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId));
    return runInDurableObject(stub, async (_instance, ctx) => {
      const run = seedClaimedRun(ctx, chatId);
      const outcome = await runTurn(ctx, turnEnv, run);
      const steps = ctx.storage.sql.exec<{ model_steps: number }>('SELECT model_steps FROM turn_runs WHERE turn_id = ?', run.turn_id).one().model_steps;
      return { outcome, run, steps };
    });
  }

  it('an unset CHAT_MODEL sends the Kimi K2.6 request of production, field for field', async () => {
    const ai = queueReplies(() => textReply('hello'));
    const out = await turn('model-unset', withChatModel(undefined));
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(ai).toHaveBeenCalledTimes(1);
    const [model, inputs] = ai.mock.calls[0]!;
    expect(model).toBe('@cf/moonshotai/kimi-k2.6');
    expect(Object.keys(inputs)).toEqual(['messages', 'reasoning_effort', 'chat_template_kwargs', 'tools', 'parallel_tool_calls', 'stream']);
    expect(inputs).toMatchObject({ reasoning_effort: 'low', chat_template_kwargs: { thinking: false }, parallel_tool_calls: false, stream: true });
    ai.mockRestore();
  });

  it('CHAT_MODEL set to GLM 5.3 Flash sends its id, effort low and no chat_template_kwargs', async () => {
    const ai = queueReplies(() => textReply('hello'));
    const logs = vi.spyOn(console, 'log');
    const out = await turn('model-glm', withChatModel(GLM));
    expect(out.outcome).toEqual({ status: 'completed' });
    expect(ai).toHaveBeenCalledTimes(1);
    const [model, inputs] = ai.mock.calls[0]!;
    expect(model).toBe(GLM);
    expect(inputs).toMatchObject({ reasoning_effort: 'low', parallel_tool_calls: false, stream: true });
    expect(inputs).not.toHaveProperty('chat_template_kwargs');
    expect(logged(logs, 'llm_call')).toEqual([expect.objectContaining({ model: GLM, outcome: 'completed' })]);
    ai.mockRestore();
    logs.mockRestore();
  });

  it('an unknown CHAT_MODEL never reaches env.AI.run and ends the attempt through the model failure path', async () => {
    const ai = queueReplies(() => textReply('never'));
    const logs = vi.spyOn(console, 'log');
    const out = await turn('model-unknown', withChatModel('@cf/moonshotai/kimi-k2.5'));
    expect(ai).not.toHaveBeenCalled();
    expect(out.outcome).toEqual({ status: 'infra_failed', code: 'config_invalid' });
    expect(out.steps).toBe(0);
    expect(logged(logs, 'config_invalid')).toEqual([
      { event: 'config_invalid', chat_id: 'model-unknown', run_id: out.run.turn_id, setting: 'CHAT_MODEL', model: '@cf/moonshotai/kimi-k2.5' },
    ]);
    expect(errorCodeFor('config_invalid')).toBe('llm_unavailable');
    ai.mockRestore();
    logs.mockRestore();
  });
});
