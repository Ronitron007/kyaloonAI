// Vitest setup file for the unit tests. vitest.config.ts loads it only when remote bindings are off.
// Workers AI and AI Search have no local mode. With remote bindings off, a real call goes to a
// miniflare proxy Worker. That Worker throws "Binding <name> needs to be run remotely", and workerd
// prints it as an uncaught exception, also when the caller catches the error.
// These stubs replace the default calls, so a call that no test mocked fails in the caller.
// Tests still mock a call with vi.spyOn, for example vi.spyOn(env.AI, 'run').
// mockRestore() then comes back to the stub, not to the proxy.
import { env } from 'cloudflare:test';

env.AI.run = async () => {
  throw new Error('env.AI.run has no mock in this test');
};

env.AI_SEARCH_BINDING.search = async () => {
  throw new Error('env.AI_SEARCH_BINDING.search has no mock in this test');
};
