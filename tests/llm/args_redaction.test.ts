import { describe, it, expect, vi } from 'vitest';
import { consumeStream, type StreamSink } from '../../src/llm/stream';
import { fromOpenAI } from '../../src/llm/translator';

// Review Focus 3: a parse error must not log the raw arguments of a tool that
// carries a location. The arguments below are not valid JSON on purpose.
const BROKEN_QC_ARGS = '{"category":"creatine","lat":12.9716,"lon":77.5946';

function sink(): StreamSink {
  return { emit: () => undefined, iterSeq: 1, setIterSeq: () => undefined };
}

function stream(name: string, args: string): ReadableStream<Uint8Array> {
  const chunk = JSON.stringify({
    choices: [{
      delta: { tool_calls: [{ id: 'functions.x:0', type: 'function', index: 0, function: { name, arguments: args } }] },
      finish_reason: 'tool_calls',
      index: 0,
    }],
  });
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${chunk}\n\ndata: [DONE]\n\n`));
      controller.close();
    },
  });
}

function logged(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((call) => String(call[0])).join('\n');
}

describe('tool_args_parse_error redaction', () => {
  it('consumeStream hides the raw arguments of qc_deliverable_products', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await consumeStream(stream('qc_deliverable_products', BROKEN_QC_ARGS), sink(), { iterSeq: 1 });
    expect(logged(log)).toContain('tool_args_parse_error');
    expect(logged(log)).not.toContain('12.9716');
    log.mockRestore();
  });

  it('consumeStream keeps the raw arguments of other tools', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await consumeStream(stream('search_products', '{"category":"creat'), sink(), { iterSeq: 1 });
    expect(logged(log)).toContain('creat');
    log.mockRestore();
  });

  it('fromOpenAI hides the raw arguments of qc_deliverable_products', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    fromOpenAI({
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'functions.x:0', type: 'function', function: { name: 'qc_deliverable_products', arguments: BROKEN_QC_ARGS } }],
      },
    } as Parameters<typeof fromOpenAI>[0]);
    expect(logged(log)).toContain('tool_args_parse_error');
    expect(logged(log)).not.toContain('12.9716');
    log.mockRestore();
  });

  // V8 quotes the input around the bad token, and the whole input when it is short.
  it('hides coordinates that the JSON error message quotes', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await consumeStream(stream('qc_deliverable_products', '{"lat": .4131564}'), sink(), { iterSeq: 1 });
    fromOpenAI({
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'functions.x:1', type: 'function', function: { name: 'qc_deliverable_products', arguments: '{"lat": 28.4131564, "lon": NaN}' } }],
      },
    } as Parameters<typeof fromOpenAI>[0]);
    expect(logged(log)).toContain('tool_args_parse_error');
    expect(logged(log)).not.toContain('4131564');
    log.mockRestore();
  });

  it('turns arguments that are valid JSON but not an object into {}', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const args of ['"28.41,77.07"', 'null', '[28.41, 77.07]', '28.41']) {
      const blocks = await consumeStream(stream('qc_deliverable_products', args), sink(), { iterSeq: 1 });
      expect(blocks).toEqual([{ type: 'tool_use', id: 'functions.x:0', name: 'qc_deliverable_products', input: {} }]);
      const parsed = fromOpenAI({
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'functions.x:0', type: 'function', function: { name: 'qc_deliverable_products', arguments: args } }] },
      } as Parameters<typeof fromOpenAI>[0]);
      expect(parsed).toEqual([{ type: 'tool_use', id: 'functions.x:0', name: 'qc_deliverable_products', input: {} }]);
    }
    expect(logged(log)).not.toContain('28.41');
    log.mockRestore();
  });
});

