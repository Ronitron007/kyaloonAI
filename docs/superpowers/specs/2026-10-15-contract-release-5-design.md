# Spec · Contract release 5: the answer card · 2026-10-15

- Status: the coordinator ruled on R1, R3, R6, the display rule (section 2.1) and the pull request base on 2026-10-15. The other decisions wait for owner review.
- Build unit: `build.answer_card_contract` (RealDose `docs/superpowers/specs/2026-10-11-answer-engine-first-principles/11-build-plan.md`).
- Repo: kyaloonAI (canonical contract). Mirrors: RealDose, kyaloon-app.
- Base: `agent-contracts@1`, release 4, commit `e13c35c`, hash `sha256:09043be2…`. Spec: `2026-10-04-node-06-shared-contracts-design.md` (node 06 spec v2). This document changes that spec only where it says so.
- Plan: `docs/superpowers/plans/2026-10-15-contract-release-5.md`.

## 1. Why this release

The answer engine ends a turn with one gated answer card (RealDose `10-retrieval-design.md`, section `retrieval.architecture.publish_answer`). The Worker sends the card to the app as a display call. The app and the Worker must agree on the shape of that call, and node 06 holds every shape that crosses that boundary. Release 4 has no answer card, so the card needs release 5.

Rohan's target for a first answer card is 2026-10-16. So release 5 holds this one change and nothing else.

### 1.1 In scope

- The display input schema `RenderAnswerCardInput`.
- The display row `render_answer_card` in `CAPABILITY_CONTRACTS`.
- Fixtures and tests, and a type test that locks `src/answer` to the contract.
- The JSON Schema, the lock, and the release cut.

### 1.2 Out of scope

- The tools `get_category_context`, `find_products` and `publish_answer`, their tool specs, `deliverBatch`, the ChatDO tables and the per-run flag. These are `build.worker_tools`.
- The app renderer. This is `build.app_card`.
- The mirror pull requests in RealDose and kyaloon-app (section 7).
- Prompt text.

## 2. How a display call reaches the app today

Each part below exists. Release 5 reuses all of them and adds no mechanism.

| Part | What it does | What release 5 takes |
|---|---|---|
| `displayTool(name, input)` in `CAPABILITY_CONTRACTS` | Gives a tool the role `display`, the continuation `ack_only` and the projection `card` | One new row |
| `displayInput(shape)` | A strict object with the 32 KiB input cap | The card schema |
| `validateToolInput(name, input)` | Parses an input with the schema of its row | The card check before a send |
| `checkCall` (`src/llm/validate-call.ts`) | Refuses a model call to a name that `TOOL_SPECS` does not offer (`unoffered_tool`) | Keeps the model from a direct card |
| `planBatch`, then `deliverBatch` (`src/llm/tool_loop.ts`) | Sends a display call as a `tool_use` frame, then closes it `ack_only` | No change (`build.worker_tools`) |
| `AgentToolUseFrame` | On a negotiated socket, a live `tool_use` names a display or human row and passes its input schema | Accepts the card by its row |
| `projectPublicContent` (`src/wire/public-content.ts`) | Keeps a display `tool_use` in public history | No change |
| app `RENDER_TOOL_MAP` (`kyaloon-app/src/lib/chat/history-decode.ts`) | Turns a known display name into a card. History replay skips an unknown name. A live `tool_use` frame with an unknown name shows "Unsupported content type." (section 7). | `build.app_card` adds one entry |

```mermaid
flowchart LR
  M["Model: publish_answer"] --> G["gateAnswer (code)"]
  G --> J["Jev picks blocks"]
  J --> W["withBlocks: the card"]
  W --> V["validateToolInput('render_answer_card')"]
  V --> D["tool_use frame to the app"]
  D --> A["app: RENDER_TOOL_MAP"]
```

Code builds the card and sends it. The model never calls `render_answer_card`.

### 2.1 What the app shows from the card

The app follows `render_products`. It gets the name, the brand and the image of each product by `product_id`, through its existing product fetch.

The price, the lane, the health results and the claims of an item are gated values. The app shows them from the card only, never from its own fetch. A fetched price can differ from the gated price, and the gate checked the card values (coordinator ruling, 2026-10-15).

## 3. Decisions made in this spec

Each decision has its reason and the rejected option. The coordinator confirmed R1, R3 and R6 on 2026-10-15.

| ID | Decision | Reason | Rejected |
|---|---|---|---|
| R1 | The row is `render_answer_card`, and its input schema is `RenderAnswerCardInput`. | The unified product rendering design replaces the `show_product_*` tools with `render_products`. The new name follows that tool. | `show_answer_card` |
| R2 | `TOOL_SPECS` does not offer `render_answer_card`. Code sends the card after the gate. | The gate checks every claim before the card goes out. A model call would skip the gate. `checkCall` refuses an unoffered name. | A tool that the model can call |
| R3 | A claim carries `comparator` as well as `attribute`, `label`, `value` and `unit`. The RealDose spec `AnswerCard` takes the same field. | `src/answer` writes each claim from its fact, and a fact has a comparator. "At least 25 g" and "25 g" are different claims. Without the comparator, the app shows "25 g" for both. | The four claim fields of the first `AnswerCard` sketch |
| R4 | `src/answer` matches the contract. A type test locks the two: `AnswerCard` without its brands is exactly `RenderAnswerCardInput`. | `AnswerCard` is built from the types that the gate copies. So the test also fails when one of those types changes the card. | Derive `AnswerCard` from the contract (section 3.1) |
| R5 | The value rules copy `src/answer`. They take its ID patterns and its value shapes. A headline, a note, a claim label and a left-out reason are each one line of 1..200 units. A card has at most 3 notes and 5 items, and an item has at most 8 claims. | The contract must accept every card that the gate builds. A test parses real gate output. | Wider or narrower rules |
| R6 | The schema holds three structural item rules. The ranks are 1 to n in order. A product occurs once. An attribute occurs once in the claims of an item. The semantic rules stay in the gate: a claim must be a fact on its card, and each number must be a stored value. | The app orders items by rank, keys items by product and keys claims by attribute. The contract holds the structural rules for every producer. The semantic rules need the stored result, which only the gate has. | No item rules, all rules in the contract, or a new invariant ID |
| R7 | `paise` is an integer of 0..100,000,000. `age_h` is a number of at least 0, or null. A left-out `count` is an integer of at least 1. | Node 06 spec 4 limits INR to 0..1,000,000. A reason with no product left out is not a left-out reason. | No upper bound on `paise` |
| R8 | The row has the release tag `chat_v1`. | The card is ordinary chat, not buying. A per-run flag (`build.worker_tools`) turns the new path on, not contract negotiation. | A new release tag |
| R9 | No new invariant. `INVARIANTS` stays `I01` to `I17`. | Every rule of the card is inside one object. | A card invariant |

### 3.1 Design it twice: how `src/answer` keeps the wire shape

Two designs keep the contract as the one wire shape.

| | A: derive | B: match, locked by an exact type test |
|---|---|---|
| What changes | `src/answer/types.ts` sets `AnswerCard = RenderAnswerCardInput` | `src/answer` keeps its types. A test asserts that `Plain<AnswerCard>` equals `Plain<RenderAnswerCardInput>`. |
| Brands | The card type loses `ProductId`, `BlockId` and `Paise`, or the contract takes the brands and the value shapes | No change |
| An extra optional key in `CardFact` or `Price` | Compiles. TypeScript does not check extra keys in a spread or a copied object. The runtime refusal comes at the send. | Fails `pnpm typecheck` |
| A wider union, such as a new lane | Fails `pnpm typecheck` | Fails `pnpm typecheck` |
| Change to pull request #44 | Types and `withBlocks` change | None |

B wins. `Plain<T>` removes the zod brands and the `undefined` that zod adds to an optional key. The two types must then be identical. During design, a draft schema got an extra optional claim key, and then a wider lane. B failed `pnpm typecheck` on each change.

A second test parses the real output of `gateAnswer` with `withBlocks`, and of `fallbackAnswer`, with the contract schema. It catches a value that the type test cannot see, such as a field that the gate adds by mistake.

## 4. The schema

```typescript
type AnswerClaim = { attribute: AttributeCode; label: string /* one line, 1..200 */; unit?: UnitCode } & (
  | { comparator: 'eq'; value: AmountValue | RatioValue | SpanValue | FlagValue | StepValue | ChoiceValue }
  | { comparator: 'gte' | 'lte' | 'gt' | 'lt'; value: AmountValue | RatioValue | SpanValue }
  | { comparator: 'between'; value: RangeValue }
);

type AmountValue = { shape: 'amount'; num: number; unit: UnitCode };
type RangeValue = { shape: 'range'; low?: number; high?: number; unit: UnitCode };   // low, high or both. low <= high.
type RatioValue = { shape: 'ratio'; a: number; b: number /* > 0 */ };
type SpanValue = { shape: 'span'; days: number /* >= 0 */ };
type FlagValue = { shape: 'flag'; on: boolean };
type ChoiceValue =
  | { shape: 'choice'; code: ValueCode; of: ValueCode }
  | { shape: 'choice'; codes: ValueCode[] /* 1..20 */; of: ValueCode };
type StepValue = { shape: 'step'; scale: ValueCode; step: ValueCode };

type RenderAnswerCardInput = {
  find_id: FindId;
  outcome: 'matches' | 'no_fit' | 'unknown' | 'unresolved_identity' | 'failure';
  headline: string;                    // one line, 1..200
  items: {                             // 0..5
    product_id: ProductId;
    rank: number;                      // integer 1..5, the position plus 1
    lane: 'match' | 'unknown' | 'weak';
    price: { paise: number; status: 'ok' | 'stale' | 'unresolved' | 'delisted'; age_h: number | null } | null;
    health: { population: Population; result: 'caution' | 'passes' | 'not_assessed' }[];
    claims: AnswerClaim[];             // 0..8, one per attribute
    block: BlockId | null;
  }[];
  left_out: { reason: string /* one line, 1..200 */; count: number /* integer >= 1 */ }[];
  notes: string[];                     // 0..3, each one line of 1..200
};
```

The patterns come from `src/answer/schema.ts`:

| Name | Pattern |
|---|---|
| `ProductId`, `BlockId` | `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` |
| `FindId` | `^[A-Za-z0-9_-]{1,64}$` |
| `AttributeCode` | `^[a-z][a-z0-9_]{0,63}$` |
| `UnitCode` | `^[!-~]{1,16}$` |
| `Population` | `^[a-z][a-z0-9_-]{0,63}$` |
| `ValueCode` (choice and step codes, scales, vocabularies) | `^[a-z0-9][a-z0-9+._-]{0,63}$` |

A `label` and a `reason` are one non-blank line of 1..200 units, as the headline is. A line has no control character, no U+2028 and no U+2029. The `health` and `left_out` lists have no count limit of their own. The 32 KiB input cap limits them.

The claim has the three branches of `stated()` in `src/answer/stored.ts`. The comparator selects the branch. The branches are `eq`, an order (`gte`, `lte`, `gt` or `lt`) and `between`. The type lock of R4 needs the same branches on both sides. Because the comparator selects one branch, an error in a value reports at the value, not at the claim.

The schema registers one name, `RenderAnswerCardInput`. Its parts are not exported, so they need no fixtures of their own.

## 5. Notes for the producer (`build.worker_tools`)

- Build the card with `gateAnswer`, Jev, then `withBlocks`, or with `fallbackAnswer`.
- Log each error in `dropped` of the gate result. The gate parses its card with the contract. It leaves out each claim, price or left-out entry that the contract refuses, and returns the errors in `dropped`. So one bad stored value cannot stop the card or the fallback. A left-out entry with the count 0 is one of these.
- The gate clamps `age_h` at 0. A database clock ahead of the Worker clock gives a small negative age.
- Check the finished card with `parseAnswerCard(card)` before the send.
- Send it as a `tool_use` block with the name `render_answer_card` and the card as `input`.

## 6. Fixtures

The fixtures go in `src/contracts/examples/tool-inputs.json`.

| Fixture | Expected |
|---|---|
| A card with two items, a price, claims, a block and counts left out | Accepted |
| A `no_fit` card with no items | Accepted |
| An item with eight claims, one for each value form | Accepted |
| No `outcome` | `shape.RenderAnswerCardInput.outcome` at `/outcome` |
| The lane `excluded` | `shape.RenderAnswerCardInput.items.lane` at `/items/0/lane` |
| A claim with no `attribute` | `shape.RenderAnswerCardInput.items.claims.attribute` at `/items/0/claims/0/attribute` |
| Ranks 1 and 3 | `shape.RenderAnswerCardInput.items.rank` at `/items/1/rank` |
| One product twice | `shape.RenderAnswerCardInput.items.product_id` at `/items/1/product_id` |
| One attribute twice in an item | `shape.RenderAnswerCardInput.items.claims.attribute` at `/items/0/claims/1/attribute` |
| A range with `low` above `high` | `shape.RenderAnswerCardInput.items.claims.value` at `/items/0/claims/0/value` |
| Six items | `shape.RenderAnswerCardInput.items` at `/items` |
| An `eq` claim with the choice code `Isolate` | `shape.RenderAnswerCardInput.items.claims.value.code` at `/items/0/claims/0/value/code` |
| A claim label with a line break | `shape.RenderAnswerCardInput.items.claims.label` at `/items/0/claims/0/label` |
| A blank left-out reason | `shape.RenderAnswerCardInput.left_out.reason` at `/left_out/0/reason` |

## 7. Release and adoption

1. kyaloonAI: commit the authored inputs, run `pnpm contracts:generate -- --source-commit <input-sha>`, and commit the generated files (node 06 spec 3.3). C1, C2, C3 and C5 pass. The pull request has the base `rohan/answer-engine-core` (#44), so its diff shows release 5 only. After #44 merges, the coordinator changes the base to `staging`.

2. RealDose: run `pnpm contracts:sync -- --source-ref <release-sha> --realdose <checkout> --write` from kyaloonAI. Pin `AGENT_CONTRACTS_RELEASE` in `.github/workflows/agent-contracts.yml`. RealDose reads no answer card.

3. kyaloon-app: sync the mirror in the same way with `--app <checkout>`, and pin the release. `build.app_card` adds `render_answer_card` to `RENDER_TOOL_MAP` and draws the card as section 2.1 says.

4. The Worker can deploy release 5 at once, because nothing sends a card yet. The unit `build.worker_tools` sends the card behind a per-run flag. The flag stays off until the app draws the card (`build.app_card`).

An old app does not skip a live card. It shows "Unsupported content type." in its place. On kyaloon-app `main` (`fdb9f79`), `src/lib/chat/stream/worker-frames.ts` turns every live `tool_use` frame into a render event. The default case of `src/components/chat/ChatScreen.tsx` prints that text for an unknown name. Only history replay skips an unknown name (`isRenderTool` in `src/lib/chat/history-decode.ts`).

Rollback: pin release 4 again in all three repos. No stored history holds a card until `build.worker_tools` sends one.

## 8. Acceptance

- `RenderAnswerCardInput` and its `CAPABILITY_CONTRACTS` row exist, and every fixture of section 6 passes C2.
- The type test of R4 passes, and it fails when either side changes.
- The real gate and fallback cards pass the contract schema.
- `pnpm typecheck`, `pnpm test` and `pnpm contracts:check` exit 0.
- The RealDose and kyaloon-app C4 jobs pass on the new release (follow-up pull requests).
