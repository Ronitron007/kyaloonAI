# MCQ Tool Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reframe `show_multiple_choice_questions` (MCQ) as a cross-cutting "ask the user focused questions to sharpen the answer" tool and delete the deterministic regex heuristic that compensated for prompt weakness, so the model decides when to ask.

**Architecture:** Three independent edits, each TDD + committed separately, all shipping in PR #16. (1) Remove the pre-LLM heuristic from `tool_loop.ts` — the model already drives MCQ through the normal loop path. (2) Generalize the MCQ tool spec description + cap `questions` at 4. (3) Rewrite the prompt: a canonical `# Asking the user` policy section, a thin shape-08 pointer, and a one-line tool-use pointer. No new runtime tools.

**Tech Stack:** TypeScript, Cloudflare Workers + Durable Objects, Vitest (`@cloudflare/vitest-pool-workers`), pnpm.

**Spec:** `docs/superpowers/specs/2026-06-02-mcq-tool-policy-design.md`

---

## File Structure

| File | Responsibility | Task |
|---|---|---|
| `src/llm/tool_loop.ts` | Remove `textFromContentJson`, `SPECIFIC_GOAL_TERMS`, `needsBroadSupplementClarification`, `buildBroadSupplementClarificationToolUse`, and the `runIterationLoop` intercept (incl. the redundant 2nd `getTriggerRow`). | 1 |
| `tests/llm/tool_loop.test.ts` | Replace the heuristic test with a model-driven MCQ test. | 1 |
| `src/llm/tool_specs.ts` | Generalize the MCQ `description`; add `minItems:1, maxItems:4` to the `questions` array. | 2 |
| `tests/llm/tool_specs.test.ts` | Assert the new description + question-count cap. | 2 |
| `src/llm/system_prompt.ts` | New `# Asking the user` section; thin shape-08; tool-use pointer. | 3 |
| `tests/llm/system_prompt.test.ts` | Assert the new policy; drop old "shape 08 ONLY" assertions; keep registry-drift guard. | 3 |

**Project invariants (apply to every task):** strict TS (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, no `any` in source — the test file already uses `as any` for schema introspection, which is acceptable in tests); never commit to `main` (branch is `rohan/rag-onboarding-orchestrator`); `pnpm typecheck` + `pnpm test` green before every commit.

---

## Task 1: Remove the clarification heuristic

The model already emits MCQ through the normal loop (`tool_loop.ts` `humanInputUses` path). The heuristic is an extra pre-LLM intercept; removing it makes the model own the decision. We drive the removal with a test that asserts the model is actually called for a broad query (which the heuristic currently short-circuits).

**Files:**
- Modify: `src/llm/tool_loop.ts`
- Modify: `tests/llm/tool_loop.test.ts`

- [ ] **Step 1: Delete the old heuristic test**

In `tests/llm/tool_loop.test.ts`, delete the entire `it('broad supplement intake emits the MCQ human-input tool without calling the LLM', ...)` block (currently ~lines 359-414). It asserts the removed behavior.

- [ ] **Step 2: Add the model-driven MCQ test**

Insert this test in `tests/llm/tool_loop.test.ts` where the deleted test was (inside `describe('runTurn — iteration body', ...)`):

```ts
it('model-driven clarification: emits the MCQ tool_use and waits, LLM is called', async () => {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('iter-model-mcq'));
  await runInDurableObject(stub, async (_instance, ctx) => {
    const now = Date.now();
    ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
       VALUES (1, 'iter-model-mcq', 'u-model-mcq', '{}', ?, ?)`,
      now,
      now,
    );
    await env.USER_DO.get(env.USER_DO.idFromName('u-model-mcq')).getProfile('u-model-mcq');
    ctx.storage.sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
       VALUES (1, 'user', ?, ?, 't-model-mcq')`,
      // This phrasing matched the OLD heuristic — pre-removal the LLM is never
      // called (intercept short-circuits), so this test is red until removal.
      JSON.stringify([{ type: 'text', text: 'what supplements should I take' }]),
      now,
    );

    const aiSpy = vi.spyOn(env.AI, 'run').mockImplementation(async () => fakeStreamFromChunks([
      JSON.stringify({
        choices: [{
          delta: {
            role: 'assistant',
            content: null,
            reasoning_content: null,
            tool_calls: [{
              id: 'mcq-model-1',
              type: 'function',
              index: 0,
              function: {
                name: 'show_multiple_choice_questions',
                arguments: JSON.stringify({
                  title: 'What should we optimize for?',
                  questions: [{
                    question_text: 'What are you trying to improve first?',
                    options: ['Sleep', 'Stress', 'Energy'],
                    multi_select: false,
                  }],
                }),
              },
            }],
          },
          finish_reason: 'tool_calls',
          index: 0,
        }],
      }),
    ]) as unknown as Awaited<ReturnType<typeof env.AI.run>>);

    const { 1: server } = new WebSocketPair();
    ctx.acceptWebSocket(server);
    server.serializeAttachment({ user_id: 'u-model-mcq', chat_id: 'iter-model-mcq' });
    const frames: ServerFrame[] = [];
    captureSend(server, frames);

    const outcome = await runTurn(ctx, env, 't-model-mcq', 'u-model-mcq', 'iter-model-mcq', 'turn');

    expect(aiSpy).toHaveBeenCalled();
    expect(outcome).toEqual({ status: 'waiting_tool_result', tool_use_id: 'mcq-model-1' });
    const toolFrame = frames.find((frame) => frame.type === 'tool_use');
    expect(toolFrame).toMatchObject({
      type: 'tool_use',
      block: { type: 'tool_use', name: 'show_multiple_choice_questions', id: 'mcq-model-1' },
    });

    aiSpy.mockRestore();
  });
});
```

- [ ] **Step 3: Run the new test to verify it FAILS**

Run: `pnpm vitest run tests/llm/tool_loop.test.ts -t "model-driven clarification"`

Expected: FAIL — `expect(aiSpy).toHaveBeenCalled()` fails because the heuristic intercepts `"what supplements should I take"` and returns before any `env.AI.run`.

- [ ] **Step 4: Remove the heuristic from `src/llm/tool_loop.ts`**

Delete `textFromContentJson` (the function at ~lines 144-159), `SPECIFIC_GOAL_TERMS` (the `const` array at ~lines 161-184), `needsBroadSupplementClarification` (~lines 186-197), and `buildBroadSupplementClarificationToolUse` (~lines 199-215). Keep `isRecord` (used later at the `update_user_profile` result check).

Then delete the intercept block at the start of `runIterationLoop`. Remove exactly this block (it sits right after the `profile` try/catch and before the `for` loop):

```ts
    const triggerRow = store.getTriggerRow(triggerTurnId);
    if (triggerRow !== undefined && needsBroadSupplementClarification(triggerRow.content_json)) {
        const block = buildBroadSupplementClarificationToolUse(triggerTurnId);
        const { seq: iterSeq } = store.reserveAssistantRow(Date.now());
        sink.setIterSeq(iterSeq);
        store.fillAssistantContent(iterSeq, JSON.stringify([block]));
        sink.emit({ type: 'tool_use', seq: iterSeq, block });
        return { status: 'waiting_tool_result', tool_use_id: block.id };
    }

```

After deletion, `runIterationLoop` goes straight from the `profile` fetch into `for (let iteration = 1; ...)`. (This also removes the redundant second `getTriggerRow` call — the nit.)

- [ ] **Step 5: Run the new test to verify it PASSES**

Run: `pnpm vitest run tests/llm/tool_loop.test.ts -t "model-driven clarification"`

Expected: PASS — the LLM is now called, emits the MCQ tool_use, and `runTurn` returns `waiting_tool_result` with `mcq-model-1`.

- [ ] **Step 6: Run the full tool_loop suite + typecheck**

Run: `pnpm vitest run tests/llm/tool_loop.test.ts`
Expected: all pass (no orphaned references to the removed symbols).

Run: `pnpm typecheck`
Expected: exit 0 (no unused-symbol or missing-reference errors).

- [ ] **Step 7: Commit**

```bash
git add src/llm/tool_loop.ts tests/llm/tool_loop.test.ts
git commit -m "refactor(llm): remove deterministic MCQ heuristic; model drives clarification

The regex pre-LLM intercept over-fired on non-supplement queries and lost
safety context. The model already emits MCQ through the normal loop path;
delete the heuristic so the prompt (Task 3) owns the decision. Folds in the
redundant second getTriggerRow read.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 2: Generalize the MCQ tool spec + cap questions at 4

**Files:**
- Modify: `tests/llm/tool_specs.test.ts`
- Modify: `src/llm/tool_specs.ts`

- [ ] **Step 1: Update the description test + add the question-count cap test**

In `tests/llm/tool_specs.test.ts`, replace the body of `it('show_multiple_choice_questions tells the model it is the question UI', ...)` (currently ~lines 157-162) with:

```ts
  it('show_multiple_choice_questions tells the model it is the question UI', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'show_multiple_choice_questions')!;

    expect(spec.description).toMatch(/sharpen, narrow, or safety-gate/);
    expect(spec.description).toMatch(/The tool call IS the question UI/);
    expect(spec.description).toMatch(/never also ask in prose/);
  });

  it('show_multiple_choice_questions caps questions at 4 per turn', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'show_multiple_choice_questions')!;
    const questions = (spec.inputSchema.properties as any).questions;

    expect(questions.minItems).toBe(1);
    expect(questions.maxItems).toBe(4);
  });
```

- [ ] **Step 2: Run to verify it FAILS**

Run: `pnpm vitest run tests/llm/tool_specs.test.ts -t "show_multiple_choice_questions"`
Expected: FAIL — current description matches `/Use instead of asking choices in prose/` (not the new phrases), and `questions` has no `minItems`/`maxItems`.

- [ ] **Step 3: Update the MCQ spec in `src/llm/tool_specs.ts`**

Replace the current `description` (the four concatenated strings at ~lines 379-383) with:

```ts
    description:
      'Ask the user focused questions when their answer would sharpen, narrow, or ' +
      'safety-gate your response — clarifying a broad ask, narrowing a crowded ' +
      'category, gating a safety-relevant recommendation, planning a budget stack, ' +
      'or confirming an inferred profile fact. The tool call IS the question UI: ' +
      'never also ask in prose. Pauses the turn until the user answers. ' +
      'Set `multi_select: true` to allow more than one choice. ' +
      'Result: `{ answers: [{ question_text: string, selected: string[] }] }`.',
```

Then add `minItems` and `maxItems` to the `questions` array (currently ~lines 388-390), so it reads:

```ts
        questions: {
          type: 'array',
          description: 'A list of multiple-choice questions to display.',
          minItems: 1,
          maxItems: 4,
          items: {
```

(Leave the `items` object and everything below it unchanged.)

- [ ] **Step 4: Run to verify it PASSES**

Run: `pnpm vitest run tests/llm/tool_specs.test.ts`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/llm/tool_specs.ts tests/llm/tool_specs.test.ts
git commit -m "feat(llm): generalize show_multiple_choice_questions spec + cap at 4 questions

Reframe the model-facing description from clarification-only to a
cross-cutting ask-to-sharpen tool; bound the questions array to 1-4
(4 is the agreed sweet spot; one MCQ call per turn).

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 3: Reframe MCQ in the system prompt (hybrid: policy + thin shape)

**Files:**
- Modify: `tests/llm/system_prompt.test.ts`
- Modify: `src/llm/system_prompt.ts`

- [ ] **Step 1: Update the prompt-content tests**

In `tests/llm/system_prompt.test.ts`, in the test `it('contains current tool-use and memory rules', ...)`, replace this line:

```ts
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/show_multiple_choice_questions is shape 08 ONLY/);
```

with:

```ts
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/not clarification only/);
```

Then replace the entire test `it('makes structured clarification questions a tool-only interaction', ...)` (currently ~lines 73-77) with:

```ts
  it('frames MCQ as a cross-cutting ask-to-sharpen tool, not clarification-only', () => {
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/# Asking the user/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/NOT just for clarification/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/up to 4 questions per turn/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/The tool call IS the question UI/);
    expect(COMPLETE_SYSTEM_PROMPT).toMatch(/Never re-ask anything/);
  });
```

(The `it('does not advertise tools outside the model-visible registry', ...)` test stays unchanged — the new section only mentions `show_multiple_choice_questions`, which is in the registry.)

- [ ] **Step 2: Run to verify it FAILS**

Run: `pnpm vitest run tests/llm/system_prompt.test.ts`
Expected: FAIL — the new phrases (`# Asking the user`, `NOT just for clarification`, `up to 4 questions per turn`, `The tool call IS the question UI`, `Never re-ask anything`, `not clarification only`) are not in the prompt yet.

- [ ] **Step 3: Rewrite shape 08 in `src/llm/system_prompt.ts`**

Replace this block (currently ~lines 83-84):

```
08  CLARIFICATION REQUEST — ambiguous query the user's answer would materially change
    Short headline + 1-sentence framing + show_multiple_choice_questions. If shape 08 applies, emit show_multiple_choice_questions. The tool call is the question UI. Do not ask the same choices in prose.
```

with:

```
08  ASK THE USER — the turn pauses to ask, not answer
    Short headline + 1-sentence framing + show_multiple_choice_questions. When to ask: see "# Asking the user".
```

- [ ] **Step 4: Insert the `# Asking the user` section**

In `src/llm/system_prompt.ts`, immediately before the `# Tool-use rules` header (currently ~line 115), insert this section followed by a blank line:

```
# Asking the user

show_multiple_choice_questions asks the user focused questions when their answer would materially change your response. NOT just for clarification — use it whenever a short structured question makes the next answer sharper, narrower, or safer:

- No goal yet: user asks what to take/buy with no goal, symptom, or ingredient named → offer a goal picker (sleep / stress / energy / gut / muscle / general).
- Crowded category: the request matches many products → ask the preferences that cut the set most (budget, form, brand stance, dietary fit, third-party-tested).
- Safety gate: the recommendation carries real safety weight (interactions, pregnancy, conditions, age) → ask the gating questions BEFORE recommending.
- Budget stack: "build a ₹X stack" → ask the priorities/constraints needed to allocate, grounded in our supplement facts.
- Confirm an inference: confirm an agent_inferred profile update before relying on it.

Rules:
- Ask only when it changes the answer. If you can already give a strong answer, give it.
- Ask up to 4 questions per turn — 4 is the sweet spot. Don't stop at 1-2 when more genuinely sharpen the answer; don't pad with filler.
- Never re-ask anything in context, profile, or chat.asked_questions.
- The tool call IS the question UI: ask through the tool, never repeat the options in prose, never pre-answer in the same turn. The real answer comes next turn.

```

- [ ] **Step 5: Replace the tool-use rule line**

Replace this line (currently ~line 119):

```
- show_multiple_choice_questions is shape 08 ONLY. Reserve for cases where the user's answer materially changes the recommendation. If shape 08 applies, emit show_multiple_choice_questions. The tool call is the question UI. Do not ask the same choices in prose.
```

with:

```
- show_multiple_choice_questions: see "# Asking the user". Reach for it across recommendation, safety, and stack flows — not clarification only.
```

- [ ] **Step 6: Run to verify it PASSES**

Run: `pnpm vitest run tests/llm/system_prompt.test.ts`
Expected: all pass, including the unchanged registry-drift guard (`does not advertise tools outside the model-visible registry`).

- [ ] **Step 7: Commit**

```bash
git add src/llm/system_prompt.ts tests/llm/system_prompt.test.ts
git commit -m "feat(llm): reframe MCQ as cross-cutting ask-to-sharpen tool in prompt

Add a canonical '# Asking the user' policy section (when to ask + the 5
use-cases + guardrails: up to 4 questions, never re-ask, tool IS the UI);
make shape-08 a thin turn container and the tool-use rule a pointer. This
de-duplicates the reinforcement and removes the wrong 'shape 08 ONLY' framing.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 4: Full-suite verification

**Files:** Verify only.

- [ ] **Step 1: Typecheck**

Run: `pnpm typecheck`
Expected: exit 0.

- [ ] **Step 2: Full test suite**

Run: `pnpm test`
Expected: all test files pass (281 + the net test changes; no failures). The `WebSocket peer disconnected` / `Binding AI needs to be run remotely` / `SQLite alarm overdue` log lines are expected local-environment noise — only the final pass/fail tally matters.

- [ ] **Step 3: Confirm the heuristic is fully gone**

Run: `grep -rn "needsBroadSupplementClarification\|SPECIFIC_GOAL_TERMS\|buildBroadSupplementClarificationToolUse\|textFromContentJson" src tests`
Expected: no matches.

---

## Self-Review

**Spec coverage:** §Design 1 (new section) → Task 3 Step 4. §Design 2 (thin shape-08) → Task 3 Step 3. §Design 3 (tool-use pointer) → Task 3 Step 5. §Design 4 (tool description) → Task 2 Step 3. §Design 5 (schema cap) → Task 2 Step 3. §Design 6 (heuristic removal) → Task 1. §Testing (delete heuristic test, add model-driven test, update prompt + spec assertions) → Tasks 1-3. §Limits (ITERATION_CAP unchanged) → no task, intentional. All covered.

**Placeholder scan:** No TBD/TODO; every code step shows exact old→new content and exact run commands.

**Type consistency:** Test helpers (`fakeStreamFromChunks`, `captureSend`, `ServerFrame`, `runInDurableObject`, `vi`) all already imported in `tool_loop.test.ts`. `runTurn` signature `(ctx, env, turnId, userId, chatId, thinkingStrategy)` matches existing call sites. Tool-call stream shape matches the `pure internal tool` test. `(spec.inputSchema.properties as any).questions` mirrors the existing `products` access pattern. Removed symbols (`needsBroadSupplementClarification` et al.) have no external references (verified by grep before planning).
