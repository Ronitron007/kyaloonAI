import { afterEach, describe, it, expect, vi } from 'vitest';
import { abortAllDurableObjects, env, runInDurableObject } from 'cloudflare:test';
import type { ServerFrame } from '../../src/wire/frames';

function fakeKimiStream(text: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${JSON.stringify({
        choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }],
      })}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

function fakeFrontendToolStream(toolUseId: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      const chunks = [
        {
          choices: [{
            delta: {
              tool_calls: [{
                id: toolUseId,
                type: 'function',
                index: 0,
                function: { name: 'show_multiple_choice_questions', arguments: '' },
              }],
            },
            finish_reason: null,
            index: 0,
          }],
        },
        {
          choices: [{
            delta: {
              tool_calls: [{
                id: null,
                type: 'function',
                index: 0,
                function: { name: null, arguments: JSON.stringify({ title: 'Pick one', questions: [{ question_text: 'What is your goal?', options: ['Sleep', 'Energy'] }] }) },
              }],
            },
            finish_reason: 'tool_calls',
            index: 0,
          }],
        },
      ];
      for (const chunk of chunks) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\n`));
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

/**
 * Node 07 spec 12: a message handler arms the run before its chat-index call, so the run can
 * start while the handler waits. Drive the alarm until no run is pending or running.
 */
async function drainRuns(instance: { alarm(): Promise<void> }, ctx: DurableObjectState, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const rows = ctx.storage.sql.exec("SELECT status FROM turn_runs WHERE status IN ('pending', 'running')").toArray();
    if (rows.length === 0) return;
    if (Date.now() - start > timeoutMs) throw new Error('runs did not drain');
    if (rows.every((row) => row['status'] === 'pending')) await instance.alarm();
    else await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// env.AI is one object for every Durable Object here. A run left in flight by a failed test
// would call the AI spy of the next test, so a failed test stops every instance.
afterEach(async ({ task }) => {
  if (task.result?.state === 'fail') await abortAllDurableObjects();
});

describe('ChatDO idempotency', () => {
  it('handleToolResult dedup: second insert with same turn_id is no-op', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('idem-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'idem-1', 'u', '{}', ?, ?)`,
        Date.now(),
        Date.now(),
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at)
         VALUES (1, 'assistant', ?, ?)`,
        JSON.stringify([{ type: 'tool_use', id: 'tu', name: 'show_multiple_choice_questions', input: {} }]),
        Date.now(),
      );
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (
          turn_id, user_id, chat_id, status, thinking_strategy,
          pending_tool_use_id, attempt_count, created_at, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        'orig-wait',
        'u',
        'idem-1',
        'waiting_frontend_tool',
        'turn',
        'tu',
        1,
        Date.now(),
        Date.now(),
        Date.now(),
      );

      const { 0: _client, 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'idem-1' });
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => (
        fakeKimiStream('ok') as unknown as Awaited<ReturnType<typeof env.AI.run>>
      ));

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'tool_result',
        turn_id: 'tr-1',
        tool_use_id: 'tu',
        content: [{ type: 'text', text: 'first' }],
      }));

      const rowsAfterFirst = ctx.storage.sql.exec(
        'SELECT seq, content_json FROM messages WHERE turn_id = ?',
        'tr-1',
      ).toArray();
      expect(rowsAfterFirst).toHaveLength(1);

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'tool_result',
        turn_id: 'tr-1',
        tool_use_id: 'tu',
        content: [{ type: 'text', text: 'second' }],
      }));

      const rowsAfterSecond = ctx.storage.sql.exec(
        'SELECT seq, content_json FROM messages WHERE turn_id = ?',
        'tr-1',
      ).toArray();
      expect(rowsAfterSecond).toHaveLength(1);

      const stored = JSON.parse(String(rowsAfterSecond[0]!['content_json'])) as Array<{ text?: string }>;
      expect(stored[0]!.text).toBe('first');
      await drainRuns(instance, ctx);
      expect(aiSpy).toHaveBeenCalledTimes(1);
      aiSpy.mockRestore();
    });
  });
});


describe('ChatDO wires runTurn into handlers (Plan 3 dispatch)', () => {
  it('handleUserMsg creates a pending turn run and alarm() completes it', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('alarm-run-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'alarm-run-1', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => (
        fakeKimiStream('pong') as unknown as Awaited<ReturnType<typeof env.AI.run>>
      ));

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'alarm-run-1' });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'alarm-turn-1',
        content: [{ type: 'text', text: 'ping' }],
      }));

      // The run is armed. It can start while the handler waits on the chat index.
      await drainRuns(instance, ctx);

      expect(aiSpy).toHaveBeenCalledTimes(1);
      expect(ctx.storage.sql.exec(
        "SELECT status FROM turn_runs WHERE turn_id = 'alarm-turn-1'",
      ).one()['status']).toBe('completed');
      expect(ctx.storage.sql.exec(
        "SELECT COUNT(*) AS c FROM messages WHERE role = 'assistant'",
      ).one()['c']).toBe(1);

      aiSpy.mockRestore();
    });
  });

  it('rejects a new user_msg while a frontend tool result is pending', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('alarm-tool-wait-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'alarm-tool-wait-1', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => (
        fakeFrontendToolStream('tool-wait-1') as unknown as Awaited<ReturnType<typeof env.AI.run>>
      ));

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'alarm-tool-wait-1' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'tool-wait-turn',
        content: [{ type: 'text', text: 'show options' }],
      }));
      await drainRuns(instance, ctx);

      expect(ctx.storage.sql.exec(
        "SELECT status, pending_tool_use_id FROM turn_runs WHERE turn_id = 'tool-wait-turn'",
      ).one()).toMatchObject({
        status: 'waiting_frontend_tool',
        pending_tool_use_id: 'tu_2_0',
      });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'blocked-while-tool',
        content: [{ type: 'text', text: 'new message' }],
      }));

      const error = frames.find((frame) => frame.type === 'error' && frame.turn_id === 'blocked-while-tool');
      expect(error).toMatchObject({ type: 'error', code: 'tool_pending' });
      expect(ctx.storage.sql.exec(
        "SELECT COUNT(*) AS c FROM messages WHERE turn_id = 'blocked-while-tool'",
      ).one()['c']).toBe(0);

      aiSpy.mockRestore();
    });
  });

  it('handleUserMsg dispatches runTurn on real insert', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wire-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'wire-1', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => (
        fakeKimiStream('pong') as unknown as Awaited<ReturnType<typeof env.AI.run>>
      ));

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'wire-1' });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'tw1',
        content: [{ type: 'text', text: 'ping' }],
      }));
      // The run is armed before the chat-index call, so it can start while the handler waits.
      await drainRuns(instance, ctx);

      expect(aiSpy).toHaveBeenCalled();
      const rows = ctx.storage.sql.exec(
        "SELECT seq, role FROM messages WHERE role='assistant'",
      ).toArray();
      expect(rows).toHaveLength(1);

      aiSpy.mockRestore();
    });
  });

  it('handleUserMsg dedup-hit does NOT call env.AI.run', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wire-2'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'wire-2', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 'tw2')`,
        JSON.stringify([{ type: 'text', text: 'first' }]),
        now,
      );
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        throw new Error('should not be called on dedup');
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'wire-2' });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'tw2',
        content: [{ type: 'text', text: 'retry' }],
      }));
      // Dedup hit schedules no turn-run; draining the alarm is a deterministic
      // no-op that confirms nothing runs (replaces a flaky setTimeout).
      await instance.alarm();

      expect(aiSpy).not.toHaveBeenCalled();
      aiSpy.mockRestore();
    });
  });

  it('serializes scheduled turns so concurrent user messages do not reserve the same assistant seq', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wire-serialize-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'wire-serialize-1', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');

      let callCount = 0;
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        callCount += 1;
        const enc = new TextEncoder();
        const text = `assistant ${callCount}`;
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            controller.enqueue(enc.encode(`data: ${JSON.stringify({
              choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }],
            })}\n\n`));
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }) as unknown as Awaited<ReturnType<typeof env.AI.run>>;
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'wire-serialize-1' });

      await Promise.all([
        instance.webSocketMessage(server, JSON.stringify({
          type: 'user_msg',
          turn_id: 'race-1',
          content: [{ type: 'text', text: 'first' }],
        })),
        instance.webSocketMessage(server, JSON.stringify({
          type: 'user_msg',
          turn_id: 'race-2',
          content: [{ type: 'text', text: 'second' }],
        })),
      ]);
      // Drain both scheduled turn-runs. A run can start while a handler waits on the chat index.
      await drainRuns(instance, ctx);

      expect(aiSpy).toHaveBeenCalledTimes(2);
      const assistantRows = ctx.storage.sql.exec(
        "SELECT seq, content_json FROM messages WHERE role='assistant' ORDER BY seq",
      ).toArray();
      expect(assistantRows).toHaveLength(2);
      const assistantSeqs = assistantRows.map((row) => Number(row['seq']));
      expect(new Set(assistantSeqs).size).toBe(2);

      aiSpy.mockRestore();
    });
  });

  it('handleToolResult dispatches runTurn on real insert', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('wire-3'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'wire-3', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't-orig')`,
        JSON.stringify([{ type: 'text', text: 'show me MCQ' }]),
        now,
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at)
         VALUES (2, 'assistant', ?, ?)`,
        JSON.stringify([{
          type: 'tool_use',
          id: 'tu1',
          name: 'show_multiple_choice_questions',
          input: { questions: [] },
        }]),
        now,
      );
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (
          turn_id, user_id, chat_id, status, thinking_strategy,
          pending_tool_use_id, attempt_count, created_at, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        't-orig',
        'u',
        'wire-3',
        'waiting_frontend_tool',
        'turn',
        'tu1',
        1,
        now,
        now,
        now,
      );
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => (
        fakeKimiStream('thanks') as unknown as Awaited<ReturnType<typeof env.AI.run>>
      ));

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'wire-3' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'tool_result',
        turn_id: 'tr-1',
        tool_use_id: 'tu1',
        content: [{ type: 'text', text: 'user picked option A' }],
      }));
      await drainRuns(instance, ctx);

      expect(aiSpy).toHaveBeenCalled();
      expect(frames.some((frame) => frame.type === 'turn_end')).toBe(true);
      aiSpy.mockRestore();
    });
  });
});

describe('Resume replay matches persisted turn frames', () => {
  it('replays persisted assistant blocks at the same iterSeq', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('disconnect-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'disconnect-1', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      await env.USER_DO.get(env.USER_DO.idFromName('u')).getProfile('u');

      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        const enc = new TextEncoder();
        const chunks = [
          JSON.stringify({ choices: [{ delta: { role: 'assistant', reasoning_content: 'r1' }, finish_reason: null, index: 0 }] }),
          JSON.stringify({ choices: [{ delta: { reasoning_content: ' r2' }, finish_reason: null, index: 0 }] }),
          JSON.stringify({ choices: [{ delta: { content: 'hello' }, finish_reason: null, index: 0 }] }),
          JSON.stringify({ choices: [{ delta: { content: ' world' }, finish_reason: null, index: 0 }] }),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] }),
        ];
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(enc.encode(`data: ${chunk}\n\n`));
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }) as unknown as Awaited<ReturnType<typeof env.AI.run>>;
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'disconnect-1' });

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'td1',
        content: [{ type: 'text', text: 'ping' }],
      }));

      // The run can start while the handler waits on the chat index. Wait until it ends.
      await drainRuns(instance, ctx);

      const asstRow = ctx.storage.sql.exec(
        "SELECT seq, content_json FROM messages WHERE role='assistant' ORDER BY seq DESC LIMIT 1",
      ).one();
      const blocks = JSON.parse(String(asstRow['content_json'])) as Array<Record<string, unknown>>;
      expect(blocks).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'thinking', thinking: 'r1 r2' }),
        expect.objectContaining({ type: 'text', text: 'hello world' }),
      ]));
      expect(Number(asstRow['seq'])).toBe(2);

      const { 1: server2 } = new WebSocketPair();
      ctx.acceptWebSocket(server2);
      server2.serializeAttachment({ user_id: 'u', chat_id: 'disconnect-1' });
      const replayed: ServerFrame[] = [];
      captureSend(server2, replayed);

      await instance.webSocketMessage(server2, JSON.stringify({ type: 'resume', last_seq: 1 }));

      const replayedBlockEnds = replayed.filter((frame) => frame.type === 'block_end');
      expect(replayedBlockEnds.length).toBeGreaterThan(0);
      for (const frame of replayedBlockEnds) {
        expect(frame.seq).toBe(2);
      }

      aiSpy.mockRestore();
    });
  });
});

describe('Resume frame-shape parity with live emit (KYA-77)', () => {
  it('replays persisted frontend tool_use blocks as tool_use frames, not block_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('resume-shape-1'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'resume-shape-1', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      // Seed: user_msg row at seq=1, assistant row at seq=2 with text + frontend tool_use blocks.
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (1, 'user', ?, ?, 't1')`,
        JSON.stringify([{ type: 'text', text: 'hi' }]),
        now,
      );
      const assistantBlocks = [
        { type: 'thinking', thinking: 'thinking out loud' },
        { type: 'text', text: 'pick one:' },
        {
          type: 'tool_use',
          id: 'tu_mcq',
          name: 'show_multiple_choice_questions',
          input: {
            questions: [{ question_text: 'goal?', options: ['energy', 'sleep'] }],
          },
        },
      ];
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
         VALUES (2, 'assistant', ?, ?, NULL)`,
        JSON.stringify(assistantBlocks),
        now,
      );

      // Connect a fresh WS as the resuming client.
      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'resume-shape-1' });
      const replayed: ServerFrame[] = [];
      captureSend(server, replayed);

      await instance.webSocketMessage(server, JSON.stringify({ type: 'resume', last_seq: 0 }));

      // Frontend tool_use must be replayed as a tool_use frame, NOT as block_end.
      const toolUseFrames = replayed.filter((f) => f.type === 'tool_use');
      expect(toolUseFrames).toHaveLength(1);
      expect(toolUseFrames[0]!.seq).toBe(2);
      expect((toolUseFrames[0] as { block: { name: string } }).block.name)
        .toBe('show_multiple_choice_questions');

      // The block_end frames should cover thinking + text + the user_msg's text — but NOT the tool_use.
      const blockEndFrames = replayed.filter((f) => f.type === 'block_end');
      const blockEndTypes = blockEndFrames.map((f) => (f as { block: { type: string } }).block.type);
      expect(blockEndTypes).toEqual(expect.arrayContaining(['text', 'thinking', 'text']));
      expect(blockEndTypes).not.toContain('tool_use');

      expect(replayed.some((f) => f.type === 'turn_end')).toBe(true);
    });
  });

  it('skips internal tool_use blocks on resume (server-side tools never surface to client)', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('resume-shape-2'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'resume-shape-2', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      // Persisted assistant row contains internal + frontend tool_uses (mixed-turn pre-strip case
      // is unusual but defense-in-depth — mostly this exercises pure-internal turn replay).
      const blocks = [
        { type: 'thinking', thinking: 'reasoning' },
        { type: 'tool_use', id: 'tu_internal', name: 'get_chat_state', input: {} },
        { type: 'tool_use', id: 'tu_frontend', name: 'show_multiple_choice_questions', input: { questions: [] } },
      ];
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at)
         VALUES (1, 'assistant', ?, ?)`,
        JSON.stringify(blocks),
        now,
      );

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'resume-shape-2' });
      const replayed: ServerFrame[] = [];
      captureSend(server, replayed);

      await instance.webSocketMessage(server, JSON.stringify({ type: 'resume', last_seq: 0 }));

      // Only the frontend tool_use should produce a tool_use frame.
      const toolUseFrames = replayed.filter((f) => f.type === 'tool_use');
      expect(toolUseFrames).toHaveLength(1);
      expect((toolUseFrames[0] as { block: { name: string } }).block.name)
        .toBe('show_multiple_choice_questions');

      // Internal tool_use names must NEVER appear in any emitted frame.
      const allFrameNames = replayed
        .map((f) => (f as { block?: { name?: string } }).block?.name)
        .filter((n): n is string => typeof n === 'string');
      expect(allFrameNames).not.toContain('get_chat_state');
    });
  });

  it('replays agent_activity frames and hides internal tool payloads on resume', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('resume-activity'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'resume-activity', 'u', '{}', ?, ?)`,
        now,
        now,
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at)
         VALUES (1, 'assistant', ?, ?)`,
        JSON.stringify([
          { type: 'tool_use', id: 'tu_internal', name: 'get_chat_state', input: { private: true } },
          { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'running' },
          { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'complete' },
        ]),
        now,
      );

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u', chat_id: 'resume-activity' });
      const replayed: ServerFrame[] = [];
      captureSend(server, replayed);

      await instance.webSocketMessage(server, JSON.stringify({ type: 'resume', last_seq: 0 }));

      expect(replayed.filter((frame) => frame.type === 'agent_activity')).toHaveLength(2);
      expect(JSON.stringify(replayed)).toContain('Checking chat context');
      expect(JSON.stringify(replayed)).not.toContain('private');
      expect(replayed.filter((frame) => frame.type === 'tool_use')).toHaveLength(0);
    });
  });
});

describe('ChatDO mutation owner-guard (ensureOwnerForMutation)', () => {
  it('rejects a non-owner user_msg on a temp-owned chat with not_owner and runs no turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('guard-not-owner'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
         VALUES (1, 'guard-not-owner', 'temp-owner', '{}', ?, ?)`,
        now,
        now,
      );
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        throw new Error('AI.run must not be called for a rejected mutation');
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      // Attach as a DIFFERENT user than the temp owner — the source-chat write guard.
      server.serializeAttachment({ user_id: 'u-viewer', chat_id: 'guard-not-owner' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'guard-turn-1',
        content: [{ type: 'text', text: 'let me write into your chat' }],
      }));

      const error = frames.find((frame) => frame.type === 'error');
      expect(error).toMatchObject({ type: 'error', code: 'not_owner', turn_id: 'guard-turn-1' });
      expect(aiSpy).not.toHaveBeenCalled();
      // No message persisted, no turn scheduled, no alarm — the mutation is fully blocked.
      expect(ctx.storage.sql.exec(
        "SELECT COUNT(*) AS c FROM messages WHERE turn_id = 'guard-turn-1'",
      ).one()['c']).toBe(0);
      expect(ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM messages WHERE role='assistant'").one()['c']).toBe(0);
      expect(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_runs').one()['c']).toBe(0);
      expect(await ctx.storage.getAlarm()).toBeNull();

      aiSpy.mockRestore();
    });
  });

  it('claims the chat on a first user_msg when chat_meta is missing (lazy creation)', async () => {
    // New contract: a user_msg on a metaless chat CREATES (claims) it rather
    // than erroring. Spec: docs/superpowers/specs/2026-07-13-lazy-chat-creation-design.md.
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('guard-missing-meta'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        throw new Error('synthetic test AI unavailable');
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u-claimer', chat_id: 'guard-missing-meta' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'user_msg',
        turn_id: 'guard-turn-2',
        content: [{ type: 'text', text: 'hello?' }],
      }));

      // Claimed by the sender; message + turn persisted, no error.
      expect(frames.find((frame) => frame.type === 'error')).toBeUndefined();
      const meta = ctx.storage.sql.exec('SELECT * FROM chat_meta WHERE id=1').one();
      expect(meta['chat_id']).toBe('guard-missing-meta');
      expect(meta['owner_user_id']).toBe('u-claimer');
      expect(ctx.storage.sql.exec(
        "SELECT COUNT(*) AS c FROM messages WHERE turn_id = 'guard-turn-2'",
      ).one()['c']).toBe(1);
      expect(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_runs').one()['c']).toBe(1);

      // Drain every attempt while the AI spy is still installed. A failed attempt goes back to
      // the queue (spec 9.4), and a later attempt would call the real, remote-only AI binding.
      await drainRuns(instance, ctx);
      expect(ctx.storage.sql.exec('SELECT status FROM turn_runs').one()['status']).toBe('failed');
      aiSpy.mockRestore();
    });
  });

  it('still rejects a tool_result when chat_meta is missing with unknown_chat', async () => {
    // Non-claiming frames on a metaless chat stay hard errors — they presuppose
    // a prior turn, so a missing chat is a protocol violation, not a create.
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('guard-missing-meta-tr'));
    await runInDurableObject(stub, async (instance, ctx) => {
      const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
        throw new Error('AI.run must not be called when the chat is unknown');
      });

      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.serializeAttachment({ user_id: 'u-someone', chat_id: 'guard-missing-meta-tr' });
      const frames: ServerFrame[] = [];
      captureSend(server, frames);

      await instance.webSocketMessage(server, JSON.stringify({
        type: 'tool_result',
        turn_id: 'guard-turn-3',
        tool_use_id: 'tu-x',
        content: [{ type: 'tool_result', tool_use_id: 'tu-x', content: [{ type: 'text', text: 'x' }] }],
      }));

      const error = frames.find((frame) => frame.type === 'error');
      expect(error).toMatchObject({ type: 'error', code: 'unknown_chat', turn_id: 'guard-turn-3' });
      expect(aiSpy).not.toHaveBeenCalled();
      expect(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM chat_meta').one()['c']).toBe(0);

      aiSpy.mockRestore();
    });
  });
});
