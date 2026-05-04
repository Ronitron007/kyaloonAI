import { describe, it, expect } from 'vitest';
import {
  toOpenAITools,
  stringifyToolResultContent,
  type ContentBlock,
} from '../../src/llm/translator';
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

describe('stringifyToolResultContent', () => {
  it('joins text blocks with newline', () => {
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ];
    expect(stringifyToolResultContent(blocks)).toBe('first\nsecond');
  });

  it('JSON-stringifies non-text blocks', () => {
    const blocks: ContentBlock[] = [
      { type: 'thinking', thinking: 'hidden' },
    ];
    expect(stringifyToolResultContent(blocks)).toBe(
      JSON.stringify({ type: 'thinking', thinking: 'hidden' }),
    );
  });

  it('mixes text + non-text blocks correctly', () => {
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'header' },
      { type: 'tool_use', id: 'tu_1', name: 'foo', input: { x: 1 } },
    ];
    expect(stringifyToolResultContent(blocks)).toBe(
      'header\n' + JSON.stringify({ type: 'tool_use', id: 'tu_1', name: 'foo', input: { x: 1 } }),
    );
  });

  it('empty array returns empty string', () => {
    expect(stringifyToolResultContent([])).toBe('');
  });
});
