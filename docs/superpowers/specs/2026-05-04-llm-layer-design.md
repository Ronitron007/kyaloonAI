# LLM Layer Design (Plan 3)

**Date:** 2026-05-04
**Status:** Draft, awaiting approval
**Repo:** `kyaloonAI`
**Scope:** KYA-75, KYA-76, KYA-77 — translator, tool loop + dispatch, streaming.
**Authoritative for:** Plan 3 deliverables.
**Defers to master spec on:** architecture (`2026-05-01-cloudflare-migration-design.md` §3), bindings (§4), wire frames (§6.3), content blocks (§6.5), AI Search semantics (§8), throttle (§10).

If this doc and the master spec conflict, master spec wins. If the master spec leaves something open and this doc resolves it, this doc wins for Plan 3 scope.

---

## 1. Goals & non-goals

### 1.1 Goals

1. **Real Kimi K2.6 chat over WS**, streaming reasoning + content + tool_use frames as the model produces them.
2. **Full 15-tool surface** preserved verbatim from Lambda — same tool names, same argument schemas, same dispatch semantics.
3. **Internal tool dispatch transparent** to client (chat_state, user_profile, recommend, RAG stubs); **frontend tool dispatch** via emit-and-exit (`tool_result` triggers a fresh `runTurn`, no in-loop pause).
4. **Mixed-turn handling** per Lambda — strip frontend tool_uses, dispatch internals, re-iterate.
5. **5-iteration cap** as a circuit breaker. Last iteration's output stands as the assistant turn.
6. **AI Gateway metadata** on every call so observability is queryable post-hoc by `chat_id`/`turn_id`.
7. **Behavior parity with Lambda** is the Plan 3 bar. Evolution post-cutover.

### 1.2 Non-goals (explicit out-of-scope, deferred to later plans)

- **Real RAG.** `lookup_supplement_facts`, `lookup_safety`, and the RAG sub-steps inside `recommend_categories_from_goals` (supplement scorer + per-supplement justification) all stub to placeholder responses. Plan 4 (KYA-71) implements AI Search wiring.
- **Chat sharing / `temp-` flow** (Plan 4 / KYA-78).
- **Structured `log()` helper** (Plan 4 / KYA-79). Plan 3 uses `console.log` with structured fields ready for the helper to consume.
- **`/debug` static page** (Plan 4 / KYA-80).
- **Frontend changes** entirely.
- **Token-budget tuning, max_tokens caps.** Defer to Plan 5/post-cutover. Master spec §13 keeps `cpu_ms: 300_000` from Plan 1.
- **Cache hit-rate tuning.** Workers AI Kimi auto-prefix-caches — Plan 4 observability surfaces if rate is bad.
- **Runtime-tunable constants via `KV_CONFIG`** — all Plan 3 constants are TS consts (Plan 4 owns config rollout).
- **`recommend_categories_from_goals` matrix regeneration pipeline.** Matrix is verbatim hardcoded data. Future concern when categories or RAG content shift.
- **`/v1/chat/completions` (OpenAI-compatible) Workers AI endpoint.** We use the binding (`env.AI.run`) directly.

---

## 2. Architecture

### 2.1 Component layout

```
ChatDO (one per chat, Plan 2 already in place)
  ├── handleUserMsg(frame)
  │     ├── checkThrottle              ← Plan 2
  │     ├── persist user_msg row       ← Plan 2 (turn_id dedup)
  │     └── ctx.waitUntil(runTurn)     ← NEW
  │
  ├── handleToolResult(frame)
  │     ├── persist tool_result row    ← Plan 2 (turn_id dedup)
  │     └── ctx.waitUntil(runTurn)     ← NEW
  │
  ├── handleRenderAck(frame)           ← Plan 2 only — does NOT trigger runTurn
  │
  └── runTurn(triggerTurnId)           ← NEW (§6 the loop body)
        ├── try {
        │     ├── emit turn_begin
        │     ├── maybePromotePending     ← NEW (§9 Path A — moved inside envelope)
        │     ├── for iter in 1..5:
        │     │     ├── reserve iterSeq (MAX(seq)+1)
        │     │     ├── env.AI.run + consumeStream → blocks
        │     │     ├── persist assistant row at iterSeq, turn_id=NULL
        │     │     ├── classify: pure-text / pure-internal / pure-frontend / mixed
        │     │     ├── pure-text or pure-frontend  → emit + break
        │     │     ├── mixed                       → rewrite stripped, dispatch internal, continue
        │     │     └── pure-internal               → dispatch, continue
        │     ├── 5-iter cap → emit error{iteration_cap_reached}
        │     └── emit turn_end
        │   } catch (e) {
        │     emit error{llm_unavailable|llm_timeout|internal_error} + turn_end
        │   }

         imports from src/llm/
         ├── translator.ts          ← KYA-75 (pure functions)
         ├── tool_loop.ts           ← KYA-76 (orchestrator)
         ├── tool_specs.ts          ← TS port of all 15 specs
         ├── system_prompt.ts       ← TS port of system prompt
         ├── lane.ts                ← pick_lane()
         ├── state_block.ts         ← build_state_block()
         ├── constants.ts           ← KYALOON_CATEGORIES etc.
         ├── confirmation.ts        ← classifyConfirmation()
         └── stream.ts              ← KYA-77 stream reducer

         imports from src/internal_tools/
         ├── chat_state.ts          ← get/update chat_meta.state_json
         ├── user_profile.ts        ← UserDO RPC wrappers
         ├── recommend.ts           ← matrix algo + ailment classifier
         ├── recommend_data.ts      ← AILMENTS, SUPPLEMENTS, utility_array
         └── rag.ts                 ← lookup_* stubs (Plan 4 fills)
```

ChatDO orchestrates; the `src/llm/` modules are pure (no `this`, no DO storage access) except `tool_loop.ts` which receives `ctx` and `env` as parameters. `src/internal_tools/` modules receive their dependencies (sql, env, user_id, chat_id) as function args; no module-scoped state.

### 2.2 Trigger → runTurn invocation

```
client → user_msg ─────────────────────► ChatDO.handleUserMsg
                                            │ throttle, persist (turn_id dedup)
                                            ▼
                                         ctx.waitUntil(runTurn(turn_id))
                                            │   try-envelope wraps everything:
                                            │   ┌──────────────────────────────────┐
                                            │   │ emit turn_begin                  │
                                            │   │ maybePromotePending (Path A)     │
                                            │   │ iter 1..5:                       │
                                            │   │   env.AI.run(stream=true)        │
                                            │   │   reasoning + content streamed   │
                                            │   │   tool_use frames buffered until │
                                            │   │     mixed-turn check resolves    │
                                            │   │   persist assistant row          │
                                            │   │ emit turn_end                    │
                                            │   │ catch → emit error + turn_end    │
                                            │   └──────────────────────────────────┘

client → tool_result ──────────────────► ChatDO.handleToolResult
                                            │ persist (turn_id dedup)
                                            ▼
                                         ctx.waitUntil(runTurn(turn_id))   ← fresh loop, full history

client → render_ack ───────────────────► ChatDO.handleRenderAck
                                            │ persist synthesized tool_result
                                            ▼
                                         (no runTurn — ack-only fast path)
```

Hibernation-safe: `runTurn` is idempotent under "read history fresh, decide what to do." Instance state is zero. Mid-stream disconnect handled via `ctx.waitUntil`; the tool loop completes and persists; client `resume`s on reconnect. Top-level try-envelope ensures every runTurn invocation always emits a `turn_end` (or `error + turn_end`) frame — the client never sees a `turn_begin` without a matching terminator.

---

## 3. Workers AI Kimi K2.6 wire shape (verified against deployed model)

Verified by direct REST probe on 2026-05-04 against `https://api.cloudflare.com/client/v4/accounts/.../ai/run/@cf/moonshotai/kimi-k2.6` with the wrangler-cached OAuth token. Captured chunks attached to spec history.

### 3.1 Non-streaming response

```jsonc
{
  "result": {
    "choices": [{
      "finish_reason": "stop" | "tool_calls",
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "<visible text>" | null,
        "reasoning_content": "<chain of thought>" | null,
        "tool_calls": [{
          "id": "functions.<name>:<idx>",
          "type": "function",
          "index": 0,
          "function": { "name": "<tool_name>", "arguments": "<full JSON string>" }
        }] | null
      }
    }],
    "usage": { "prompt_tokens", "completion_tokens", "total_tokens", "prompt_tokens_details": { "cached_tokens" } }
  },
  "success": true
}
```

Notes:
- Field is `reasoning_content`, **not** `reasoning` (Cloudflare docs are misleading on K2.5 → K2.6 rename — the deployed model still uses `reasoning_content`).
- Reasoning is emitted **by default** without setting `chat_template_kwargs.thinking: true`.
- `tool_calls[i].id` is name-based (`functions.<tool>:<i>`), not UUID. We propagate verbatim.

### 3.2 Streaming chunks (SSE)

Stream is server-sent-events terminated by `data: [DONE]`. Each event is `data: <chunk_json>\n\n`. Chunk shape:

```jsonc
{
  "choices": [{
    "delta": {
      "content": string | null,
      "reasoning_content": string | null,
      "role": "assistant" | null,
      "tool_calls": [partial_tool_call] | null
    },
    "finish_reason": null | "stop" | "tool_calls",
    "index": 0
  }],
  "id": "...", "object": "chat.completion.chunk", "model": "default", "created": int,
  "usage": { ... cumulative ... }
}
```

Typical chunk sequence for one assistant turn:

| Order | `delta.role` | `delta.reasoning_content` | `delta.content` | `delta.tool_calls` | `finish_reason` |
|---|---|---|---|---|---|
| 1 (header) | `'assistant'` | null | `''` | null | null |
| 2..N₁ | null | `'token'` | null | null | null |
| N₁+1..N₂ | null | null | `'token'` | null | null |
| N₂+1..N₃ | null | null | null | `[partial]` | null |
| N₃+1 (terminator) | null | null | null | null | `'stop'\|'tool_calls'` |
| accounting | (empty `choices: []`) | — | — | — | — |
| Workers AI footer | `data: {"response":"","usage":{...}}` |
| terminator | `data: [DONE]` |

Reasoning streams first (always), content second (if any), tool_calls third (if any). Empirically observed on the deployed model.

### 3.3 Tool_calls partial assembly (Shape A — confirmed)

First chunk for a tool_call:
```jsonc
{ "tool_calls": [{
    "id": "functions.search_products:0",
    "type": "function",
    "index": 0,
    "function": { "name": "search_products", "arguments": "" }
}]}
```
Subsequent chunks (until `finish_reason: 'tool_calls'`):
```jsonc
{ "tool_calls": [{
    "id": null,
    "type": "function",
    "index": 0,
    "function": { "name": null, "arguments": "<partial JSON fragment>" }
}]}
```
Concatenate `arguments` by `delta.tool_calls[i].index`. Captured fragments for `search_products({category:'creatine', max_price:30, limit:5})`:
1. `""` (header — `id`, `name` set)
2. `'{"category": "creatine",'`
3. `' "max_price":'`
4. `' 30, "'`
5. `'limit": 5'`
6. `'}'`

Six chunks → `JSON.parse` succeeds at end → emit one `tool_use` frame.

### 3.4 Implication for the streaming reducer

- Buffer tool_calls by `delta.tool_calls[i].index` (not `id` — `id` is null after first chunk).
- Emit text/thinking deltas immediately; **never emit partial tool_use frames** to the WS — frontend would JSON.parse-fail.
- The reducer **assembles tool_uses but does not emit `tool_use` frames itself** — `runTurn` decides whether to emit them after the mixed-turn check resolves (§7.3, §6.2). This guarantees the client never sees a frontend tool_use that the agent then strips in mixed-turn cases (§13.3).
- For `finish_reason === 'stop'`: text content is complete; emit final `block_end` for text and thinking blocks.

---

## 4. Translator (KYA-75)

`src/llm/translator.ts` — pure functions only. No `this`, no DO storage, no I/O. Round-trippable.

### 4.1 Public API

```ts
import type { ContentBlock, Message } from '../database/schemas/chat';
import type { ChatStateRecord } from '../internal_tools/chat_state';
import type { UserProfileRecord } from '../internal_tools/user_profile';

export type ThinkingStrategy = 'none' | 'last' | 'turn' | 'all';

export type OpenAIRole = 'system' | 'user' | 'assistant' | 'tool';
export type OpenAITextPart = { type: 'text'; text: string };
export type OpenAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | OpenAITextPart[] }
  | { role: 'assistant'; content: string | null; reasoning_content?: string | null;
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; content: string; tool_call_id: string };

export type OpenAITool = {
  type: 'function';
  function: { name: string; description: string; parameters: object };
};

export interface ToOpenAIInput {
  history: Message[];                 // ALL persisted rows in order, including the trigger
  currentTurnSeqAnchor: number;       // seq of the trigger frame's row; assistant rows with seq > this are in-flight
  systemPrompt: string;               // COMPLETE_SYSTEM_PROMPT
  state: ChatStateRecord;
  profile: UserProfileRecord;
  thinkingStrategy: ThinkingStrategy;
}

export function toOpenAI(input: ToOpenAIInput): OpenAIMessage[];

export function fromOpenAI(response: {
  message: { role: 'assistant'; content: string | null;
             reasoning_content?: string | null; tool_calls?: object[] | null };
}): ContentBlock[];

export function toOpenAITools(specs: ToolSpec[]): OpenAITool[];
```

### 4.2 `toOpenAI` semantics

1. System prompt → `{role:'system', content: systemPrompt}`. Always first.
2. For each persisted message (oldest first):
   - User-role message with text content → `{role:'user', content: <text>}`.
   - User-role message with `tool_result` blocks → one `{role:'tool', tool_call_id, content: stringifyToolResultContent(block.content)}` per block (see §4.4 for stringification). Tool blocks split into separate OpenAI messages — OpenAI shape demands 1:1 between assistant `tool_calls[i]` and following `role:'tool'` rows.
   - User-role message with mixed text + tool_result blocks → tool_result blocks become `role:'tool'` rows (see above); the text portion becomes a separate `role:'user'` message preceding them.
   - Assistant message → `{role:'assistant', content: <text>, tool_calls: [...]}`. Reasoning blocks handled per `thinkingStrategy`:
     - `'none'`: drop everything.
     - `'last'`: keep `reasoning_content` only on the LAST assistant message; drop on earlier.
     - `'turn'`: keep `reasoning_content` only when `msg.seq > currentTurnSeqAnchor` AND `msg.role === 'assistant'`; drop on earlier. (The anchor is the seq of the user-frame row that triggered this runTurn — assistant + tool_result rows persisted in the loop have higher seq, so all intra-loop reasoning is preserved while older turns drop. Schema-friendly: doesn't require turn_id on assistant rows; `turn_id` stays NULL on assistant + tool_result rows per §13.2 — see L1 in spec history.)
     - `'all'`: keep on every assistant message.
3. **State block injection** — append `<state>...</state>` to the **last `role:'user'` message in the constructed OpenAI array** (post-expansion, walking backward to skip `role:'tool'` rows). Algorithm (L8):
   ```ts
   const state_block = buildStateBlock(state, profile, pickLane(state));
   for (let i = msgs.length - 1; i >= 0; i--) {
     if (msgs[i].role === 'user') {
       const cur = msgs[i].content;
       const parts: OpenAITextPart[] = typeof cur === 'string'
         ? [{ type: 'text', text: cur }]
         : cur;  // already array
       msgs[i].content = [...parts, { type: 'text', text: state_block }];
       return msgs;
     }
   }
   // Fallback (no role:'user' present — shouldn't happen in practice but defensive):
   msgs.push({ role: 'user', content: [{ type: 'text', text: state_block }] });
   ```
   This means: if the most recent persisted row was a tool_result-only message (which deconstructs into `role:'tool'` rows in OpenAI shape), the state block lands on the prior user_msg with text content — slightly stale but matches Lambda's `build_request_messages` semantics, which has the same property because Lambda's "last user-role message" search would land on a user-role tool_result row (Bedrock allows it) but the visible-text-bearing message is the same one we're targeting.

State block format (verbatim port from `system_prompt.py`):
```
<state>
{
  "chat": { ...chat slot fields... },
  "profile": { ...profile fields... }
}
active_lane: novice|narrowing|search
</state>
```

### 4.3 `fromOpenAI` semantics

Convert one assistant message's response into our internal block array:

1. If `reasoning_content` non-null: emit `{type:'thinking', thinking: reasoning_content}`.
2. If `content` non-null and non-empty: emit `{type:'text', text: content}`.
3. If `tool_calls` array non-empty: for each, emit `{type:'tool_use', id, name, input: JSON.parse(arguments)}`.

Order in output array: thinking → text → tool_use(s). Mirrors Kimi's stream order so frontend rendering reads naturally.

Edge cases:
- Both `content` and `tool_calls` populated (rare, but possible per OpenAI spec): emit both blocks. Mixed-turn handler in §5 deals with stripping.
- `tool_calls[i].arguments` is invalid JSON: synthesize an `{type:'tool_use', id, name, input:{}}` with empty input AND log a `tool_args_parse_error` event. The tool dispatch will likely fail with `is_error: true`, model gets a chance to retry.
- Empty assistant message (all fields null): emit `[]`. Should not happen in practice but defensive.

### 4.4 `stringifyToolResultContent` — flattening tool_result blocks for OpenAI

OpenAI's `role:'tool'` content is a single string. Our internal `tool_result.content` is `ContentBlock[]`. Pin the flattening (L7):

```ts
function stringifyToolResultContent(content: ContentBlock[]): string {
  return content.map(b => {
    if (b.type === 'text') return b.text;
    // tool_use / nested tool_result / thinking inside a tool_result is unexpected —
    // serialize defensively so the model at least sees something parseable.
    return JSON.stringify(b);
  }).join('\n');
}
```

**Why text-block-with-stringified-JSON instead of extending ContentBlock:** master spec §6.5 + Plan 2 frames.ts deliberately drop Bedrock's `JsonBlock` from the wire format. Internal tool dispatch in Plan 3 wraps results as `[{type:'text', text: JSON.stringify(result)}]` (see §5.3). The model parses JSON-out-of-text reliably (this is how Lambda's per-supplement justification dict already round-trips — `{slug: paragraph}` rendered as text content the model reads). No wire-schema change needed for Plan 3. If a future plan needs structured-data-as-block, adding `{type:'json', json: object}` is a clean extension.

**Stringification edge cases:**
- `is_error: true` — the `is_error` flag belongs on the OUR `tool_result` block, not on the OpenAI `role:'tool'` content string. We don't propagate it to the model directly; the failure surfaces via the text content (e.g., `"tool 'search_products' failed: ..."`) which the model reads naturally.
- Empty content array → empty string. Model sees `role:'tool'` with no content. Rare but defensive.

### 4.5 `toOpenAITools` semantics

Trivial mapping:
```ts
specs.map(s => ({
  type: 'function',
  function: { name: s.name, description: s.description, parameters: s.inputSchema }
}))
```

### 4.6 Tests (KYA-75)

Fixture-driven. Captured Kimi outputs (real wire shape) under `tests/fixtures/kimi/`:
- `text_only.json` (probe 1 capture)
- `text_streamed.jsonl` (probe 2 SSE lines)
- `tool_call.json` (probe 3 capture)
- `tool_call_streamed.jsonl` (probe 4 SSE lines)
- `mixed_text_tool.json` (synthetic — Kimi sometimes emits both)

Round-trip tests:
- `fromOpenAI(toOpenAI(history))` → reconstruction equivalent to `history` (modulo: thinking blocks may drop based on strategy; document strategy='all' as round-trip-clean).
- `toOpenAITools(TOOL_SPECS)` → assert structure for representative sample (not all 15).
- State block injection: assert lane derivation correct for novice/narrowing/search inputs.
- Strategy filtering: assert behavior matches table for each of `'none'`/`'last'`/`'turn'`/`'all'`.

No real `env.AI.run` in this layer.

---

## 5. Tool dispatch (KYA-76 — half 1)

`src/llm/tool_loop.ts` owns `runTurn`. Internal tool implementations live in `src/internal_tools/`.

### 5.1 Dispatch table

| Tool | Type | Implementation |
|---|---|---|
| `get_chat_state` | local | Drizzle: `db.select({state_json: chatMeta.state_json}).from(chatMeta).where(eq(chatMeta.id, 1)).limit(1)`. Parse, return minus base fields. |
| `update_chat_state` | local | Read state_json (Drizzle), merge per Lambda's `update_chat_state` semantics (lists dedup-append-cap-20, dicts shallow-merge, scalars replace), write back via Drizzle `db.update(chatMeta).set({state_json: JSON.stringify(merged)}).where(eq(chatMeta.id, 1))`. |
| `get_user_profile` | UserDO RPC | `env.USER_DO.get(idFromName(user_id)).getProfile(user_id)`. |
| `update_user_profile` | UserDO RPC + local | `source='user'`: `userStub.updateProfile(updates, chat_id)`. `source='agent_inferred'`: read+merge state_json's `pending_profile_updates`, write back via Drizzle. Profile unchanged. |
| `lookup_supplement_facts` | RAG (Plan 3 stub) | Returns `{text:'(Plan 4 will populate from AI Search)', sources:[]}`. |
| `lookup_safety` | RAG (Plan 3 stub) | Same shape. |
| `recommend_categories_from_goals` | local TS port | Multi-step pipeline (§5.2). |
| `search_products` | frontend | Stream reducer assembles the tool_use into the iteration's blocks. `runTurn` post-stream emits the `tool_use` WS frame iff classification is pure-frontend (mixed cases buffer-and-strip per §5.4). Persists, runTurn exits. |
| `get_product_detail` | frontend | Same. |
| `compare_products` | frontend | Same. |
| `show_product_recommendations` | frontend | Same. |
| `show_product_detail` | frontend | Same. |
| `show_product_comparison` | frontend | Same. |
| `show_supplement_suggestions` | frontend | Same. |
| `show_multiple_choice_questions` | frontend | Same. |

### 5.1.1 `update_chat_state` merge algorithm (canonical, verbatim from Lambda)

The dispatch-table summary "lists dedup-append-cap-20, dicts shallow-merge, scalars replace" hides specifics that matter (L9). Pin the algorithm here. Reference: `stages/orchestration/chat_state.py:69-87` is the canonical Python source — TS port must match its observable behavior.

```ts
// src/internal_tools/chat_state.ts
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

export function applyChatStateUpdate(
  current: ChatStateRecord,
  updates: Record<string, unknown>,
): ChatStateRecord {
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(updates)) {
    if (!(key in current)) continue;            // unknown key → skip
    const cur = (current as Record<string, unknown>)[key];

    if (Array.isArray(cur) && Array.isArray(value)) {
      // Lists: move-to-end with cap-20.
      // - Re-appearing items move to the END (most recent wins position).
      // - Cap at 20 most recent — slice keeps the LAST 20.
      const seen = [...cur];
      for (const v of value) {
        const idx = seen.indexOf(v);
        if (idx !== -1) seen.splice(idx, 1);
        seen.push(v);
      }
      merged[key] = seen.slice(-20);
    } else if (isPlainObject(cur) && isPlainObject(value)) {
      // Dicts: SHALLOW MERGE. Top-level keys replace; nested objects NOT recursively merged.
      merged[key] = { ...cur, ...value };
    } else {
      // Scalar OR type mismatch → replace.
      merged[key] = value;
    }
  }
  return merged as ChatStateRecord;
}
```

Behavioral notes:
- **List dedup uses primitive equality** (`Array.indexOf`). The schema's list fields (`secondary_goals`, `asked_questions`, `shown_product_ids`) are all `string[]` — primitive, no edge case. If a future field becomes `Array<object>`, `indexOf` falls back to identity and behavior diverges from Lambda — flag at schema-change time.
- **Dict merge is shallow.** Updating `constraints: {form: "tablet"}` over `constraints: {form: "powder", budget: 1000}` produces `{form: "tablet"}` — `budget` is dropped. (NOT `{form: "tablet", budget: 1000}`.) This matches Lambda. If Plan 5+ wants deep-merge for some keys, add a per-key policy table.
- **Type mismatch falls into "replace"** — e.g., updating a list-typed key with a string replaces with the string. Defensive but not great; tests should cover this so unintended type-mismatches surface as test failures.
- **Cap-20 is on the merged result, not on the input updates.** A single `updates` of 100 items would dedup-then-cap to last 20 of (current ++ updates).

Tests: fixture comparing TS output to Python output for representative inputs:
- Move-to-end ordering: current = `['a','b','c']`, updates = `['a','d']` → expect `['b','c','a','d']` (a moved to end, d appended).
- Cap-20: current of 18 items + updates of 5 items → final length is 20, keeping last 20.
- Shallow-merge: current = `{form:'powder', budget:1000}`, updates = `{form:'tablet'}` → final = `{form:'tablet'}` (budget dropped).
- Type-mismatch: current = `['a','b']` (list), updates = `'string'` (scalar) → final = `'string'` (replaced).
- Unknown key: updates = `{not_a_field: 'x'}` → ignored, current unchanged.

### 5.2 `recommend_categories_from_goals` internal pipeline

Verbatim port of Lambda's `generate_supplement_response`:

```ts
async function recommendCategoriesFromGoals(
  input: { goals_paragraph: string },
  ctx: { env: Env, ai_metadata: Record<string, unknown> },
): Promise<{ [supplement: string]: string }> {
  // Step 1: ailment classification (Kimi LLM call)
  const ailments = await classifyAilments(input.goals_paragraph, ctx);

  // Step 2: supplement scoring (RAG — Plan 3 stub returns {})
  const offsets = await scoreSupplementsWithRag(input.goals_paragraph, ailments, ctx);

  // Step 3: matrix algorithm — pure function, picks top 3
  const [supplements, _score] = finalRecs(ailments, offsets);

  // Step 4: per-supplement justification RAG (Plan 3 stub returns empty justifications)
  const justifications = await buildSupplementJustifications(input.goals_paragraph, supplements, ctx);
  return justifications;
}
```

Plan 3 implements steps 1 + 3 fully. Steps 2 + 4 stub; `justifications` returned will have `{supplement: ''}` empty strings for each top-3 supplement (so the model still sees the recommended supplements but no justification text). Plan 4 (KYA-71) replaces stubs.

`finalRecs`, `AILMENTS`, `SUPPLEMENTS`, `utility_array` ported verbatim from `stages/supplement_recomendation/{recomendation_system.py, data.py}` to `src/internal_tools/recommend.ts` + `recommend_data.ts`. Brute-force-best-rows algorithm is ~30 lines TS.

`classifyAilments` reuses `env.AI.run('@cf/moonshotai/kimi-k2.6', ...)` with the Lambda's `AILMENT_CLASSIFIER` prompt template. AI Gateway metadata distinguishes this nested LLM call from the main turn's via `nested_call: 'classify_ailments'`.

### 5.3 Internal tool function shape

```ts
export type ToolDispatchResult = {
  ok: true; tool_use_id: string; result: object | string;
} | {
  ok: false; tool_use_id: string; error: string;
};

export async function dispatchInternalTool(
  block: ToolUseBlock,
  ctx: {
    env: Env;
    sql: SqlStorage;
    user_id: string;
    chat_id: string;
    turn_id: string;
    iteration: number;
  },
): Promise<ToolDispatchResult>;
```

**Result wrapping (L7):** every internal tool returns a `result` value that the dispatcher wraps as `[{type:'text', text: JSON.stringify(result)}]` for the synthesized tool_result block. The model receives JSON-as-text inside the OpenAI `role:'tool'` content. No wire schema change.

```ts
// In runTurn's tool-result construction:
const toolResultBlocks = results.map(r => r.ok
  ? { type:'tool_result', tool_use_id: r.tool_use_id,
      content:[{ type:'text', text: typeof r.result === 'string' ? r.result : JSON.stringify(r.result) }] }
  : { type:'tool_result', tool_use_id: r.tool_use_id, is_error: true,
      content:[{ type:'text', text: r.error }] }
);
```

Soft error contract: every internal tool function wraps its body in `try/catch`. On throw, `dispatchInternalTool` returns `{ ok: false, error: <message> }` and the loop synthesizes an `is_error: true` tool_result block:

```ts
{
  type: 'tool_result',
  tool_use_id: <id>,
  is_error: true,
  content: [{ type: 'text', text: `tool '${name}' failed: ${error}` }]
}
```

The tool_result row gets persisted, the model sees it on the next iteration, the model recovers (retry / fallback / surface-to-user) or hits the 5-iter cap. Failure also emits a structured `console.log` event ready for Plan 4's `log()` helper.

### 5.4 Mixed-turn handling

When iter K returns a response with both internal AND frontend tool_uses:

1. **The stream reducer has already finished assembling all blocks** (text, thinking, tool_uses) but emitted ONLY text/thinking deltas + block_ends — tool_use frames have NOT been emitted yet. (See §7.3 — reducer buffers tool_uses and returns them; runTurn decides emission.)
2. **Strip frontend tool_uses from the assistant blocks** (keep text + thinking + internal tool_uses).
3. **Persist the stripped assistant message** to `messages` (role='assistant'). Frontend never sees a tool_use frame for the stripped frontend tools — they were never emitted live in mixed cases.
4. **Dispatch each internal tool_use**, each producing a tool_result block. Persist as one user-role message containing all the tool_result blocks.
5. **Re-iterate** (iteration K+1). The model sees the stripped assistant message + the tool_results in history; on the next turn it can re-emit the frontend tool_use with updated state. THAT iteration's pure-frontend output emits the tool_use frame normally.

This is **genuine Lambda parity** — Lambda's stripping happens before the response is returned to the proxy, so the proxy never sees the un-stripped output. Our buffer-then-decide scheme preserves that invariant for the WS streaming case. (Earlier draft had the reducer emit tool_uses live + tolerate drift in mixed cases; reverted in spec history under L3.)

Pseudocode in §6.2.

### 5.5 Stubbed RAG return shape

Plan 3 RAG stubs:

```ts
// lookup_supplement_facts
return { text: '(Plan 4 will populate from AI Search)', sources: [] };

// lookup_safety  
return { text: '(Plan 4 will populate from AI Search)', sources: [] };

// scoreSupplementsWithRag (inside recommend)
return {};  // empty offsets dict — matrix algorithm uses ailment-driven scoring only

// buildSupplementJustifications (inside recommend)
return Object.fromEntries(supplements.map(s => [s, '']));  // empty strings per supplement
```

These are stable contracts for Plan 4 to replace without breaking Plan 3 callers.

---

## 6. Tool loop (KYA-76 — half 2)

### 6.1 `runTurn` signature

```ts
export async function runTurn(
  ctx: DurableObjectState,
  env: Env,
  triggerTurnId: string,
  user_id: string,
  chat_id: string,
  thinkingStrategy: ThinkingStrategy,
): Promise<void>;
```

No `ws` param — `runTurn` enumerates `ctx.getWebSockets()` internally and broadcasts each emitted frame to all attached, OPEN sockets. This means:
- Mid-stream WS disconnect is harmless (the loop continues, persistence happens, dead sockets are skipped).
- Multi-window same-chat case works automatically (every attached window sees the deltas live).
- Reconnect-via-`resume` replays missed `block_end` frames from the persisted rows (Plan 2 mechanism, master spec §6.4).

Per-iteration `seq` is **pre-reserved** before the LLM call (see body) and used uniformly for all frames emitted during that iteration's stream. The DO is single-threaded so there are no concurrent writers — `MAX(seq)+1` is safe to read-then-use without a transaction.

### 6.2 Body

```ts
const ITERATION_CAP = 5;
const db = drizzle(ctx.storage);
const sql = ctx.storage.sql;

try {
  // Look up the trigger row's seq — used as the strategy anchor (§10) and to find turn_id.
  const triggerRow = db.select({
    seq: messages.seq, turn_id: messages.turn_id, content_json: messages.content_json,
  }).from(messages).where(eq(messages.turn_id, triggerTurnId)).limit(1).all()[0];
  if (!triggerRow) throw new Error(`runTurn: trigger turn_id ${triggerTurnId} not found`);
  const triggerSeq: number = Number(triggerRow.seq);

  // Reserve a seq for the turn_begin/turn_end framing (one extra slot, no row backs it).
  // turn_begin and turn_end share the trigger's seq is fine — the client distinguishes by frame.type.
  // Actually: turn_begin uses triggerSeq+0.5 conceptually but the wire only carries integers, so we
  // emit turn_begin with seq=triggerSeq (the trigger row's seq the client already knows about) —
  // it's a framing frame, not a content frame. Same for turn_end.
  const sink = createSink(ctx);
  sink.emit({ type:'turn_begin', turn_id: triggerTurnId, seq: triggerSeq });

  // L6: Path A — promote pending if the trigger is a user_msg with affirm/negate text.
  await maybePromotePending(ctx, env, triggerRow, user_id, chat_id);

  for (let iteration = 1; iteration <= ITERATION_CAP; iteration++) {
    // Read history fresh on every iter (hibernation-safe). Drizzle for the typed read.
    const history = db.select().from(messages).orderBy(messages.seq).all();
    const stateRow = db.select({ state_json: chatMeta.state_json })
      .from(chatMeta).where(eq(chatMeta.id, 1)).limit(1).all()[0];
    const state: ChatStateRecord = JSON.parse(String(stateRow?.state_json ?? '{}'));
    const profileResult = await env.USER_DO
      .get(env.USER_DO.idFromName(user_id)).getProfile(user_id);
    const profile = profileResult.ok ? profileResult.profile : EMPTY_PROFILE;

    const openaiMessages = toOpenAI({
      history,
      currentTurnSeqAnchor: triggerSeq,
      systemPrompt: COMPLETE_SYSTEM_PROMPT,
      state, profile, thinkingStrategy,
    });

    // Pre-reserve the iteration's row seq. Used uniformly for all frames emitted in this iter.
    const nextSeqRow = sql.exec(
      'SELECT COALESCE(MAX(seq),0)+1 AS s FROM messages',
    ).one();
    const iterSeq = Number(nextSeqRow['s']);
    sink.setIterSeq(iterSeq);  // sink uses this for every emit() during the iter

    // The LLM call itself — wrapped only by the outer try; specific failure mapping below.
    const stream = await env.AI.run('@cf/moonshotai/kimi-k2.6' as any, {
      messages: openaiMessages, tools: TOOL_SPECS_OPENAI, stream: true,
    }, { gateway: { id: env.AI_GATEWAY_ID, metadata: {
      chat_id, user_id, turn_id: triggerTurnId, iteration,
      thinking_strategy: thinkingStrategy,
    }}});

    // Reducer assembles all blocks; emits text/thinking deltas + block_ends; does NOT emit tool_use.
    const blocks = await consumeStream(stream, sink, { iterSeq });

    // Persist the iteration's assistant row at the pre-reserved seq.
    // turn_id is NULL on assistant rows (L1 — only user-frame rows carry turn_id for client dedup).
    db.insert(messages).values({
      seq: iterSeq, role: 'assistant',
      content_json: JSON.stringify(blocks),
      created_at: Date.now(), turn_id: null,
    }).run();

    const internalUses = blocks.filter((b: any) => b.type === 'tool_use' && isInternalTool(b.name));
    const frontendUses = blocks.filter((b: any) => b.type === 'tool_use' && !isInternalTool(b.name));

    if (internalUses.length === 0 && frontendUses.length === 0) {
      // Pure text → done. Text/thinking frames already emitted in stream finalize.
      break;
    }

    if (frontendUses.length > 0 && internalUses.length === 0) {
      // Pure frontend — emit the buffered tool_use frames now (post-stream, post-mixed-check).
      for (const fe of frontendUses) {
        sink.emit({ type:'tool_use', seq: iterSeq, block: fe });
      }
      break;
    }

    if (frontendUses.length > 0 && internalUses.length > 0) {
      // Mixed-turn — rewrite the persisted row with frontend tool_uses removed.
      // Frontend NEVER sees a tool_use frame for this iteration (genuine Lambda parity).
      const stripped = blocks.filter((b: any) =>
        !(b.type === 'tool_use' && !isInternalTool(b.name)));
      db.update(messages).set({ content_json: JSON.stringify(stripped) })
        .where(eq(messages.seq, iterSeq)).run();
    }

    // Pure internal OR mixed — dispatch internals, persist tool_result row, continue iteration.
    const results = await Promise.all(
      internalUses.map((b: any) => dispatchInternalTool(b as ToolUseBlock, {
        env, sql, user_id, chat_id, turn_id: triggerTurnId, iteration,
      }))
    );

    const toolResultBlocks = results.map(r => r.ok
      ? { type:'tool_result', tool_use_id: r.tool_use_id,
          content:[{ type:'text', text: JSON.stringify(r.result) }] }
      : { type:'tool_result', tool_use_id: r.tool_use_id, is_error: true,
          content:[{ type:'text', text: r.error }] }
    );
    const trSeq = Number(sql.exec(
      'SELECT COALESCE(MAX(seq),0)+1 AS s FROM messages',
    ).one()['s']);
    db.insert(messages).values({
      seq: trSeq, role: 'user',
      content_json: JSON.stringify(toolResultBlocks),
      created_at: Date.now(), turn_id: null,   // L1 — synthesized, no client dedup key
    }).run();

    if (iteration === ITERATION_CAP) {
      // L4: don't exit silently — the client gets a clear error frame.
      sink.emit({ type:'error', code:'iteration_cap_reached',
        message:'agent did not produce a user-visible response in 5 iterations',
        turn_id: triggerTurnId });
      logEvent({ event:'tool_loop_exhausted', chat_id, turn_id: triggerTurnId,
        total_iterations: 5,
        last_iter_internal_tools: internalUses.map((b: any) => b.name) });
    }
  }

  const highestSeq = Number(sql.exec(
    'SELECT COALESCE(MAX(seq),0) AS s FROM messages',
  ).one()['s']);
  sink.emit({ type:'turn_end', turn_id: triggerTurnId, seq: highestSeq });
} catch (err: unknown) {
  // L5: every failure path emits error + turn_end so the client never hangs.
  const code = classifyLLMError(err);  // 'llm_unavailable' | 'llm_timeout' | 'internal_error'
  const message = err instanceof Error ? err.message : String(err);
  sink.emit({ type:'error', code, message, turn_id: triggerTurnId });
  const finalSeq = Number(sql.exec(
    'SELECT COALESCE(MAX(seq),0) AS s FROM messages',
  ).one()['s']);
  sink.emit({ type:'turn_end', turn_id: triggerTurnId, seq: finalSeq });
  logEvent({ event:'turn_failed', chat_id, turn_id: triggerTurnId,
    error_code: code, error: message,
    stack: err instanceof Error ? err.stack : undefined });
}
```

`classifyLLMError` is a small heuristic in `src/llm/errors.ts`. Plan 3 ships a basic version: `'llm_timeout'` if the error message matches `/timeout|timed out/i`, `'llm_unavailable'` for fetch / network / 5xx style, `'internal_error'` as catch-all. Plan 4 refines as we observe real failure modes.

`logEvent` is a thin wrapper over `console.log(JSON.stringify(...))` Plan 3 uses; Plan 4 swaps it for the `log()` helper one site at a time.

### 6.3 Key invariants

- **History reload on every iteration** — hibernation-safe. Instance state is zero.
- **`triggerSeq` reserved once** at runTurn entry — used for thinking-strategy filtering (§10) and for the `turn_begin` frame's seq.
- **`iterSeq` reserved once per iteration** before the LLM call — used uniformly for all frames emitted during that iteration's stream (text deltas, thinking deltas, text/thinking block_ends, frontend tool_use frames). Single seq → single row → resume replay matches the live stream (L2).
- **Tool_use frames emitted by `runTurn`, not by the reducer** — guarantees mixed-turn cases never leak a transient frontend tool_use (L3, §5.4).
- **AI Gateway metadata** includes `iteration` so a single chat's 5 LLM calls are queryable separately.
- **`turn_id` is NULL** on assistant rows and on synthesized tool_result rows — only user-frame rows (`user_msg`, client-sent `tool_result`) carry `turn_id` for client dedup (L1, §13.2).
- **5-iter cap emits `error{iteration_cap_reached}` + `turn_end`** — never silent.
- **Top-level try/catch** ensures every runTurn invocation produces either `turn_end` or `error + turn_end` — client never sees `turn_begin` without a terminator (L5).

### 6.4 `ctx.waitUntil` wrapping

`runTurn` is launched via `ctx.waitUntil(this.runTurn(...))` from `handleUserMsg` and `handleToolResult`. This:
- Lets the inbound handler return immediately (the frame's already persisted; client gets ACK behavior).
- Keeps the DO alive long enough for the loop body to complete + persist, even if the WS dies mid-stream.
- Allows reconnect-via-`resume` to replay all the persisted `block_end` frames.

NOT for "wait for the human to type" — that's the no-pause architecture in §2.2.

`waitUntil` swallows exceptions silently — that's why the runTurn body's top-level try/catch (L5) is essential. Without it, an `env.AI.run` failure would leave the client hanging on an unanswered `turn_begin`.

### 6.5 Throttle interaction

Per master spec §10 and Plan 2 spec §8:
- `user_msg` triggers throttle check → if rate-limited, error frame, no runTurn.
- `tool_result` does NOT trigger throttle check (forced by client in response to our emit; throttling here breaks tool-loop semantics).
- `render_ack` does NOT trigger runTurn at all.

Already in place from Plan 2.

### 6.6 Tests (KYA-76)

Mocked `env.AI.run`. Fixture inputs cover:
- **Pure text response** → assert one assistant row persisted at iterSeq, no internal dispatches, no further iter, no tool_use frames emitted.
- **Pure internal tool_use** → dispatch + iter 2 starts with tool_result in history (and a separate tool_result row at trSeq).
- **Pure frontend tool_use** → assert tool_use frame emitted by runTurn (NOT by the reducer), at iterSeq, runTurn exits.
- **Mixed internal + frontend in iter 1** → assert NO frontend tool_use frame emitted in iter 1 (L3 — buffer-then-decide); assistant row at iterSeq has stripped content (frontend tool_use removed); internal dispatched; iter 2 begins.
- **5-iter cap** → mock model that always emits `update_chat_state`; assert iter 5 emits `error{code:'iteration_cap_reached'}` then `turn_end`. Assert structured `tool_loop_exhausted` log event. (L4)
- **Tool dispatch error** → mock internal tool throws; assert tool_result with `is_error:true` synthesized, model receives it next iter, no error frame to client.
- **`env.AI.run` throws** → mock binding throws Error('connection reset'); assert `error{code:'llm_unavailable'}` + `turn_end` emitted, structured `turn_failed` log event with stack. (L5)
- **`env.AI.run` timeout** → mock with Error('timed out'); assert `error{code:'llm_timeout'}` + `turn_end`. (L5)
- **maybePromotePending failure inside runTurn** → mock `userStub.updateProfile` to throw; assert it bubbles to the catch envelope; client gets `error{code:'internal_error'}` + `turn_end`. (L6)
- **Multiple tool_uses in one response (parallel internal)** → assert all dispatched concurrently via `Promise.all`, all results in next iter's history.
- **Strategy='turn' filter respects seq anchor** → 3 prior assistant turns each with thinking; current runTurn's iter 1 emits thinking; toOpenAI on iter 2 includes ONLY iter 1's thinking, not the prior 3 turns'. (L1, §10)
- **Resume after mid-stream disconnect** → emit 3 deltas, drop WS, reducer continues, persistence completes; client reconnects with `resume` last_seq=N; replays the row's blocks at iterSeq (the same seq as the dropped live stream). (L2)
- **Idempotency: tool_result retry doesn't re-trigger runTurn** → first tool_result inserts row + triggers runTurn; second tool_result with same turn_id sees `INSERT … ON CONFLICT … DO NOTHING RETURNING` returns 0 rows; assert NO second `ctx.waitUntil(runTurn)` call. (L10, §6.7)
- **Idempotency: user_msg retry doesn't re-trigger runTurn** → existing Plan 2 dedup re-emits prior block_end to sender; assert NO second `ctx.waitUntil(runTurn)` call on the dedup path. (L10, §6.7)

### 6.7 Idempotency rules for runTurn dispatch

Both `handleUserMsg` and `handleToolResult` dedup their persistence by `turn_id` (Plan 2 mechanism). Plan 3 must extend this: **`ctx.waitUntil(runTurn(...))` is only called when the persistence actually inserted a row.** Without this, a client retrying a frame after a network blip would trigger a SECOND `runTurn` against an already-in-flight or already-completed turn — duplicate `env.AI.run` calls (real money), duplicate internal tool dispatch (real side effects, e.g., re-running the recommend tool's nested LLM calls), and a confused client receiving frames from two parallel turns mixed together. (L10)

**Detection mechanism:** `INSERT … ON CONFLICT(turn_id) DO NOTHING RETURNING seq` — if the returned rowset has zero rows, the insert was a dedup no-op.

```ts
// handleUserMsg
async handleUserMsg(ws, frame, user_id, chat_id) {
  // ... throttle check ...
  const inserted = sql.exec(
    `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
     VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0)+1, 'user', ?, ?, ?)
     ON CONFLICT(turn_id) DO NOTHING
     RETURNING seq`,
    JSON.stringify(frame.content), Date.now(), frame.turn_id,
  ).toArray();

  if (inserted.length === 0) {
    // Dedup hit — re-emit prior block_end to sender (Plan 2 behavior); DO NOT trigger runTurn.
    // First runTurn is in flight or completed; resume covers replay if client missed frames.
    const prior = sql.exec(
      'SELECT seq, content_json FROM messages WHERE turn_id = ?', frame.turn_id,
    ).toArray();
    // ... emit prior block_end to ws (sender only), as Plan 2 does ...
    return;
  }
  // ... broadcast block_end to all peers (Plan 2 behavior) ...
  // Plan 3 — only trigger runTurn on real insert.
  this.ctx.waitUntil(this.runTurn(triggerTurnId, user_id, chat_id, thinkingStrategy));
}

// handleToolResult — Plan 3 modifies Plan 2's handler to add RETURNING + dedup-hit detection.
async handleToolResult(ws, frame, user_id, chat_id) {
  const inserted = sql.exec(
    `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
     VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0)+1, 'user', ?, ?, ?)
     ON CONFLICT(turn_id) DO NOTHING
     RETURNING seq`,
    JSON.stringify(frame.content), Date.now(), frame.turn_id,
  ).toArray();

  if (inserted.length === 0) {
    // Dedup hit — first tool_result already triggered runTurn. No-op; no broadcast either
    // (tool_result has no peer-broadcast in Plan 2).
    return;
  }
  // Plan 3 — only trigger runTurn on real insert.
  this.ctx.waitUntil(this.runTurn(triggerTurnId, user_id, chat_id, thinkingStrategy));
}
```

**`render_ack` has no idempotency concern** — it's an ack-only fast path that doesn't trigger runTurn. Plan 2's existing handler stands; no `turn_id` field on `render_ack` (the synthetic row gets NULL `turn_id` per §13.2).

**Plan 2 handler change:** `handleToolResult` in current `src/durable-objects/chat.ts` does the INSERT but doesn't have `RETURNING` or check the result. Plan 3 modifies it to add `RETURNING seq` and check before triggering runTurn. This is a small Plan 3 patch on top of Plan 2's data-layer code.

---

## 7. Streaming (KYA-77)

`src/llm/stream.ts` consumes the `env.AI.run` stream and emits WS frames.

### 7.1 Reducer signature

```ts
export type StreamSink = {
  /** Emits a server frame to all attached, OPEN WebSockets. */
  emit(frame: ServerFrame): void;
  /** The current iteration's pre-reserved seq. All frames in one iter use the same seq. */
  iterSeq: number;
  /** Called by runTurn at the top of each iteration to update the iter seq before the LLM call. */
  setIterSeq(seq: number): void;
};

export function createSink(ctx: DurableObjectState): StreamSink;

export async function consumeStream(
  stream: ReadableStream<Uint8Array>,
  sink: StreamSink,
  meta: { iterSeq: number },
): Promise<ContentBlock[]>;  // returns the assembled blocks for persistence
```

The sink no longer hands out monotonic seqs — `runTurn` pre-reserves `iterSeq` per iteration via `MAX(seq)+1` (see §6.2), and the sink uses it for every frame emitted during that iteration. This is what guarantees wire-seq == row-seq (L2): on resume, Plan 2 replays the row's blocks at the row's seq, and the client sees the same seq it saw live.

### 7.2 Implementation shape

```ts
export async function consumeStream(stream, sink, meta) {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buf = '';

  let textAccum = '';
  let reasoningAccum = '';
  let sawText = false;
  let sawReasoning = false;
  const toolBuf = new Map<number, { id: string; name: string; arguments: string }>();

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6);
      if (payload === '[DONE]') return finalize();
      if (payload.startsWith('{"response":"')) continue;  // Workers AI accounting line

      const chunk = JSON.parse(payload);
      const delta = chunk.choices?.[0]?.delta;
      const finish = chunk.choices?.[0]?.finish_reason;

      if (delta?.reasoning_content) {
        sawReasoning = true;
        reasoningAccum += delta.reasoning_content;
        // L2: every frame in this iteration uses the SAME seq (sink.iterSeq).
        sink.emit({ type:'delta', seq: sink.iterSeq,
          block:{ type:'thinking', thinking: delta.reasoning_content }});
      }
      if (delta?.content) {
        sawText = true;
        textAccum += delta.content;
        sink.emit({ type:'delta', seq: sink.iterSeq,
          block:{ type:'text', text: delta.content }});
      }
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          let entry = toolBuf.get(tc.index);
          if (!entry) { entry = { id:'', name:'', arguments:'' }; toolBuf.set(tc.index, entry); }
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name = tc.function.name;
          if (tc.function?.arguments) entry.arguments += tc.function.arguments;
        }
      }

      if (finish === 'stop' || finish === 'tool_calls') {
        return finalize();
      }
    }
  }
  return finalize();

  function finalize(): ContentBlock[] {
    const out: ContentBlock[] = [];
    if (sawReasoning) {
      out.push({ type:'thinking', thinking: reasoningAccum });
      sink.emit({ type:'block_end', seq: sink.iterSeq,
        block:{ type:'thinking', thinking: reasoningAccum }});
    }
    if (sawText) {
      out.push({ type:'text', text: textAccum });
      sink.emit({ type:'block_end', seq: sink.iterSeq,
        block:{ type:'text', text: textAccum }});
    }
    // L3: do NOT emit tool_use frames here. Buffer them as blocks; runTurn decides
    // whether to emit them after the mixed-turn check resolves (§5.4, §6.2).
    for (const entry of toolBuf.values()) {
      let input: object;
      try { input = JSON.parse(entry.arguments); }
      catch (e) {
        input = {};
        // Plan 3 console.log; Plan 4 swaps for log() helper.
        console.log(JSON.stringify({
          event: 'tool_args_parse_error',
          tool: entry.name, args_raw: entry.arguments,
          error: e instanceof Error ? e.message : String(e),
        }));
      }
      out.push({ type:'tool_use', id: entry.id, name: entry.name, input });
    }
    return out;
  }
}
```

### 7.3 Frame emission rules

- **Text deltas, thinking deltas** stream live during the iteration, all using `sink.iterSeq`. `block_end` at stream finalize with the full accumulated text/thinking, also at `iterSeq`.
- **Tool_use frames are NOT emitted by the reducer.** The reducer assembles tool_uses into the returned `ContentBlock[]` array; `runTurn` (§6.2) decides whether to emit them based on classification (pure-frontend → emit; mixed → strip + don't emit). This is the L3 fix that gives us genuine Lambda parity for mixed-turn cases.
- **All frames from one assistant iteration share `iterSeq`.** Multiple block_ends (thinking + text), multiple tool_use frames (parallel calls), all the same seq. The client distinguishes by `block.type` and `block.id`.
- **`turn_begin` uses `triggerSeq`** (the seq of the user-frame row that started this runTurn). `turn_end` uses the highest seq present at exit time.
- **No partial tool_use deltas to the client** ever. Frontend would `JSON.parse`-fail on partial JSON.

### 7.4 Backpressure

WS outbound payloads split at ≤256 KiB per master spec §6.3 brief note. In practice each delta is a single token (~3-50 bytes), well under the limit. Plan 3 implementation can ignore — assert no payload exceeds 256 KiB in tests, fail loud if it ever does.

### 7.5 Mid-stream disconnect

`ctx.waitUntil(runTurn(...))` keeps the DO alive even if the inbound WS handler has returned. If the client WS drops mid-stream:
- The reducer continues consuming the stream.
- Frames continue being emitted via `sink.emit`. Sink checks `ws.readyState !== WebSocket.OPEN` (or per-ws getWebSockets enumeration) and skips dead ones.
- The persisted assistant row (and any tool_result rows) lands.
- Client reconnects → `resume` frame → ChatDO replays all `messages > last_seq` (Plan 2 already handles this).

### 7.6 Tests (KYA-77)

Mock the `ReadableStream<Uint8Array>` with captured Kimi SSE chunks. Tests:
- Text stream: 5 reasoning chunks + 5 content chunks → assert 5 thinking deltas + 5 text deltas + 1 thinking block_end + 1 text block_end (in order).
- Tool stream: 1 header tool_call chunk + 5 partial-arguments chunks + finalize → assert ZERO partial tool_use frames, one finalized tool_use frame with parsed args.
- Mixed (text + tool): assert text block_end emitted before tool_use frame.
- Bad JSON in tool args: assert tool_use emitted with `input: {}` and `tool_args_parse_error` log.
- Dead WS during stream: assert reducer completes, persistence still happens.

Real Kimi integration test gated behind `RUN_LLM_INTEGRATION=1`:
- One round-trip via `wrangler dev` calling the production binding, asserts SSE shape matches §3.2.

---

## 8. State block injection

### 8.1 What the model sees at request time

The Lambda's `build_request_messages` clones msg_history and appends a synthetic state block as a final TEXT block on the **most recent user-role message**. Block content = pretty-JSON of `chat` slot fields + `profile` fields + `active_lane` string.

In OpenAI shape, our user-role tool_result rows have been deconstructed into `role:'tool'` messages — they do NOT count as `role:'user'` for state injection (L8). We walk backward to the **last `role:'user'`** message specifically, skipping `role:'tool'` rows.

```ts
// In toOpenAI, after constructing the array as in §4.2 steps 1–2:
const stateBlock = buildStateBlock(state, profile, pickLane(state));

let injected = false;
for (let i = msgs.length - 1; i >= 0; i--) {
  if (msgs[i].role === 'user') {
    const cur = msgs[i].content;
    const parts: OpenAITextPart[] = typeof cur === 'string'
      ? [{ type:'text', text: cur }]
      : (cur as OpenAITextPart[]);
    msgs[i] = { ...msgs[i], content: [...parts, { type:'text', text: stateBlock }] };
    injected = true;
    break;
  }
}
// Defensive fallback — shouldn't fire in practice (every chat starts with user_msg text).
if (!injected) msgs.push({ role:'user', content: [{ type:'text', text: stateBlock }] });
```

**Why "last `role:'user'`" specifically (not "last user-role message of any kind"):** when the most recent persisted row is a tool_result-only message (which happens in `tool_result`-triggered runTurns), it deconstructs into `role:'tool'` rows in OpenAI shape. Appending a state block to a `role:'tool'` message would break OpenAI's strict tool_call→tool sequencing and pollute the tool's response content. Walking back to the prior user_msg with text gives us a semantically clean place — "user said this AND here's the current state context."

This is slightly different from Lambda's literal behavior (Lambda lands on the last user-role row regardless of content shape, including tool-result-only rows) but it's the closest OpenAI-shape equivalent and observable behavior matches: the state ends up adjacent to the user's text input. The agent reading the prompt sees the same `<state>...</state>` content right before the model's next move.

The state block is **never persisted**. It exists only in the in-memory messages array constructed for this iteration's `env.AI.run` call. Next iteration recomputes — internal tool dispatch may have updated state.

### 8.2 Lane derivation

Verbatim port of `pick_lane` from `system_prompt.py`:

```ts
const LANE_SIGNAL_CUTOFF = 3;
export type Lane = 'novice' | 'narrowing' | 'search';

export function pickLane(state: ChatStateRecord): Lane {
  if (state.category_in_focus == null) return 'novice';
  const hasBudget = state.budget_min != null || state.budget_max != null;
  const constraintCount = Object.keys(state.constraints).length;
  const signals = (hasBudget ? 1 : 0) + constraintCount;
  return signals < LANE_SIGNAL_CUTOFF ? 'narrowing' : 'search';
}
```

### 8.3 State block format

Verbatim port of `build_state_block` formatting:

```
<state>
{
  "chat": {
    "primary_goal": ...,
    "secondary_goals": [...],
    "category_in_focus": ...,
    "budget_min": ...,
    "budget_max": ...,
    "constraints": {...},
    "asked_questions": [...],
    "shown_product_ids": [...],
    "pending_profile_updates": {...},
    "scratch_notes": ...
  },
  "profile": {
    ...UserProfileRecord fields, see §11 of master spec...
  }
}
active_lane: <novice|narrowing|search>
</state>
```

Pretty-printed with `JSON.stringify(obj, null, 2)`. Field whitelist enforced (no DO meta or DynamoDB-base columns leak).

---

## 9. Pending profile updates lifecycle

Two-path design verbatim from Lambda. Both paths preserved for behavior parity.

### 9.1 Path A — auto-promote on text affirm/negate

Called from inside `runTurn` BEFORE the iteration loop, AFTER `turn_begin` is emitted (L6). Living inside the runTurn try/catch envelope means a failure in `userStub.updateProfile` (or any other reason maybePromotePending throws) surfaces as a clean `error{code:'internal_error'}` + `turn_end` to the client — never a hang.

```ts
async handleUserMsg(ws: WebSocket, frame: UserMsgFrame, user_id: string, chat_id: string) {
  // Plan 2 — throttle check, persist user_msg row.
  // ...
  // L6: maybePromotePending moved INSIDE runTurn (see §6.2), no longer awaited here.
  this.ctx.waitUntil(runTurn(...));
}
```

`classifyConfirmation` (in `src/llm/confirmation.ts`):

```ts
const AFFIRM_TOKENS = new Set(['yes','yep','yeah','correct','right','confirm','true','ok','okay']);
const NEGATE_TOKENS = new Set(['no','nope','wrong','incorrect','false','not']);

export function classifyConfirmation(text: string): 'affirm' | 'negate' | null {
  const lowered = text.trim().toLowerCase();
  if (!lowered) return null;
  const firstWord = lowered.split(/\s+/)[0]?.replace(/[.!,?]+$/, '');
  if (firstWord && AFFIRM_TOKENS.has(firstWord)) return 'affirm';
  if (firstWord && NEGATE_TOKENS.has(firstWord)) return 'negate';
  return null;
}
```

`maybePromotePending` reads the trigger row directly from history (passed in by runTurn), not from the inbound frame — this lets it correctly skip `tool_result`-triggered runTurns (where there's no plain user text to classify):

```ts
async function maybePromotePending(
  ctx: DurableObjectState, env: Env,
  triggerRow: { role: string; content_json: string },
  user_id: string, chat_id: string,
): Promise<void> {
  // Skip if the trigger isn't a user-role message with text content
  // (tool_result-triggered runTurns have no plain text to classify).
  if (triggerRow.role !== 'user') return;
  const blocks = JSON.parse(triggerRow.content_json) as ContentBlock[];
  const textBlocks = blocks.filter(b => b.type === 'text');
  if (textBlocks.length === 0) return;  // tool_result-only message

  const db = drizzle(ctx.storage);
  const sql = ctx.storage.sql;

  const stateRow = db.select({ state_json: chatMeta.state_json })
    .from(chatMeta).where(eq(chatMeta.id, 1)).limit(1).all()[0];
  const state = JSON.parse(String(stateRow?.state_json ?? '{}'));
  const pending = state.pending_profile_updates ?? {};
  if (Object.keys(pending).length === 0) return;

  const text = textBlocks.map((b: any) => b.text).join(' ');
  const intent = classifyConfirmation(text);
  if (intent === null) return;

  if (intent === 'affirm') {
    await env.USER_DO.get(env.USER_DO.idFromName(user_id))
      .updateProfile(pending, chat_id);
  }
  // 'affirm' or 'negate' both clear pending.
  state.pending_profile_updates = {};
  db.update(chatMeta).set({ state_json: JSON.stringify(state) })
    .where(eq(chatMeta.id, 1)).run();

  console.log(JSON.stringify({
    event: 'pending_promoted', chat_id, intent,
    keys: Object.keys(pending),
  }));
}
```

### 9.2 Path B — agent-driven explicit commit

The agent emits `update_user_profile(updates: <pending_data>, source: 'user')` after seeing user's MCQ answer + reading `chat_state.pending_profile_updates`. Then `update_chat_state({pending_profile_updates: {}})` to clear.

No infrastructure for Path B. It just falls out of normal tool dispatch.

### 9.3 Last_updated_by semantics

Plan 2 schema has `profile.last_updated_by` (text column). UserDO.updateProfile takes `by_chat_id?: string` and stores it as `last_updated_by`. Path A passes `chat_id`, so promotions via Path A look identical in storage to direct user-source commits.

The Lambda's `last_updated_by: 'user_confirmed_inferred'` distinction is **not preserved at the storage layer** in Plan 3. (Source tagging would require either a new column or JSON metadata in `data_json`, and Plan 3 isn't migrating schema.) If observability later needs this distinction, Plan 4+ can add it. Path A still emits a `pending_promoted` log event so the audit trail exists in Workers Logs.

### 9.4 Tests

- Pending non-empty + trigger is user_msg with text "yes" → assert `userStub.updateProfile` called with pending payload, pending cleared in chat_meta, `pending_promoted` log event.
- Pending non-empty + trigger is user_msg with text "no" → assert pending cleared, profile unchanged, log event.
- Pending non-empty + trigger is user_msg with text "maybe" → assert pending unchanged, profile unchanged.
- Pending empty + any trigger → no-op (early return, no DB read after empty check).
- **Trigger is `tool_result`** (role='user' but no text blocks) → assert maybePromotePending early-returns, no classifier call, no profile update. Pending unchanged.
- **`userStub.updateProfile` throws** → assert exception propagates to runTurn's catch envelope, client sees `error{code:'internal_error'}` + `turn_end` (L6 path).

---

## 10. Thinking-block preservation strategy

### 10.1 Configurability

```ts
type ThinkingStrategy = 'none' | 'last' | 'turn' | 'all';
```

| Value | toOpenAI behavior |
|---|---|
| `'none'` | Drop ALL thinking blocks from history. |
| `'last'` | Keep thinking only on the most recent assistant message. |
| `'turn'` | Keep thinking only on assistant rows where `msg.seq > currentTurnSeqAnchor` AND `msg.role === 'assistant'` (intra-turn coherence — see L1 in spec history; assistant rows have NULL `turn_id` so we filter by seq instead). **Default.** |
| `'all'` | Keep thinking on every assistant message ever. |

### 10.2 Configuration surfaces (precedence: most-specific wins)

1. **Per-request override** — query param on `/chat?...&thinking_strategy=last`. Captured by `ChatDO.fetch` (the upgrade handler) and stored in the WS attachment alongside `user_id`/`chat_id`. Plan 2's attachment shape extends from:
   ```ts
   { user_id: string; chat_id: string }
   ```
   to:
   ```ts
   { user_id: string; chat_id: string; thinking_strategy?: ThinkingStrategy }
   ```
   `runTurn` reads it from `ws.deserializeAttachment()` on every entry. (No new schema column — attachment is per-WS state held by the runtime.)
2. **Env var** — `vars.THINKING_PRESERVATION_STRATEGY` in `wrangler.jsonc`. Deploy-scoped. Default `'turn'`.

```ts
function pickStrategy(
  env: Env, attachmentOverride: ThinkingStrategy | null,
): ThinkingStrategy {
  if (attachmentOverride) return attachmentOverride;
  const v = env.THINKING_PRESERVATION_STRATEGY;
  if (v === 'none' || v === 'last' || v === 'turn' || v === 'all') return v;
  return 'turn';
}
```

### 10.3 AI Gateway tagging

Every `env.AI.run` call passes `thinking_strategy` in the gateway metadata. AI Gateway log queries can group/filter by strategy → empirical comparison of token counts, latency, output quality across strategies on real traffic.

### 10.4 Replay endpoint (Plan 4 forward-compat)

Plan 3 supports the per-request override. Plan 4's debugger could add:
```
POST /debug/replay?chat_id=X&up_to_seq=N&strategies=none,last,turn,all
```
to run the same history through 4 strategies and return outputs side-by-side. No structural change needed in Plan 3 to enable this; just the parameter pass-through must be in place.

### 10.5 Tests

Round-trip through `toOpenAI` for each strategy with a fixed history:
- History: 3 prior turns (each: user_msg row at seqs [1,4,7], assistant rows with thinking at seqs [2,5,8], tool_result rows at [3,6,9]); current trigger user_msg at seq 10; in-flight iter 1 assistant at seq 11.
- Assert `'none'`: 0 thinking blocks survive into the OpenAI output across all assistant rows.
- Assert `'last'`: thinking from the seq=11 assistant row survives; thinking on seqs 2/5/8 dropped.
- Assert `'turn'` with `currentTurnSeqAnchor=10`: thinking on seq=11 (in-flight) survives; seqs 2/5/8 (older) dropped. Thinking on the trigger user_msg row (seq 10) — N/A, user rows don't have thinking blocks; if one did, it'd drop because the filter requires `role === 'assistant'`.
- Assert `'all'`: every thinking block survives.

---

## 11. System prompt

### 11.1 Port

`src/llm/system_prompt.ts` exports:

```ts
export const COMPLETE_SYSTEM_PROMPT: string = `
You are a virtual assistant for the website "Kyaloon", India's leading AI-powered supplement website.
...
`.trim();
```

Verbatim port of `stages/orchestration/system_prompt.py:COMPLETE_SYSTEM_PROMPT` with **one removal**: the `# Reasoning visibility` paragraph (the `<thinking>` tag instruction) is dropped. Kimi K2.6 emits reasoning natively via `reasoning_content`; the prompt-level instruction is redundant and the markdown markers would compete with the native mechanism.

### 11.2 Other content preserved verbatim

- # Tools overview
- # Lane instructions (novice / narrowing / search)
- # State location and interpretation (`<state>` block format)
- # Interop rules (one-action-per-turn, durable-fact-confirmation, agent_inferred + show_mcq)
- # Page context and style

### 11.3 Tests

- Snapshot test: assert `COMPLETE_SYSTEM_PROMPT` byte-for-byte equal to a fixture file (so prompt drift surfaces in PR review).
- Negative: assert no `<thinking>` instruction substring present (catches an accidental re-add).

---

## 12. Observability (AI Gateway integration)

Per master spec §11. Plan 3 wires the metadata; Plan 4 wires the structured `log()` helper.

### 12.1 Per-call metadata

Every `env.AI.run` call (main turn + nested ailment classifier):

```ts
{
  gateway: {
    id: env.AI_GATEWAY_ID,
    metadata: {
      chat_id: string,
      user_id: string,
      turn_id: string,
      iteration: number,            // 1..5
      nested_call?: 'classify_ailments',  // present only on nested LLM calls inside recommend tool
      thinking_strategy: ThinkingStrategy,
      tool_dispatch_errors?: string[],  // names of tools that failed in prior iter, if any
    },
  },
}
```

### 12.2 Captured AI Gateway log fields

Cloudflare AI Gateway captures: prompt + response, token counts, latency, cache hit/miss, model, gateway ID, our metadata. All searchable.

`env.AI.aiGatewayLogId` is a property on the Workers AI binding that's set after each call. We capture it as a **local variable** in the runTurn iteration's scope IMMEDIATELY after `await env.AI.run(...)` returns, then thread it into the `llm_call` log event of the SAME scope. **Never assign to `this.foo`** (L11) — DO instance state is zero per CLAUDE.md ("no instance-var caches; reload from SQLite each handler"); hibernation eviction would lose any cached value, and concurrent calls in the same DO (e.g., the recommend tool's nested LLM call inside `Promise.all` of internal dispatch) would race for `env.AI.aiGatewayLogId`.

```ts
// In runTurn iteration body:
const stream = await env.AI.run('@cf/moonshotai/kimi-k2.6' as any, { ... }, { gateway: { ... }});
const aiGatewayLogId: string | undefined = (env.AI as any).aiGatewayLogId;  // local capture

// ... consumeStream, persistence, classification ...

logEvent({
  event: 'llm_call', chat_id, user_id, turn_id: triggerTurnId, iteration,
  model: '@cf/moonshotai/kimi-k2.6', thinking_strategy: thinkingStrategy,
  ai_gateway_log_id: aiGatewayLogId,
  input_tokens, output_tokens, latency_ms,
});
```

Same pattern inside `classifyAilments` (the recommend tool's nested LLM call): capture log id locally, log with `nested_call: 'classify_ailments'` to distinguish from the main turn's call. No cross-handler/cross-iteration persistence of the log id is needed — AI Gateway's metadata fields (chat_id, turn_id, iteration, nested_call) are sufficient for post-hoc correlation.

### 12.3 console.log structured events (Plan 3 ad-hoc)

Plan 3 emits:

```ts
console.log(JSON.stringify({
  event: 'turn_begin',
  chat_id, user_id, turn_id,
  msg_count, content_summary: <first 100 chars of latest user_msg text>,
}));
console.log(JSON.stringify({
  event: 'llm_call',
  chat_id, turn_id, iteration,
  model: '@cf/moonshotai/kimi-k2.6',
  thinking_strategy,
  ai_gateway_log_id,
  input_tokens, output_tokens,
  latency_ms,
}));
console.log(JSON.stringify({
  event: 'tool_dispatch',
  chat_id, turn_id, iteration,
  tool, input_keys: <Object.keys of tool input>,
  latency_ms, error: <string|undefined>,
}));
console.log(JSON.stringify({
  event: 'turn_end',
  chat_id, turn_id,
  total_iterations, total_latency_ms,
  output_block_count,
}));
```

Plan 4 swaps `console.log(JSON.stringify({...}))` for `log({...})` site-by-site. Plan 3 just uses the structured shape so the swap is mechanical.

---

## 13. Persistence

### 13.1 Schema unchanged

Plan 3 ships **no migration**. All required schema is in Plans 1–2:
- `messages.id, seq, role, content_json, created_at, turn_id`
- `chat_meta.state_json` (used for `pending_profile_updates`)
- `profile.data_json, last_updated_at, last_updated_by`

### 13.2 What gets a row

`turn_id` is the **client-supplied dedup key** (Plan 2 contract). It lives only on rows whose source frame carried one. Server-synthesized rows (assistant outputs, internal tool_results, render-ack synthetics) all set `turn_id = NULL`. The (`turn_id` UNIQUE, NULLs distinct) constraint from Plan 2 still does its job — only one row per client `turn_id`. This is the L1 fix.

| Trigger | Row | role | content_json | turn_id | seq | When |
|---|---|---|---|---|---|---|
| Inbound `user_msg` frame | 1 | `'user'` | `frame.content` (verbatim) | `frame.turn_id` | atomic MAX+1 | Plan 2 — `handleUserMsg` |
| Inbound `tool_result` frame | 1 | `'user'` | `frame.content` | `frame.turn_id` | atomic MAX+1 | Plan 2 — `handleToolResult` |
| Inbound `render_ack` frame | 1 | `'user'` | synthetic `[{tool_result, displayed:true}]` | NULL | atomic MAX+1 | Plan 2 — `handleRenderAck` |
| runTurn iter K assistant output (pure text or pure frontend tool_use) | 1 | `'assistant'` | output blocks (text + thinking + tool_uses) | **NULL** | pre-reserved `iterSeq` | Plan 3 — runTurn |
| runTurn iter K assistant output (mixed internal+frontend) | 1 | `'assistant'` | **stripped** blocks (frontend tool_uses removed) | **NULL** | pre-reserved `iterSeq` | Plan 3 — runTurn (§13.3) |
| runTurn iter K internal tool_results | 1 | `'user'` | array of tool_result blocks (`is_error: true` if dispatch failed) | **NULL** | pre-reserved `trSeq` | Plan 3 — runTurn |

### 13.3 Mixed-turn persistence rule (revised — buffer-then-decide)

Per L3, the stream reducer no longer emits `tool_use` frames live; `runTurn` decides post-stream. This simplifies persistence — there's no window where a transient un-stripped row exists:

1. The reducer assembles all blocks (text + thinking + tool_uses) and returns them; **only text/thinking deltas+block_ends were emitted live**.
2. `runTurn` classifies the iteration's blocks (pure-text / pure-internal / pure-frontend / mixed).
3. **Pure-text or pure-internal:** persist `INSERT INTO messages (seq, role, content_json, turn_id) VALUES (iterSeq, 'assistant', JSON.stringify(blocks), NULL)`. No tool_use frames emitted (none to emit, or they were internal and dispatch begins next).
4. **Pure-frontend:** persist as in (3). Then emit one `tool_use` WS frame per buffered tool_use, all at `iterSeq`.
5. **Mixed:** persist as in (3) with the **full** blocks. Immediately rewrite via `UPDATE messages SET content_json = ? WHERE seq = ?` with the stripped content (frontend tool_uses removed). NO `tool_use` frames emitted — the next iteration is responsible for any clean re-emission.

The rewrite preserves the "what did the model actually emit" debugging signal in DO PITR (which tracks SQL state history) without ever exposing a transient frontend tool_use to the client. Plan 4's debugger can read PITR for forensics if needed.

### 13.4 Thinking blocks in persistence

Thinking blocks **are** persisted in `content_json` alongside text and tool_use blocks. Plan 3 stores them so:
- Debugging can replay the full agent reasoning trail.
- The configurable `thinking_strategy` can re-include them based on the seq-anchor filter (§10).
- AI Gateway logs are not the only authoritative source of reasoning (Workers Logs cap at 7 days; DO PITR is 30 days).

The frontend already handles thinking blocks (Lambda contract): `display:none` or behind a disclosure.

### 13.5 `seq` continues to be monotonic across all rows

Per Plan 2 invariant. Assistant rows + tool_result rows + user rows all share the same monotonic counter. This is what makes `resume` cheap. Plan 3 adds a **pre-reservation** wrinkle: `runTurn` reads `MAX(seq)+1` BEFORE the LLM call and uses that value as `iterSeq` for both the live stream's frames and the eventual INSERT. Safe because the DO is single-threaded — no concurrent writer can claim the seq between read and INSERT.

This is the L2 fix: wire-seq == row-seq, so on resume the replayed `block_end` frames carry the same seq the live stream used.

### 13.6 Drizzle vs raw SQL — usage rule

Plan 1 + Plan 2 established the pattern; Plan 3 follows it:

- **Drizzle builders** (`db.select()`, `db.insert(...).values(...)`, `db.update(...).set(...)`) for typed CRUD: SELECTs with predicates/ordering/joins, INSERTs with column-typed values, UPDATEs with column-typed sets. Type-safe, drift-resistant.
- **Raw `sql.exec(...)`** for SQLite-specific features and atomic single-statement ops that Drizzle's API doesn't cleanly express:
  - `INSERT OR IGNORE` (singleton init)
  - `INSERT … ON CONFLICT(turn_id) DO NOTHING RETURNING` (Plan 2 dedup pattern)
  - `json_patch()` (RFC 7396 merge — no Drizzle expression equivalent)
  - `COALESCE(MAX(seq), 0) + 1` and other aggregate-driven sequences
  - `COUNT(*)` with predicates (throttle counters)

If a query is "typed CRUD with no SQLite-only feature," prefer Drizzle. If it's "atomic op that depends on SQLite-only behavior," use raw SQL. Don't reach for raw SQL just to avoid Drizzle imports — the type safety is the win.

The Drizzle skill rule (`.agents/skills/drizzle/SKILL.md`) applies wherever Drizzle IS used: `db.select()` builder only, no `db.query.*` relational API, one-to-many = two queries.

### 13.7 ErrorCode wire enum extensions

Plan 2's `src/wire/frames.ts` reserves `ErrorCode` as a string union and noted Plan 3 would extend it. Plan 3 adds:

```ts
export type ErrorCode =
  | 'invalid_frame'              // Plan 2
  | 'rate_limited'               // Plan 2
  | 'unknown_chat'               // Plan 2 (reserved)
  | 'not_owner'                  // Plan 2 (reserved for Plan 4 sharing)
  | 'internal_error'             // Plan 2 catch-all
  // ↓ added by Plan 3
  | 'iteration_cap_reached'      // L4 — 5-iter loop exhausted
  | 'llm_unavailable'            // L5 — env.AI.run threw network/5xx/etc
  | 'llm_timeout'                // L5 — env.AI.run timeout flavor
  ;
```

`classifyLLMError` in `src/llm/errors.ts` maps `unknown` → one of these. Heuristic: regex `/timeout|timed out|deadline/i` on message → `'llm_timeout'`; regex `/fetch|network|ECONNRESET|503|502|504/i` → `'llm_unavailable'`; default → `'internal_error'`.

---

## 14. Test strategy

### 14.1 Hybrid: mock by default, opt-in integration suite

Three buckets:

| Bucket | Location | When run | Auth needed |
|---|---|---|---|
| **Unit (mocked)** | `tests/llm/*.test.ts` | Every PR (CI) | None |
| **Integration (real Kimi)** | `tests/llm/integration/*.integration.test.ts` | Manual / nightly workflow | `wrangler login` or `CLOUDFLARE_API_TOKEN` |
| **Fixture-only (replay)** | `tests/fixtures/kimi/*.{json,jsonl}` | Captured once per spec revision | One-off capture script |

Vitest projects:
```ts
// vitest.config.ts (sketch)
{
  test: {
    projects: [
      { name:'unit', include:['tests/**/*.test.ts'], exclude:['**/integration/**'] },
      { name:'integration',
        include:['tests/**/*.integration.test.ts'],
        env: { RUN_LLM_INTEGRATION: '1' },
        // remoteBindings: true on the AI binding, requires auth
      },
    ],
  },
}
```
PR CI runs `pnpm test` → unit only. Integration suite runs via `pnpm test --project integration` or a manually-triggered GitHub Action.

### 14.2 Captured fixtures

`tests/fixtures/kimi/` ships with at least these (captured against deployed Kimi K2.6):
- `text_only.json` — non-streaming text response
- `text_streamed.jsonl` — SSE chunks for streaming text
- `tool_call.json` — non-streaming tool call
- `tool_call_streamed.jsonl` — SSE chunks for streaming tool call
- `mixed_text_tool.json` — both text and tool_call (synthetic — Kimi rarely emits mixed naturally)
- `multi_tool.json` — two parallel tool_calls (synthetic)
- `reasoning_only.json` — empty content + non-empty reasoning_content (rare path)

Capture script lives in `scripts/capture-kimi-fixtures.ts`. Re-runs whenever Kimi's wire shape may have shifted (manually triggered after Workers AI changelog updates).

### 14.3 Integration test scope (small)

~5 end-to-end tests — these cost real tokens, so kept tight:
- "Hello" → assert pure text response.
- "Search creatine under $30" → assert `search_products` frontend tool_use emitted.
- Internal dispatch path: simulated user_msg that should trigger `update_chat_state` → assert internal dispatch happens, iter 2 begins.
- Reasoning streamed before content: assert `reasoning_content` deltas precede `content` deltas in the chunk order.
- Mixed-turn case: prompt designed to elicit both internal + frontend in one response; assert mixed-turn handler stripped + dispatched correctly.

Cost: ~$0.10–0.20 per integration suite run. Acceptable for nightly + pre-merge runs.

### 14.4 No real LLM in unit tests

`env.AI.run` is mocked in the `unit` project. Mock receives the messages array + tools array + options object; returns a fixture-driven response (text, tool_call, streaming chunks, etc).

---

## 15. File layout

```
src/
├─ llm/
│  ├─ translator.ts          ← KYA-75 (toOpenAI / fromOpenAI / toOpenAITools)
│  ├─ tool_loop.ts           ← KYA-76 (runTurn, mixed-turn, dispatch table)
│  ├─ stream.ts              ← KYA-77 stream reducer
│  ├─ tool_specs.ts          ← TS port of all 15 tool specs
│  ├─ system_prompt.ts       ← TS port of COMPLETE_SYSTEM_PROMPT
│  ├─ lane.ts                ← pickLane(), LANE_SIGNAL_CUTOFF
│  ├─ state_block.ts         ← buildStateBlock()
│  ├─ constants.ts           ← KYALOON_CATEGORIES, SUPPLEMENT_FORMS, etc.
│  └─ confirmation.ts        ← classifyConfirmation(), maybePromotePending()
│
├─ internal_tools/
│  ├─ chat_state.ts          ← get/update chat_meta.state_json (local SQL)
│  ├─ user_profile.ts        ← UserDO RPC wrappers
│  ├─ recommend.ts           ← matrix algo + ailment classifier (RAG steps stub)
│  ├─ recommend_data.ts      ← AILMENTS, SUPPLEMENTS, utility_array (verbatim port)
│  └─ rag.ts                 ← lookup_supplement_facts/lookup_safety stubs
│
└─ durable-objects/
   └─ chat.ts                ← Plan 2 file, extended with handleUserMsg→runTurn dispatch

tests/
├─ llm/
│  ├─ translator.test.ts
│  ├─ tool_loop.test.ts
│  ├─ stream.test.ts
│  ├─ confirmation.test.ts
│  └─ integration/
│     ├─ end_to_end.integration.test.ts
│     └─ streaming.integration.test.ts
└─ fixtures/
   └─ kimi/                  ← captured wire fixtures

scripts/
└─ capture-kimi-fixtures.ts  ← regenerates fixtures from deployed model
```

---

## 16. Branch + delivery

- **Spec branch:** `rohan/cf-llm-layer-spec` off `rohan/cf-data-layer` (this doc + the implementation plan land here).
- **Implementation branch:** `rohan/cf-llm-layer` off `main` **after** Plan 2 PR merges, with this spec + plan rebased forward.
- **Order of commits in the implementation branch:**
  1. KYA-75 (translator + tool_specs + system_prompt + state_block + lane + constants) — bite-sized commits per file.
  2. KYA-76 (tool_loop + dispatch + internal_tools/* + confirmation + maybePromotePending) — bite-sized commits per file.
  3. KYA-77 (stream + ChatDO wiring + integration into runTurn) — bite-sized commits per concern.
- **One PR at the end.**

---

## 17. Open questions / deferred decisions

1. **Source tagging on profile updates.** Lambda distinguishes `last_updated_by: 'user' | 'agent' | 'user_confirmed_inferred'`. Plan 3 stores `chat_id` in that column instead. If post-cutover analytics need the source distinction, Plan 5+ adds either a new column or `_meta.source` in `data_json`. Low priority.
2. **Recommend tool LLM model.** Plan 3 uses Kimi K2.6 for the ailment classifier. If latency or cost shows up in observability, Plan 5+ could switch to a smaller model (e.g. `@cf/meta/llama-3.1-8b-instruct`).
3. **Cache hit-rate parity with Bedrock.** Workers AI Kimi auto-prefix-caches. Plan 4 observability surfaces the rate; if dramatically worse than Lambda, revisit (e.g., add Anthropic via AI Gateway as alternative provider). Out of Plan 3 scope.
4. **Token-budget tuning.** Plan 3 uses Kimi defaults (no `max_tokens`). If 5-iter loops hit CPU/token caps, Plan 5 adds caps + degrades gracefully.
5. **`recommend_categories_from_goals` matrix regen.** Static matrix is verbatim hardcoded data port. Pipeline to regenerate when categories or RAG shifts is a post-cutover concern.
6. **Per-chat strategy stickiness.** Plan 3 supports env-default + per-request override on `thinking_strategy`. If experiments later need "this chat always uses strategy X across reconnects", add a `chat_meta.thinking_strategy` column. Low priority.
7. **ChatDO read of `last_updated_by`.** Path A overwrites with `chat_id`. If the agent ever needs to read this column to differentiate auto-promotions from explicit commits, that path stops working. Acknowledged; revisit if a tool needs it.

---

## 18. Cross-references

- **Plan 1 / Foundation:** `docs/superpowers/plans/2026-05-01-foundation.md` — schemas, migration runner, auth, HTTP routing, WS upgrade scaffold.
- **Plan 2 / Data layer:**
  - Brief: `docs/superpowers/plans/2026-05-02-data-layer-brief.md`
  - Spec: `docs/superpowers/specs/2026-05-02-data-layer-design.md`
  - Plan: `docs/superpowers/plans/2026-05-02-data-layer.md`
- **Plan 3 / This doc:**
  - Brief: `docs/superpowers/plans/2026-05-02-llm-layer-brief.md`
  - Spec: this file (`2026-05-04-llm-layer-design.md`)
  - Plan: `docs/superpowers/plans/2026-05-04-llm-layer.md` (to be written next)
- **Master spec:** `docs/superpowers/specs/2026-05-01-cloudflare-migration-design.md` — sections cross-referenced throughout this doc.
- **Lambda reference (verbatim port sources):**
  - `stages/orchestration/orchestration.py` — tool loop semantics
  - `stages/orchestration/system_prompt.py` — system prompt + lane + state block
  - `stages/orchestration/frontend_tools.py` — 8 frontend tool specs
  - `stages/orchestration/knowledge_tools.py` — 3 RAG + recommend tool specs
  - `stages/supplement_recomendation/{recomendation_system.py, data.py, supplement_chat.py, prompts.py}` — recommend tool internals
  - `utils/{chat_state.py, user_profile.py}` — internal tool dispatch logic + tool specs
  - `utils/constants.py` — enum constants for tool spec validation
  - `lambda_function.py` — `_classify_user_confirmation` + `promote_pending_if_user_confirmed`
- **Frontend integration brief:** `docs/reference/lambda-frontend-integration.md` — tool surface, render-tool ack, content blocks, MCQ shape.
- **Drizzle skill:** `.agents/skills/drizzle/SKILL.md` — `db.select()` builder only.
- **Wire shape probes:** captured 2026-05-04 from deployed Kimi K2.6 via REST API. Probe data informed §3.
