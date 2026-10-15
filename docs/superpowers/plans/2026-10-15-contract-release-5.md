# Contract Release 5: The Answer Card Implementation Plan

> **For agentic workers:** Do the tasks in order. Write each test first and watch it fail. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the gated answer card to `agent-contracts@1` as the display input `RenderAnswerCardInput` with the row `render_answer_card`. Lock `src/answer` to it, and cut release 5.

**Architecture:** Every schema change lives in `src/contracts/agent-contracts.ts`, with fixtures in `src/contracts/examples/tool-inputs.json` and tests in `tests/contracts/` and `tests/answer/`. The release follows node 06 spec 3.3, as release 4 did. Commit the authored inputs, run `pnpm contracts:generate -- --source-commit <input-sha>`, then commit the generated files.

**Tech Stack:** TypeScript, `zod/v4` from `zod@3.25.76`, Vitest (Workers pool), pnpm.

**Spec:** `docs/superpowers/specs/2026-10-15-contract-release-5-design.md`. Base spec: `docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md`.

## Global Constraints

- The contract imports only `zod/v4`. Objects are strict (`obj`). No transforms and no inserted defaults.
- Build each repeated part of the schema from a function, so each use is a new schema instance. `buildJsonSchemaDocument` throws on a shared part that has no registered name.
- Register one new name only: `RenderAnswerCardInput`. Do not export its parts.
- Structural errors use `shape.RenderAnswerCardInput.<field path>`. There is no new invariant ID.
- Do not change `src/llm/tool_specs.ts`, `src/llm/tool_loop.ts` or the source files of `src/answer/`. The tools and the delivery are `build.worker_tools`.
- Run no paid call. `pnpm test:integration` makes paid AI calls, so do not run it.
- Comments only for a reason that the code cannot show.

## Review Focus

1. The type test of Task 1 must fail when either side changes. Add an optional key to one contract claim branch, run `pnpm typecheck`, and watch it fail. Then widen the lane enum, and watch it fail. Revert both.
2. A claim with no `attribute` must report `/items/0/claims/0/attribute`, not `invalid_type` at the claim. The claim is a three-branch union, so the error mapper picks the branch with the fewest issues.
3. The JSON Schema gets exactly one new `$def`, `RenderAnswerCardInput`.
4. The real gate output parses with no change: `parseContract` returns the same value.
5. A model call to `render_answer_card` fails `checkCall` as `unoffered_tool`.

## File map

| File | Change |
|---|---|
| `src/contracts/agent-contracts.ts` | The schema (section 4), the row (section 5), `SCHEMA_TABLE` |
| `src/contracts/examples/tool-inputs.json` | The fixtures of spec section 6 |
| `tests/contracts/samples.ts` | One valid card, `ANSWER_CARD` |
| `tests/contracts/chat-v1.test.ts`, `tests/contracts/buying-data.test.ts` | Schema and row tests |
| `tests/llm/validate-call.test.ts` | The unoffered-call test |
| `tests/answer/wire.test.ts` | The type lock and the gate-output tests (new file) |
| `docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md` | One line under the title |
| `src/contracts/agent-contracts.schema.json`, `src/contracts/contracts.lock.json` | Generated in Task 5 |

---

### Task 1: The failing tests

**Files:**
- Modify: `tests/contracts/samples.ts`, `tests/contracts/chat-v1.test.ts`, `tests/contracts/buying-data.test.ts`, `tests/llm/validate-call.test.ts`
- Create: `tests/answer/wire.test.ts`

- [ ] **Step 1: Add the sample.** In `samples.ts`, export `ANSWER_CARD` as a literal. It is the card that `gateAnswer` and `withBlocks` make from `wheyResult()` in `tests/answer/gate.test.ts`. Give the first item a block ID and the second item `block: null`.

- [ ] **Step 2: Write the schema tests.** In `chat-v1.test.ts`, `describe('public tool inputs')`, add `it('render_answer_card takes the gated answer card')`:
  - `parseContract('RenderAnswerCardInput', ANSWER_CARD)` equals `{ ok: true, value: ANSWER_CARD }`.
  - With no `outcome`, the errors contain `{ code: 'invalid_format', path: '/outcome', rule: 'shape.RenderAnswerCardInput.outcome' }`. Zod reads a missing key as undefined, and undefined is not a member of the enum, so the code is `invalid_format`.
  - With lane `excluded`, the errors contain `{ code: 'invalid_format', path: '/items/0/lane', rule: 'shape.RenderAnswerCardInput.items.lane' }`.
  - With a claim that has no `attribute`, the errors contain `{ code: 'invalid_type', path: '/items/0/claims/0/attribute', rule: 'shape.RenderAnswerCardInput.items.claims.attribute' }`.

  Add `it('the items of an answer card keep their rank, product and claim rules')` for R6. Ranks 1 and 3 fail at `/items/1/rank`. One product twice fails at `/items/1/product_id`. One attribute twice in an item fails at `/items/0/claims/1/attribute`. Each error has the code `invalid_format` and the rule `shape.RenderAnswerCardInput.<path without indices>`.

- [ ] **Step 3: Write the row tests.** In `buying-data.test.ts`, add an `it` to `describe('capability registry (spec 6.1)')`. Expect `getCapabilityContract('render_answer_card')` to equal `{ name: 'render_answer_card', role: 'display', release: 'chat_v1', input: 'RenderAnswerCardInput', result: null, continuation: 'ack_only', projection: 'card', wait: { kind: 'none' } }`. Expect `validateToolInput('render_answer_card', ANSWER_CARD)` to equal `{ ok: true, value: ANSWER_CARD }`.

- [ ] **Step 4: Write the unoffered-call test.** In `validate-call.test.ts`, check a call to `render_answer_card` with `JSON.stringify(ANSWER_CARD)` as its arguments. Expect `valid: false` and `reason: 'unoffered_tool'`.

- [ ] **Step 5: Write the wire lock.** In `tests/answer/wire.test.ts`:
  - Define `Plain<T>`. It maps a zod-branded string to `string` and a branded number to `number`. It maps arrays item by item and object keys with `Exclude<T[K], undefined>`. It keeps every other type.
  - `it('AnswerCard is the release 5 wire shape')`: `expectTypeOf<Plain<AnswerCard>>().toEqualTypeOf<Plain<RenderAnswerCardInput>>()`.
  - `it('the gated card passes the contract unchanged')`: gate the clean answer of `gate.test.ts` against `wheyResult()`, apply `withBlocks`, and expect `parseContract('RenderAnswerCardInput', card)` to equal `{ ok: true, value: card }`.
  - `it('the fallback card passes for every outcome')`: use the four results of the `fallbackAnswer` test in `gate.test.ts`. Gate `fallbackAnswer(result)`, apply `withBlocks` with an empty map, and expect each parse to succeed.
  - `it('a field that the gate must not add fails')`: add `name` to the first item. Expect `{ code: 'unknown_key', path: '/items/0', rule: 'shape.RenderAnswerCardInput.items' }`.

- [ ] **Step 6: Run them and watch them fail.** Run: `pnpm vitest run tests/contracts/chat-v1.test.ts tests/contracts/buying-data.test.ts tests/llm/validate-call.test.ts tests/answer/wire.test.ts`. Expected: FAIL, because `RenderAnswerCardInput` is not a schema name.

### Task 2: The schema and the row

**Files:**
- Modify: `src/contracts/agent-contracts.ts`

- [ ] **Step 1: Write the schema** after `MultipleChoiceQuestionsInput` in section 4, as spec section 4 gives it. Use `displayInput` for the 32 KiB cap. Use `line(1, MAX_DISPLAY_LABEL)` for the headline and each note, and `text(1, MAX_DISPLAY_LABEL)` for a label and a reason. Use `int` for `rank` (1..5), `paise` (0..100,000,000) and `count` (at least 1). Add the three item rules of R6 as refinements that report `invalid_format`. Add the range rule the same way: low, high or both, with low at most high.

- [ ] **Step 2: Add the row** to `CAPABILITY_CONTRACTS` after `render_products`: `displayTool('render_answer_card', 'RenderAnswerCardInput')`. Add one comment line: code sends this card after the `publish_answer` gate, and `TOOL_SPECS` never offers it.

- [ ] **Step 3: Register the schema** in `SCHEMA_TABLE` after `RenderProductsInput`.

- [ ] **Step 4: Run the tests.** Run the Task 1 command. Expected: PASS. Then run `pnpm typecheck`. Expected: exit 0.

### Task 3: The fixtures

**Files:**
- Modify: `src/contracts/examples/tool-inputs.json`

- [ ] **Step 1: Add the fixtures** of spec section 6 after `input-render-products-layout`. Use the IDs `input-answer-card`, `input-answer-card-no-fit`, `input-answer-card-value-forms`, `input-answer-card-no-outcome`, `input-answer-card-lane`, `input-answer-card-claim-no-attribute`, `input-answer-card-rank`, `input-answer-card-duplicate-product`, `input-answer-card-duplicate-claim`, `input-answer-card-range` and `input-answer-card-six-items`. Keep the file format: two-space indent and a final newline.

- [ ] **Step 2: Run the corpus.** Run: `pnpm vitest run tests/contracts`. Expected: PASS, with AC03.

### Task 4: The spec line and the authored inputs

**Files:**
- Modify: `docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md`

- [ ] **Step 1: Add one line** under the release 4 line. The line is: "Release 5 adds the answer card display input to sections 5.3 and 6.1: see `2026-10-15-contract-release-5-design.md`."

- [ ] **Step 2: Run the Worker gates.** Run `pnpm typecheck` and `pnpm test`. Expected: both exit 0.

- [ ] **Step 3: Commit the authored inputs.** Note the full SHA as `<input-sha>`.

### Task 5: The release cut

- [ ] **Step 1: Generate.** Run: `pnpm contracts:generate -- --source-commit <input-sha>`. Expected: the schema file and the lock change, and the lock `source_commit` is `<input-sha>`.

- [ ] **Step 2: Commit the outputs.** `git add src/contracts && git commit -m "chore(contracts): generate release 5"`. Note the full SHA as `<release-sha>`.

- [ ] **Step 3: Check.** Run `pnpm contracts:check`, `pnpm typecheck` and `pnpm test`. Expected: each exits 0, with "C1 ok" and "C3 ok".

### Task 6: The mirrors (follow-up pull requests, after this one merges)

- [ ] **RealDose:** branch from `origin/staging`. From kyaloonAI, run `pnpm contracts:sync -- --source-ref <release-sha> --realdose <realdose-checkout> --write`. Set `AGENT_CONTRACTS_RELEASE: <release-sha>` in `.github/workflows/agent-contracts.yml`. Build and typecheck `packages/shared`, then run the same sync command with `--check`.

- [ ] **kyaloon-app:** do the same with `--app <app-checkout>`. `build.app_card` adds the `RENDER_TOOL_MAP` entry and the renderer.

## Execution order

Tasks 1 to 5 are one kyaloonAI pull request. It sits on pull request #44 (`src/answer`), so its base is `rohan/answer-engine-core` and its diff shows release 5 only. After #44 merges, the coordinator changes the base to `staging`. If the #44 fix round changes `AnswerCard`, merge the new head of `rohan/answer-engine-core` into this branch (never force-push) and keep the type lock green. Task 6 starts after this pull request merges, because the mirrors pin its release commit.

## Answered questions (coordinator, 2026-10-15)

1. Claim `comparator` (R3): keep it. The RealDose spec `AnswerCard` takes it too.
2. Name `render_answer_card`: yes.
3. Name, brand and image: the app fetches them by `product_id`, as for `render_products`. Price, lane, health and claims come from the card only (spec section 2.1).
4. Item rules (R6): the structural rules go in the contract schema. The semantic rules stay in the gate.
5. Pull request base: `rohan/answer-engine-core`. The coordinator changes it to `staging` after #44 merges.
