import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseToolArguments } from '../../src/llm/tool_args';

afterEach(() => vi.restoreAllMocks());

describe('parseToolArguments (spec 11)', () => {
  it('reads a JSON object', () => {
    expect(parseToolArguments('{"query":"zinc"}')).toEqual({ ok: true, input: { query: 'zinc' } });
  });
  it('reads empty or blank text as no arguments', () => {
    expect(parseToolArguments('')).toEqual({ ok: true, input: {} });
    expect(parseToolArguments('  \n')).toEqual({ ok: true, input: {} });
  });
  it('never turns bad JSON into {}', () => {
    expect(parseToolArguments('{"query":')).toEqual({ ok: false, reason: 'invalid_json' });
  });
  it('refuses JSON that is not an object', () => {
    expect(parseToolArguments('[1]')).toEqual({ ok: false, reason: 'not_object' });
    expect(parseToolArguments('"zinc"')).toEqual({ ok: false, reason: 'not_object' });
    expect(parseToolArguments('null')).toEqual({ ok: false, reason: 'not_object' });
  });
  it('writes no log', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    parseToolArguments('{"lat": 28.6');
    expect(spy).not.toHaveBeenCalled();
  });
});
