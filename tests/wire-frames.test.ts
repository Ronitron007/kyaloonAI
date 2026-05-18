import { describe, it, expect } from 'vitest';
import { parseClientFrame, buildServerFrame } from '../src/wire/frames';

describe('parseClientFrame', () => {
  it('parses a valid user_msg', () => {
    const r = parseClientFrame(JSON.stringify({
      type: 'user_msg', turn_id: 't-1', content: [{ type: 'text', text: 'hi' }],
    }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.frame.type).toBe('user_msg');
  });

  it('parses a valid resume', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'resume', last_seq: 5 }));
    expect(r.ok).toBe(true);
    if (r.ok && r.frame.type === 'resume') expect(r.frame.last_seq).toBe(5);
  });

  it('parses a valid render_ack', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'render_ack', tool_use_id: 'tu-1' }));
    expect(r.ok).toBe(true);
  });

  it('parses a valid tool_result', () => {
    const r = parseClientFrame(JSON.stringify({
      type: 'tool_result', turn_id: 't-2', tool_use_id: 'tu-2',
      content: [{ type: 'text', text: 'result' }],
    }));
    expect(r.ok).toBe(true);
  });

  it('rejects non-JSON', () => {
    const r = parseClientFrame('not-json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('invalid_frame');
  });

  it('rejects unknown type', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'banana' }));
    expect(r.ok).toBe(false);
  });

  it('rejects user_msg with missing turn_id', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'user_msg', content: [] }));
    expect(r.ok).toBe(false);
  });

  it('rejects user_msg with non-array content', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'user_msg', turn_id: 't', content: 'oops' }));
    expect(r.ok).toBe(false);
  });

  it('rejects resume with negative last_seq', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'resume', last_seq: -1 }));
    expect(r.ok).toBe(false);
  });

  it('rejects resume with non-integer last_seq', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'resume', last_seq: 'five' }));
    expect(r.ok).toBe(false);
  });

  it('accepts ArrayBuffer input', () => {
    const buf = new TextEncoder().encode(JSON.stringify({ type: 'render_ack', tool_use_id: 't' })).buffer as ArrayBuffer;
    const r = parseClientFrame(buf);
    expect(r.ok).toBe(true);
  });
});

describe('buildServerFrame', () => {
  it('serializes block_end faithfully', () => {
    const out = buildServerFrame({
      type: 'block_end', seq: 3,
      block: { type: 'text', text: 'hello' },
    });
    expect(JSON.parse(out)).toEqual({ type: 'block_end', seq: 3, block: { type: 'text', text: 'hello' } });
  });

  it('serializes error', () => {
    const out = buildServerFrame({ type: 'error', code: 'rate_limited', message: 'too many' });
    expect(JSON.parse(out)).toEqual({ type: 'error', code: 'rate_limited', message: 'too many' });
  });

  it('serializes turn_end without turn_id (resume terminator)', () => {
    const out = buildServerFrame({ type: 'turn_end', seq: 7 });
    expect(JSON.parse(out)).toEqual({ type: 'turn_end', seq: 7 });
  });

  it('serializes chat_meta for RealDose fork-on-mutate handoff', () => {
    const out = buildServerFrame({
      type: 'chat_meta',
      chat_id: '33333333-3333-4333-8333-333333333333',
    });
    expect(JSON.parse(out)).toEqual({
      type: 'chat_meta',
      chat_id: '33333333-3333-4333-8333-333333333333',
    });
  });

  it('serializes agent_activity frames with only the sanitized block', () => {
    const out = buildServerFrame({
      type: 'agent_activity',
      seq: 9,
      block: {
        type: 'agent_activity',
        tool_use_id: 'tu_state',
        name: 'get_chat_state',
        label: 'Checking chat context',
        status: 'running',
      },
    });

    expect(JSON.parse(out)).toEqual({
      type: 'agent_activity',
      seq: 9,
      block: {
        type: 'agent_activity',
        tool_use_id: 'tu_state',
        name: 'get_chat_state',
        label: 'Checking chat context',
        status: 'running',
      },
    });
  });
});
