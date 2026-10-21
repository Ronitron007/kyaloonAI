import { describe, it, expect } from 'vitest';
import { CategoryContextArgs, FindProductsArgs, PublishAnswerArgs } from '../../src/answer/schema';
import { toModelSchema } from '../../src/buying/tools';
import { ANSWER_ENGINE_EDITS, ANSWER_ENGINE_SYSTEM_PROMPT, COMPLETE_SYSTEM_PROMPT, PRODUCT_SEARCH_SECTION } from '../../src/llm/system_prompt';
import { OLD_PRODUCT_PATH } from '../../src/llm/tool_routes';
import { CAPABILITY_DEFINITIONS, TOOL_SPECS } from '../../src/llm/tool_specs';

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

  it('frames MCQ as a cross-cutting ask-to-sharpen tool, not clarification-only', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/# Asking the user/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/NOT just for clarification/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/up to 4 questions per turn/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/The tool call IS the question UI/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Never re-ask anything/);
  });
});

// RealDose design 2026-10-21-find-products-mvp, `mvp.wiring` (the prompt).
describe('the system prompt with the answer engine on', () => {
  const count = (text: string, part: string) => text.split(part).length - 1;
  const namesIn = (text: string) => CAPABILITY_DEFINITIONS.map((definition) => definition.name).filter((name) => new RegExp(`\\b${name}\\b`).test(text));
  const oldPath: readonly string[] = OLD_PRODUCT_PATH;

  it('each edit finds its sentence exactly once in the static prompt, and changes it', () => {
    for (const edit of ANSWER_ENGINE_EDITS) {
      expect(count(COMPLETE_SYSTEM_PROMPT, edit.from), edit.from).toBe(1);
      expect(edit.to).not.toBe(edit.from);
      expect(ANSWER_ENGINE_SYSTEM_PROMPT).toContain(edit.to);
    }
  });

  it('is the edited static prompt, then the product search section', () => {
    const edited = ANSWER_ENGINE_EDITS.reduce((text, edit) => text.split(edit.from).join(edit.to), COMPLETE_SYSTEM_PROMPT);
    expect(ANSWER_ENGINE_SYSTEM_PROMPT).toBe(`${edited}\n\n${PRODUCT_SEARCH_SECTION}`);
    expect(PRODUCT_SEARCH_SECTION.startsWith('# Product search\n')).toBe(true);
    expect(COMPLETE_SYSTEM_PROMPT).not.toContain('# Product search');
  });

  it('names no tool of the old product path, and every tool that it names is offered with the engine on', () => {
    const offered = new Set(TOOL_SPECS.map((spec) => spec.name).filter((name) => !oldPath.includes(name)));
    const named = namesIn(ANSWER_ENGINE_SYSTEM_PROMPT);
    expect(named.filter((name) => oldPath.includes(name))).toEqual([]);
    expect(named.filter((name) => !offered.has(name))).toEqual([]);
    expect(namesIn(COMPLETE_SYSTEM_PROMPT)).toEqual(expect.arrayContaining(['search_products', 'render_products']));
  });

  it('the section names each field that the three tool schemas require, and the values of need and verdict', () => {
    const required = [CategoryContextArgs, FindProductsArgs, PublishAnswerArgs].flatMap((schema) => toModelSchema(schema).required ?? []);
    expect(required).toEqual([
      'message', 'rewrite_terms',
      'collections', 'constraints', 'conditions', 'text', 'objective', 'tilts', 'mentions', 'unresolved',
      'find_id', 'headline', 'items', 'notes',
    ]);
    for (const word of [...required, 'claims', 'pointers', 'must', 'prefer', 'meets', 'fails', 'unknown', 'best_fit', 'lowest', 'highest']) {
      expect(PRODUCT_SEARCH_SECTION, word).toMatch(new RegExp(`\\b${word}\\b`));
    }
  });

  it('keeps the rules of the section: evidence on the card only, a missing entry is not a fail, and a fixed call after an error or a refusal', () => {
    const rules = [
      'Judge each condition of each card only from the evidence text for that condition on that card:',
      'A missing entry never means "fails", because the search can miss the words of a label.',
      'Never use your own knowledge of a product to judge a condition.',
      'A meets or fails verdict needs at least 1 pointer.',
      "Add the diet and the allergies of the shopper's profile as must conditions.",
      'If find_products returns errors, fix each error and call it again.',
      '5. If publish_answer refuses, read each failure, fix the answer, and call it again with the same find_id.',
      'After publish_answer, write at most two short sentences. Do not repeat the card.',
    ];
    for (const rule of rules) expect(PRODUCT_SEARCH_SECTION).toContain(rule);
  });
});
