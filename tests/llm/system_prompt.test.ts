import { describe, it, expect } from 'vitest';
import { COMPLETE_SYSTEM_PROMPT } from '../../src/llm/system_prompt';

describe('system prompt port', () => {
  it('starts with the Kyaloon assistant intro', () => {
    expect(COMPLETE_SYSTEM_PROMPT.startsWith(
      'You are a virtual assistant for the website "Kyaloon"'
    )).toBe(true);
  });

  it('does not contain the legacy lane controller', () => {
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/## lane:/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/active_lane:/);
  });

  it('documents the advisory context block format', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/<context>/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/This context is advisory/);
  });

  it('contains capability-oriented tool-use rules', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Product data tools can be followed by another model step/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Human-input tools should be reserved/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/agent_inferred/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/ONE ACTION PER TURN/);
  });

  it('does not advertise the deferred category recommendation pipeline', () => {
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/recommend_categories_from_goals/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/heavy ailment-classifier/);
  });

  it('does NOT contain the <thinking> tag instruction (per L of L7-L11 — dropped)', () => {
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/wrap that reasoning in `?<thinking>/);
    expect(COMPLETE_SYSTEM_PROMPT).not.toMatch(/# Reasoning visibility/);
  });

  it('mentions the page URL and category list', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/https:\/\/www\.kyaloon\.com\/chat/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Categories:/);
  });
});
