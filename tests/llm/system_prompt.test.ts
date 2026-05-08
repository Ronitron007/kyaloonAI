import { describe, it, expect } from 'vitest';
import { COMPLETE_SYSTEM_PROMPT } from '../../src/llm/system_prompt';

describe('system prompt port', () => {
  it('starts with the Kyaloon assistant intro', () => {
    expect(COMPLETE_SYSTEM_PROMPT.startsWith(
      'You are a virtual assistant for the website "Kyaloon"'
    )).toBe(true);
  });

  it('contains the lane sections', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/## lane: novice/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/## lane: narrowing/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/## lane: search/);
  });

  it('contains the state block format docs', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/<state>/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/active_lane:/);
  });

  it('contains the interop rules', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/ONE ACTION PER TURN/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/agent_inferred/);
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
