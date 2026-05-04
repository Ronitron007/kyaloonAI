import { describe, it, expect, vi } from 'vitest';
import {
  fromOpenAI,
  toOpenAITools,
  stringifyToolResultContent,
  type ContentBlock,
  type OpenAIResponse,
} from '../../src/llm/translator';
import { TOOL_SPECS } from '../../src/llm/tool_specs';
import mixedFixture from '../fixtures/kimi/mixed_text_tool.json';
import multiToolFixture from '../fixtures/kimi/multi_tool.json';
import reasoningOnlyFixture from '../fixtures/kimi/reasoning_only.json';

function asOpenAIMessage(message: unknown): OpenAIResponse['message'] {
  return message as OpenAIResponse['message'];
}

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

describe('fromOpenAI', () => {
  it('emits thinking + text blocks in order', () => {
    const blocks = fromOpenAI({
      message: {
        role: 'assistant',
        content: 'hello world',
        reasoning_content: 'The user asked for an exact hello world phrase.',
        tool_calls: null,
      },
    });

    expect(blocks).toEqual([
      { type: 'thinking', thinking: 'The user asked for an exact hello world phrase.' },
      { type: 'text', text: 'hello world' },
    ]);
  });

  it('emits tool_use block with parsed input', () => {
    const blocks = fromOpenAI({
      message: {
        role: 'assistant',
        content: null,
        reasoning_content: null,
        tool_calls: [{
          id: 'functions.search_products:0',
          type: 'function',
          function: {
            name: 'search_products',
            arguments: '{"category":"creatine","max_price":30,"limit":5}',
          },
        }],
      },
    });

    expect(blocks).toEqual([{
      type: 'tool_use',
      id: 'functions.search_products:0',
      name: 'search_products',
      input: { category: 'creatine', max_price: 30, limit: 5 },
    }]);
  });

  it('mixed fixture: emits thinking + text + tool_use blocks in that order', () => {
    const blocks = fromOpenAI({
      message: asOpenAIMessage(mixedFixture.result.choices[0]!.message),
    });
    expect(blocks.map((block) => block.type)).toEqual(['thinking', 'text', 'tool_use']);
  });

  it('multi_tool fixture: emits 2 tool_use blocks with index-preserved order', () => {
    const blocks = fromOpenAI({
      message: asOpenAIMessage(multiToolFixture.result.choices[0]!.message),
    });
    const tools = blocks.filter((block) => block.type === 'tool_use');

    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ type: 'tool_use', name: 'get_chat_state' });
    expect(tools[1]).toMatchObject({ type: 'tool_use', name: 'get_user_profile' });
  });

  it('reasoning_only fixture: emits only thinking block, no text/tool_use', () => {
    const blocks = fromOpenAI({
      message: asOpenAIMessage(reasoningOnlyFixture.result.choices[0]!.message),
    });

    expect(blocks).toEqual([{
      type: 'thinking',
      thinking: "I'm thinking about the user's question but have nothing to say yet.",
    }]);
  });

  it('handles invalid JSON in tool_call arguments by emitting empty input + warning', () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const response: OpenAIResponse = {
      message: {
        role: 'assistant',
        content: null,
        reasoning_content: null,
        tool_calls: [{
          id: 'functions.bad:0',
          type: 'function',
          function: { name: 'bad', arguments: '{"unclosed' },
        }],
      },
    };

    const blocks = fromOpenAI(response);

    expect(blocks).toEqual([{
      type: 'tool_use',
      id: 'functions.bad:0',
      name: 'bad',
      input: {},
    }]);
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('empty assistant message emits empty array', () => {
    const blocks = fromOpenAI({
      message: {
        role: 'assistant',
        content: null,
        reasoning_content: null,
        tool_calls: null,
      },
    });

    expect(blocks).toEqual([]);
  });
});
