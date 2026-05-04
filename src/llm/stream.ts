// KYA-77 streaming reducer + sink. consumeStream lands in the next task.

import { buildServerFrame, type ServerFrame } from '../wire/frames';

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
