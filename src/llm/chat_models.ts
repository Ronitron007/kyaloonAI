// Node 14 spec, `The chat model setting`: the chat models that CHAT_MODEL can select. The prices and
// the reasoning_effort values come from the Cloudflare model pages, read on 2026-10-23.

export interface TokenPrice {
  input_cents_per_million: number;
  output_cents_per_million: number;
}

export interface ChatModelRequest {
  reasoning_effort: 'max' | 'high' | 'low' | 'none';
  chat_template_kwargs?: { thinking: boolean };
}

interface ChatModelRow {
  price: TokenPrice;
  request: (thinking: boolean) => ChatModelRequest;
}

const deepseekRequest = (thinking: boolean): ChatModelRequest => ({ reasoning_effort: thinking ? 'low' : 'none' });

const ROWS = {
  '@cf/moonshotai/kimi-k2.6': {
    price: { input_cents_per_million: 95, output_cents_per_million: 400 },
    // Production sends low although the model page lists only high and none. Changing it is out of scope.
    request: (thinking) => ({ reasoning_effort: 'low', chat_template_kwargs: { thinking } }),
  },
  '@cf/deepseek-ai/deepseek-v4-flash-0731': {
    price: { input_cents_per_million: 44, output_cents_per_million: 132 },
    request: deepseekRequest,
  },
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': {
    price: { input_cents_per_million: 30, output_cents_per_million: 120 },
    request: deepseekRequest,
  },
  '@cf/zai-org/glm-5.3-flash': {
    price: { input_cents_per_million: 15, output_cents_per_million: 50 },
    // The model has no none, so thinking off cannot go lower than low.
    request: () => ({ reasoning_effort: 'low' }),
  },
} satisfies Record<string, ChatModelRow>;

export type ChatModelId = keyof typeof ROWS;

export interface ChatModel extends ChatModelRow {
  id: ChatModelId;
}

export const DEFAULT_CHAT_MODEL_ID: ChatModelId = '@cf/moonshotai/kimi-k2.6';

export function isChatModelId(raw: string): raw is ChatModelId {
  return Object.hasOwn(ROWS, raw);
}

export const CHAT_MODEL_IDS: readonly ChatModelId[] = Object.keys(ROWS).filter(isChatModelId);

export function chatModel(id: ChatModelId): ChatModel {
  return { id, ...ROWS[id] };
}

/** The CHAT_MODEL var. Unset or empty gives Kimi K2.6. Any other value that is not a registry id gives null. */
export function parseChatModel(raw: unknown): ChatModel | null {
  if (raw === undefined || raw === '') return chatModel(DEFAULT_CHAT_MODEL_ID);
  return typeof raw === 'string' && isChatModelId(raw) ? chatModel(raw) : null;
}
