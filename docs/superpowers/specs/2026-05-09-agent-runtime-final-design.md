# Agent Runtime Final Design

**Date:** 2026-05-09
**Status:** Final proposal, ready for implementation planning
**Repo:** `kyaloonAI`
**Scope:** Replacement model for the LLM/tool orchestration layer in the Cloudflare Worker migration.
**Supersedes:** The LLM orchestration portions of `2026-05-04-llm-layer-design.md` if accepted.
**Related proxy spec:** RealDose repo, `docs/superpowers/specs/2026-05-09-realdose-proxy-ws-lanes-design.md`

---

## 1. Executive Summary

The current Worker LLM layer is too centered on `chat_state`, `active_lane`, and "one action per turn." Those concepts were useful during Lambda parity work, but they now distort the assistant. The model ends up maintaining slots and satisfying lane rules instead of reasoning directly over the user request, available product data, safety constraints, and UI capabilities.

The final architecture keeps the good platform choices:

- ChatDO per chat.
- UserDO per user.
- SQLite-backed message history and durable scheduling.
- WebSocket streaming and reconnect replay.
- RealDose proxy participation for product data and frontend UI.

But it changes the agent model:

- A **client event** is one inbound frame from the client/proxy.
- An **agent run** is the server-side execution created by a user-originated input or by resuming a paused user-input flow.
- A **model iteration** is one LLM call inside an agent run.
- A **tool step** is one capability call emitted by the model and handled by runtime.
- A **conversation turn** is a UX concept, not the persistence primitive.

The runtime should avoid using "turn" generically in implementation names. Use `client_event_id`, `agent_run_id`, `model_iteration`, and `tool_use_id` where possible. The existing `turn_id` field can remain during compatibility work, but new code should treat it as a client event id unless explicitly renamed.

The biggest semantic change:

> Product queries are in-run data capabilities, even if they travel over the same WebSocket through the RealDose proxy. They should not end the agent run. They should still emit progress to the frontend.

Human-input UI is different:

> Human-input tools pause the agent run because they require unbounded user agency.

Display UI is also different:

> Display effects are user-visible output effects. They normally complete the run and should not force another model call.

The same WebSocket can carry all of these things. The transport is not the semantics. The protocol must make logical lanes explicit.

---

## 2. Final Decisions

1. **Do not introduce a separate transport for product tools in the first implementation.** Keep the existing Worker <-> RealDose proxy WebSocket path, but treat it as a multiplexed transport with logical lanes.

2. **Split tool semantics from executor location.** A capability has both a `kind` and an `executor`.

   ```ts
   type CapabilityKind =
     | 'context_read'
     | 'memory_write'
     | 'data_query'
     | 'display_effect'
     | 'human_input';

   type CapabilityExecutor =
     | 'worker'
     | 'user_do'
     | 'ai_search'
     | 'proxy'
     | 'frontend';
   ```

3. **Product tools are `data_query` capabilities with `executor: 'proxy'` and `progress_visible: true`.**

   This includes:

   - `search_products`
   - `get_product_detail`
   - `compare_products`

4. **Render tools are `display_effect` capabilities with `executor: 'frontend'`.**

   This includes:

   - `show_product_recommendations`
   - `show_product_detail`
   - `show_product_comparison`
   - `show_supplement_suggestions`

5. **MCQ/user-input tools are `human_input` capabilities with `executor: 'frontend'`.**

   This includes:

   - `show_multiple_choice_questions`

6. **The global one-action-per-turn prompt rule is removed.**

   The scheduler enforces category constraints in code:

   - non-blocking context/data/memory tools can continue the run,
   - display effects normally complete the run,
   - human input pauses the run,
   - invalid mixes are normalized or returned as tool errors.

7. **`chat_state` is demoted to optional memory/context.**

   No default `active_lane`. No default "update state first." State can run in modes:

   - `full_legacy`
   - `summary`
   - `shadow`
   - `off`

8. **The final implementation unit is `runAgentRun`, not a standalone "model loop" service.**

   `runAgentRun` owns prompt building, model calls, tool handling, persistence, and run outcome.

---

## 3. Terminology

### 3.1 Client Event

A **client event** is one inbound message from outside ChatDO.

Examples:

- user text message,
- proxy tool result,
- MCQ answer,
- render/display ack,
- resume request.

Client events need idempotency. Existing code uses `turn_id` for some of these. Future code should prefer `client_event_id`.

### 3.2 Agent Run

An **agent run** is the server-side execution that begins from a user-originated input or a human-input response and continues until a stable outcome.

Stable outcomes:

- completed with text,
- completed with display,
- paused waiting for human input,
- failed,
- iteration cap reached.

An agent run may contain multiple model iterations and tool steps.

### 3.3 Model Iteration

A **model iteration** is one call to Kimi/Workers AI.

Example:

```text
iteration 1: model asks to search_products
iteration 2: model receives products and emits display recommendation
```

### 3.4 Tool Step

A **tool step** is one model-emitted capability call handled by runtime.

Tool steps are not automatically user turns. Product search is a tool step. Safety lookup is a tool step. MCQ is a tool step that creates an interrupt.

### 3.5 Human Interrupt

A **human interrupt** is durable state saying the agent run is waiting for user input.

It is not a normal in-run data result. It can wait indefinitely.

### 3.6 Conversation Turn

A **conversation turn** is what the user perceives in the chat UI. It is useful for product thinking, but it is too fuzzy for backend invariants.

Do not use "conversation turn" as a database key or scheduler primitive.

---

## 4. Runtime Component Model

```mermaid
flowchart TB
  Scheduler["TurnScheduler\nclaims pending agent runs\nmarks completed/paused/failed"]
  Runner["runAgentRun\nactual execution loop"]
  Registry["CapabilityRegistry\nwhat tools exist + how each behaves"]
  Prompt["PromptBuilder\nhistory + context + enabled capabilities"]
  Context["ContextBuilder\nprofile + memory + retrieval snippets"]
  Model["ModelClient\nKimi call + stream parser"]
  Handler["handleToolCalls\ninside runAgentRun"]
  Store["ChatStore\nmessages, agent_runs, interrupts, memory"]
  External["External executors\nProxy, UserDO, AI Search, Frontend"]

  Scheduler --> Runner
  Runner --> Store
  Runner --> Registry
  Runner --> Context
  Context --> Store
  Context --> External
  Runner --> Prompt
  Prompt --> Registry
  Prompt --> Context
  Runner --> Model
  Model --> Runner
  Runner --> Handler
  Handler --> Registry
  Handler --> Store
  Handler --> External
  Handler --> Runner
  Runner --> Scheduler
```

Important: `handleToolCalls` is not a separate architecture layer. It is part of `runAgentRun`. It is factored only so the code remains understandable.

The actual execution shape is:

```ts
async function runAgentRun(run: AgentRun): Promise<AgentRunOutcome> {
  for (let iteration = 1; iteration <= ITERATION_CAP; iteration++) {
    const capabilitySet = registry.snapshot(makeTurnContext(run));
    const context = await buildContextBundle(run, capabilitySet);
    const prompt = buildPrompt({
      history: store.listMessages(run.chat_id),
      context,
      capabilities: capabilitySet,
    });

    const modelOutput = await modelClient.streamCompletion(prompt, capabilitySet.tools);
    store.persistAssistantOutput(modelOutput);

    if (modelOutput.toolCalls.length === 0) {
      return { kind: 'completed' };
    }

    const toolOutcome = await handleToolCalls(modelOutput.toolCalls, {
      run,
      capabilitySet,
      store,
      executors,
    });

    if (toolOutcome.kind === 'continue') {
      store.persistToolResults(toolOutcome.results);
      continue;
    }

    if (toolOutcome.kind === 'displayed') {
      store.persistDisplayReceipts(toolOutcome.receipts);
      return { kind: 'completed' };
    }

    if (toolOutcome.kind === 'waiting_human_input') {
      store.persistInterrupt(toolOutcome.interrupt);
      return { kind: 'paused', reason: 'human_input' };
    }

    if (toolOutcome.kind === 'failed') {
      return { kind: 'failed', error: toolOutcome.error };
    }
  }

  return { kind: 'failed', error: 'iteration_cap_reached' };
}
```

---

## 5. Capability Model

### 5.1 Capability Definition

```ts
export interface CapabilityDefinition<Input = unknown, Output = unknown> {
  name: string;
  kind: CapabilityKind;
  executor: CapabilityExecutor;
  progress_visible?: boolean;
  schema: JsonSchema;
  description: string;
  prompt_hint?: string;
  idempotency: 'read_only' | 'idempotent_write' | 'non_idempotent';
  parallelism: 'parallel_ok' | 'serialize_by_tool' | 'serialize_by_run';
  availability(ctx: CapabilityContext): CapabilityAvailability;
  summarizeResult?: (output: Output) => ContentBlock[];
}
```

The key is that `kind` and `executor` are separate.

Examples:

```ts
{
  name: 'search_products',
  kind: 'data_query',
  executor: 'proxy',
  progress_visible: true,
}

{
  name: 'show_product_recommendations',
  kind: 'display_effect',
  executor: 'frontend',
}

{
  name: 'show_multiple_choice_questions',
  kind: 'human_input',
  executor: 'frontend',
}
```

### 5.2 Registry Snapshot

The registry snapshot is built per model iteration:

```ts
const capabilitySet = registry.snapshot({
  chat_id,
  user_id,
  env,
  feature_flags,
  memory_mode,
  proxy_capabilities,
  pending_interrupt,
});
```

It returns:

- model tool schemas,
- generated capability instructions,
- routing metadata,
- disabled capability reasons,
- `capability_set_hash` for logs.

The prompt and the tool schema must come from the same snapshot. If a tool is disabled, the model must not see instructions telling it to use that tool.

### 5.3 Capability Kinds

| Kind | Examples | Continue model run? | Pauses run? | User-visible? |
|---|---|---:|---:|---:|
| `context_read` | `get_user_profile`, `get_conversation_memory` | yes | no | no |
| `memory_write` | `stage_profile_candidate`, `remember_preference` | yes | no | no |
| `data_query` | `search_products`, `lookup_safety` | yes | no | optional progress |
| `display_effect` | `show_product_recommendations` | usually no | no | yes |
| `human_input` | `show_multiple_choice_questions` | no | yes | yes |

---

## 6. Logical WebSocket Lanes

The Worker and RealDose proxy can use one physical WebSocket while separating logical lanes.

```mermaid
flowchart LR
  WS["One Worker <-> Proxy WS"] --> Assistant["assistant_stream lane"]
  WS --> ToolRPC["tool_rpc lane"]
  WS --> UI["ui_effect lane"]
  WS --> Human["human_interrupt lane"]

  Assistant --> AFrames["turn_begin, delta, block_end, turn_end"]
  ToolRPC --> TFrames["tool_call, tool_progress, tool_result"]
  UI --> UFrames["display, display_ack"]
  Human --> HFrames["interrupt, interrupt_response"]
```

### 6.1 Assistant Stream Lane

Carries model text/thinking and run framing:

- `turn_begin`
- `delta`
- `block_end`
- `turn_end`
- `error`

This is the user-visible assistant stream.

### 6.2 Tool RPC Lane

Carries automatic tool execution through the proxy:

- `tool_call`
- `tool_progress`
- `tool_result`

Product tools use this lane.

Important: tool RPC does not end the agent run. It is just an async data step.

### 6.3 UI Effect Lane

Carries display effects:

- `display`
- compatibility `tool_use` for `show_*`
- `display_ack`
- compatibility `render_ack`

Display effects normally complete the run after being emitted.

### 6.4 Human Interrupt Lane

Carries user-input requests:

- `interrupt`
- compatibility `tool_use` for `show_multiple_choice_questions`
- `interrupt_response`
- compatibility `tool_result`

Human input pauses the run.

---

## 7. Product Query Flow

Product query stays over the same WS transport for now. The proxy can still inform the frontend that product search is happening. That UX should be preserved.

```mermaid
sequenceDiagram
  participant U as User
  participant C as ChatDO
  participant M as Model
  participant P as RealDose Proxy
  participant DB as Product DB
  participant F as Frontend

  U->>C: user_msg "creatine under 1500, vegetarian"
  C->>M: model iteration 1
  M-->>C: tool_call search_products
  C-->>P: tool_rpc search_products
  P-->>F: tool_progress "Going through products"
  P->>DB: query llm_products
  DB-->>P: product rows
  P-->>F: tool_progress "Found matching products"
  P-->>C: tool_result products
  C->>M: model iteration 2 with products
  M-->>C: text + display_effect show_product_recommendations
  C-->>F: display product cards
  C->>C: record display receipt
  C-->>U: turn_end
```

This is the desired result:

- The user sees progress.
- Product search remains tied to the active run.
- Product search does not become a new user turn.
- The model gets product data before selecting final display output.

---

## 8. Human Input Flow

Human input is different because it requires user agency and may wait indefinitely.

```mermaid
sequenceDiagram
  participant U as User
  participant C as ChatDO
  participant M as Model
  participant F as Frontend

  U->>C: user_msg "I need help sleeping"
  C->>M: model iteration
  M-->>C: human_input show_multiple_choice_questions
  C->>C: persist interrupt waiting_human_input
  C-->>F: interrupt MCQ
  C-->>U: turn_end or interrupt boundary
  U->>F: selects options
  F->>C: interrupt_response
  C->>C: resolve interrupt, create resumed agent run
  C->>M: model iteration with answer
  M-->>C: continue recommendation flow
```

The runtime should not treat all pending frontend work as `tool_pending`. Only human input should create a blocking pause by default.

If the user types a normal message while an interrupt is pending, policy should be explicit:

- If it clearly answers the interrupt, resolve it.
- If it changes topic, cancel or supersede the interrupt.
- If ambiguous, ask a clarifying plain-text question.

Do not blindly reject with `tool_pending` unless the state is genuinely unsafe to continue.

---

## 9. Display Effect Flow

Display effects render UI but do not require user input.

```mermaid
sequenceDiagram
  participant C as ChatDO
  participant F as Frontend
  participant S as Store

  C-->>F: display show_product_recommendations
  F-->>C: display_ack/render_ack
  C->>S: persist display receipt
  C->>S: record products shown
  C-->>F: turn_end
```

The display receipt is not a model-visible tool result by default. It is runtime bookkeeping.

The model should not have to call `update_chat_state({ shown_product_ids })`. The runtime can infer shown products from the display effect payload.

---

## 10. State And Memory

### 10.1 Problem With Current `chat_state`

Current `chat_state` combines:

- user goal,
- category focus,
- constraints,
- asked questions,
- shown products,
- pending profile updates,
- scratch notes,
- lane derivation.

That makes it too powerful. It becomes a controller, not a memory aid.

### 10.2 New Memory Modes

| Mode | Model sees | Writes happen? | Use |
|---|---|---:|---|
| `full_legacy` | structured legacy state, including legacy `active_lane` only when compatibility flag is enabled | yes | compatibility |
| `summary` | compact natural-language memory bundle | yes | target default |
| `shadow` | nothing from memory | yes | measure extraction only |
| `off` | nothing from memory | no | clean baseline |

The final default should be `summary`, not `full_legacy`.

### 10.3 Memory Bundle

```ts
interface ConversationMemoryBundle {
  user_goal?: string;
  discussed_categories: string[];
  explicit_constraints: Array<{ key: string; value: string; source_seq: number }>;
  safety_relevant_facts: Array<{ fact: string; source: 'user' | 'profile' }>;
  products_shown: Array<{ product_id: string; seq: number; reason?: string }>;
  unresolved_questions: string[];
  summary_text: string;
}
```

This is advisory context. It does not dictate a lane.

### 10.4 Post-Run Memory Extraction

Routine memory maintenance should not consume visible model iterations. The runtime can update memory after completion:

- deterministic receipts for products shown,
- deterministic extraction from display payloads,
- optional summarizer for conversation memory,
- optional profile candidate extraction.

This avoids the "update state first" loop.

---

## 11. Prompt Design

The prompt should be composed, not monolithic.

```mermaid
flowchart LR
  Core["Core assistant role"] --> Prompt
  Safety["Safety policy"] --> Prompt
  History["Conversation history"] --> Prompt
  Memory["Memory/profile context"] --> Prompt
  Capabilities["Enabled capability section"] --> Prompt
  Runtime["Runtime hints/errors"] --> Prompt
  Prompt["PromptBuilder output"] --> Model["ModelClient"]
```

Remove default lane text:

```text
active_lane: novice|narrowing|search
```

Remove default procedural rule:

```text
Update chat_state FIRST, then emit frontend call next iteration.
```

Replace with:

```text
Use available capabilities when they help the user. Do not call unavailable capabilities. Do not ask questions only to fill memory. Do not delay useful visible help only to maintain internal state.
```

Capability instructions are generated from the registry snapshot.

Example:

```text
Available capabilities:
- search_products: proxy-executed product lookup. Progress may be shown to the user. Returns compact product candidates to you.
- show_product_recommendations: display selected product IDs as cards. This usually completes the response.
- show_multiple_choice_questions: ask the user to choose structured options. This pauses the run until the user answers.
```

---

## 12. Persistence Model

The existing `messages` and `turn_runs` tables can support the first version, but naming and future schema should get clearer.

### 12.1 Recommended Concepts

```ts
interface AgentRun {
  agent_run_id: string;
  initial_client_event_id: string;
  user_id: string;
  chat_id: string;
  status: 'pending' | 'running' | 'completed' | 'waiting_human_input' | 'failed';
  pending_interrupt_id: string | null;
  created_at: number;
  updated_at: number;
}

interface ToolStep {
  tool_use_id: string;
  agent_run_id: string;
  name: string;
  kind: CapabilityKind;
  executor: CapabilityExecutor;
  status: 'pending' | 'running' | 'completed' | 'failed';
  input_json: string;
  output_json: string | null;
}

interface HumanInterrupt {
  interrupt_id: string;
  agent_run_id: string;
  tool_use_id: string;
  status: 'waiting' | 'answered' | 'cancelled' | 'expired';
  payload_json: string;
  response_json: string | null;
}
```

First implementation can map this onto existing `turn_runs` and `messages`, but the conceptual model should be explicit.

### 12.2 Compatibility With Existing `turn_id`

Existing frames use `turn_id`. During migration:

- For `user_msg`, `turn_id` is the initial client event id.
- For automatic proxy `tool_result`, do not treat `turn_id` as a new agent run if it is answering an in-run data query.
- For human-input response, `turn_id` can create a resumed agent run.

Longer term, rename:

- `turn_id` -> `client_event_id`
- add `agent_run_id`
- keep `tool_use_id`

---

## 13. Error Handling

### 13.1 Disabled Capability

If the model calls a disabled capability:

1. Persist a tool error.
2. Re-run once with a clear message that the capability is unavailable.
3. If repeated, complete with a user-safe fallback or fail with `capability_unavailable`.

### 13.2 Proxy Data Tool Failure

If `search_products` fails:

- proxy sends `tool_result` with `is_error`,
- Worker feeds the error to the model,
- model can retry with broader filters or explain fallback,
- proxy still shows progress/error state to frontend.

### 13.3 Display Ack Missing

Display ack is useful for receipts but should not deadlock the run forever. If frontend does not ack:

- persist display emitted,
- complete run after timeout or immediately depending on desired UX,
- log missing ack.

### 13.4 Human Input Timeout

Human input can wait indefinitely, but debugger and cleanup should support expiry:

- optional expiry per interrupt,
- explicit cancel/supersede on new user text,
- no LLM resource held while waiting.

---

## 14. Migration Plan

### Phase 1: Registry Around Existing Tools

- Add capability definitions for all existing tools.
- Generate current tool specs from registry.
- Keep current behavior.
- Add tests proving schema parity.

### Phase 2: Logical Categories

- Classify product tools as `data_query`.
- Classify render tools as `display_effect`.
- Classify MCQ as `human_input`.
- Keep existing WS frame names for compatibility.
- Add internal routing based on category.

### Phase 3: Product Search As In-Run Data Query

- Worker sends product tool call to proxy.
- Proxy emits progress to frontend.
- Proxy returns result to Worker.
- Worker continues same agent run and makes the next model call.
- Product query no longer marks the run as waiting for user input.

### Phase 4: Prompt And State Realignment

- Introduce prompt builder.
- Generate capability prompt section.
- Add memory modes.
- Remove `active_lane` by default.
- Remove "update state first" by default.

### Phase 5: Human Interrupt Rows

- Add explicit interrupt persistence.
- Treat MCQ as waiting human input.
- Define cancel/supersede behavior for new user text.

### Phase 6: Optional V2 Frames

Once semantics are stable, add explicit frame names:

- `tool_call`
- `tool_progress`
- `tool_result`
- `display`
- `display_ack`
- `interrupt`
- `interrupt_response`

Until then, keep compatibility with current `tool_use`, `render_ack`, and `tool_result`.

---

## 15. Testing And Evaluation

### 15.1 Unit Tests

- Registry excludes disabled tools.
- Prompt builder does not mention disabled tools.
- Product tools are classified as `data_query`.
- Display tools are classified as `display_effect`.
- MCQ is classified as `human_input`.
- Display effect does not create waiting-human state.
- Product data result continues the same agent run.
- Human input pauses the run.
- Memory mode `off` removes state tools and state injection.

### 15.2 Integration Tests

1. **Product recommendation direct ask**
   - User: "creatine under 1500, vegetarian"
   - Expected: product search progress, product result fed back to model, recommendation display, no MCQ unless safety requires.

2. **MCQ flow**
   - User: "help me sleep"
   - Expected: MCQ interrupt, run paused, user answer resumes run.

3. **Display-only behavior**
   - Display card emitted.
   - New user message is accepted after display.
   - No generic `tool_pending` rejection.

4. **Disable product tools**
   - Product tools absent from prompt/tool schema.
   - Model gives text fallback.

5. **Disable chat state**
   - No state tools exposed.
   - No `active_lane`.
   - Conversation still works.

### 15.3 Evaluation Metrics

- visible helpfulness per model iteration,
- number of hidden state-maintenance iterations,
- product relevance,
- safety appropriateness,
- repeated question rate,
- disabled capability call rate,
- average time to first user-visible progress,
- average time to final display.

---

## 16. Open Decisions

1. Should free-text user messages resolve pending MCQs automatically, or only structured frontend responses?
2. Should display effects always complete the run, or can selected displays continue into another model iteration?
3. When should `turn_id` be renamed to `client_event_id` in the wire contract?
4. Should product data eventually move from proxy execution to a Worker-side product service/MCP-style call?
5. Should memory `summary` become the default immediately, or should `shadow` run first?

None of these block the first implementation phases.

---

## 17. Final Target

The final target is a runtime where:

- the model reasons over conversation and capabilities,
- product search can show progress without becoming a turn boundary,
- MCQs and forms are explicit human interrupts,
- display tools render UI without blocking the next user message,
- state is helpful context instead of control policy,
- tools can be added, disabled, or moved between executors without rewriting the whole turn runner.

That is the architecture we should build toward.
