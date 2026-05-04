import { describe, it, expect } from 'vitest';
import { toOpenAITools } from '../../src/llm/translator';
import { TOOL_SPECS } from '../../src/llm/tool_specs';

describe('toOpenAITools', () => {
  it('converts every spec to {type:"function", function:{name, description, parameters}}', () => {
    const out = toOpenAITools(TOOL_SPECS);
    expect(out).toHaveLength(15);

    for (let i = 0; i < TOOL_SPECS.length; i++) {
      const spec = TOOL_SPECS[i]!;
      const converted = out[i]!;
      expect(converted.type).toBe('function');
      expect(converted.function.name).toBe(spec.name);
      expect(converted.function.description).toBe(spec.description);
      expect(converted.function.parameters).toBe(spec.inputSchema);
    }
  });
});
