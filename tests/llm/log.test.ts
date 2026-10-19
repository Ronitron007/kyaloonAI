import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { logEvent, logFields, registryToolName } from '../../src/llm/log';
import { dispatchInternalTool } from '../../src/llm/tool_loop';

const SECRET = 'otp-492817-secret';

afterEach(() => vi.restoreAllMocks());

describe('the log allowlist (spec 13)', () => {
  it('keeps allowlisted primitive fields and drops every other field', () => {
    expect(logFields({
      chat_id: 'c1', run_id: 'r1', tool: 'search_products', code: 'llm_timeout', count: 2, outcome: 'ok',
      message: SECRET, input: { a: SECRET }, error: SECRET, stack: SECRET, keys: ['a'], tool_input: SECRET,
    })).toEqual({ chat_id: 'c1', run_id: 'r1', tool: 'search_products', code: 'llm_timeout', count: 2, outcome: 'ok' });
  });

  it('drops a long string even under an allowed key', () => {
    expect(logFields({ code: 'x'.repeat(200) })).toEqual({});
  });

  it('keeps the get_category_context scores as numbers, and drops any list', () => {
    expect(logFields({
      best_score: 1, cut_score: 0.5, name_top_score: 1, product_top_score: 0.909,
      name_top: ['brand:muscleblaze 1'], returned: ['type:whey-protein 1'], count: [1],
    })).toEqual({ best_score: 1, cut_score: 0.5, name_top_score: 1, product_top_score: 0.909 });
  });

  it('logs a tool name from the registry only', () => {
    expect(registryToolName('search_products')).toBe('search_products');
    expect(registryToolName('browser_step')).toBe('browser_step');
    expect(registryToolName('steal_cookies')).toBe('unknown');
  });

  it('logEvent writes one JSON line', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    logEvent('tool_dispatch', { chat_id: 'c', error: SECRET });
    expect(spy).toHaveBeenCalledWith(JSON.stringify({ event: 'tool_dispatch', chat_id: 'c' }));
  });
});

describe('the scrubbed log sites', () => {
  it('a failing dispatch logs no error text and no input key', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('log-dispatch'));
    await runInDurableObject(stub, async (_, ctx) => {
      await dispatchInternalTool(
        { type: 'tool_use', id: 'tu_1_0', name: 'no_such_tool', input: { [SECRET]: SECRET } },
        { env, storage: ctx.storage, user_id: 'u', chat_id: 'c', turn_id: 't', iteration: 1, isCurrent: () => true },
      );
    });
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain('input_keys');
  });
});
