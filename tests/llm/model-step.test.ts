import { describe, expect, it, vi } from 'vitest';
import { runModelStep, type ModelStepInput } from '../../src/llm/model-step';
import type { StreamSink } from '../../src/llm/stream';
import type { ServerFrame } from '../../src/wire/frames';
import textStreamedRaw from '../fixtures/kimi/text_streamed.jsonl?raw';
import toolCallStreamedRaw from '../fixtures/kimi/tool_call_streamed.jsonl?raw';
import toolCallStreamed1014Raw from '../fixtures/kimi/2026-10-14-tool_call_streamed.jsonl?raw';

const enc = new TextEncoder();

function sink(): { sink: StreamSink; frames: ServerFrame[] } {
  const frames: ServerFrame[] = [];
  return { frames, sink: { emit: (frame) => { frames.push(frame); }, iterSeq: 7, setIterSeq: () => {} } };
}

function chunk(delta: Record<string, unknown>, finish: string | null = null, usage?: unknown): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...(usage === undefined ? {} : { usage }) })}\n\n`;
}

function usage(prompt: number, completion: number): Record<string, unknown> {
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function trailer(u: unknown): string {
  return `data: ${JSON.stringify({ choices: [], usage: u })}\n\n`;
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
    expect(await run).toEqual({ kind: 'completed', text: 'Hello', reasoning: 'think ', streamedText: true, calls: [], usage: null });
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
      kind: 'completed', text: '', reasoning: '', streamedText: false,
      calls: [
        { tool_index: 0, tool_use_id: 'tu_7_0', name: 'search_products', arguments: '{"category":"zinc"}' },
        { tool_index: 1, tool_use_id: 'tu_7_1', name: 'render_products', arguments: '{}' },
      ],
      usage: null,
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

// Run 5 (2026-10-18): the chat bubble showed the reasoning of the model, then "</think>", then the answer.
// Kimi K2.6 with thinking off writes its reasoning into content, mostly with no opening tag.
// Rohan (2026-10-29): text streams live. The step text stays clean, and the block_end of the tool loop replaces the bubble.
describe('runModelStep: reasoning in content before a think tag', () => {
  const textFrames = (frames: ServerFrame[]) => frames.flatMap((f) => (f.type === 'delta' && f.block.type === 'text' ? [f.block.text] : []));
  const thinkingFrames = (frames: ServerFrame[]) => frames.flatMap((f) => (f.type === 'delta' && f.block.type === 'thinking' ? [f.block.thinking] : []));

  it('a close tag in one chunk: the deltas stream as they come, and the step text holds no reasoning', async () => {
    const { s, run } = step(async () => streamOf([
      chunk({ content: 'The cart did not load. I will abort.' }),
      chunk({ content: '</think>Blinkit did not show the cart.' }),
      chunk({ content: ' Check it in the app.' }, 'stop'),
    ]));
    expect(await run).toMatchObject({ kind: 'completed', text: 'Blinkit did not show the cart. Check it in the app.', reasoning: 'The cart did not load. I will abort.' });
    expect(textFrames(s.frames)).toEqual(['The cart did not load. I will abort.', '</think>Blinkit did not show the cart.', ' Check it in the app.']);
    expect(thinkingFrames(s.frames)).toEqual(['The cart did not load. I will abort.']);
  });

  it('a close tag split across two chunks', async () => {
    const { s, run } = step(async () => streamOf([chunk({ content: 'Need approval first.</thi' }), chunk({ content: 'nk>\n\nThe price is above your cap.' }, 'stop')]));
    expect(await run).toMatchObject({ kind: 'completed', text: 'The price is above your cap.', reasoning: 'Need approval first.' });
    expect(textFrames(s.frames)).toEqual(['Need approval first.</thi', 'nk>\n\nThe price is above your cap.']);
  });

  it('an excerpt of a recorded Kimi leak (buying situations, 2026-10-15) split every 7 characters gives the same text and reasoning', async () => {
    const leak = 'We need to resolve the pack mismatch. The task identity specifies a 1 kg pack.</think>The page opened at a 500 g pack for ₹1,049.';
    const parts = Array.from({ length: Math.ceil(leak.length / 7) }, (_, i) => chunk({ content: leak.slice(i * 7, i * 7 + 7) }));
    const { s, run } = step(async () => streamOf([...parts, chunk({}, 'stop')]));
    expect(await run).toMatchObject({
      kind: 'completed',
      text: 'The page opened at a 500 g pack for ₹1,049.',
      reasoning: 'We need to resolve the pack mismatch. The task identity specifies a 1 kg pack.',
    });
    expect(textFrames(s.frames)).toHaveLength(parts.length);
    expect(textFrames(s.frames).join('')).toBe(leak);
  });

  it('no tag: each chunk goes out as a delta when it arrives, and the text is unchanged', async () => {
    let push: (part: string) => void = () => {};
    let close: () => void = () => {};
    const body = new ReadableStream<Uint8Array>({ start(controller) { push = (part) => controller.enqueue(enc.encode(part)); close = () => controller.close(); } });
    const { s, run } = step(async () => body);
    push(chunk({ content: 'Adding ' }));
    await vi.waitFor(() => expect(textFrames(s.frames)).toEqual(['Adding ']));
    push(chunk({ content: 'to cart.' }, 'stop'));
    close();
    expect(await run).toMatchObject({ kind: 'completed', text: 'Adding to cart.', reasoning: '' });
    expect(textFrames(s.frames)).toEqual(['Adding ', 'to cart.']);
    expect(thinkingFrames(s.frames)).toEqual([]);
  });

  it('an opening and a closing tag: both tags go, the text between them is reasoning', async () => {
    const { s, run } = step(async () => streamOf([chunk({ content: '<think>Check the cap.' }), chunk({ content: '</think>Under the cap.' }, 'stop')]));
    expect(await run).toMatchObject({ kind: 'completed', text: 'Under the cap.', reasoning: 'Check the cap.' });
    expect(textFrames(s.frames)).toEqual(['<think>Check the cap.', '</think>Under the cap.']);
  });

  it('an opening tag that never closes holds only reasoning', async () => {
    const { s, run } = step(async () => streamOf([chunk({ content: '<think>The step ran out of tokens' }, 'length')]));
    expect(await run).toMatchObject({ kind: 'completed', text: '', reasoning: 'The step ran out of tokens' });
    expect(textFrames(s.frames)).toEqual(['<think>The step ran out of tokens']);
  });

  it('reasoning that ends at the tool call: the call follows, and the step has no text', async () => {
    const { s, run } = step(async () => streamOf([
      chunk({ content: 'The product is out of stock. I should abort.</think>' }),
      chunk({ tool_calls: [{ index: 0, id: 'p0', function: { name: 'abort_task', arguments: '{"code":"out_of_stock","reason":"Out of stock"}' } }] }, 'tool_calls'),
    ]));
    expect(await run).toMatchObject({ kind: 'completed', text: '', reasoning: 'The product is out of stock. I should abort.', calls: [{ name: 'abort_task' }] });
    expect(textFrames(s.frames)).toEqual(['The product is out of stock. I should abort.</think>']);
  });

  it('text with no tag goes out before the placeholder of the display tool that follows it', async () => {
    const { s, run } = step(async () => streamOf([
      chunk({ content: 'Here are three picks.' }),
      chunk({ tool_calls: [{ index: 0, id: 'p0', function: { name: 'render_products', arguments: '{}' } }] }, 'tool_calls'),
    ]));
    await run;
    expect(s.frames.map((f) => f.type)).toEqual(['delta', 'tool_use_start']);
    expect(textFrames(s.frames)).toEqual(['Here are three picks.']);
  });

  it('content and a display tool call in one chunk: the text goes out before the placeholder', async () => {
    const { s, run } = step(async () => streamOf([
      chunk({ content: 'Here are three picks.', tool_calls: [{ index: 0, id: 'p0', function: { name: 'render_products', arguments: '{}' } }] }, 'tool_calls'),
    ]));
    expect(await run).toMatchObject({ kind: 'completed', text: 'Here are three picks.', calls: [{ name: 'render_products' }] });
    expect(s.frames.map((f) => f.type)).toEqual(['delta', 'tool_use_start']);
  });

  it('the whitespace after a close tag goes, also when it arrives in its own chunk', async () => {
    const { s, run } = step(async () => streamOf([chunk({ content: 'Check the cap.</think>' }), chunk({ content: '\n\n' }), chunk({ content: 'Under the cap.\n' }, 'stop')]));
    expect(await run).toMatchObject({ kind: 'completed', text: 'Under the cap.\n', reasoning: 'Check the cap.' });
    expect(textFrames(s.frames)).toEqual(['Check the cap.</think>', '\n\n', 'Under the cap.\n']);
  });

  // Not seen in the fixtures: each of the 8 recorded leaks had a tool call. The step then ends with no text.
  it('reasoning, a close tag and nothing after it, with no tool call, gives no text', async () => {
    const { s, run } = step(async () => streamOf([chunk({ content: 'I will tell the user.</think>' }, 'stop')]));
    expect(await run).toMatchObject({ kind: 'completed', text: '', reasoning: 'I will tell the user.', calls: [] });
    expect(textFrames(s.frames)).toEqual(['I will tell the user.</think>']);
  });

  it('a step that fails keeps the deltas that it sent', async () => {
    const { s, run } = step(async () => streamOf([chunk({ content: 'half an answer' })]));
    expect(await run).toMatchObject({ kind: 'model_failed', code: 'interrupted' });
    expect(textFrames(s.frames)).toEqual(['half an answer']);
  });
});

describe('runModelStep: bounded failures', () => {
  it('fails on malformed event JSON', async () => {
    const { run } = step(async () => streamOf(['data: {"choices":[\n\n', chunk({ content: 'x' }, 'stop')]));
    expect(await run).toEqual({ kind: 'model_failed', code: 'malformed_event', usage: null });
  });

  it('calls EOF without a completion an interrupted response', async () => {
    const { run } = step(async () => streamOf([chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'search_products', arguments: '{"q' } }] })]));
    expect(await run).toEqual({ kind: 'model_failed', code: 'interrupted', usage: null });
  });

  it('fails a response over the assembly cap', async () => {
    const { run } = step(async () => streamOf([chunk({ content: 'x'.repeat(200) }), 'data: [DONE]\n\n']), { limits: { maxBytes: 100 } });
    expect(await run).toEqual({ kind: 'model_failed', code: 'too_large', usage: null });
  });

  it('times out when env.AI.run never returns', async () => {
    const { run } = step(() => new Promise(() => {}), { limits: FAST });
    expect(await run).toEqual({ kind: 'model_failed', code: 'first_byte_timeout', usage: null });
  });

  it('times out when the first read never returns', async () => {
    const { run } = step(async () => streamOf([], { open: true }), { limits: FAST });
    expect(await run).toEqual({ kind: 'model_failed', code: 'first_byte_timeout', usage: null });
  });

  it('times out when the stream goes idle', async () => {
    const { run } = step(async () => streamOf([chunk({ content: 'a' })], { open: true }), { limits: FAST });
    expect(await run).toEqual({ kind: 'model_failed', code: 'idle_timeout', usage: null });
  });

  it('keepalive traffic cannot hold the request past the total limit', async () => {
    const { run } = step(async () => streamOf([': ping\n\n'], { everyMs: 5 }), { limits: { firstByteMs: 40, idleMs: 40, totalMs: 120 } });
    expect(await run).toEqual({ kind: 'model_failed', code: 'total_timeout', usage: null });
  });

  it('a rejected env.AI.run is an upstream error', async () => {
    const { run } = step(async () => { throw new Error('503 from upstream with private text'); });
    expect(await run).toEqual({ kind: 'model_failed', code: 'upstream_error', usage: null });
  });

  it('an error event is an upstream error', async () => {
    const { run } = step(async () => streamOf(['event: error\ndata: {"message":"x"}\n\n']));
    expect(await run).toEqual({ kind: 'model_failed', code: 'upstream_error', usage: null });
  });

  it('a fenced attempt stops as cancelled and services the tick', async () => {
    let ticks = 0;
    const { run } = step(async () => streamOf([chunk({ content: 'a' })], { open: true }), {
      limits: { firstByteMs: 1000, idleMs: 1000, totalMs: 1000 },
      isCurrent: () => ticks < 2,
      tick: () => { ticks += 1; },
    });
    expect(await run).toMatchObject({ kind: 'cancelled' });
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

describe('runModelStep: usage capture', () => {
  it('reads the final usage that arrives after finish_reason (real fixture, 2026-05-05)', async () => {
    const { run } = step(async () => streamOf([toolCallStreamedRaw]));
    expect(await run).toMatchObject({ kind: 'completed', usage: { input_tokens: 136, output_tokens: 101, final: true } });
  });

  it('reads the final usage of the 2026-10-14 capture, where each chunk carries only its own delta', async () => {
    const { run } = step(async () => streamOf([toolCallStreamed1014Raw]));
    const result = await run;
    expect(result).toMatchObject({ kind: 'completed', usage: { input_tokens: 136, output_tokens: 77, final: true } });
    if (result.kind === 'completed') expect(result.calls.map((call) => call.name)).toEqual(['search_products']);
  });

  it('keeps the newest usage when a later chunk has usage null', async () => {
    const { run } = step(async () => streamOf([chunk({ content: 'a' }, null, usage(10, 4)), chunk({}, 'stop', null), 'data: [DONE]\n\n']));
    expect(await run).toMatchObject({ kind: 'completed', usage: { input_tokens: 10, output_tokens: 4, final: false } });
  });

  it('marks usage final only when it arrives after finish_reason', async () => {
    const before = await step(async () => streamOf([chunk({ content: 'a' }, null, usage(10, 4)), chunk({}, 'stop'), 'data: [DONE]\n\n'])).run;
    expect(before).toMatchObject({ usage: { final: false } });
    const after = await step(async () => streamOf([chunk({ content: 'a' }, null, usage(10, 4)), chunk({}, 'stop'), trailer(usage(10, 9)), 'data: [DONE]\n\n'])).run;
    expect(after).toMatchObject({ kind: 'completed', usage: { input_tokens: 10, output_tokens: 9, final: true } });
  });

  it('a small delta chunk after finish_reason with no totals line is not final (the cost undercount)', async () => {
    const { run } = step(async () => streamOf([
      chunk({ content: 'a' }, null, usage(136, 0)),
      chunk({ content: 'b' }, null, usage(0, 40)),
      chunk({}, 'tool_calls', usage(0, 0)),
      trailer(usage(0, 3)),
      'data: [DONE]\n\n',
    ]));
    expect(await run).toMatchObject({ kind: 'completed', usage: { final: false } });
  });

  it('the Workers AI totals line is final even after a smaller delta chunk', async () => {
    const { run } = step(async () => streamOf([
      chunk({ content: 'a' }, null, usage(136, 0)),
      chunk({}, 'stop', usage(0, 0)),
      trailer(usage(0, 3)),
      'data: {"response":"","usage":{"prompt_tokens":136,"completion_tokens":3}}\n\n',
      trailer(usage(0, 1)),
      'data: [DONE]\n\n',
    ]));
    expect(await run).toMatchObject({ kind: 'completed', usage: { input_tokens: 136, output_tokens: 3, final: true } });
  });

  it('returns usage null when no event carries usage', async () => {
    const { run } = step(async () => streamOf([chunk({ content: 'a' }), chunk({}, 'stop'), 'data: [DONE]\n\n']));
    expect(await run).toMatchObject({ kind: 'completed', text: 'a', usage: null });
  });

  it('stops the grace read after 1.5 s with no [DONE]', async () => {
    const begun = Date.now();
    const { run } = step(async () => streamOf([chunk({ content: 'a' }, 'stop', null), trailer(usage(5, 2))], { open: true }));
    const result = await run;
    const elapsed = Date.now() - begun;
    expect(result).toMatchObject({ kind: 'completed', text: 'a', usage: { input_tokens: 5, output_tokens: 2, final: false } });
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(5000);
  });

  it('the fence still stops the grace read', async () => {
    let current = true;
    const { run } = step(async () => streamOf([chunk({ content: 'a' }, 'stop')], { open: true }), {
      limits: { firstByteMs: 40, idleMs: 40, totalMs: 10_000 },
      tick: () => { current = false; },
      isCurrent: () => current,
    });
    expect(await run).toMatchObject({ kind: 'cancelled' });
  });

  it('a malformed event after finish_reason keeps the completed verdict', async () => {
    const { run } = step(async () => streamOf([chunk({ content: 'ok' }, 'stop'), 'data: {"choices":[\n\n', 'event: error\ndata: {}\n\n', trailer(usage(3, 1)), 'data: [DONE]\n\n']));
    expect(await run).toMatchObject({ kind: 'completed', text: 'ok', usage: { input_tokens: 3, output_tokens: 1, final: true } });
  });

  it('a stream that errors after finish_reason keeps the completed verdict (review 2026-10-15 item 2)', async () => {
    const { run } = step(async () => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(chunk({ content: 'ok' }, 'stop', usage(5, 2))));
        setTimeout(() => controller.error(new Error('network connection lost')), 10);
      },
    }));
    expect(await run).toEqual({ kind: 'completed', text: 'ok', reasoning: '', streamedText: true, calls: [], usage: { input_tokens: 5, output_tokens: 2, final: false } });
  });

  it('ignores a usage with a negative or fractional count', async () => {
    const { run } = step(async () => streamOf([
      chunk({ content: 'a' }, null, usage(10, 4)),
      chunk({}, 'stop'),
      trailer(usage(-1, 5)),
      trailer(usage(12, 2.5)),
      trailer({ prompt_tokens: '12', completion_tokens: 3 }),
      trailer({ prompt_tokens: Number.MAX_SAFE_INTEGER + 2, completion_tokens: 3 }),
      'data: [DONE]\n\n',
    ]));
    expect(await run).toMatchObject({ kind: 'completed', usage: { input_tokens: 10, output_tokens: 4, final: false } });
  });

  it('a model_failed result carries the usage seen so far', async () => {
    const interrupted = await step(async () => streamOf([chunk({ content: 'a' }, null, usage(20, 6))])).run;
    expect(interrupted).toEqual({ kind: 'model_failed', code: 'interrupted', usage: { input_tokens: 20, output_tokens: 6, final: false } });
    const idle = await step(async () => streamOf([chunk({ content: 'a' }, null, usage(20, 7))], { open: true }), { limits: FAST }).run;
    expect(idle).toEqual({ kind: 'model_failed', code: 'idle_timeout', usage: { input_tokens: 20, output_tokens: 7, final: false } });
  });
});
