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

/**
 * `final` is true only for a totals usage after `finish_reason` on a stream that then closed: the Workers AI
 * `response` line, or a usage not smaller than the sum of every earlier usage.
 */
export interface StreamUsage {
  input_tokens: number;
  output_tokens: number;
  final: boolean;
}

export type ModelStepResult =
  | { kind: 'completed'; text: string; reasoning: string; streamedText: boolean; calls: StreamedCall[]; usage: StreamUsage | null }
  | { kind: 'model_failed'; code: ModelFailureCode; usage: StreamUsage | null }
  | { kind: 'cancelled'; text: string; reasoning: string };

/** After `finish_reason`, the provider sends the final usage. Wait this long for it. */
export const USAGE_GRACE_MS = 1500;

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

function parseRecord(data: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(data);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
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

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

interface SplitOut {
  text: string;
  reasoning: string;
}

const NOTHING: SplitOut = { text: '', reasoning: '' };

function withoutOpenTags(text: string): string {
  return text.replaceAll(THINK_OPEN, '').trim();
}

/**
 * Kimi K2.6 with thinking off can write its reasoning into `content` and end it with `</think>`, mostly with no
 * opening tag (8 of 614 steps in tests/fixtures/buying-situations, run 5 on 2026-10-18). Text deltas stream raw. This
 * split makes only the step text, and the text `block_end` of the tool loop replaces the streamed bubble (Rohan,
 * 2026-10-29). Content waits here until a close tag, the first tool call or the end of the step. The text before the
 * first close tag is reasoning. A step with no close tag keeps its text unchanged.
 */
class ContentSplit {
  private held = '';
  private live = false;
  private trimLead = false;

  push(content: string): SplitOut {
    if (this.live) return { text: this.lead(content), reasoning: '' };
    // Search only the new part and the tail that a split tag can start in.
    const from = Math.max(0, this.held.length - (THINK_CLOSE.length - 1));
    this.held += content;
    const at = this.held.indexOf(THINK_CLOSE, from);
    if (at === -1) return NOTHING;
    const reasoning = withoutOpenTags(this.held.slice(0, at));
    const rest = this.held.slice(at + THINK_CLOSE.length);
    this.held = '';
    this.live = true;
    this.trimLead = true;
    return { text: this.lead(rest), reasoning };
  }

  /** The content phase ended. An unclosed `<think>` at the start holds only reasoning. */
  release(): SplitOut {
    if (this.live) return NOTHING;
    this.live = true;
    const held = this.held;
    this.held = '';
    return held.trimStart().startsWith(THINK_OPEN) ? { text: '', reasoning: withoutOpenTags(held) } : { text: held, reasoning: '' };
  }

  private lead(text: string): string {
    if (!this.trimLead) return text;
    const out = text.trimStart();
    if (out !== '') this.trimLead = false;
    return out;
  }
}

class StepAssembler {
  private readonly decoder = new TextDecoder();
  private readonly parser;
  private readonly calls = new Map<number, CallBuffer>();
  private readonly split = new ContentSplit();
  private bytes = 0;
  private text = '';
  private reasoning = '';
  private streamedText = false;
  private complete = false;
  private failure: ModelFailureCode | null = null;
  private usage: { input_tokens: number; output_tokens: number } | null = null;
  private totals: { input_tokens: number; output_tokens: number } | null = null;
  private seen = { input_tokens: 0, output_tokens: 0 };
  closed = false;

  constructor(private readonly sink: StreamSink, private readonly seq: number, private readonly maxBytes: number) {
    this.parser = createParser({ onEvent: (event: EventSourceMessage) => this.onEvent(event) });
  }

  feed(chunk: Uint8Array): ModelStepResult | null {
    this.bytes += chunk.byteLength;
    if (!this.complete && this.bytes > this.maxBytes) return this.failed('too_large');
    this.parser.feed(this.decoder.decode(chunk, { stream: true }));
    return this.verdict();
  }

  end(): ModelStepResult {
    this.parser.feed(this.decoder.decode());
    this.parser.reset({ consume: true });
    this.closed = true;
    return this.verdict() ?? this.failed('interrupted');
  }

  failed(code: ModelFailureCode): ModelStepResult {
    return { kind: 'model_failed', code, usage: this.streamUsage() };
  }

  /** A fence stop. `release` flushes text still held for a think tag. */
  cancelled(): ModelStepResult {
    this.send(this.split.release());
    return { kind: 'cancelled', text: this.text, reasoning: this.reasoning };
  }

  verdict(): ModelStepResult | null {
    if (this.failure !== null) return this.failed(this.failure);
    if (!this.complete) return null;
    const calls = [...this.calls.values()]
      .sort((a, b) => a.tool_index - b.tool_index)
      .map((call) => ({ tool_index: call.tool_index, tool_use_id: mintToolUseId(this.seq, call.tool_index), name: call.name, arguments: call.arguments }));
    return { kind: 'completed', text: this.text, reasoning: this.reasoning, streamedText: this.streamedText, calls, usage: this.streamUsage() };
  }

  private streamUsage(): StreamUsage | null {
    if (this.totals !== null && this.closed) return { ...this.totals, final: true };
    return this.usage === null ? null : { ...this.usage, final: false };
  }

  private noteUsage(parsed: Record<string, unknown>): void {
    const raw = parsed['usage'];
    if (!isRecord(raw)) return;
    const input = tokenCount(raw['prompt_tokens']);
    const output = tokenCount(raw['completion_tokens']);
    if (input === null || output === null) return;
    // A chunk can carry a delta, so only the totals line or a usage that covers every earlier count is final.
    const covers = input >= this.seen.input_tokens && output >= this.seen.output_tokens;
    this.seen = { input_tokens: this.seen.input_tokens + input, output_tokens: this.seen.output_tokens + output };
    this.usage = { input_tokens: input, output_tokens: output };
    if (this.complete && (!('choices' in parsed) || covers)) this.totals = this.usage;
  }

  private onEvent(event: EventSourceMessage): void {
    if (this.failure !== null || this.closed) return;
    if (event.data === '[DONE]') {
      this.send(this.split.release());
      this.complete = true;
      this.closed = true;
      return;
    }
    if (this.complete) {
      if (event.event === 'error') return;
      const parsed = parseRecord(event.data);
      if (parsed !== null) this.noteUsage(parsed);
      return;
    }
    if (event.event === 'error') {
      this.failure = 'upstream_error';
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
    this.noteUsage(parsed);
    const choices = parsed['choices'];
    // Provider metadata, such as the Workers AI usage line, has no choices.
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
    if (reasoning !== undefined) this.send({ text: '', reasoning });
    const content = nonEmpty(delta['content']);
    if (content !== undefined) {
      this.sink.emit({ type: 'delta', seq: this.seq, block: { type: 'text', text: content } });
      this.streamedText = true;
      this.send(this.split.push(content));
    }
    const toolCalls = delta['tool_calls'];
    if (Array.isArray(toolCalls) && toolCalls.length > 0) {
      this.send(this.split.release());
      for (const raw of toolCalls) {
        if (!this.addCall(raw)) return;
      }
    }
    const reason = choice['finish_reason'];
    if (typeof reason === 'string' && COMPLETE_REASONS.has(reason)) {
      this.send(this.split.release());
      this.complete = true;
    }
  }

  private send(out: SplitOut): void {
    if (out.reasoning !== '') {
      this.reasoning += out.reasoning;
      this.sink.emit({ type: 'delta', seq: this.seq, block: { type: 'thinking', thinking: out.reasoning } });
    }
    this.text += out.text;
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
  let stopped: ModelFailureCode | 'cancelled' | null = null;
  let wake: () => void = () => {};
  const stopSignal = new Promise<null>((resolve) => { wake = () => resolve(null); });
  const stop = (reason: ModelFailureCode | 'cancelled'): void => {
    if (stopped !== null) return;
    stopped = reason;
    wake();
  };
  const stoppedResult = (): ModelStepResult => {
    if (stopped === null || stopped === 'cancelled') return assembler.cancelled();
    return assembler.failed(stopped);
  };
  const tickMs = Math.max(5, Math.min(1000, Math.floor(Math.min(limits.firstByteMs, limits.idleMs, limits.totalMs) / 4)));
  const timer = setInterval(() => {
    input.tick?.();
    if (input.isCurrent !== undefined && !input.isCurrent()) return stop('cancelled');
    const now = Date.now();
    if (now - started >= limits.totalMs) return stop('total_timeout');
    if (!gotByte && now - started >= limits.firstByteMs) return stop('first_byte_timeout');
    if (gotByte && now - lastActivity >= limits.idleMs) return stop('idle_timeout');
  }, tickMs);

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const opening = input.open();
    const opened = await Promise.race([
      opening.then((stream) => ({ stream }), () => ({ error: true as const })),
      stopSignal,
    ]);
    if (opened === null) {
      // The request may still return. Release it then. The fence blocks its effects.
      void opening.then((stream) => stream.cancel().catch(() => {}), () => {});
      return stoppedResult();
    }
    if ('error' in opened) return { kind: 'model_failed', code: 'upstream_error', usage: null };
    reader = opened.stream.getReader();
    let verdict: ModelStepResult | null = null;
    for (;;) {
      const read = await Promise.race([reader.read(), stopSignal]);
      if (read === null) return stoppedResult();
      if (read.done) return assembler.end();
      if (read.value.byteLength === 0) continue;
      gotByte = true;
      lastActivity = Date.now();
      verdict = assembler.feed(read.value);
      if (verdict !== null) break;
    }
    if (verdict.kind !== 'completed' || assembler.closed) return verdict;

    const graceSignal = new Promise<'grace'>((resolve) => { graceTimer = setTimeout(() => resolve('grace'), USAGE_GRACE_MS); });
    for (;;) {
      const read = await Promise.race([reader.read().catch(() => 'lost' as const), stopSignal, graceSignal]);
      if (read === 'lost') return assembler.verdict() ?? verdict;
      if (read === null) return stopped === 'cancelled' ? assembler.cancelled() : assembler.verdict() ?? verdict;
      if (read === 'grace') return assembler.verdict() ?? verdict;
      if (read.done) return assembler.end();
      lastActivity = Date.now();
      assembler.feed(read.value);
      if (assembler.closed) return assembler.verdict() ?? verdict;
    }
  } catch {
    return assembler.failed('upstream_error');
  } finally {
    clearInterval(timer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    if (reader !== null) reader.cancel().catch(() => {});
  }
}
