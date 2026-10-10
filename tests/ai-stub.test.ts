import { describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';

// Guards tests/ai-stub.ts. Without it, a call with no mock goes to the miniflare remote proxy,
// which throws "Binding <name> needs to be run remotely" as an uncaught exception in its own Worker.
const NO_MOCK = 'env.AI.run has no mock in this test';

function call() {
  return env.AI.run('@cf/moonshotai/kimi-k2.6', { messages: [{ role: 'user', content: 'hi' }], stream: false });
}

describe('local AI stub', () => {
  it('a call with no mock fails in the caller with the stub error', async () => {
    await expect(call()).rejects.toThrow(NO_MOCK);
  });

  it('mockRestore goes back to the stub, not to the remote proxy', async () => {
    const ai = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      throw new Error('synthetic test AI unavailable');
    });
    await expect(call()).rejects.toThrow('synthetic test AI unavailable');
    ai.mockRestore();
    await expect(call()).rejects.toThrow(NO_MOCK);
  });

  it('an AI Search call with no mock fails in the caller with the stub error', async () => {
    await expect(env.AI_SEARCH_BINDING.search({ query: 'hi' })).rejects.toThrow('env.AI_SEARCH_BINDING.search has no mock in this test');
  });
});
