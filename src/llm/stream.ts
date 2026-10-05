// The live frame sink of a run. runModelStep (model-step.ts) assembles the stream.

import { broadcastFrame } from '../direct/broadcast';
import type { ServerFrame } from '../wire/frames';

export interface StreamSink {
  emit(frame: ServerFrame): void;
  iterSeq: number;
  setIterSeq(seq: number): void;
}

export function createSink(ctx: DurableObjectState): StreamSink {
  let iterSeq = 0;

  return {
    emit(frame: ServerFrame): void {
      // Spec 1 section 7: the checked broadcast decides for each recipient.
      broadcastFrame(ctx, frame, 'live');
    },
    get iterSeq(): number {
      return iterSeq;
    },
    setIterSeq(seq: number): void {
      iterSeq = seq;
    },
  };
}
