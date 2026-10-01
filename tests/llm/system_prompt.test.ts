import { describe, it, expect } from 'vitest';
import { COMPLETE_SYSTEM_PROMPT } from '../../src/llm/system_prompt';
import { TOOL_SPECS } from '../../src/llm/tool_specs';

describe('system prompt port', () => {
  it('anchors the assistant identity and recommendation boundary', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/^You are the Kyaloon Advisor/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/India's independent AI-powered supplement evaluation platform/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Do not recommend supplements out of your own knowledge/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/recommend only what comes back from the product database/);
  });

  it('does not contain the legacy lane controller', () => {
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/## lane:/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/active_lane:/);
  });

  it('documents the advisory context block format', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/<context>/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/This context is advisory/);
  });

  it('keeps the current safety guardrails', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Never recommend a product whose safety_status is "fail"/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Never give prescription-medication dosing advice/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Never diagnose conditions/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Never invent citations/);
  });

  it('contains current tool-use and memory rules', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Product data tools come BEFORE display tools/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/not clarification only/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/agent_inferred/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/Call get_user_profile early/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/context tools/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/ONE ACTION PER TURN/);
  });

  it('does not advertise obsolete implementation details', () => {
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/heavy ailment-classifier/);
  });

  it('does NOT contain the <thinking> tag instruction (per L of L7-L11 — dropped)', () => {
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/wrap that reasoning in `?<thinking>/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/# Reasoning visibility/);
  });

  it('mentions the page URL and category list', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/https:\/\/www\.kyaloon\.com\/chat/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Categories you can search:/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Ashwagandha/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Whey Protein/);
  });

  it('does not advertise tools outside the model-visible registry', () => {
    const visibleToolNames = new Set(TOOL_SPECS.map((tool) => tool.name));
    const mentionedToolNames = new Set(
      COMPLETE_SYSTEM_PROMPT.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [],
    );
    const advertisedToolNames = [...mentionedToolNames].filter((name) =>
      name.startsWith('show_') ||
      name.startsWith('search_') ||
      name.startsWith('get_') ||
      name.startsWith('compare_') ||
      name.startsWith('lookup_') ||
      name.startsWith('update_') ||
      name.startsWith('suggest_'),
    );

    expect(advertisedToolNames.filter((name) => !visibleToolNames.has(name))).toEqual([]);
  });

  it('sends the model to get_prices before it states a price', () => {
    // The product data tools and recommend_stack return no prices (RealDose PR #393).
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/^- get_prices: current store prices/m);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/call get_prices before you state any price/);
  });

  it('frames MCQ as a cross-cutting ask-to-sharpen tool, not clarification-only', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/# Asking the user/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/NOT just for clarification/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/up to 4 questions per turn/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/The tool call IS the question UI/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Never re-ask anything/);
  });
});
