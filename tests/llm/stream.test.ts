import { describe, it, expect, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { createSink, type StreamSink } from '../../src/llm/stream';
import type { ServerFrame } from '../../src/wire/frames';
// Real Kimi K2.6 SSE captures (deployed-model wire shapes).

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
