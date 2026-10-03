// KYA-77 streaming reducer + sink. consumeStream lands in the next task.

import { buildServerFrame, type ServerFrame } from '../wire/frames';
import { loggableToolArgs } from './location';
import { isDisplayEffectTool } from './tool_specs';
import type { ContentBlock, ToolUseBlock } from './translator';

export interface StreamSink {
  emit(frame: ServerFrame): void;
  iterSeq: number;
  setIterSeq(seq: number): void;
}

export function createSink(ctx: DurableObjectState): StreamSink {
  let iterSeq = 0;

  return {
    emit(frame: ServerFrame): void {
      const payload = buildServerFrame(frame);
      for (const ws of ctx.getWebSockets()) {
        try {
          if (ws.readyState !== 1) continue;
          ws.send(payload);
        } catch {
          // Dead socket; persistence/replay covers reconnects.
        }
      }
    },
    get iterSeq(): number {
      return iterSeq;
    },
    setIterSeq(seq: number): void {
      iterSeq = seq;
    },
  };
}

interface StreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      role?: string | null;
      tool_calls?: Array<{
        id?: string | null;
        type?: 'function';
        index: number;
        function?: { name?: string | null; arguments?: string | null };
      }> | null;
    };
    finish_reason?: 'stop' | 'tool_calls' | null;
    index?: number;
  }>;
}

export async function consumeStream(
  stream: ReadableStream<Uint8Array>,
  sink: StreamSink,
  _meta: { iterSeq: number },
): Promise<ContentBlock[]> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buf = '';
  let streamComplete = false;

  let textAccum = '';
  let reasoningAccum = '';
  let sawText = false;
  let sawReasoning = false;
  const toolBuf = new Map<number, { id: string; name: string; arguments: string }>();
  const startedDisplayToolIds = new Set<string>();

  while (!streamComplete) {
    const read = await reader.read();
    if (read.done) break;
    buf += decoder.decode(read.value, { stream: true });

    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data: ')) continue;

      const payload = line.slice(6);
      if (payload === '[DONE]') {
        streamComplete = true;
        break;
      }
      if (payload.startsWith('{"response":')) continue;

      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(payload) as StreamChunk;
      } catch {
        continue;
      }

      const choice = chunk.choices?.[0];
      if (choice === undefined) continue;

      const delta = choice.delta;
      if (delta?.reasoning_content) {
        sawReasoning = true;
        reasoningAccum += delta.reasoning_content;
        sink.emit({
          type: 'delta',
          seq: sink.iterSeq,
          block: { type: 'thinking', thinking: delta.reasoning_content },
        });
      }

      if (delta?.content) {
        sawText = true;
        textAccum += delta.content;
        sink.emit({
          type: 'delta',
          seq: sink.iterSeq,
          block: { type: 'text', text: delta.content },
        });
      }

      if (delta?.tool_calls) {
        for (const toolCall of delta.tool_calls) {
          let entry = toolBuf.get(toolCall.index);
          if (entry === undefined) {
            entry = { id: '', name: '', arguments: '' };
            toolBuf.set(toolCall.index, entry);
          }
          if (toolCall.id) entry.id = toolCall.id;
          if (toolCall.function?.name) entry.name = toolCall.function.name;
          if (toolCall.function?.arguments) entry.arguments += toolCall.function.arguments;

          // Skeleton signal: the instant a DISPLAY tool is identifiable, tell the client a
          // card is coming so it can render a skeleton during the (otherwise silent) args
          // generation. Gated to display tools — internal tool args must never leak.
          if (entry.id !== '' && isDisplayEffectTool(entry.name) && !startedDisplayToolIds.has(entry.id)) {
            startedDisplayToolIds.add(entry.id);
            sink.emit({ type: 'tool_use_start', seq: sink.iterSeq, tool_use_id: entry.id, name: entry.name });
          }
        }
      }

      if (choice.finish_reason === 'stop' || choice.finish_reason === 'tool_calls') {
        streamComplete = true;
        break;
      }
    }
  }

  const out: ContentBlock[] = [];
  if (sawReasoning) {
    const block: ContentBlock = { type: 'thinking', thinking: reasoningAccum };
    out.push(block);
    sink.emit({ type: 'block_end', seq: sink.iterSeq, block });
  }

  if (sawText) {
    const block: ContentBlock = { type: 'text', text: textAccum };
    out.push(block);
    sink.emit({ type: 'block_end', seq: sink.iterSeq, block });
  }

  for (const entry of toolBuf.values()) {
    let input: object = {};
    try {
      input = JSON.parse(entry.arguments) as object;
    } catch (err) {
      console.log(JSON.stringify({
        event: 'tool_args_parse_error',
        tool: entry.name,
        args_raw: loggableToolArgs(entry.name, entry.arguments),
        error: err instanceof Error ? err.message : String(err),
      }));
    }

    const block: ToolUseBlock = {
      type: 'tool_use',
      id: entry.id,
      name: entry.name,
      input,
    };
    out.push(block);
  }

  return out;
}
