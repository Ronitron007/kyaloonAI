import { describe, expect, it } from 'vitest';
import { CHAT_MODEL_IDS, chatModel, parseChatModel } from '../../src/llm/chat_models';

const KIMI = '@cf/moonshotai/kimi-k2.6';
const DEEPSEEK_0731 = '@cf/deepseek-ai/deepseek-v4-flash-0731';
const DEEPSEEK_1017 = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
const GLM = '@cf/zai-org/glm-5.3-flash';

function unknownIdsDoNotCompile(): void {
  // @ts-expect-error an id outside the registry is not a ChatModelId
  chatModel('@cf/moonshotai/kimi-k2.5');
}

describe('the chat model registry (node 14 spec, The chat model setting)', () => {
  it('an unset or empty CHAT_MODEL selects Kimi K2.6', () => {
    expect(parseChatModel(undefined)?.id).toBe(KIMI);
    expect(parseChatModel('')?.id).toBe(KIMI);
  });

  it('each known id selects its own row and its price in cents per million tokens', () => {
    expect(CHAT_MODEL_IDS.map((id) => {
      const model = parseChatModel(id);
      return [model?.id, model?.price];
    })).toEqual([
      [KIMI, { input_cents_per_million: 95, output_cents_per_million: 400 }],
      [DEEPSEEK_0731, { input_cents_per_million: 44, output_cents_per_million: 132 }],
      [DEEPSEEK_1017, { input_cents_per_million: 30, output_cents_per_million: 120 }],
      [GLM, { input_cents_per_million: 15, output_cents_per_million: 50 }],
    ]);
  });

  it('an unknown id does not compile', () => {
    expect(unknownIdsDoNotCompile).toBeTypeOf('function');
  });

  it('an unknown id, a near miss, an inherited key and a non-string give no model', () => {
    for (const raw of ['@cf/moonshotai/kimi-k2.5', ` ${KIMI}`, 'toString', '__proto__', 'constructor', 42, null]) {
      expect(parseChatModel(raw), String(raw)).toBeNull();
    }
  });

  it('Kimi sends the production fields: effort low and the thinking flag', () => {
    expect(chatModel(KIMI).request(false)).toStrictEqual({ reasoning_effort: 'low', chat_template_kwargs: { thinking: false } });
    expect(chatModel(KIMI).request(true)).toStrictEqual({ reasoning_effort: 'low', chat_template_kwargs: { thinking: true } });
  });

  it('DeepSeek sends effort none with thinking off and low with thinking on, and no chat_template_kwargs', () => {
    for (const id of [DEEPSEEK_0731, DEEPSEEK_1017] as const) {
      expect(chatModel(id).request(false), id).toStrictEqual({ reasoning_effort: 'none' });
      expect(chatModel(id).request(true), id).toStrictEqual({ reasoning_effort: 'low' });
    }
  });

  it('GLM sends effort low with thinking off or on, and no chat_template_kwargs', () => {
    expect(chatModel(GLM).request(false)).toStrictEqual({ reasoning_effort: 'low' });
    expect(chatModel(GLM).request(true)).toStrictEqual({ reasoning_effort: 'low' });
  });
});
