import { describe, it, expect, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { consumeStream, createSink, type StreamSink } from '../../src/llm/stream';
import type { ServerFrame } from '../../src/wire/frames';
// Real Kimi K2.6 SSE captures (deployed-model wire shapes).
import textStreamedRaw from '../fixtures/kimi/text_streamed.jsonl?raw';
import toolCallStreamedRaw from '../fixtures/kimi/tool_call_streamed.jsonl?raw';

function streamFromText(text: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(text));
      controller.close();
    },
  });
}

class FakeSink implements StreamSink {
  iterSeq = 100;
  frames: ServerFrame[] = [];

  emit(frame: ServerFrame): void {
    this.frames.push(frame);
  }

  setIterSeq(seq: number): void {
    this.iterSeq = seq;
  }
}

describe('createSink', () => {
  it('emits to all attached open WebSockets', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sink-1'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const { 1: server1 } = new WebSocketPair();
      const { 1: server2 } = new WebSocketPair();
      ctx.acceptWebSocket(server1);
      ctx.acceptWebSocket(server2);
      // Spec 1 section 7: a socket with no attachment fails closed, so give each one a legacy attachment.
      server1.serializeAttachment({ user_id: 'u-sink', chat_id: 'sink-1' });
      server2.serializeAttachment({ user_id: 'u-sink', chat_id: 'sink-1' });

      const out1: string[] = [];
      const out2: string[] = [];
      const orig1 = server1.send.bind(server1);
      const orig2 = server2.send.bind(server2);
      server1.send = ((msg: string | ArrayBuffer | ArrayBufferView) => {
        if (typeof msg === 'string') out1.push(msg);
        return orig1(msg);
      }) as typeof server1.send;
      server2.send = ((msg: string | ArrayBuffer | ArrayBufferView) => {
        if (typeof msg === 'string') out2.push(msg);
        return orig2(msg);
      }) as typeof server2.send;

      const sink = createSink(ctx);
      sink.setIterSeq(42);
      sink.emit({ type: 'delta', seq: 42, block: { type: 'text', text: 'hi' } });

      expect(out1).toHaveLength(1);
      expect(out2).toHaveLength(1);
      const parsed = JSON.parse(out1[0]!) as Record<string, unknown>;
      expect(parsed.type).toBe('delta');
      expect(parsed.seq).toBe(42);
    });
  });

  it('iterSeq getter reflects setIterSeq', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sink-2'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const sink = createSink(ctx);
      sink.setIterSeq(7);
      expect(sink.iterSeq).toBe(7);
      sink.setIterSeq(99);
      expect(sink.iterSeq).toBe(99);
    });
  });

  it('skips closed WebSockets without throwing', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sink-3'));
    await runInDurableObject(stub, async (_instance, ctx) => {
      const { 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server);
      server.close(1000, 'test close');

      const sink = createSink(ctx);
      sink.setIterSeq(1);
      sink.emit({ type: 'turn_end', turn_id: 't', seq: 1 });
    });
  });
});

describe('consumeStream', () => {
  it('text streamed: emits delta frames + final block_end at iterSeq', async () => {
    const sink = new FakeSink();
    const text = [
      `data: {"choices":[{"delta":{"role":"assistant","reasoning_content":"Thinking "},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{"reasoning_content":"done."},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{"content":"hello "},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{"content":"world"},"finish_reason":"stop","index":0}]}`,
      `data: [DONE]`,
    ].join('\n\n') + '\n\n';

    const blocks = await consumeStream(streamFromText(text), sink, { iterSeq: 100 });

    const deltas = sink.frames.filter((frame) => frame.type === 'delta');
    const blockEnds = sink.frames.filter((frame) => frame.type === 'block_end');
    expect(deltas.length).toBeGreaterThan(0);
    expect(blockEnds.length).toBeGreaterThanOrEqual(1);
    for (const frame of [...deltas, ...blockEnds]) {
      expect(frame.seq).toBe(100);
    }
    expect(sink.frames.filter((frame) => frame.type === 'tool_use')).toHaveLength(0);
    expect(blocks).toEqual([
      { type: 'thinking', thinking: 'Thinking done.' },
      { type: 'text', text: 'hello world' },
    ]);
  });

  it('tool_call streamed: assembles partial JSON, emits no tool_use frame', async () => {
    const sink = new FakeSink();
    sink.setIterSeq(200);
    const text = [
      `data: {"choices":[{"delta":{"role":"assistant","content":"","tool_calls":[{"id":"functions.search_products:0","type":"function","index":0,"function":{"name":"search_products","arguments":""}}]},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{\\"category\\":\\"creatine\\""},"index":0,"type":"function"}]},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":",\\"max_price\\":30,\\"limit\\":5}"},"index":0,"type":"function"}]},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{},"finish_reason":"tool_calls","index":0}]}`,
      `data: [DONE]`,
    ].join('\n\n') + '\n\n';

    const blocks = await consumeStream(streamFromText(text), sink, { iterSeq: 200 });

    expect(sink.frames.filter((frame) => frame.type === 'tool_use')).toHaveLength(0);
    expect(blocks).toEqual([{
      type: 'tool_use',
      id: 'functions.search_products:0',
      name: 'search_products',
      input: { category: 'creatine', max_price: 30, limit: 5 },
    }]);
  });

  it('handles invalid JSON in args by setting input={} and writes no log', async () => {
    const sink = new FakeSink();
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const broken = [
      `data: {"choices":[{"delta":{"role":"assistant","content":"","tool_calls":[{"id":"functions.x:0","type":"function","index":0,"function":{"name":"x","arguments":""}}]},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{not_json"},"index":0,"type":"function"}]},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{},"finish_reason":"tool_calls","index":0}]}`,
      `data: [DONE]`,
    ].join('\n\n') + '\n\n';

    const blocks = await consumeStream(streamFromText(broken), sink, { iterSeq: 300 });

    expect(blocks).toEqual([{ type: 'tool_use', id: 'functions.x:0', name: 'x', input: {} }]);
    expect(consoleSpy).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('skips Workers AI accounting line + [DONE] terminator', async () => {
    const sink = new FakeSink();
    const text = [
      `data: {"choices":[{"delta":{"role":"assistant","content":"hi","tool_calls":null},"finish_reason":"stop","index":0}]}`,
      `data: {"response":"","usage":{"prompt_tokens":10,"completion_tokens":1,"total_tokens":11}}`,
      `data: [DONE]`,
    ].join('\n\n') + '\n\n';

    const blocks = await consumeStream(streamFromText(text), sink, { iterSeq: 1 });

    expect(blocks).toEqual([{ type: 'text', text: 'hi' }]);
  });

  it('text_streamed real Kimi capture: assembles thinking + content blocks correctly', async () => {
    const sink = new FakeSink();
    sink.setIterSeq(500);

    const blocks = await consumeStream(streamFromText(textStreamedRaw), sink, { iterSeq: 500 });

    // Real capture: Kimi reasons (multi-token reasoning_content) then emits content "1, 2, 3, 4, 5.".
    const types = blocks.map((b) => b.type);
    expect(types).toEqual(['thinking', 'text']);
    const textBlock = blocks.find((b) => b.type === 'text') as { type: 'text'; text: string };
    expect(textBlock.text).toMatch(/1.*2.*3.*4.*5/);

    // Live deltas + block_ends all share iterSeq=500 (L2 invariant).
    const wireFrames = sink.frames.filter((f) => f.type === 'delta' || f.type === 'block_end');
    expect(wireFrames.length).toBeGreaterThan(0);
    for (const f of wireFrames) {
      expect(f.seq).toBe(500);
    }
    // Reducer must NOT emit tool_use frames itself (L3).
    expect(sink.frames.filter((f) => f.type === 'tool_use')).toHaveLength(0);
  });

  it('tool_call_streamed real Kimi capture: assembles partial-JSON args (Shape A)', async () => {
    const sink = new FakeSink();
    sink.setIterSeq(600);

    const blocks = await consumeStream(streamFromText(toolCallStreamedRaw), sink, { iterSeq: 600 });

    // Real Kimi capture for: search_products({category:'creatine', max_price:30, limit:5}).
    // Per spec §3.3, args arrive across 6 chunks of partial JSON; reducer concatenates and parses.
    const toolUses = blocks.filter((b) => b.type === 'tool_use');
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]).toEqual({
      type: 'tool_use',
      id: 'functions.search_products:0',
      name: 'search_products',
      input: { category: 'creatine', max_price: 30, limit: 5 },
    });

    // Reducer must NOT emit tool_use frames live (L3 — runTurn decides post-stream).
    expect(sink.frames.filter((f) => f.type === 'tool_use')).toHaveLength(0);
  });

  it('emits tool_use_start once when a display tool name is seen', async () => {
    const sink = new FakeSink();
    sink.setIterSeq(700);
    const text = [
      `data: {"choices":[{"delta":{"tool_calls":[{"id":"rp-1","type":"function","index":0,"function":{"name":"render_products","arguments":"{\\"products\\":"}}]},"finish_reason":null,"index":0}]}`,
      `data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"[{\\"id\\":\\"p1\\"}]}"},"index":0,"type":"function"}]},"finish_reason":"tool_calls","index":0}]}`,
      `data: [DONE]`,
    ].join('\n\n') + '\n\n';

    const blocks = await consumeStream(streamFromText(text), sink, { iterSeq: 700 });

    const starts = sink.frames.filter((f) => f.type === 'tool_use_start');
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: 'tool_use_start', tool_use_id: 'rp-1', name: 'render_products', seq: 700 });
    expect(blocks.some((b) => b.type === 'tool_use' && b.name === 'render_products')).toBe(true);
  });

  it('does NOT emit tool_use_start for internal tools', async () => {
    const sink = new FakeSink();
    sink.setIterSeq(800);
    const text = [
      `data: {"choices":[{"delta":{"tool_calls":[{"id":"gc-1","type":"function","index":0,"function":{"name":"get_chat_state","arguments":"{}"}}]},"finish_reason":"tool_calls","index":0}]}`,
      `data: [DONE]`,
    ].join('\n\n') + '\n\n';

    await consumeStream(streamFromText(text), sink, { iterSeq: 800 });

    expect(sink.frames.filter((f) => f.type === 'tool_use_start')).toHaveLength(0);
  });
});
