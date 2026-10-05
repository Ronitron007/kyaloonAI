import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseToolArguments } from '../../src/llm/tool_args';

afterEach(() => vi.restoreAllMocks());

describe('tool arguments write no log (spec 13)', () => {
  it('bad JSON writes nothing, for any tool', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    parseToolArguments('{"lat": 28.61, "lon": 77.2');
    parseToolArguments('{"category": ');
    expect(spy).not.toHaveBeenCalled();
  });
});
