import { describe, expect, it } from 'vitest';
import { runModelStep, type ModelStepInput } from '../../src/llm/model-step';
import type { StreamSink } from '../../src/llm/stream';
import type { ServerFrame } from '../../src/wire/frames';
import textStreamedRaw from '../fixtures/kimi/text_streamed.jsonl?raw';
import toolCallStreamedRaw from '../fixtures/kimi/tool_call_streamed.jsonl?raw';

const enc = new TextEncoder();

function sink(): { sink: StreamSink; frames: ServerFrame[] } {
  const frames: ServerFrame[] = [];
  return { frames, sink: { emit: (frame) => { frames.push(frame); }, iterSeq: 7, setIterSeq: () => {} } };
}

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

/** A stream of the given parts. `open` keeps the stream open after the parts. `everyMs` repeats the last part. */
function streamOf(parts: Array<string | Uint8Array>, options: { open?: boolean; everyMs?: number } = {}): ReadableStream<Uint8Array> {
  let timer: ReturnType<typeof setInterval> | undefined;
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(typeof part === 'string' ? enc.encode(part) : part);
      if (options.everyMs !== undefined) {
        const last = parts.at(-1) ?? ': ping\n\n';
        timer = setInterval(() => controller.enqueue(typeof last === 'string' ? enc.encode(last) : last), options.everyMs);
      } else if (options.open !== true) {
        controller.close();
      }
    },
    cancel() { if (timer !== undefined) clearInterval(timer); },
  });
}

function step(open: ModelStepInput['open'], extra: Partial<ModelStepInput> = {}) {
  const s = sink();
  return { s, run: runModelStep({ open, sink: s.sink, assistantSeq: 7, ...extra }) };
}

const FAST = { firstByteMs: 40, idleMs: 40, totalMs: 200 };

describe('runModelStep: completion and assembly', () => {
  it('assembles text and reasoning, sends deltas, and completes on [DONE]', async () => {
    const { s, run } = step(async () => streamOf([chunk({ reasoning: 'think ' }), chunk({ content: 'Hel' }), chunk({ content: 'lo' }), 'data: [DONE]\n\n']));
    expect(await run).toEqual({ kind: 'completed', text: 'Hello', reasoning: 'think ', calls: [] });
    expect(s.frames).toEqual([
      { type: 'delta', seq: 7, block: { type: 'thinking', thinking: 'think ' } },
      { type: 'delta', seq: 7, block: { type: 'text', text: 'Hel' } },
      { type: 'delta', seq: 7, block: { type: 'text', text: 'lo' } },
    ]);
  });

  it('reads reasoning_content only when reasoning is absent, and never twice', async () => {
    const { run } = step(async () => streamOf([chunk({ reasoning_content: 'a' }), chunk({ reasoning: 'b', reasoning_content: 'b' }), chunk({}, 'stop')]));
    expect(await run).toMatchObject({ kind: 'completed', reasoning: 'ab' });
  });

  it('completes on finish_reason without [DONE]', async () => {
    const { run } = step(async () => streamOf([chunk({ content: 'ok' }, 'stop')]));
    expect(await run).toMatchObject({ kind: 'completed', text: 'ok' });
  });

  it('assembles split tool arguments under a minted ID, and starts a placeholder for a display tool only', async () => {
    const { s, run } = step(async () => streamOf([
      chunk({ tool_calls: [{ index: 0, id: 'functions.search_products:0', function: { name: 'search_products', arguments: '{"cat' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'egory":"zinc"}' } }] }),
      chunk({ tool_calls: [{ index: 1, id: 'x', function: { name: 'render_products', arguments: '{}' } }] }, 'tool_calls'),
    ]));
    expect(await run).toEqual({
      kind: 'completed', text: '', reasoning: '',
      calls: [
        { tool_index: 0, tool_use_id: 'tu_7_0', name: 'search_products', arguments: '{"category":"zinc"}' },
        { tool_index: 1, tool_use_id: 'tu_7_1', name: 'render_products', arguments: '{}' },
      ],
    });
    expect(s.frames).toEqual([{ type: 'tool_use_start', seq: 7, tool_use_id: 'tu_7_1', name: 'render_products' }]);
  });

  it('joins a UTF-8 character split across chunks, CRLF lines, comments and multi-line data', async () => {
    const bytes = enc.encode(chunk({ content: 'é' }));
    const cut = bytes.indexOf(0xc3) + 1;
    const multi = 'data: {"choices":[{"index":0,\r\ndata: "delta":{"content":"!"},"finish_reason":"stop"}]}\r\n\r\n';
    const { run } = step(async () => streamOf([': keep-alive\r\n\r\n', bytes.slice(0, cut), bytes.slice(cut), multi]));
    expect(await run).toMatchObject({ kind: 'completed', text: 'é!' });
  });

  it('skips provider metadata on purpose', async () => {
    const { run } = step(async () => streamOf(['data: {"response":"","usage":{"prompt_tokens":3}}\n\n', chunk({ content: 'x' }, 'stop')]));
    expect(await run).toMatchObject({ kind: 'completed', text: 'x' });
  });
});

describe('runModelStep: bounded failures', () => {
  it('fails on malformed event JSON', async () => {
    const { run } = step(async () => streamOf(['data: {"choices":[\n\n', chunk({ content: 'x' }, 'stop')]));
    expect(await run).toEqual({ kind: 'model_failed', code: 'malformed_event' });
  });

  it('calls EOF without a completion an interrupted response', async () => {
    const { run } = step(async () => streamOf([chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'search_products', arguments: '{"q' } }] })]));
    expect(await run).toEqual({ kind: 'model_failed', code: 'interrupted' });
  });

  it('fails a response over the assembly cap', async () => {
    const { run } = step(async () => streamOf([chunk({ content: 'x'.repeat(200) }), 'data: [DONE]\n\n']), { limits: { maxBytes: 100 } });
    expect(await run).toEqual({ kind: 'model_failed', code: 'too_large' });
  });

  it('times out when env.AI.run never returns', async () => {
    const { run } = step(() => new Promise(() => {}), { limits: FAST });
    expect(await run).toEqual({ kind: 'model_failed', code: 'first_byte_timeout' });
  });

  it('times out when the first read never returns', async () => {
    const { run } = step(async () => streamOf([], { open: true }), { limits: FAST });
    expect(await run).toEqual({ kind: 'model_failed', code: 'first_byte_timeout' });
  });

  it('times out when the stream goes idle', async () => {
    const { run } = step(async () => streamOf([chunk({ content: 'a' })], { open: true }), { limits: FAST });
    expect(await run).toEqual({ kind: 'model_failed', code: 'idle_timeout' });
  });

  it('keepalive traffic cannot hold the request past the total limit', async () => {
    const { run } = step(async () => streamOf([': ping\n\n'], { everyMs: 5 }), { limits: { firstByteMs: 40, idleMs: 40, totalMs: 120 } });
    expect(await run).toEqual({ kind: 'model_failed', code: 'total_timeout' });
  });

  it('a rejected env.AI.run is an upstream error', async () => {
    const { run } = step(async () => { throw new Error('503 from upstream with private text'); });
    expect(await run).toEqual({ kind: 'model_failed', code: 'upstream_error' });
  });

  it('an error event is an upstream error', async () => {
    const { run } = step(async () => streamOf(['event: error\ndata: {"message":"x"}\n\n']));
    expect(await run).toEqual({ kind: 'model_failed', code: 'upstream_error' });
  });

  it('a fenced attempt stops as cancelled and services the tick', async () => {
    let ticks = 0;
    const { run } = step(async () => streamOf([chunk({ content: 'a' })], { open: true }), {
      limits: { firstByteMs: 1000, idleMs: 1000, totalMs: 1000 },
      isCurrent: () => ticks < 2,
      tick: () => { ticks += 1; },
    });
    expect(await run).toEqual({ kind: 'cancelled' });
    expect(ticks).toBeGreaterThanOrEqual(2);
  });
});

describe('runModelStep: real Kimi K2.6 captures (moved from the consumeStream tests)', () => {
  it('text capture: reasoning, then the text, with every delta at the assistant seq', async () => {
    const { s, run } = step(async () => streamOf([textStreamedRaw]));
    const result = await run;
    expect(result.kind).toBe('completed');
    if (result.kind !== 'completed') return;
    expect(result.reasoning.length).toBeGreaterThan(0);
    expect(result.text).toMatch(/1.*2.*3.*4.*5/);
    expect(s.frames.length).toBeGreaterThan(0);
    for (const frame of s.frames) expect(frame).toMatchObject({ type: 'delta', seq: 7 });
  });

  it('tool-call capture: arguments split over chunks assemble under a minted ID', async () => {
    const { s, run } = step(async () => streamOf([toolCallStreamedRaw]));
    expect(await run).toMatchObject({
      kind: 'completed',
      calls: [{ tool_index: 0, tool_use_id: 'tu_7_0', name: 'search_products' }],
    });
    const result = await run;
    if (result.kind === 'completed') expect(JSON.parse(result.calls[0]!.arguments)).toEqual({ category: 'creatine', max_price: 30, limit: 5 });
    expect(s.frames.filter((frame) => frame.type === 'tool_use')).toHaveLength(0);
  });
});
