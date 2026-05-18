import { describe, it, expect, vi } from 'vitest';
import {
  fromOpenAI,
  toOpenAI,
  toOpenAITools,
  stringifyToolResultContent,
  type ContentBlock,
  type OpenAIMessage,
  type OpenAIResponse,
} from '../../src/llm/translator';
import type { Message } from '../../src/database/schemas/chat';
import { TOOL_SPECS } from '../../src/llm/tool_specs';
import mixedFixture from '../fixtures/kimi/mixed_text_tool.json';
import multiToolFixture from '../fixtures/kimi/multi_tool.json';
import reasoningOnlyFixture from '../fixtures/kimi/reasoning_only.json';
// Real Kimi K2.6 captures (deployed-model wire shapes; see scripts/capture-kimi-fixtures.ts).
import textOnlyFixture from '../fixtures/kimi/text_only.json';
import toolCallFixture from '../fixtures/kimi/tool_call.json';

function asOpenAIMessage(message: unknown): OpenAIResponse['message'] {
  return message as OpenAIResponse['message'];
}

function persistedMessage(
  seq: number,
  role: 'user' | 'assistant',
  content: ContentBlock[],
  turnId: string | null = null,
): Message {
  return {
    id: seq,
    seq,
    role,
    content_json: JSON.stringify(content),
    created_at: 1_714_800_000_000 + seq,
    turn_id: turnId,
  };
}

function persistedAssistant(seq: number, content: ContentBlock[]): Message {
  return persistedMessage(seq, 'assistant', content);
}

function persistedUserText(seq: number, text: string, turnId: string | null = null): Message {
  return persistedMessage(seq, 'user', [{ type: 'text', text }], turnId);
}

function persistedToolResult(seq: number, toolUseId: string, resultText: string): Message {
  return persistedMessage(seq, 'user', [{
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: [{ type: 'text', text: resultText }],
  }]);
}

const EMPTY_STATE: Record<string, unknown> = {
  primary_goal: null,
  secondary_goals: [],
  category_in_focus: null,
  budget_min: null,
  budget_max: null,
  constraints: {},
  asked_questions: [],
  shown_product_ids: [],
  pending_profile_updates: {},
  scratch_notes: '',
};

const EMPTY_PROFILE: Record<string, unknown> = {
  age: null,
  gender: null,
  height_cm: null,
  weight_kg: null,
  dietary_preferences: [],
  allergies: [],
  activity_level: null,
  health_conditions: [],
  medications: [],
  ailments: [],
  currently_taking: [],
  ever_tried: [],
  preferred_forms: [],
  long_term_goals: [],
  typical_budget_min: null,
  typical_budget_max: null,
  preferred_brands: [],
  avoided_brands: [],
  last_updated_at: null,
  last_updated_by: null,
};

function assistantMessages(messages: OpenAIMessage[]): Extract<OpenAIMessage, { role: 'assistant' }>[] {
  return messages.filter((message) => message.role === 'assistant');
}

function userMessages(messages: OpenAIMessage[]): Extract<OpenAIMessage, { role: 'user' }>[] {
  return messages.filter((message) => message.role === 'user');
}

describe('toOpenAITools', () => {
  it('converts every spec to {type:"function", function:{name, description, parameters}}', () => {
    const out = toOpenAITools(TOOL_SPECS);
    expect(out).toHaveLength(TOOL_SPECS.length);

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

  it('text_only real Kimi capture: emits thinking + text blocks', () => {
    const blocks = fromOpenAI({
      message: asOpenAIMessage(textOnlyFixture.result.choices[0]!.message),
    });
    // Real Kimi response was "hello world" preceded by a long reasoning_content.
    const types = blocks.map((b) => b.type);
    expect(types).toEqual(['thinking', 'text']);
    const text = blocks.find((b) => b.type === 'text');
    expect(text).toMatchObject({ type: 'text', text: 'hello world' });
    const thinking = blocks.find((b) => b.type === 'thinking');
    expect(thinking).toBeDefined();
    // Real captures have substantive reasoning text — guard against silent regression.
    expect((thinking as { thinking: string }).thinking.length).toBeGreaterThan(50);
  });

  it('tool_call real Kimi capture: emits thinking + tool_use with parsed input', () => {
    const blocks = fromOpenAI({
      message: asOpenAIMessage(toolCallFixture.result.choices[0]!.message),
    });
    // Real Kimi K2.6 emits reasoning_content even on tool calls — order is thinking → tool_use.
    expect(blocks.map((b) => b.type)).toEqual(['thinking', 'tool_use']);
    expect(blocks[1]).toEqual({
      type: 'tool_use',
      id: 'functions.search_products:0',
      name: 'search_products',
      input: { category: 'creatine', max_price: 30, limit: 5 },
    });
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

describe('toOpenAI', () => {
  it('places system prompt first', () => {
    const out = toOpenAI({
      history: [persistedUserText(1, 'hello', 't1')],
      currentTurnSeqAnchor: 1,
      systemPrompt: 'YOU ARE',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'turn',
    });

    expect(out[0]).toEqual({ role: 'system', content: 'YOU ARE' });
  });

  it('user_msg with text becomes role:"user" with state block appended', () => {
    const out = toOpenAI({
      history: [persistedUserText(1, 'hi', 't1')],
      currentTurnSeqAnchor: 1,
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'all',
    });

    const last = out[out.length - 1]!;
    expect(last.role).toBe('user');
    expect(Array.isArray(last.content)).toBe(true);
    const parts = last.content as Array<{ type: 'text'; text: string }>;
    expect(parts[0]).toEqual({ type: 'text', text: 'hi' });
    expect(parts[parts.length - 1]!.text.startsWith('<context>')).toBe(true);
  });

  it('assistant message becomes role:"assistant" with content + tool_calls', () => {
    const blocks: ContentBlock[] = [
      { type: 'thinking', thinking: 'r' },
      { type: 'text', text: 'response' },
      { type: 'tool_use', id: 'tu_1', name: 'search_products', input: { category: 'creatine' } },
    ];
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q', 't1'),
        persistedAssistant(2, blocks),
      ],
      currentTurnSeqAnchor: 1,
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'all',
    });

    const assistant = assistantMessages(out)[0]!;
    expect(assistant.content).toBe('response');
    expect(assistant.reasoning_content).toBe('r');
    expect(assistant.tool_calls).toHaveLength(1);
    expect(assistant.tool_calls![0]!.id).toBe('tu_1');
    expect(assistant.tool_calls![0]!.function.name).toBe('search_products');
    expect(assistant.tool_calls![0]!.function.arguments).toBe(JSON.stringify({ category: 'creatine' }));
  });

  it('ignores agent_activity blocks when constructing model input', () => {
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q', 't1'),
        persistedAssistant(2, [
          {
            type: 'agent_activity',
            tool_use_id: 'tu_1',
            name: 'get_chat_state',
            label: 'Checking chat context',
            status: 'running',
          },
          { type: 'text', text: 'answer' },
          {
            type: 'agent_activity',
            tool_use_id: 'tu_1',
            name: 'get_chat_state',
            label: 'Checking chat context',
            status: 'complete',
          },
        ]),
      ],
      currentTurnSeqAnchor: 1,
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'all',
    });

    const assistant = assistantMessages(out)[0]!;
    expect(assistant.content).toBe('answer');
    expect(JSON.stringify(out)).not.toContain('agent_activity');
    expect(JSON.stringify(out)).not.toContain('Checking chat context');
  });

  it('tool_result row becomes role:"tool" with tool_call_id', () => {
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q', 't1'),
        persistedAssistant(2, [{ type: 'tool_use', id: 'tu_1', name: 'get_chat_state', input: {} }]),
        persistedToolResult(3, 'tu_1', 'OK'),
      ],
      currentTurnSeqAnchor: 1,
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'turn',
    });

    const tool = out.find((message) => message.role === 'tool');
    expect(tool).toEqual({ role: 'tool', tool_call_id: 'tu_1', content: 'OK' });
  });

  it('strategy="none" drops all thinking', () => {
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q', 't1'),
        persistedAssistant(2, [{ type: 'thinking', thinking: 'r1' }, { type: 'text', text: 'a1' }]),
        persistedUserText(3, 'q2', 't2'),
        persistedAssistant(4, [{ type: 'thinking', thinking: 'r2' }, { type: 'text', text: 'a2' }]),
      ],
      currentTurnSeqAnchor: 3,
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'none',
    });

    for (const message of assistantMessages(out)) {
      expect(message.reasoning_content).toBeUndefined();
    }
  });

  it('strategy="last" keeps thinking only on last assistant', () => {
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q', 't1'),
        persistedAssistant(2, [{ type: 'thinking', thinking: 'r1' }, { type: 'text', text: 'a1' }]),
        persistedUserText(3, 'q2', 't2'),
        persistedAssistant(4, [{ type: 'thinking', thinking: 'r2' }, { type: 'text', text: 'a2' }]),
      ],
      currentTurnSeqAnchor: 3,
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'last',
    });

    const assistants = assistantMessages(out);
    expect(assistants[0]!.reasoning_content).toBeUndefined();
    expect(assistants[1]!.reasoning_content).toBe('r2');
  });

  it('strategy="turn" keeps thinking only on assistants with seq > anchor', () => {
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q1', 't1'),
        persistedAssistant(2, [{ type: 'thinking', thinking: 'r1' }, { type: 'text', text: 'a1' }]),
        persistedUserText(3, 'q2', 't2'),
        persistedAssistant(4, [{ type: 'thinking', thinking: 'r2' }, { type: 'text', text: 'a2' }]),
      ],
      currentTurnSeqAnchor: 3,
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'turn',
    });

    const assistants = assistantMessages(out);
    expect(assistants[0]!.reasoning_content).toBeUndefined();
    expect(assistants[1]!.reasoning_content).toBe('r2');
  });

  it('state block lands on last role:"user" message, not on role:"tool"', () => {
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q1', 't1'),
        persistedAssistant(2, [{ type: 'tool_use', id: 'tu_1', name: 'get_chat_state', input: {} }]),
        persistedToolResult(3, 'tu_1', 'OK'),
      ],
      currentTurnSeqAnchor: 3,
      systemPrompt: 's',
      state: { ...EMPTY_STATE, primary_goal: 'energy' },
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'turn',
    });

    const user = userMessages(out)[0]!;
    const parts = user.content as Array<{ type: 'text'; text: string }>;
    expect(parts[parts.length - 1]!.text).toMatch(/<context>/);
    expect(parts[parts.length - 1]!.text).toMatch(/"primary_goal": "energy"/);
    const tool = out.find((message) => message.role === 'tool')!;
    expect(tool.content).toBe('OK');
  });

  it('fallback appends synthetic role:"user" with state block when none present', () => {
    const out = toOpenAI({
      history: [],
      currentTurnSeqAnchor: 0,
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
      thinkingStrategy: 'turn',
    });

    expect(out).toHaveLength(2);
    expect(out[1]!.role).toBe('user');
    const parts = out[1]!.content as Array<{ type: 'text'; text: string }>;
    expect(parts[0]!.text).toMatch(/<context>/);
  });
});
