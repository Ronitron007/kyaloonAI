import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseClientFrame } from '../../src/wire/frames';

const TURN = '66666666-6666-4666-8666-666666666661';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('parseClientFrame abort', () => {
  it('accepts an abort frame with a string turn id', () => {
    const parsed: unknown = parseClientFrame(JSON.stringify({ type: 'abort', turn_id: TURN }));
    expect(parsed).toEqual({ ok: true, frame: { type: 'abort', turn_id: TURN } });
  });

  it('rejects an abort frame whose turn id is not a string', () => {
    const numeric: unknown = parseClientFrame(JSON.stringify({ type: 'abort', turn_id: 1 }));
    expect(numeric).toEqual({ ok: false, code: 'invalid_frame', message: 'abort.turn_id must be string' });
    const missing: unknown = parseClientFrame(JSON.stringify({ type: 'abort' }));
    expect(missing).toEqual({ ok: false, code: 'invalid_frame', message: 'abort.turn_id must be string' });
  });
});
