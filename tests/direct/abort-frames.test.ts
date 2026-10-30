import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDirectClientFrame } from '../../src/direct/frames';
import { logFields } from '../../src/llm/log';

const TURN = '55555555-5555-4555-8555-555555555555';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('parseDirectClientFrame abort', () => {
  it('accepts an abort frame with a turn id', () => {
    expect(parseDirectClientFrame(JSON.stringify({ type: 'abort', turn_id: TURN }))).toEqual({
      ok: true,
      frame: { type: 'abort', turn_id: TURN },
    });
  });

  it('keeps state on the abort log and drops message content', () => {
    expect(logFields({
      chat_id: 'c',
      run_id: 'r',
      state: 'stopping',
      message: 'secret-omega-phrase',
    })).toEqual({ chat_id: 'c', run_id: 'r', state: 'stopping' });
  });
});
