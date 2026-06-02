# Clarification Tool Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make clarification turns prefer the structured MCQ human-input tool instead of asking answerable multiple-choice questions in plain text.

**Architecture:** Keep this first slice inside the Worker prompt/tool contract. Add tests that prevent the system prompt from advertising tools outside the model-visible registry, then tighten the shape-08 and MCQ tool instructions so the tool call is the question UI.

**Tech Stack:** TypeScript, Vitest, Cloudflare Worker LLM runtime.

---

## File Structure

- Modify `tests/llm/system_prompt.test.ts`: add prompt/registry drift tests and MCQ behavior-contract tests.
- Modify `src/llm/system_prompt.ts`: remove stale unexposed tool names and tighten clarification instructions.
- Modify `src/llm/tool_specs.ts`: strengthen the `show_multiple_choice_questions` description without changing its wire contract.
- Run `pnpm vitest run tests/llm/system_prompt.test.ts tests/llm/tool_specs.test.ts`, then `pnpm typecheck`.

### Task 1: Prompt/Registry Drift Guard

**Files:**
- Modify: `tests/llm/system_prompt.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { TOOL_SPECS } from '../../src/llm/tool_specs';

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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/llm/system_prompt.test.ts`

Expected: FAIL listing `show_safety_verdict` and `suggest_followups`.

- [ ] **Step 3: Update the prompt**

Remove `show_safety_verdict` and `suggest_followups` from the capabilities overview, response anatomy, and tool-use rules until the Worker registry exposes them.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/llm/system_prompt.test.ts`

Expected: PASS.

### Task 2: MCQ Prompt Contract

**Files:**
- Modify: `tests/llm/system_prompt.test.ts`
- Modify: `src/llm/system_prompt.ts`

- [ ] **Step 1: Write the failing test**

```ts
it('makes structured clarification questions a tool-only interaction', () => {
  expect(COMPLETE_SYSTEM_PROMPT).toMatch(/If shape 08 applies, emit show_multiple_choice_questions/);
  expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Do not ask the same choices in prose/);
  expect(COMPLETE_SYSTEM_PROMPT).toMatch(/The tool call is the question UI/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/llm/system_prompt.test.ts`

Expected: FAIL because these exact rules are not present yet.

- [ ] **Step 3: Update the prompt**

Change shape 08 and the tool-use rules to state that structured clarifications must be emitted through `show_multiple_choice_questions`, with no duplicate choices in prose.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/llm/system_prompt.test.ts`

Expected: PASS.

### Task 3: MCQ Tool Description

**Files:**
- Modify: `tests/llm/tool_specs.test.ts`
- Modify: `src/llm/tool_specs.ts`

- [ ] **Step 1: Write the failing test**

```ts
it('show_multiple_choice_questions tells the model it is the question UI', () => {
  const spec = TOOL_SPECS.find((tool) => tool.name === 'show_multiple_choice_questions')!;

  expect(spec.description).toMatch(/Use instead of asking choices in prose/);
  expect(spec.description).toMatch(/The tool call is the question UI/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/llm/tool_specs.test.ts`

Expected: FAIL because the description only describes rendering and result shape.

- [ ] **Step 3: Update the tool description**

Append concise model-facing instructions to the MCQ tool description while preserving the existing input and result schema.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/llm/tool_specs.test.ts`

Expected: PASS.

### Task 4: Verification

**Files:**
- Verify only.

- [ ] **Step 1: Run targeted tests**

Run: `pnpm vitest run tests/llm/system_prompt.test.ts tests/llm/tool_specs.test.ts`

Expected: all tests pass.

- [ ] **Step 2: Run typecheck**

Run: `pnpm typecheck`

Expected: exit 0.
