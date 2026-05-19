import { describe, it, expect } from 'vitest';
import { COMPLETE_SYSTEM_PROMPT } from '../../src/llm/system_prompt';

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
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/show_multiple_choice_questions is shape 08 ONLY/);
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
});
