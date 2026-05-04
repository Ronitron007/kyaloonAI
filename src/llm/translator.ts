// KYA-75 — pure functions only. No this, no DO storage, no I/O.
// See spec §4 for the full design.

import type { Message } from '../database/schemas/chat';
import type { ContentBlock, ToolUseBlock } from '../wire/frames';
import { pickLane, type ChatStateLike } from './lane';
import { buildStateBlock } from './state_block';
import type { ToolSpec } from './tool_specs';

export type { ContentBlock, ToolUseBlock };

// --- Wire strategy ---

export type ThinkingStrategy = 'none' | 'last' | 'turn' | 'all';

// --- OpenAI shape (Workers AI Kimi K2.6) ---

export type OpenAITextPart = { type: 'text'; text: string };

export type OpenAIToolCall = {
  id: string;
  type: 'function';
  index?: number;
  function: { name: string; arguments: string };
};

export type OpenAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | OpenAITextPart[] }
  | {
      role: 'assistant';
      content: string | null;
      reasoning_content?: string | null;
      tool_calls?: OpenAIToolCall[];
    }
  | { role: 'tool'; content: string; tool_call_id: string };

export type OpenAITool = {
  type: 'function';
  function: { name: string; description: string; parameters: object };
};

export type OpenAIResponse = {
  message: {
    role: 'assistant';
    content: string | null;
    reasoning_content?: string | null;
    tool_calls?: OpenAIToolCall[] | null;
  };
};

// --- Translator API ---

export interface ToOpenAIInput {
  history: Message[];
  currentTurnSeqAnchor: number;
  systemPrompt: string;
  state: Record<string, unknown>;
  profile: Record<string, unknown>;
  thinkingStrategy: ThinkingStrategy;
}

type TextBlock = Extract<ContentBlock, { type: 'text' }>;
type ThinkingBlock = Extract<ContentBlock, { type: 'thinking' }>;
type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>;

function isTextBlock(block: ContentBlock): block is TextBlock {
  return block.type === 'text';
}

function isThinkingBlock(block: ContentBlock): block is ThinkingBlock {
  return block.type === 'thinking';
}

function isToolUseBlock(block: ContentBlock): block is ToolUseBlock {
  return block.type === 'tool_use';
}

function isToolResultBlock(block: ContentBlock): block is ToolResultBlock {
  return block.type === 'tool_result';
}

function recordValue(input: Record<string, unknown>, key: string): unknown {
  return input[key];
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function recordOrEmpty(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function chatStateForLane(state: Record<string, unknown>): ChatStateLike {
  return {
    category_in_focus: nullableString(recordValue(state, 'category_in_focus')),
    budget_min: nullableNumber(recordValue(state, 'budget_min')),
    budget_max: nullableNumber(recordValue(state, 'budget_max')),
    constraints: recordOrEmpty(recordValue(state, 'constraints')),
  };
}

function shouldKeepThinking(
  strategy: ThinkingStrategy,
  persistedSeq: number,
  currentTurnSeqAnchor: number,
  lastAssistantSeq: number,
): boolean {
  switch (strategy) {
    case 'none':
      return false;
    case 'all':
      return true;
    case 'last':
      return persistedSeq === lastAssistantSeq;
    case 'turn':
      return persistedSeq > currentTurnSeqAnchor;
  }
}

export function toOpenAITools(specs: ToolSpec[]): OpenAITool[] {
  return specs.map((spec) => ({
    type: 'function',
    function: {
      name: spec.name,
      description: spec.description,
      parameters: spec.inputSchema,
    },
  }));
}

/**
 * Flattens tool_result content blocks into a single OpenAI role:'tool' content string.
 * Per spec §4.4 (L7): text -> text, else JSON.stringify(block), joined by '\n'.
 */
export function stringifyToolResultContent(content: ContentBlock[]): string {
  return content
    .map((block) => (block.type === 'text' ? block.text : JSON.stringify(block)))
    .join('\n');
}

/**
 * Convert one assistant message's OpenAI-shape response into our ContentBlock[].
 * Order: thinking -> text -> tool_use(s). Per spec §4.3.
 */
export function fromOpenAI(response: OpenAIResponse): ContentBlock[] {
  const out: ContentBlock[] = [];
  const message = response.message;

  if (message.reasoning_content != null && message.reasoning_content.length > 0) {
    out.push({ type: 'thinking', thinking: message.reasoning_content });
  }

  if (message.content != null && message.content.length > 0) {
    out.push({ type: 'text', text: message.content });
  }

  if (message.tool_calls != null) {
    for (const toolCall of message.tool_calls) {
      let input: object = {};
      try {
        input = JSON.parse(toolCall.function.arguments) as object;
      } catch (err) {
        console.log(JSON.stringify({
          event: 'tool_args_parse_error',
          tool: toolCall.function.name,
          args_raw: toolCall.function.arguments,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
      out.push({
        type: 'tool_use',
        id: toolCall.id,
        name: toolCall.function.name,
        input,
      });
    }
  }

  return out;
}

/**
 * Build the OpenAI messages array from persisted history. Per spec §4.2.
 */
export function toOpenAI(input: ToOpenAIInput): OpenAIMessage[] {
  const messages: OpenAIMessage[] = [
    { role: 'system', content: input.systemPrompt },
  ];

  let lastAssistantSeq = -1;
  for (let i = input.history.length - 1; i >= 0; i--) {
    const persisted = input.history[i]!;
    if (persisted.role === 'assistant') {
      lastAssistantSeq = persisted.seq;
      break;
    }
  }

  for (const persisted of input.history) {
    const blocks = JSON.parse(persisted.content_json) as ContentBlock[];

    if (persisted.role === 'user') {
      const textBlocks = blocks.filter(isTextBlock);
      const toolResultBlocks = blocks.filter(isToolResultBlock);

      if (textBlocks.length > 0) {
        messages.push({
          role: 'user',
          content: textBlocks.map((block) => block.text).join('\n'),
        });
      }

      for (const toolResult of toolResultBlocks) {
        messages.push({
          role: 'tool',
          tool_call_id: toolResult.tool_use_id,
          content: stringifyToolResultContent(toolResult.content),
        });
      }

      continue;
    }

    const thinkingBlocks = blocks.filter(isThinkingBlock);
    const textBlocks = blocks.filter(isTextBlock);
    const toolUseBlocks = blocks.filter(isToolUseBlock);

    const assistant: Extract<OpenAIMessage, { role: 'assistant' }> = {
      role: 'assistant',
      content: textBlocks.length > 0 ? textBlocks.map((block) => block.text).join('') : null,
    };

    if (
      thinkingBlocks.length > 0 &&
      shouldKeepThinking(
        input.thinkingStrategy,
        persisted.seq,
        input.currentTurnSeqAnchor,
        lastAssistantSeq,
      )
    ) {
      assistant.reasoning_content = thinkingBlocks.map((block) => block.thinking).join('');
    }

    if (toolUseBlocks.length > 0) {
      assistant.tool_calls = toolUseBlocks.map((toolUse) => ({
        id: toolUse.id,
        type: 'function',
        function: {
          name: toolUse.name,
          arguments: JSON.stringify(toolUse.input),
        },
      }));
    }

    messages.push(assistant);
  }

  const lane = pickLane(chatStateForLane(input.state));
  const stateBlock = buildStateBlock(input.state, input.profile, lane);

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'user') continue;

    const existingContent = message.content;
    const parts: OpenAITextPart[] = typeof existingContent === 'string'
      ? [{ type: 'text', text: existingContent }]
      : existingContent;
    message.content = [...parts, { type: 'text', text: stateBlock }];
    return messages;
  }

  messages.push({
    role: 'user',
    content: [{ type: 'text', text: stateBlock }],
  });

  return messages;
}
