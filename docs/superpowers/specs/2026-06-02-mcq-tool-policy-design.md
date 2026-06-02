# MCQ Tool Policy — `show_multiple_choice_questions` as a cross-cutting capability

**Date:** 2026-06-02
**Status:** Design — approved in brainstorming, pending spec review
**Supersedes the relevant parts of:** the deterministic clarification heuristic added in `b55d366` (`src/llm/tool_loop.ts`); narrows the framing introduced by `docs/superpowers/plans/2026-05-28-clarification-tool-reliability.md`.

## Goal

Make `show_multiple_choice_questions` (MCQ) what it actually is — a general **"ask the user focused questions to sharpen the answer"** tool the model reaches for across multiple flows — instead of a single "clarification shape." Delete the regex heuristic that was compensating for the prompt not steering the model reliably; move that judgment into the prompt where the model can apply real context (e.g. distinguish "supplements for my dog" → safety, from "what should I take a photo of" → not us).

## Why (background)

- `b55d366` added a deterministic pre-LLM heuristic (`needsBroadSupplementClarification` + `SPECIFIC_GOAL_TERMS` + `buildBroadSupplementClarificationToolUse` + a `runIterationLoop` intercept). Adversarial review (wf_4850daa3-5b2, 3/3 confirmed) found it fires the goal-picker on non-supplement queries ("what should I take a photo of"), loses safety-critical context ("for my mother who has cancer"), is negation-blind, and runs on every matching turn. It was a band-aid for prompt weakness.
- The prompt framed MCQ as "shape 08 ONLY." That is factually wrong: `update_user_profile(source='agent_inferred')` already instructs the model to ALSO call MCQ in the same turn to confirm an inferred fact (`tool_specs.ts:115`). "Shape 08 only" would contradict an existing wired use.
- MCQ is cross-cutting. Confirmed use cases (open-ended — the policy must generalize, not whitelist):
  1. **Broad / no goal yet** — "what should I take" with no goal/symptom/ingredient → goal picker.
  2. **Crowded category** — a product request matching many products → ask the discriminating preferences (budget, form, brand stance, dietary fit, third-party-tested) to cut the set.
  3. **Safety gate** — a recommendation carrying real safety weight (Ashwagandha → thyroid meds, pregnancy, liver) → ask the gating questions before recommending.
  4. **Budget stack** — "build a ₹X stack" → ask the priorities/constraints needed to allocate, grounded in our supplement facts.
  5. **Confirm an inference** — confirm an `agent_inferred` profile update before relying on it.

## Design (Hybrid: cross-cutting policy + thin shape)

A new canonical policy section owns **when**; shape-08 and the tool-use rule become thin pointers (which also removes the duplicated reinforcement nit — the rule now lives in one place).

### 1. New prompt section `# Asking the user` (`src/llm/system_prompt.ts`, before `# Tool-use rules`)

```
# Asking the user

show_multiple_choice_questions asks the user focused questions when their answer
would materially change your response. NOT just for clarification — use it whenever a
short structured question makes the next answer sharper, narrower, or safer:

- No goal yet: user asks what to take/buy with no goal, symptom, or ingredient named
  → offer a goal picker (sleep / stress / energy / gut / muscle / general).
- Crowded category: the request matches many products → ask the preferences that cut
  the set most (budget, form, brand stance, dietary fit, third-party-tested).
- Safety gate: the recommendation carries real safety weight (interactions, pregnancy,
  conditions, age) → ask the gating questions BEFORE recommending.
- Budget stack: "build a ₹X stack" → ask the priorities/constraints needed to allocate,
  grounded in our supplement facts.
- Confirm an inference: confirm an agent_inferred profile update before relying on it.

Rules:
- Ask only when it changes the answer. If you can already give a strong answer, give it.
- Ask up to 4 questions per turn — 4 is the sweet spot. Don't stop at 1-2 when more
  genuinely sharpen the answer; don't pad with filler.
- Never re-ask anything in context, profile, or chat.asked_questions.
- The tool call IS the question UI: ask through the tool, never repeat the options in
  prose, never pre-answer in the same turn. The real answer comes next turn.
```

### 2. Thin shape-08 (replaces the current "CLARIFICATION REQUEST" shape)

```
08  ASK THE USER — the turn pauses to ask, not answer
    Short headline + 1-sentence framing + show_multiple_choice_questions.
    When to ask: see "# Asking the user".
```

### 3. Tool-use rules line (replaces the `shape 08 ONLY` line)

```
- show_multiple_choice_questions: see "# Asking the user". Reach for it across
  recommendation, safety, and stack flows — not clarification only.
```

### 4. MCQ tool description (`src/llm/tool_specs.ts`, model-facing at selection time)

Generalize from "render questions / use instead of prose" to:

> "Ask the user focused questions when their answer would sharpen, narrow, or safety-gate your response — clarifying a broad ask, narrowing a crowded category, gating a safety-relevant recommendation, planning a budget stack, or confirming an inferred profile fact. The tool call IS the question UI: never also ask in prose. Pauses the turn until the user answers. Set `multi_select: true` to allow more than one choice. Result: `{ answers: [{ question_text, selected: string[] }] }`."

### 5. MCQ input schema — add a question-count cap (`src/llm/tool_specs.ts`)

The `questions` array currently has no bounds. Add `minItems: 1, maxItems: 4` (matches the array caps already on `show_product_recommendations`/comparison/suggestions). 4 = the agreed sweet spot; the loop emits one MCQ call per turn, so this is exactly "≤4 questions per turn."

### 6. Remove the heuristic (`src/llm/tool_loop.ts`)

Delete `textFromContentJson`, `SPECIFIC_GOAL_TERMS`, `needsBroadSupplementClarification`, `buildBroadSupplementClarificationToolUse`, and the `runIterationLoop` intercept (lines ~144-215, 236-244). `runTurn` goes straight to the model every turn. Removing the intercept also deletes the redundant second `getTriggerRow` fetch (folds in that nit). Keep `isRecord` (used elsewhere). Leave `chat_template_kwargs:{thinking:false}` alone (Theme C, separate item).

## Limits (investigated)

- **No MCQ-specific hard limit existed.** The `questions` array had no `maxItems`; only one MCQ call is emitted per turn (`tool_loop.ts:325` takes `humanInputUses[0]`). We are *adding* `maxItems:4`, not raising an existing cap.
- **`ITERATION_CAP = 5`** (`tool_loop.ts:34`) is the only "total tool calls" limit — max agent-loop iterations per turn. It does **not** gate MCQ asking (emitting MCQ ends the turn; the next turn resets to 5). **Decision: leave at 5; revisit with eval fixtures** for stack-building turns that chain many data lookups before answering.
- **Out of scope / flag:** the RealDose frontend renderer may impose its own cap on rendered questions; not verified in this repo. Confirm separately before relying on 4 in production.

## Testing

- **Delete** `tool_loop.test.ts` "broad supplement intake emits the MCQ … without calling the LLM" (it asserts the removed heuristic).
- **Add** a `runTurn` test with a mocked LLM that returns a `show_multiple_choice_questions` tool_use → assert the loop emits the `tool_use` frame and returns `waiting_tool_result` (the model-driven path that replaces the heuristic).
- **Update** `system_prompt.test.ts`: assert the new policy is present (generalized framing "not just for clarification"; ≥1 non-clarification use case e.g. crowded-category/safety/stack; "up to 4"; "tool call IS the question UI"; "Never re-ask"); keep the registry-drift guard if present; drop assertions pinning the old "shape 08 ONLY" wording.
- **Update** `tool_specs.test.ts`: assert the generalized MCQ description and the `questions` `maxItems:4`/`minItems:1` bounds.
- `pnpm typecheck` clean; `pnpm test` all-pass.

## Non-goals

- No new runtime tools. Narrowing/safety/stack behaviors emerge from the model + existing tools (`search_products`, `lookup_safety`, supplement facts).
- The tool-v2 `ask_choices` rename (`2026-05-28-tool-v2-token-efficiency-design.md`) is a separate future migration.
- `ITERATION_CAP` tuning deferred to evals.
- Orphan temp-chat cleanup, KV reader, `thinking:false` reconciliation are separate review items.
