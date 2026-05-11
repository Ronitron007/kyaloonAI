# Capability-Oriented Agent Architecture Design

**Date:** 2026-05-09
**Status:** Superseded draft
**Repo:** `kyaloonAI`
**Scope:** Proposed replacement architecture for the current Plan 3 LLM/tool orchestration model.
**Authoritative relationship:** Superseded by `2026-05-09-agent-runtime-final-design.md` and the RealDose repo's `docs/superpowers/specs/2026-05-09-realdose-proxy-ws-lanes-design.md`. This file remains as exploration history only.

---

## 1. Executive Thesis

The current Worker LLM layer is technically coherent but conceptually pointed in the wrong direction. It treats `chat_state`, `active_lane`, and "one action per turn" as the architecture's organizing center. That made sense as Lambda parity work: the first goal was to preserve behavior while moving from HTTP Bedrock Lambda to WebSocket Durable Objects. It is not the right long-term model for a high-quality supplement consultation agent.

The better model is:

> The LLM is the reasoning center. Tools are pluggable capabilities. State is auxiliary context. Human-input UI is an explicit interrupt. Display UI is a presentation effect. Data tools are lookup capabilities. The turn scheduler coordinates these categories but does not force the model through a rigid lane machine.

In the current design, `chat_state` does too much. It stores facts, tracks questions, drives lane selection, gates product search, and indirectly dictates the prompt policy. Because the prompt instructs the model to update chat state before doing visible work, the LLM is rewarded for maintaining slots instead of solving the user's task. That is the root of the "agent substituted recommending supplements with filling chat_state" failure mode. Once `active_lane` is injected into every request, the state machine becomes more authoritative than the user's actual conversation.

The proposed architecture keeps the good parts of the existing migration:

- ChatDO per chat for concurrency, hibernation, and per-chat history.
- UserDO per user for durable profile, chat index, and throttle.
- SQLite-backed `turn_runs` for resumable scheduling.
- WebSocket streaming with replay by monotonic `seq`.
- RealDose proxy as the product-data and frontend bridge where appropriate.
- Typed content blocks at the LLM boundary.

But it changes the mental model:

- Replace hardcoded tool arrays with a `CapabilityRegistry`.
- Replace "internal vs frontend" as the primary distinction with execution categories: `context`, `memory_write`, `data`, `display`, `human_input`, and `debug`.
- Replace global one-action-per-turn with category-specific orchestration rules.
- Replace `active_lane` with advisory context summaries and optional policy hints.
- Replace tool-result-as-everything with explicit outcomes: continue, emit display, pause for human input, complete, fail.
- Replace prompt text that names every tool forever with generated capability instructions based on the enabled registry for that turn.
- Make every tool family removable by config without changing the scheduler, translator, or prompt core.

This is not a call to delete state or tools. It is a call to demote them into their proper roles. The system should still remember what products were shown, what constraints the user mentioned, and which health facts require caution. It should still render MCQs and product cards. It should still search products and RAG. The difference is that these are capabilities the agent can use when useful, not a second hidden product manager steering the chat through slots.

The target property is simple:

> Removing `chat_state`, product search, user profile writes, RAG, MCQs, or render tools should be a registry/config change, not a refactor of the whole LLM loop.

---

## 2. Research Inputs And Lessons

This proposal is informed by the current repo, the RealDose proxy contract, and current public agent/tool design patterns.

### 2.1 Local System Inputs

Required local docs and code reviewed:

- Master Cloudflare migration spec: `docs/superpowers/specs/2026-05-01-cloudflare-migration-design.md`
- LLM layer spec: `docs/superpowers/specs/2026-05-04-llm-layer-design.md`
- Data layer spec: `docs/superpowers/specs/2026-05-02-data-layer-design.md`
- Current prompt and tool loop: `src/llm/system_prompt.ts`, `src/llm/tool_loop.ts`, `src/llm/translator.ts`
- RealDose chat practice doc: `/Users/rohanmalik/RealDose/docs/practices/chat.md`
- RealDose Worker proxy: `/Users/rohanmalik/RealDose/api/src/chat/workerProxy.ts`
- RealDose tool definitions: `/Users/rohanmalik/RealDose/api/src/tools/definitions.ts`

The RealDose contract is especially important because it already distinguishes:

- Data tools executed by the proxy.
- Display-only render tools that get dummy ack.
- Human-input render tools that terminate the turn and resume later.

That distinction is exactly what the Worker architecture should elevate into first-class semantics.

### 2.2 External Pattern Inputs

OpenAI's tool docs frame tools as request-scoped capabilities passed through the `tools` parameter. The model can decide whether to use a configured tool, and developers can guide selection with `tool_choice`. The Agents SDK keeps the tool semantics but moves wiring into agent/workflow design rather than one monolithic request. Source: [OpenAI Using Tools](https://developers.openai.com/api/docs/guides/tools).

OpenAI Agents SDK models human-in-the-loop as a pause/resume event: a run can return interruptions and resume later from a serialized `RunState`, including for streaming flows. Source: [OpenAI Agents SDK Human-in-the-loop](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/).

Anthropic's tool documentation emphasizes detailed tool descriptions, fewer ambiguous tools, meaningful namespacing, and high-signal tool responses. It also notes that model responses with tools may contain natural text before tool use, so orchestration code should not assume strict "only text or only tools" behavior. Source: [Anthropic Define Tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools).

LangGraph's interrupt model saves graph state when execution pauses for human input and resumes later using the same persistent thread. The important pattern is not LangGraph itself; it is the separation between normal computation and human waiting. Source: [LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/human-in-the-loop).

The synthesis for Kyaloon:

- Treat tools as a capability surface, not a fixed architecture.
- Treat human input as an interrupt, not just a tool result.
- Treat tool descriptions, result shape, and availability as part of the runtime configuration.
- Keep persistent run state because pauses may last seconds, minutes, hours, or longer.

---

## 3. Current-State Diagnosis

### 3.1 What Works

The existing Cloudflare migration design got several things right:

- Per-chat Durable Object is the correct execution locus for streaming chat.
- Per-user Durable Object is the correct place for cross-chat profile and throttle.
- SQLite persistence with `seq` replay solves reconnect and multi-window history.
- `turn_runs` is the right substitute for in-memory queues or `ctx.waitUntil`.
- Tool calls should be persisted so the model can see causality across iterations.
- RealDose product tools should remain proxy/frontend-capable until the product-data boundary is deliberately moved.

We should not throw this out. The problem is not the platform topology. The problem is the agent model layered on top.

### 3.2 What Is Distorted

The current prompt says:

- The agent operates in `novice`, `narrowing`, and `search` lanes.
- The active lane is communicated in the state block.
- The agent should update `chat_state` whenever the working hypothesis shifts.
- It should update state first in an internal-only turn, then emit frontend UI in the next iteration.
- It must perform one action per turn.

This turns the prompt into a procedural controller. Instead of asking, "What does the user need next?", the model asks, "What lane am I in, which slot should I fill, and which internal update must happen first?" That is especially brittle because the lane is derived from a small subset of state:

- no category => `novice`
- category plus fewer than 3 signals => `narrowing`
- category plus 3 signals => `search`

That is too crude for supplement consultation. A user can explicitly ask for products immediately. A user can need safety lookup before product search. A user can have enough natural-language context without state slots being perfectly filled. A user can need education rather than product cards even after constraints are known.

The current architecture also treats all "frontend tools" too similarly. `search_products`, `show_product_recommendations`, and `show_multiple_choice_questions` are not the same kind of thing:

- Product search is data retrieval.
- Product recommendations display is presentation.
- MCQ is a user-input interrupt.

When these are flattened into one frontend tool category, the scheduler must rely on awkward conventions: emit tool_use, wait for `tool_result`, treat `render_ack` specially, reject new user messages while waiting on any frontend tool. RealDose already knows the richer distinction; the Worker should align with that.

### 3.3 The Core Failure Mode

The failure mode is not "the LLM is confused" in a vague sense. It is structurally induced confusion.

The model is simultaneously told:

- reason conversationally,
- maintain state,
- update state first,
- ask questions through UI,
- use only one action,
- do not recommend supplements yourself,
- use product search,
- do not show products until the lane says search,
- update profile facts,
- confirm inferred facts,
- avoid repeated questions/products,
- handle RAG safety.

Some of these are product policy. Some are memory hygiene. Some are UX requirements. Some are tool orchestration constraints. They are all shoved into the same prompt voice. The model cannot easily tell which instructions are hard system invariants, which are preferences, which are temporary availability facts, and which are implementation artifacts.

The proposed architecture separates those concerns.

---

## 4. Proposed Big Picture

### 4.1 New Conceptual Stack

```mermaid
flowchart TB
    User["User"] --> Proxy["RealDose Proxy / Frontend Bridge"]
    Proxy --> Worker["Cloudflare Worker Router"]
    Worker --> ChatDO["ChatDO: per-chat runtime"]
    Worker --> UserDO["UserDO: profile, throttle, chat index"]

    subgraph ChatDOBox["ChatDO Runtime"]
      Scheduler["Turn Scheduler"]
      Registry["Capability Registry"]
      Prompt["Prompt Assembler"]
      Memory["Context Providers"]
      Loop["Model Loop"]
      Effects["Effect Router"]
      Store["SQLite: messages, runs, state snapshots"]
    end

    ChatDO --> Scheduler
    Scheduler --> Registry
    Scheduler --> Prompt
    Prompt --> Memory
    Prompt --> Registry
    Scheduler --> Loop
    Loop --> Effects
    Effects --> Store
    Effects --> UserDO
    Effects --> Proxy
    Effects --> AI["Workers AI / AI Gateway / AI Search"]
```

The scheduler no longer owns tool semantics directly. It asks the registry what capabilities are enabled, asks context providers what context should be injected, runs the model, and routes the resulting effects according to their category.

The model loop does not know whether `search_products` is implemented in RealDose proxy, Worker SQL, Supabase, or some future service. It only sees a capability with a schema, description, result contract, and orchestration category. The effect router knows where to send it.

### 4.2 Capability Categories

```mermaid
flowchart LR
    ToolUse["Model emits tool_use"] --> Classify["Registry classifies capability"]
    Classify --> Context["context_read"]
    Classify --> MemoryWrite["memory_write"]
    Classify --> Data["data_query"]
    Classify --> Display["display_effect"]
    Classify --> Human["human_input"]
    Classify --> Debug["debug_only"]

    Context --> Continue["execute, append result, continue model loop"]
    MemoryWrite --> Continue
    Data --> Continue
    Display --> Ack["emit UI, persist receipt, no model continuation by default"]
    Human --> Pause["emit UI, persist interrupt, pause run until user responds"]
    Debug --> DebugSink["log/debugger only"]
```

This is the single most important architectural change.

The current internal/frontend split answers "who executes it?" The new category answers "what does this do to the turn?"

| Category | Examples | Executor | Turn behavior |
|---|---|---|---|
| `context_read` | `get_user_profile`, `get_chat_summary`, `lookup_recent_products_shown` | Worker/UserDO/local | Return result to model, continue |
| `memory_write` | `stage_profile_fact`, `remember_preference`, `note_products_shown` | Worker/UserDO/local | Persist, return receipt, continue |
| `data_query` | `search_products`, `get_product_detail`, `lookup_safety`, `lookup_facts` | Proxy/Worker/AI Search | Return data to model, continue |
| `display_effect` | `show_product_recommendations`, `show_product_detail`, `show_supplement_suggestions` | Frontend | Emit UI, persist display receipt, usually complete |
| `human_input` | `show_multiple_choice_questions`, profile form, approval card | Frontend | Emit UI, pause run until user input |
| `debug_only` | `emit_state_snapshot`, `explain_tool_plan` | Worker/debugger | Log or debugger only, not user-facing |

This lets us remove the global "one action per turn" rule. Instead:

- Multiple `context_read`, `memory_write`, and `data_query` calls may happen in one model iteration if the model emits them and the registry allows parallelism.
- A `display_effect` can happen after data is available without forcing a separate internal-only turn.
- A `human_input` is special: at most one active human input interrupt per run, and it pauses the run.
- Mixed human-input plus other side effects is disallowed or normalized because user waiting is a real boundary.

### 4.3 Turn Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Pending: user_msg or human_response
    Pending --> Running: DO alarm claims turn_run
    Running --> ModelCall: assemble prompt + enabled capabilities
    ModelCall --> Routing: model output blocks
    Routing --> ContinueLoop: context/data/memory tool results
    ContinueLoop --> ModelCall: append tool results
    Routing --> Displayed: display_effect emitted
    Displayed --> Completed: display receipt persisted
    Routing --> WaitingHuman: human_input emitted
    WaitingHuman --> Pending: human_response arrives
    Routing --> Completed: final text only
    Running --> Failed: error envelope
    Failed --> [*]
    Completed --> [*]
```

The key difference from current Plan 3:

- Waiting is not "frontend tool pending" in general.
- Waiting is specifically `human_input`.
- Display-only UI does not block future user messages forever and does not require another model pass.
- Data tools can be executed by the proxy and fed back to the model automatically in the same logical run.

---

## 5. Core Design Principles

### 5.1 LLM First, State Assisted

The model's primary input should be the conversation, relevant profile facts, relevant retrieval facts, and available capabilities. State should summarize and accelerate, not command.

Practical rule:

- The model may be given a compact context summary.
- The model should not be given an `active_lane` that tells it what phase it is in.
- The model should not be forced to call `update_chat_state` before visible work.
- State writes should often be handled by a post-turn extractor or by explicit memory tools, not by forcing every user-facing action to be preceded by a slot update.

### 5.2 Tool Availability Is Dynamic

The model should only see tools that are available for the current environment, user, experiment bucket, and phase of the turn.

Examples:

- Disable `chat_state` entirely for an A/B cohort.
- Disable product search locally when RealDose proxy is not attached.
- Disable `lookup_safety` if AI Search is unavailable, while still allowing a text safety disclaimer.
- Disable display tools for debugger/plain-text tests.
- Enable markdown hooks in a UI experiment without changing core model loop code.

The prompt and tool schema should be generated from the same registry snapshot so they cannot drift.

### 5.3 Category Rules Beat Prompt Policing

Do not rely on prompt text to enforce fundamental orchestration.

Bad:

> ONE ACTION PER TURN. Never mix internal and frontend tools.

Better:

- Registry declares `human_input.max_active = 1`.
- Scheduler pauses if a human input is emitted.
- Registry declares `display_effect.continue_after = false` by default.
- Scheduler can execute multiple non-blocking tools in parallel.
- If the model emits an invalid mix, the scheduler normalizes or returns a structured error to the model.

The model should be guided, but invariants should live in code.

### 5.4 Typed UI Effects Over Markdown For Critical UI

Markdown hooks are attractive because they reduce tool ceremony. They can work for simple formatting, citations, callouts, and product mentions. They are not enough for interactive tools that need durable IDs, resumable state, product-card fetching, analytics, or accessibility.

Proposed rule:

- Use plain text/markdown for explanatory prose.
- Use typed `display_effect` capabilities for product cards, comparisons, profile forms, and MCQs.
- Consider markdown shortcodes only as a presentation convenience that the frontend can enhance, not as the source of truth for data mutations or human-input waits.

Example acceptable markdown hook:

```md
Creatine monohydrate is the simplest starting point. [product:abc-123]
```

Example not acceptable as the only contract:

```md
{{ask_user question="Pick your budget" options=["Under 1000", "1000-2000"]}}
```

The second one is really a human-input interrupt and should be typed.

### 5.5 Tool Results Should Be High Signal

Tool outputs should be shaped for the model's next decision, not for complete UI rendering.

For example, `search_products` should not return the entire product database row if the model only needs IDs, names, price, score, form, and a few matching reasons. The UI can fetch rich product card details separately. This aligns with Anthropic's guidance to keep tool responses semantically useful and compact.

### 5.6 The Registry Is The Modularity Boundary

Every tool family must be removable without touching:

- the translator,
- the scheduler,
- the prompt core,
- unrelated tests,
- durable run state,
- WebSocket frame parsing.

The place to change availability is the registry/config layer. The place to change execution is the tool adapter. The place to change model-facing wording is the tool's prompt hint or description.

---

## 6. Capability Registry

### 6.1 Registry Shape

Each capability is a module with metadata and an adapter.

```ts
export type CapabilityKind =
  | 'context_read'
  | 'memory_write'
  | 'data_query'
  | 'display_effect'
  | 'human_input'
  | 'debug_only';

export type CapabilityAvailability =
  | { enabled: true }
  | { enabled: false; reason: string; fallback?: string };

export interface CapabilityDefinition<Input = unknown, Output = unknown> {
  name: string;
  kind: CapabilityKind;
  schema: JsonSchema;
  description: string;
  promptHint?: string;
  resultMode: 'model' | 'display' | 'interrupt' | 'log';
  idempotency: 'read_only' | 'idempotent_write' | 'non_idempotent';
  parallelism: 'parallel_ok' | 'serialize_by_tool' | 'serialize_by_turn';
  availability(ctx: TurnContext): CapabilityAvailability;
  execute?: (input: Input, ctx: ExecutionContext) => Promise<Output>;
  emit?: (input: Input, ctx: EmitContext) => Promise<EmitResult>;
  summarizeResult?: (output: Output) => ContentBlock[];
}
```

Not every capability has both `execute` and `emit`.

- `context_read`, `memory_write`, and `data_query` usually execute and return model-visible results.
- `display_effect` usually emits UI and returns a receipt.
- `human_input` emits UI and creates an interrupt row.
- `debug_only` logs or exposes debugger data.

### 6.2 Registry Snapshot Per Turn

At the start of each model call, the scheduler builds a registry snapshot:

```ts
const snapshot = capabilityRegistry.snapshot({
  chat_id,
  user_id,
  env,
  featureFlags,
  runtimeMode,
  pendingInterrupt,
  proxyCapabilities,
});
```

The snapshot returns:

- enabled tool schemas for the model API,
- model-facing capability instructions,
- hidden adapter metadata for routing,
- unavailable capability fallbacks for prompt or logging,
- a stable `capability_set_hash` for observability.

The model should never see stale tool docs for disabled tools. If `show_multiple_choice_questions` is disabled, the prompt should not tell the model to use MCQs. If `chat_state` is disabled, the model should not be told to update it.

### 6.3 Capability Registry Diagram

```mermaid
flowchart TB
    Flags["Feature Flags / KV_CONFIG / Env"] --> Snapshot
    Env["Runtime Env + Bindings"] --> Snapshot
    ProxyCaps["RealDose Proxy Capability Header"] --> Snapshot
    ChatMeta["Chat Metadata"] --> Snapshot
    UserPolicy["User / Auth / Cohort"] --> Snapshot

    Snapshot["CapabilityRegistry.snapshot(ctx)"] --> ToolSchemas["OpenAI/Kimi tool schemas"]
    Snapshot --> PromptHints["Generated capability prompt section"]
    Snapshot --> RouterMap["Hidden routing map"]
    Snapshot --> Observability["capability_set_hash + disabled reasons"]

    ToolSchemas --> LLM["LLM call"]
    PromptHints --> LLM
    RouterMap --> EffectRouter["Effect Router"]
```

### 6.4 Dropping A Tool Family

Dropping a tool family becomes a controlled operation:

1. Mark the family disabled in config.
2. Registry excludes its schemas from the model request.
3. Prompt assembler excludes its instructions.
4. Scheduler rejects any stale model attempt with a compact tool error if necessary.
5. Observability logs `capability_disabled_attempt`.
6. Tests assert that the capability set excludes the family.

No scheduler rewrite. No translator rewrite. No global prompt search-and-replace.

---

## 7. Prompt Architecture

### 7.1 Current Problem

The current prompt blends five layers:

1. Identity/persona.
2. Product policy.
3. Tool list.
4. State-machine lane policy.
5. Tool orchestration constraints.

That makes prompt changes high risk because every modification can alter tool use, user experience, profile writes, and search timing at once.

### 7.2 Proposed Prompt Composition

```mermaid
flowchart LR
    Core["Core role + product principles"] --> Prompt
    Safety["Safety and medical disclaimers policy"] --> Prompt
    Conversation["Conversation history"] --> Prompt
    Context["Context bundle: profile + compact memory + retrieval snippets"] --> Prompt
    Capabilities["Generated enabled capability section"] --> Prompt
    Runtime["Runtime hints: tool failures, disabled capabilities, experiment mode"] --> Prompt

    Prompt["Prompt Assembler"] --> ModelInput["Model messages + tools"]
```

Prompt sections:

1. **Core role:** supplement consultation assistant for Kyaloon.
2. **Conversation behavior:** ask good questions, explain tradeoffs, do not pretend certainty, personalize based on explicit facts.
3. **Safety policy:** health conditions, medications, pregnancy, minors, and contraindications require care and possibly safety lookup.
4. **Capability section:** generated from enabled registry.
5. **Context section:** compact profile and conversation memory, not lane state.
6. **Output rules:** use text naturally; use UI capabilities when they improve the user experience.

### 7.3 No Active Lane

Remove:

```text
active_lane: novice|narrowing|search
```

Replace with optional context like:

```text
Known conversation context:
- User goal: improve sleep quality.
- Candidate categories discussed: magnesium, melatonin.
- Constraints: vegetarian, budget under 1500 INR.
- Products already shown: none.
- Open question: whether user takes medications.
```

This gives the model useful information without telling it that the system is in a state-machine lane.

### 7.4 Capability Prompt Example

Generated from registry:

```text
Available capabilities this turn:

- search_products: use when you need current product candidates. Returns compact product records with IDs, price, form, score, and match notes.
- show_product_recommendations: use after you have selected 1-3 product IDs to render cards. This is display-only and completes the visible recommendation.
- ask_multiple_choice: use when the user needs to choose from structured options. This pauses the turn until the user answers.
- lookup_safety: use before recommending a supplement if the user mentions medications, health conditions, pregnancy, or safety concerns.

Do not call unavailable capabilities. If a capability is missing, continue with text or ask a plain follow-up.
```

This replaces a monolithic list that never changes.

### 7.5 Prompt Rules For State

The model should not be responsible for keeping every slot perfect.

Recommended wording:

```text
You may record durable facts or conversation memory when it helps future turns, but do not prioritize memory maintenance over helping the user. Never ask a question only to fill memory. Never delay a useful answer only because memory has not been updated.
```

This is the opposite of the current "update first" rule.

---

## 8. State And Memory Model

### 8.1 Demote `chat_state`

`chat_state` should stop being the hidden steering wheel. It can survive as one possible context provider, but it must become optional and replaceable.

Proposed modes:

| Mode | Behavior | Purpose |
|---|---|---|
| `off` | No chat_state injected. No chat_state tools exposed. | Clean baseline / A-B test |
| `shadow` | State extractor writes state, but model does not see it. | Measure extraction quality without behavior impact |
| `summary` | Model sees compact natural-language memory. | Default target |
| `full` | Model sees structured state JSON. | Debugging / compatibility |

The default target should be `summary`, not `full`.

### 8.2 Replace Lane State With Memory Bundle

Instead of:

```json
{
  "primary_goal": "...",
  "category_in_focus": "...",
  "constraints": {...},
  "asked_questions": [...],
  "shown_product_ids": [...]
}
active_lane: search
```

Use:

```ts
interface ConversationMemoryBundle {
  user_goal?: string;
  discussed_categories: string[];
  explicit_constraints: Array<{ key: string; value: string; source_seq: number }>;
  safety_relevant_facts: Array<{ fact: string; source: 'user' | 'profile' }>;
  products_shown: Array<{ product_id: string; seq: number; reason: string }>;
  unresolved_questions: string[];
  summary_text: string;
}
```

This memory bundle is not necessarily model-written. It can be assembled from:

- conversation history,
- explicit memory-write tools,
- profile facts,
- product display receipts,
- lightweight post-turn extraction.

### 8.3 Post-Turn Extractor

Many memory updates do not need to be in the user-facing model loop. After a turn completes, a lightweight extractor can update memory asynchronously:

```mermaid
sequenceDiagram
    participant User
    participant ChatDO
    participant LLM
    participant Extractor
    participant Store

    User->>ChatDO: user_msg
    ChatDO->>LLM: prompt + enabled capabilities
    LLM-->>ChatDO: answer/tool effects
    ChatDO-->>User: streamed visible response
    ChatDO->>Store: persist messages/effects
    ChatDO->>Extractor: post-turn extraction job
    Extractor->>Store: update memory bundle
```

This avoids making the main LLM spend visible turn budget on housekeeping. The extractor can be:

- deterministic for simple receipts, such as products shown,
- LLM-based for semantic summaries,
- disabled entirely for experiments.

### 8.4 User Profile Writes

Profile is not the same as chat memory.

Profile writes should be explicit and auditable:

- If the user directly states a durable fact, a `profile_write` capability may commit it.
- If the agent infers a fact, it should stage a pending profile candidate.
- Confirming the candidate should be a human-input UI or a plain user answer, not a hidden `chat_state.pending_profile_updates` trick.

Proposed structure:

```ts
interface PendingProfileCandidate {
  id: string;
  field: string;
  value: unknown;
  evidence: string;
  confidence: 'low' | 'medium' | 'high';
  status: 'pending' | 'accepted' | 'rejected' | 'expired';
  created_seq: number;
}
```

This can live in UserDO or ChatDO depending on desired cross-chat semantics. The important change is conceptual: pending profile updates are profile candidates, not chat-state slots.

---

## 9. Tool Taxonomy In Detail

### 9.1 Context Read Capabilities

Context reads gather information that should have been in context but was omitted for cost or modularity.

Examples:

- `get_user_profile`
- `get_conversation_memory`
- `get_recent_product_receipts`

Rules:

- Read-only.
- Safe to run in parallel.
- Results are returned to model.
- Usually not exposed if the context provider already injected the relevant data.

In many cases, `get_chat_state` should disappear and be replaced by context injection. A model asking to read state it was just given is wasted motion.

### 9.2 Memory Write Capabilities

Memory writes persist useful facts or receipts.

Examples:

- `remember_user_goal`
- `stage_profile_candidate`
- `record_displayed_products`

Rules:

- Must be idempotent by `tool_use_id` or semantic key.
- Return compact receipt.
- Do not require a separate visible turn.
- Should not be required before display unless the display depends on the write.

Many memory writes can be system-generated instead of model-generated. For example, if `show_product_recommendations` displays product IDs, the effect router can automatically record those product IDs as shown. The model does not need to call `update_chat_state({ shown_product_ids })`.

### 9.3 Data Query Capabilities

Data queries fetch information needed for reasoning.

Examples:

- `search_products`
- `get_product_detail`
- `compare_products`
- `lookup_supplement_facts`
- `lookup_safety`
- `recommend_categories_from_goals`

Rules:

- Return model-visible results.
- Can be proxy-executed or Worker-executed.
- Usually continue the model loop after result.
- Should be compact, stable, and semantically shaped.
- May be disabled if dependency unavailable.

This is a major change for `search_products`. It should behave like a data tool, not a user-facing frontend interruption. RealDose already executes it and returns data. The Worker can route it over WS to the proxy, receive `tool_result`, then continue the run.

### 9.4 Display Effect Capabilities

Display effects render UI but do not require the user to answer.

Examples:

- `show_product_recommendations`
- `show_product_detail`
- `show_product_comparison`
- `show_supplement_suggestions`

Rules:

- Emit to frontend.
- Persist display receipt.
- Do not create a model continuation by default.
- Do not block future user messages once emitted.
- Auto-record relevant memory receipts, such as products shown.

The existing `render_ack` path is close, but its meaning should be narrowed. It is not a generic `tool_result` needed to preserve invariants; it is a display receipt.

### 9.5 Human Input Capabilities

Human input capabilities request user action before the agent can proceed.

Examples:

- `show_multiple_choice_questions`
- profile confirmation form
- contraindication clarification prompt
- approval or edit card for sensitive profile changes

Rules:

- Emit UI.
- Create an interrupt row.
- Pause the run indefinitely.
- User response resumes the run.
- At most one active human-input interrupt per chat unless a future multi-interrupt UX is designed.
- New user text can either resolve the interrupt or cancel it according to a policy, but it should not be rejected with generic `tool_pending` unless truly ambiguous.

This matches the RealDose current contract for `show_multiple_choice_questions`: turn terminates after render, and answers return later.

### 9.6 Debug Capabilities

Debug capabilities are not for normal users.

Examples:

- `emit_context_bundle`
- `inspect_capability_registry`
- `explain_state_summary`

Rules:

- Enabled only in debugger/dev mode.
- Never appear in production prompts.
- Do not affect user-visible conversation.

---

## 10. Turn Orchestration Rules

### 10.1 Replace One Action Per Turn

Current rule:

```text
ONE ACTION PER TURN. In a single assistant turn, emit EITHER internal tool_uses OR a single frontend tool_use, never both.
```

Proposed rule:

```text
The runtime can execute multiple non-blocking capabilities in a turn. Human-input capabilities pause the run. Display capabilities are user-visible effects. The scheduler, not the prompt, enforces category constraints.
```

### 10.2 Category Mix Matrix

| Combination | Allowed? | Behavior |
|---|---:|---|
| `context_read` + `data_query` | Yes | Execute, append results, continue |
| multiple `data_query` | Yes if registry marks parallel OK | Execute in parallel or serial policy |
| `memory_write` + `data_query` | Yes | Persist receipt and continue |
| `data_query` + `display_effect` | Yes, but usually across iterations | Data result feeds model, display emits selected result |
| `display_effect` + final text | Yes | Stream text and emit display, then complete |
| `human_input` alone | Yes | Emit and pause |
| `human_input` + `display_effect` | Usually no | Normalize or ask model to retry |
| multiple `human_input` | No by default | Return structured tool error |
| unknown/disabled capability | No | Return compact error to model or log if stale |

### 10.3 Execution Loop

```mermaid
flowchart TD
    Start["Run claimed"] --> Assemble["Assemble prompt + capabilities"]
    Assemble --> Call["LLM call"]
    Call --> Parse["Parse text + tool uses"]
    Parse --> Text["Stream/persist text and thinking"]
    Parse --> Route["Route tool uses by category"]
    Route --> NonBlocking["Execute non-blocking capabilities"]
    NonBlocking --> HasResults{"Model-visible results?"}
    HasResults -->|yes| Append["Persist tool_result blocks"]
    Append --> More{"Iteration cap reached?"}
    More -->|no| Assemble
    More -->|yes| CapError["Emit iteration cap error"]
    Route --> Display["Emit display effects + receipts"]
    Display --> Complete["Complete run"]
    Route --> Human["Emit interrupt"]
    Human --> Pause["Mark run waiting_human_input"]
    Route --> NoTools["No tools"]
    NoTools --> Complete
```

### 10.4 Handling Model Misbehavior

The scheduler should handle bad mixes deterministically:

- If the model emits a disabled capability, append a tool error explaining it is unavailable and re-run once.
- If it emits multiple human-input tools, keep the first by stable order and return an error for the rest, or reject all and ask it to choose one.
- If it emits display and human input together, prefer human input if the user must answer; otherwise display and complete.
- If it emits internal writes before every visible output, allow but observe. If this remains noisy, disable memory-write tools and rely on post-turn extraction.

The important point: the scheduler should not hide frontend tools by stripping them and hoping the model re-emits them cleanly. It should route based on declared semantics.

---

## 11. Wire Protocol Evolution

### 11.1 Compatibility Goal

We do not need to break the current Worker/RealDose WS shape immediately. We can reinterpret existing frames first and add optional richer frames later.

Current useful frames:

- `tool_use` from Worker to proxy/frontend.
- `tool_result` from proxy/frontend to Worker.
- `render_ack` for display-only ack.
- `turn_begin`, `delta`, `block_end`, `turn_end`.
- `chat_meta` for fork-on-mutate.

### 11.2 V1 Semantic Realignment

Without changing frame shape:

- Treat `search_products`, `get_product_detail`, `compare_products` as `data_query`.
- Treat `show_product_*` and `show_supplement_suggestions` as `display_effect`.
- Treat `show_multiple_choice_questions` as `human_input`.

RealDose proxy already has sets corresponding to those categories:

- `WORKER_PROXY_DATA_TOOLS`
- `WORKER_DISPLAY_ONLY_TOOLS`
- `WORKER_HUMAN_INPUT_TOOLS`

The Worker should mirror this taxonomy in its registry.

### 11.3 Proposed V2 Frames

Later, add frames that make intent explicit:

```ts
type ServerFrame =
  | { type: 'tool_call'; seq: number; call: CapabilityCall }
  | { type: 'display'; seq: number; effect: DisplayEffect }
  | { type: 'interrupt'; seq: number; interrupt: HumanInterrupt }
  | { type: 'tool_status'; tool_use_id: string; status: 'queued' | 'running' | 'complete' | 'error' }
  | ExistingServerFrame;

type ClientFrame =
  | { type: 'tool_result'; turn_id: string; tool_use_id: string; content: ContentBlock[] }
  | { type: 'interrupt_response'; interrupt_id: string; turn_id: string; response: unknown }
  | ExistingClientFrame;
```

This separates "tool call for proxy execution" from "display this UI" and "pause for user input." But this can wait. The architecture can start with registry semantics over existing frames.

### 11.4 Interrupt Rows

Add a durable concept, either as a table or as an extension of `turn_runs`:

```ts
interface TurnInterrupt {
  interrupt_id: string;
  turn_id: string;
  tool_use_id: string;
  kind: 'human_input';
  status: 'waiting' | 'answered' | 'cancelled' | 'expired';
  payload_json: string;
  response_json: string | null;
  created_at: number;
  resolved_at: number | null;
}
```

This is clearer than a generic `waiting_frontend_tool` status.

---

## 12. Product Recommendation Flow

### 12.1 Current Flow Problem

The current lane model wants:

1. Update chat state.
2. Ask narrowing question.
3. Update chat state again.
4. Search products.
5. Show product recommendations.

This sequence can be reasonable, but it should emerge from user need and available information, not from a lane cutoff.

### 12.2 Proposed Flow

```mermaid
sequenceDiagram
    participant U as User
    participant C as ChatDO
    participant M as Model
    participant P as RealDose Proxy
    participant F as Frontend

    U->>C: "I want creatine under 1500, vegetarian"
    C->>M: prompt with context + data/display capabilities
    M-->>C: tool_use search_products
    C-->>P: tool_use search_products
    P-->>C: tool_result compact products
    C->>M: product results
    M-->>C: text + tool_use show_product_recommendations
    C-->>F: display product cards
    C->>C: record display receipt automatically
    C-->>U: turn_end
```

No explicit `update_chat_state` required. The display receipt records shown product IDs. A post-turn extractor can update memory summary. If the user later says "not powders", the conversation and memory bundle are enough.

### 12.3 When To Ask Questions

The model should ask a question when:

- the missing information materially changes recommendation quality,
- safety requires clarification,
- the user has not given enough to avoid a bad suggestion,
- the UI choice is easier than free text.

The model should not ask a question merely because `signals < 3`.

### 12.4 MCQ As Interrupt

```mermaid
sequenceDiagram
    participant U as User
    participant C as ChatDO
    participant M as Model
    participant F as Frontend

    U->>C: "I need something for sleep"
    C->>M: prompt with human_input capability
    M-->>C: tool_use show_multiple_choice_questions
    C->>C: persist interrupt waiting_human_input
    C-->>F: interrupt/display MCQ
    C-->>U: turn_end or interrupt frame
    U->>F: selects "trouble falling asleep" + "no medications"
    F->>C: interrupt_response/tool_result
    C->>M: resume with answer
    M-->>C: recommendation path continues
```

This makes the user's time boundary explicit.

---

## 13. RAG And Safety

RAG should be a data capability, not a lane side quest.

Recommended capabilities:

- `lookup_supplement_facts`
- `lookup_safety`
- `recommend_categories_from_goals`

But their availability and prompting should be precise:

- `lookup_safety` should be strongly recommended when medications, health conditions, pregnancy, or age-sensitive issues appear.
- `lookup_supplement_facts` should be used for category tradeoffs, evidence claims, dosage form differences, and "why" questions.
- `recommend_categories_from_goals` should be used when the user describes goals but not supplement category. It should not be a mandatory first step if the user already named a category.

RAG result shape should include:

```ts
interface RagResult {
  answer_brief: string;
  key_points: string[];
  sources: Array<{ title: string; url?: string; source_id: string; score?: number }>;
  safety_flags?: string[];
}
```

The model should see concise, high-signal evidence. The debugger can expose raw chunks separately.

---

## 14. Markdown And UI Hooks

### 14.1 Why This Is Tempting

Markdown hooks could make the LLM feel freer. Instead of emitting a tool call for every UI moment, it could write:

```md
Here are the three I would look at:

::product-card{id="abc"}
::product-card{id="def"}
::product-card{id="ghi"}
```

This may reduce tool-call overhead and allow more natural prose.

### 14.2 Where It Fits

Use markdown hooks for:

- citations,
- expandable explanations,
- product references after product IDs are already known,
- lightweight callouts,
- debugger annotations,
- non-interactive display sugar.

Do not use markdown hooks for:

- product search,
- profile writes,
- MCQs,
- user approval,
- anything that pauses execution,
- anything with durable side effects.

### 14.3 Hybrid Renderer

The best model is hybrid:

- Typed capabilities for side effects, data, and interrupts.
- Markdown for rich prose and optional visual annotations.

This lets the answer be delightful without making markdown a hidden programming language.

---

## 15. Observability And Debuggability

The new architecture needs better observability because capability availability is dynamic.

Every LLM call should log:

- `capability_set_hash`
- enabled capability names
- disabled capability names and reasons
- memory mode (`off`, `shadow`, `summary`, `full`)
- prompt template version
- context bundle token estimate
- turn outcome (`completed`, `displayed`, `waiting_human_input`, `failed`)

Every capability call should log:

- capability name,
- category,
- executor location (`worker`, `user_do`, `proxy`, `ai_search`, `frontend`),
- input keys,
- result summary,
- latency,
- retry count,
- whether model-visible.

Every interrupt should log:

- interrupt id,
- tool_use id,
- created seq,
- resolved seq,
- response summary,
- wait duration.

Debugger should show a turn as:

```mermaid
flowchart LR
    U["user_msg"] --> P["prompt bundle"]
    P --> L1["LLM iter 1"]
    L1 --> T1["search_products data_query"]
    T1 --> L2["LLM iter 2"]
    L2 --> D["show_product_recommendations display_effect"]
    D --> E["turn_end"]
```

This will make it immediately visible whether the model is spending turns on memory maintenance or helping the user.

---

## 16. Migration Strategy

This can be adopted incrementally.

### Phase A: Registry Without Behavior Change

Introduce `CapabilityRegistry` around existing tools but preserve current behavior.

Deliverables:

- Tool definitions move into per-capability modules.
- Registry emits the same `TOOL_SPECS`.
- Existing `INTERNAL_TOOL_NAMES` and `FRONTEND_TOOL_NAMES` become derived compatibility sets.
- Tests assert no schema drift.

Risk: low.

### Phase B: Capability Categories

Add category metadata and route based on category instead of internal/frontend split.

Deliverables:

- `search_products`, `get_product_detail`, `compare_products` become `data_query`.
- Display tools become `display_effect`.
- `show_multiple_choice_questions` becomes `human_input`.
- `waiting_frontend_tool` is renamed or wrapped as `waiting_human_input` for MCQ only.

Risk: medium because RealDose proxy loop and Worker scheduler must agree.

### Phase C: Prompt Split

Replace monolithic prompt with prompt assembler:

- core prompt,
- safety policy,
- generated capability section,
- context bundle,
- runtime hints.

Remove hardcoded lane instructions from the default prompt. Keep old prompt behind a flag.

Risk: medium/high because behavior changes.

### Phase D: State Mode Experiment

Add memory modes:

- `full_legacy`
- `summary`
- `shadow`
- `off`

Run A/B evaluation:

- Does product recommendation quality drop?
- Does question repetition increase?
- Does tool-loop iteration count fall?
- Does user-visible helpfulness improve?
- Does the model stop over-calling state tools?

Risk: controlled by flags.

### Phase E: Post-Turn Memory Extractor

Move routine memory maintenance out of the visible model loop.

Deliverables:

- display receipts auto-record shown products,
- simple deterministic extraction for explicit constraints,
- optional LLM summarizer for memory bundle,
- debugger shows memory diffs.

Risk: medium.

### Phase F: Optional V2 Wire Frames

Add explicit `display` and `interrupt` frames after semantics are stable.

Risk: frontend/proxy coordination.

---

## 17. Testing And Evaluation

### 17.1 Unit Tests

- Registry excludes disabled tools.
- Prompt assembler never mentions disabled tools.
- Category router maps each tool to correct behavior.
- Human input creates interrupt row.
- Display effect does not create model continuation.
- Data query result continues model loop.
- Memory mode `off` excludes state block.
- Memory mode `summary` injects compact natural-language context.

### 17.2 Integration Tests

Scenarios:

1. User asks directly for creatine products under budget.
   - Expected: product search, recommendation display, no MCQ unless necessary.
2. User asks for sleep help with medication uncertainty.
   - Expected: safety/clarifying question before recommendation.
3. MCQ flow.
   - Expected: interrupt persists, user answer resumes.
4. Disable product tools.
   - Expected: model does not call product tools and gives text fallback.
5. Disable chat memory.
   - Expected: conversation still works, no state tool calls.
6. Display-only card.
   - Expected: no `tool_pending` rejection after display ack.

### 17.3 LLM Evals

Score each scenario on:

- directness,
- correctness,
- tool economy,
- safety appropriateness,
- personalization,
- question quality,
- product relevance,
- absence of slot-filling behavior.

Important metric:

```text
visible_helpfulness_per_model_iteration
```

If a design requires 4 hidden iterations before the user sees value, it should justify that cost.

---

## 18. Risks

### 18.1 Too Much Freedom

Removing lanes may make the model less predictable.

Mitigation:

- Better capability descriptions.
- Scenario evals.
- Safety policy remains explicit.
- Registry can still inject light hints based on context, but not hard lanes.

### 18.2 More Scheduler Complexity

Categories add scheduler logic.

Mitigation:

- The complexity already exists implicitly.
- Making it explicit reduces prompt hacks.
- Each category has simple rules.

### 18.3 RealDose Contract Drift

Worker and proxy must agree on data/display/human-input sets.

Mitigation:

- Generate or share a contract file.
- Add contract tests between repos.
- Include capability version/hash in logs.

### 18.4 Memory Quality Regression

Turning off full state may cause repeated questions or forgotten constraints.

Mitigation:

- Use display receipts and deterministic memory.
- Run `shadow` mode first.
- Compare before/after evals.

### 18.5 Over-Abstracting Too Early

A registry could become framework noise.

Mitigation:

- Keep the first registry small.
- Do not introduce plugin loading or dynamic imports initially.
- Per-tool modules can still be plain TypeScript objects.

---

## 19. Open Decisions

1. Should product data tools remain proxy-executed for all environments, or should Worker gain a direct product data binding later?
2. Should pending profile candidates live in ChatDO or UserDO?
3. Should display effects complete the run always, or can the model continue after display in selected cases?
4. Should free-text user replies automatically resolve a pending MCQ interrupt, or should only structured frontend responses resolve it?
5. Should markdown product hooks be allowed in production, or only debugger/experiments?
6. What is the first A/B baseline: `chat_state off`, `chat_state shadow`, or `lane removed but state summary kept`?

---

## 20. Recommended First Cut

The first cut should be conservative:

1. Add the capability registry but preserve current tool schemas.
2. Mirror RealDose categories in Worker:
   - product data tools: `data_query`
   - render tools: `display_effect`
   - MCQ: `human_input`
   - state/profile/RAG: internal non-blocking capabilities
3. Remove "ONE ACTION PER TURN" from the prompt and replace it with category-aware guidance.
4. Remove `active_lane` from the default state block behind a flag.
5. Add memory mode flags: `full_legacy`, `summary`, `shadow`, `off`.
6. Treat `show_multiple_choice_questions` as the only default turn-pausing frontend capability.
7. Make display-only tools ack-only and non-blocking.
8. Add observability around capability sets and model attempts to call disabled tools.

Do not rewrite the whole system in one pass. The path should be reversible and measured.

The shortest useful implementation target is:

> Existing behavior still works, but tools are classified by category, prompt text is generated from enabled capabilities, and `chat_state`/lanes can be disabled without code edits.

Once that is true, the architecture has room to become intelligent again.

---

## 21. Appendix: Proposed Module Layout

```text
src/agent/
  capability-registry.ts
  capability-types.ts
  prompt-assembler.ts
  context-bundle.ts
  memory-modes.ts
  effect-router.ts
  turn-policy.ts

src/capabilities/
  context/
    get-user-profile.ts
    get-conversation-memory.ts
  memory/
    remember-user-goal.ts
    stage-profile-candidate.ts
  data/
    search-products.ts
    get-product-detail.ts
    compare-products.ts
    lookup-safety.ts
    lookup-supplement-facts.ts
    recommend-categories-from-goals.ts
  display/
    show-product-recommendations.ts
    show-product-detail.ts
    show-product-comparison.ts
    show-supplement-suggestions.ts
  human-input/
    show-multiple-choice-questions.ts

src/llm/
  translator.ts
  stream.ts
  model-client.ts

src/durable-objects/
  chat.ts
  user.ts
```

`src/llm` becomes model translation and streaming only. `src/agent` owns orchestration. `src/capabilities` owns the tool surface. This separation is the concrete version of the architecture principle: capabilities can come and go without rewriting the model loop.
