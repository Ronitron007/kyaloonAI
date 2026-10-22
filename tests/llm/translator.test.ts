import { describe, it, expect } from 'vitest';
import {
  DISPLAY_ACK,
  MISSING_RESULT,
  toOpenAI,
  toOpenAITools,
  stringifyToolResultContent,
  type ContentBlock,
  type OpenAIMessage,
} from '../../src/llm/translator';
import type { Message } from '../../src/database/schemas/chat';
import { TOOL_SPECS } from '../../src/llm/tool_specs';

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

describe('toOpenAI', () => {
  it('places system prompt first', () => {
    const out = toOpenAI({
      history: [persistedUserText(1, 'hello', 't1')],
      systemPrompt: 'YOU ARE',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
    });

    expect(out[0]).toEqual({ role: 'system', content: 'YOU ARE' });
  });

  it('user_msg with text becomes role:"user" with state block appended', () => {
    const out = toOpenAI({
      history: [persistedUserText(1, 'hi', 't1')],
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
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
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
    });

    const assistant = assistantMessages(out)[0]!;
    expect(assistant.content).toBe('response');
    // Thinking blocks from history are no longer re-injected (ThinkingStrategy removed).
    expect(assistant.reasoning_content).toBeUndefined();
    expect(assistant.tool_calls).toHaveLength(1);
    expect(assistant.tool_calls![0]!.id).toBe('functions.search_products:0');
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
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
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
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
    });

    const tool = out.find((message) => message.role === 'tool');
    expect(tool).toEqual({ role: 'tool', tool_call_id: 'functions.get_chat_state:0', content: 'OK' });
  });

  it('drops thinking blocks from history (never re-injected into model input)', () => {
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q', 't1'),
        persistedAssistant(2, [{ type: 'thinking', thinking: 'r1' }, { type: 'text', text: 'a1' }]),
        persistedUserText(3, 'q2', 't2'),
        persistedAssistant(4, [{ type: 'thinking', thinking: 'r2' }, { type: 'text', text: 'a2' }]),
      ],
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
    });

    for (const message of assistantMessages(out)) {
      expect(message.reasoning_content).toBeUndefined();
    }
  });

  it('state block lands on last role:"user" message, not on role:"tool"', () => {
    const out = toOpenAI({
      history: [
        persistedUserText(1, 'q1', 't1'),
        persistedAssistant(2, [{ type: 'tool_use', id: 'tu_1', name: 'get_chat_state', input: {} }]),
        persistedToolResult(3, 'tu_1', 'OK'),
      ],
      systemPrompt: 's',
      state: { ...EMPTY_STATE, primary_goal: 'energy' },
      profile: EMPTY_PROFILE,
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
      systemPrompt: 's',
      state: EMPTY_STATE,
      profile: EMPTY_PROFILE,
    });

    expect(out).toHaveLength(2);
    expect(out[1]!.role).toBe('user');
    const parts = out[1]!.content as Array<{ type: 'text'; text: string }>;
    expect(parts[0]!.text).toMatch(/<context>/);
  });
});

function row(seq: number, role: 'user' | 'assistant', blocks: unknown[]): Message {
  return persistedMessage(seq, role, blocks as ContentBlock[]);
}

describe('toOpenAI: one outcome for each provider call (spec 5.3)', () => {
  const base = { systemPrompt: 'S', state: {}, profile: {} };

  it('maps stored call IDs to provider IDs and puts each result after its call, in call order', () => {
    const history = [
      row(1, 'user', [{ type: 'text', text: 'hi' }]),
      row(2, 'assistant', [
        { type: 'tool_use', id: 'tu_2_0', name: 'search_products', input: {} },
        { type: 'tool_use', id: 'tu_2_1', name: 'get_chat_state', input: {} },
      ]),
      row(3, 'user', [{ type: 'tool_result', tool_use_id: 'tu_2_1', content: [{ type: 'text', text: 'state' }] }]),
      row(4, 'user', [{ type: 'tool_result', tool_use_id: 'tu_2_0', content: [{ type: 'text', text: 'products' }] }]),
    ];
    const out = toOpenAI({ ...base, history });
    expect(out.slice(2)).toEqual([
      { role: 'assistant', content: null, tool_calls: [
        { id: 'functions.search_products:0', type: 'function', function: { name: 'search_products', arguments: '{}' } },
        { id: 'functions.get_chat_state:1', type: 'function', function: { name: 'get_chat_state', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'functions.search_products:0', content: 'products' },
      { role: 'tool', tool_call_id: 'functions.get_chat_state:1', content: expect.stringContaining('state') },
    ]);
  });

  it('attaches each result to its own call when old rows repeat a provider ID', () => {
    const history = [
      row(1, 'assistant', [{ type: 'tool_use', id: 'functions.search_products:0', name: 'search_products', input: { q: 1 } }]),
      row(2, 'user', [{ type: 'tool_result', tool_use_id: 'functions.search_products:0', content: [{ type: 'text', text: 'first' }] }]),
      row(3, 'assistant', [{ type: 'tool_use', id: 'functions.search_products:0', name: 'search_products', input: { q: 2 } }]),
      row(4, 'user', [{ type: 'tool_result', tool_use_id: 'functions.search_products:0', content: [{ type: 'text', text: 'second' }] }]),
    ];
    const tools = toOpenAI({ ...base, history }).filter((m) => m.role === 'tool');
    expect(tools).toEqual([
      { role: 'tool', tool_call_id: 'functions.search_products:0', content: 'first' },
      { role: 'tool', tool_call_id: 'functions.search_products:1', content: expect.stringContaining('second') },
    ]);
  });

  it('acknowledges a display call for the provider only, and fills a call with no saved result', () => {
    const history = [
      row(1, 'assistant', [
        { type: 'tool_use', id: 'tu_1_0', name: 'render_products', input: {} },
        { type: 'tool_use', id: 'old_lost', name: 'search_products', input: {} },
      ]),
    ];
    const calls = [{ tool_use_id: 'tu_1_0', run_id: 'run-1', assistant_seq: 1, tool_name: 'render_products', capability_kind: 'display' as const, outcome_kind: 'ack_only' as const, task_id: null }];
    const tools = toOpenAI({ ...base, history, calls }).filter((m) => m.role === 'tool');
    expect(tools.map((m) => (m as { content: string }).content)).toEqual([DISPLAY_ACK, MISSING_RESULT]);
  });

  it('leaves a delivered answer card out of the provider history, with or without its ledger row, and keeps the publish_answer call', () => {
    const history = [
      row(1, 'assistant', [
        { type: 'tool_use', id: 'tu_1_0', name: 'publish_answer', input: { find_id: 'tu_0_0' } },
        { type: 'tool_use', id: 'tu_1_1', name: 'render_answer_card', input: { headline: 'A large card' } },
      ]),
      row(2, 'user', [{ type: 'tool_result', tool_use_id: 'tu_1_0', content: [{ type: 'text', text: '{"published":true}' }] }]),
    ];
    const card = { tool_use_id: 'tu_1_1', run_id: 'run-1', assistant_seq: 1, tool_name: 'render_answer_card', capability_kind: 'display' as const, outcome_kind: 'ack_only' as const, task_id: null };
    for (const calls of [[], [card]]) {
      const messages = toOpenAI({ ...base, history, calls });
      const assistant = messages.find((m) => m.role === 'assistant');
      expect(assistant && 'tool_calls' in assistant ? assistant.tool_calls?.map((call) => call.function.name) : null).toEqual(['publish_answer']);
      expect(messages.filter((m) => m.role === 'tool').map((m) => (m as { content: string }).content)).toEqual(['{"published":true}']);
      expect(JSON.stringify(messages)).not.toContain('A large card');
    }
  });

  it('keeps a render_answer_card call of the model, which has a result, so the model sees its refusal', () => {
    const refusal = { source: 'server', tool_use_id: 'tu_1_0', cause: 'invalid_input', note: 'Not run. The call input is not valid.', created_at: '2026-10-21T09:00:00Z' };
    const history = [
      row(1, 'assistant', [{ type: 'tool_use', id: 'tu_1_0', name: 'render_answer_card', input: {} }]),
      row(2, 'user', [{ type: 'tool_result', tool_use_id: 'tu_1_0', is_error: true, content: [{ type: 'json', json: refusal }] }]),
    ];
    expect(toOpenAI({ ...base, history }).filter((m) => m.role === 'tool').map((m) => (m as { content: string }).content)).toEqual([refusal.note]);
  });

  it('renders a synthetic outcome as its note', () => {
    const synthetic = { source: 'server', tool_use_id: 'tu_1_0', cause: 'dropped_parallel', note: 'Not run. Another call in the same response ran first. Call it again if you still need it.', created_at: '2026-10-04T09:00:00Z' };
    const history = [
      row(1, 'assistant', [{ type: 'tool_use', id: 'tu_1_0', name: 'render_products', input: {} }]),
      row(2, 'user', [{ type: 'tool_result', tool_use_id: 'tu_1_0', is_error: true, content: [{ type: 'json', json: synthetic }] }]),
    ];
    const tool = toOpenAI({ ...base, history }).find((m) => m.role === 'tool');
    expect(tool).toMatchObject({ content: synthetic.note });
  });

  it('places a late note as a user message at its row, with its stored wrapper', () => {
    const note = { type: 'note', kind: 'late_tool_result', tool_use_id: 'tu_1_0', text: 'A late result arrived.\n<page-data nonce="0123456789abcdef">\n{}\n</page-data>' };
    const history = [
      row(1, 'assistant', [{ type: 'tool_use', id: 'tu_1_0', name: 'show_multiple_choice_questions', input: {} }]),
      row(2, 'user', [{ type: 'tool_result', tool_use_id: 'tu_1_0', is_error: true, content: [{ type: 'json', json: { source: 'server', tool_use_id: 'tu_1_0', cause: 'no_response', note: 'No answer arrived before the deadline.', created_at: '2026-10-04T09:00:00Z' } }] }]),
      row(3, 'user', [note]),
    ];
    const out = toOpenAI({ ...base, history });
    expect(out.at(-1)).toMatchObject({ role: 'user' });
    expect(JSON.stringify(out.at(-1))).toContain('<page-data nonce=\\"0123456789abcdef\\">');
  });

  it('drops a result that has no call', () => {
    const history = [row(1, 'user', [{ type: 'tool_result', tool_use_id: 'ghost', content: [{ type: 'text', text: 'x' }] }])];
    expect(toOpenAI({ ...base, history }).some((m) => m.role === 'tool')).toBe(false);
  });
});
