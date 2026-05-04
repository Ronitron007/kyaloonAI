// KYA-75 — pure functions only. No this, no DO storage, no I/O.
// See spec §4 for the full design.

import type { Message } from '../database/schemas/chat';
import type { ContentBlock, ToolUseBlock } from '../wire/frames';
import type { ToolSpec } from './tool_specs';

export type { ContentBlock, ToolUseBlock };

// --- Wire strategy ---

export type ThinkingStrategy = 'none' | 'last' | 'turn' | 'all';

// --- OpenAI shape (Workers AI Kimi K2.6) ---

export type OpenAITextPart = { type: 'text'; text: string };

export type OpenAIToolCall = {
  id: string;
  type: 'function';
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

// toOpenAI + fromOpenAI are implemented in later tasks.
