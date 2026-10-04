import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseToolArguments } from '../../src/llm/tool_args';

afterEach(() => vi.restoreAllMocks());

describe('tool arguments write no log (spec 13)', () => {
  it('bad JSON writes nothing, for any tool', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    parseToolArguments('qc_deliverable_products', '{"lat": 28.61, "lon": 77.2');
    parseToolArguments('search_products', '{"category": ');
    expect(spy).not.toHaveBeenCalled();
  });
});
