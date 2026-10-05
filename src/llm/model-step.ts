// Node 07 spec 11: one model request with SSE framing, first-byte, idle and total watchdogs, an
// assembly cap and a typed result. An unfinished stream never yields a call to run.
import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { mintToolUseId } from './ids';
import type { StreamSink } from './stream';
import { isDisplayEffectTool } from './tool_specs';

export interface StreamLimits {
  firstByteMs: number;
  idleMs: number;
  totalMs: number;
  maxBytes: number;
}

export const DEFAULT_STREAM_LIMITS: StreamLimits = {
  firstByteMs: 120_000,
  idleMs: 60_000,
  totalMs: 240_000,
  maxBytes: 2 * 1024 * 1024,
};

export type ModelFailureCode =
  | 'first_byte_timeout'
  | 'idle_timeout'
  | 'total_timeout'
  | 'malformed_event'
  | 'interrupted'
  | 'too_large'
  | 'upstream_error';

export interface StreamedCall {
  tool_index: number;
  tool_use_id: string;
  name: string;
  arguments: string;
}

export type ModelStepResult =
  | { kind: 'completed'; text: string; reasoning: string; calls: StreamedCall[] }
  | { kind: 'model_failed'; code: ModelFailureCode }
  | { kind: 'cancelled' };

export interface ModelStepInput {
  open: () => Promise<ReadableStream<Uint8Array>>;
  sink: StreamSink;
  assistantSeq: number;
  limits?: Partial<StreamLimits>;
  /** The generation fence. False stops the request. */
  isCurrent?: () => boolean;
  /** Services due socket deadlines while the request runs, at most every second. */
  tick?: () => void;
}

const COMPLETE_REASONS: ReadonlySet<string> = new Set(['stop', 'tool_calls', 'length']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

interface CallBuffer {
  tool_index: number;
  name: string;
  arguments: string;
  started: boolean;
}

class StepAssembler {
  private readonly decoder = new TextDecoder();
  private readonly parser;
  private readonly calls = new Map<number, CallBuffer>();
  private bytes = 0;
  private text = '';
  private reasoning = '';
  private complete = false;
  private failure: ModelFailureCode | null = null;

  constructor(private readonly sink: StreamSink, private readonly seq: number, private readonly maxBytes: number) {
    this.parser = createParser({ onEvent: (event: EventSourceMessage) => this.onEvent(event) });
  }

  feed(chunk: Uint8Array): ModelStepResult | null {
    this.bytes += chunk.byteLength;
    if (this.bytes > this.maxBytes) return { kind: 'model_failed', code: 'too_large' };
    this.parser.feed(this.decoder.decode(chunk, { stream: true }));
    return this.verdict();
  }

  end(): ModelStepResult {
    this.parser.feed(this.decoder.decode());
    this.parser.reset({ consume: true });
    return this.verdict() ?? { kind: 'model_failed', code: 'interrupted' };
  }

  private verdict(): ModelStepResult | null {
    if (this.failure !== null) return { kind: 'model_failed', code: this.failure };
    if (!this.complete) return null;
    const calls = [...this.calls.values()]
      .sort((a, b) => a.tool_index - b.tool_index)
      .map((call) => ({ tool_index: call.tool_index, tool_use_id: mintToolUseId(this.seq, call.tool_index), name: call.name, arguments: call.arguments }));
    return { kind: 'completed', text: this.text, reasoning: this.reasoning, calls };
  }

  private onEvent(event: EventSourceMessage): void {
    if (this.complete || this.failure !== null) return;
    if (event.event === 'error') {
      this.failure = 'upstream_error';
      return;
    }
    if (event.data === '[DONE]') {
      this.complete = true;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      this.failure = 'malformed_event';
      return;
    }
    if (!isRecord(parsed)) {
      this.failure = 'malformed_event';
      return;
    }
    const choices = parsed['choices'];
    // Provider metadata, such as the Workers AI usage line, has no choices. Skip it on purpose.
    if (choices === undefined) return;
    if (!Array.isArray(choices)) {
      this.failure = 'malformed_event';
      return;
    }
    const choice: unknown = choices[0];
    if (choice === undefined) return;
    if (!isRecord(choice)) {
      this.failure = 'malformed_event';
      return;
    }
    const delta = isRecord(choice['delta']) ? choice['delta'] : {};
    const reasoning = nonEmpty(delta['reasoning']) ?? nonEmpty(delta['reasoning_content']);
    if (reasoning !== undefined) {
      this.reasoning += reasoning;
      this.sink.emit({ type: 'delta', seq: this.seq, block: { type: 'thinking', thinking: reasoning } });
    }
    const content = nonEmpty(delta['content']);
    if (content !== undefined) {
      this.text += content;
      this.sink.emit({ type: 'delta', seq: this.seq, block: { type: 'text', text: content } });
    }
    const toolCalls = delta['tool_calls'];
    if (Array.isArray(toolCalls)) {
      for (const raw of toolCalls) {
        if (!this.addCall(raw)) return;
      }
    }
    const reason = choice['finish_reason'];
    if (typeof reason === 'string' && COMPLETE_REASONS.has(reason)) this.complete = true;
  }

  private addCall(raw: unknown): boolean {
    if (!isRecord(raw) || typeof raw['index'] !== 'number') {
      this.failure = 'malformed_event';
      return false;
    }
    const providerIndex = raw['index'];
    let call = this.calls.get(providerIndex);
    if (call === undefined) {
      call = { tool_index: this.calls.size, name: '', arguments: '', started: false };
      this.calls.set(providerIndex, call);
    }
    const fn = isRecord(raw['function']) ? raw['function'] : {};
    const name = nonEmpty(fn['name']);
    if (name !== undefined) call.name = name;
    if (typeof fn['arguments'] === 'string') call.arguments += fn['arguments'];
    // Spec 4.1: the placeholder uses the minted ID. Internal tool input never streams to a client.
    if (!call.started && call.name !== '' && isDisplayEffectTool(call.name)) {
      call.started = true;
      this.sink.emit({ type: 'tool_use_start', seq: this.seq, tool_use_id: mintToolUseId(this.seq, call.tool_index), name: call.name });
    }
    return true;
  }
}

export async function runModelStep(input: ModelStepInput): Promise<ModelStepResult> {
  const limits = { ...DEFAULT_STREAM_LIMITS, ...input.limits };
  const started = Date.now();
  const assembler = new StepAssembler(input.sink, input.assistantSeq, limits.maxBytes);
  let lastActivity = started;
  let gotByte = false;
  let stopped: ModelStepResult | null = null;
  let wake: () => void = () => {};
  const stopSignal = new Promise<null>((resolve) => { wake = () => resolve(null); });
  const stop = (result: ModelStepResult): void => {
    if (stopped !== null) return;
    stopped = result;
    wake();
  };
  const tickMs = Math.max(5, Math.min(1000, Math.floor(Math.min(limits.firstByteMs, limits.idleMs, limits.totalMs) / 4)));
  const timer = setInterval(() => {
    input.tick?.();
    if (input.isCurrent !== undefined && !input.isCurrent()) return stop({ kind: 'cancelled' });
    const now = Date.now();
    if (now - started >= limits.totalMs) return stop({ kind: 'model_failed', code: 'total_timeout' });
    if (!gotByte && now - started >= limits.firstByteMs) return stop({ kind: 'model_failed', code: 'first_byte_timeout' });
    if (gotByte && now - lastActivity >= limits.idleMs) return stop({ kind: 'model_failed', code: 'idle_timeout' });
  }, tickMs);

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const opening = input.open();
    const opened = await Promise.race([
      opening.then((stream) => ({ stream }), () => ({ error: true as const })),
      stopSignal,
    ]);
    if (opened === null) {
      // The request may still return. Release it then. The fence blocks its effects.
      void opening.then((stream) => stream.cancel().catch(() => {}), () => {});
      return stopped ?? { kind: 'cancelled' };
    }
    if ('error' in opened) return { kind: 'model_failed', code: 'upstream_error' };
    reader = opened.stream.getReader();
    for (;;) {
      const read = await Promise.race([reader.read(), stopSignal]);
      if (read === null) return stopped ?? { kind: 'cancelled' };
      if (read.done) break;
      if (read.value.byteLength === 0) continue;
      gotByte = true;
      lastActivity = Date.now();
      const verdict = assembler.feed(read.value);
      if (verdict !== null) return verdict;
    }
    return assembler.end();
  } catch {
    return { kind: 'model_failed', code: 'upstream_error' };
  } finally {
    clearInterval(timer);
    if (reader !== null) reader.cancel().catch(() => {});
  }
}
