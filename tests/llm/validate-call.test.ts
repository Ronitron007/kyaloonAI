import { describe, expect, it } from 'vitest';
import { TOOL_SPECS, type ToolSpec } from '../../src/llm/tool_specs';
import { checkCall, inputDigest } from '../../src/llm/validate-call';
import { ANSWER_CARD } from '../contracts/samples';

const OFFERED: ReadonlyMap<string, ToolSpec> = new Map(TOOL_SPECS.map((spec) => [spec.name, spec]));
const call = (name: string, args: string, index = 0) => ({ tool_index: index, tool_use_id: `tu_9_${index}`, name, arguments: args });
const MCQ = JSON.stringify({ title: 'Pick one', questions: [{ question_text: 'Goal?', options: ['Sleep', 'Energy'] }] });

describe('checkCall (spec 5.1)', () => {
  it('accepts a valid server, display and human call, with the registry role', () => {
    expect(checkCall(call('search_products', ''), OFFERED)).toMatchObject({ valid: true, role: 'server', capability_kind: 'server', continuation: 'continue_loop', input: {} });
    // get_chat_state is a context_read tool: the model never gets it.
    expect(checkCall(call('get_chat_state', ''), OFFERED)).toMatchObject({ valid: false, reason: 'unoffered_tool' });
    expect(checkCall(call('show_multiple_choice_questions', MCQ), OFFERED)).toMatchObject({ valid: true, role: 'human', continuation: 'new_run' });
    expect(checkCall(call('search_products', '{"category":"creatine","limit":3}'), OFFERED)).toMatchObject({ valid: true, role: 'server' });
  });

  it('refuses bad JSON and JSON that is not an object, with no input', () => {
    expect(checkCall(call('search_products', '{"q":'), OFFERED)).toMatchObject({ valid: false, reason: 'invalid_json', input: null });
    expect(checkCall(call('search_products', '[]'), OFFERED)).toMatchObject({ valid: false, reason: 'not_object', input: null });
  });

  it('refuses an unknown tool and a known tool that this run does not offer', () => {
    expect(checkCall(call('steal_cookies', '{}'), OFFERED)).toMatchObject({ valid: false, reason: 'unknown_tool', capability_kind: 'unknown', continuation: 'none' });
    expect(checkCall(call('browser_step', '{}'), OFFERED)).toMatchObject({ valid: false, reason: 'unoffered_tool', capability_kind: 'device' });
    const withoutSearch = new Map([...OFFERED].filter(([name]) => name !== 'search_products'));
    expect(checkCall(call('search_products', '{}'), withoutSearch)).toMatchObject({ valid: false, reason: 'unoffered_tool' });
  });

  it('knows the answer engine tools, so a run that does not offer them refuses them as unoffered', () => {
    for (const name of ['get_category_context', 'find_products', 'publish_answer']) {
      expect(checkCall(call(name, '{}'), new Map())).toMatchObject({ valid: false, reason: 'unoffered_tool', capability_kind: 'server', continuation: 'continue_loop' });
    }
  });

  it('refuses a model call to render_answer_card, because code sends that card after the gate', () => {
    expect(checkCall(call('render_answer_card', JSON.stringify(ANSWER_CARD)), OFFERED)).toMatchObject({
      valid: false,
      reason: 'unoffered_tool',
      capability_kind: 'display',
    });
  });

  it('refuses an input over 32 KiB', () => {
    expect(checkCall(call('lookup_supplement_facts', JSON.stringify({ query: 'x'.repeat(33_000) })), OFFERED)).toMatchObject({ valid: false, reason: 'too_large', input: null });
  });

  it('refuses a display input that fails its node 06 schema, with paths only', () => {
    const out = checkCall(call('render_products', '{"products":"not a list"}'), OFFERED);
    expect(out).toMatchObject({ valid: false, reason: 'invalid_input' });
    expect(JSON.stringify(out.valid ? [] : out.paths)).not.toContain('not a list');
  });

  it('refuses a server input that misses a required field or has the wrong type', () => {
    expect(checkCall(call('update_chat_state', '{}'), OFFERED)).toMatchObject({ valid: false, reason: 'invalid_input', paths: ['/updates'] });
    expect(checkCall(call('search_products', '{"limit":"five"}'), OFFERED)).toMatchObject({ valid: false, reason: 'invalid_input', paths: ['/limit'] });
    expect(checkCall(call('recommend_stack', '{"goal_id":"not-a-goal"}'), OFFERED)).toMatchObject({ valid: false, reason: 'invalid_input', paths: ['/goal_id'] });
  });

  it('gives a stable digest that ignores key order', async () => {
    const a = checkCall(call('search_products', '{"category":"creatine","limit":3}'), OFFERED);
    const b = checkCall(call('search_products', '{"limit":3,"category":"creatine"}'), OFFERED);
    expect(await inputDigest(a)).toBe(await inputDigest(b));
    expect(await inputDigest(a)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
