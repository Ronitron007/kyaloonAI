# Frontend Integration Brief

Living spec for the proxy/frontend team. Describes the lambda's request/response contract, the tool surface, render-tool rendering rules, and protocol expectations. Match this against your proxy implementation.

---

## 1. The lambda's role

The lambda is the agent backend — single Bedrock Converse loop, in-memory tool dispatch for all internal tools, returns assistant message(s) to the proxy after each turn. Proxy/frontend executes "frontend tools" (search + display) and feeds results back.

State the lambda owns:
- `ChatRecord` — message history (DynamoDB).
- `ChatStateRecord` — per-chat slots (this conversation's working memory). Internal — proxy never sees it directly.
- `UserProfileRecord` — durable user-level profile across chats.

State the proxy/frontend owns:
- Rendering of all `show_*` tool calls.
- Executing `search_*`, `get_product_*`, `compare_products` tool calls.
- User auth/account.
- Anything to do with the actual product DB.

---

## 2. Wire format

### Request shape (POST to lambda function URL)

```json
{
  "user_id": "...",
  "chat_id": "...",
  "version": <int>,
  "action": "CREATE" | "APPEND" | "EDIT" | "GET" | "UNDO" | "DELETE" | "MIGRATE",
  "messages": [<ConverseMessage>],
  "data": <action-specific>
}
```

Headers should include `x-request-id` for tracing (logged by the lambda).

### Response shape

```json
{
  "chat_id": "...",
  "version": <new int>,
  "messages": [<ConverseMessage>]
}
```

`messages` contains everything the lambda produced this turn (assistant message + any internal tool_result user-role messages it inserted while looping). Append all of them to your local chat history.

`chat_id` is **authoritative** — always trust the response over what you sent. For most actions it equals `request.chat_id`. The exception is the **duplicate-on-mutate** flow for shared chats (see Section 10): when a non-owner first APPENDs/EDITs a `temp-` shared chat, the lambda mints a brand-new `chat_id` for the duplicate and returns it. Frontend should `router.replace(/chat/<new_chat_id>)` and route subsequent turns there.

### `ConverseMessage` content blocks

Each message has `role: "user" | "assistant"` and `content: list[Block]`. Block types you'll see:

| Block | Shape | When |
|---|---|---|
| `TextBlock` | `{"text": "..."}` | normal assistant prose, user typed text |
| `ToolUseBlock` | `{"toolUse": {"toolUseId", "name", "input"}}` | assistant calls a tool |
| `ToolResultBlock` | `{"toolResult": {"toolUseId", "content": [...], "status?"}}` | result of a prior tool_use |
| `ReasoningBlock` | `{"reasoningContent": {"reasoningText": {"text": "..."}}}` | model's hidden reasoning |
| `CachePointBlock` | `{"cachePoint": {"type": "default"}}` | Bedrock cache breakpoint marker |

**`ReasoningBlock` MUST be hidden from the user.** It carries the model's internal reasoning. Render with `display: none` or behind a "show thinking" disclosure. Never show as plain text — it leaks decision logic.

**`CachePointBlock` is internal.** If you receive it in a response, ignore for rendering. Don't echo it back to the lambda either — it's only meaningful inside one Bedrock call.

---

## 3. Tool surface (15 tools)

The lambda exposes 15 tools to the model. **7 are internal** (lambda dispatches in-process; proxy never sees the tool_use blocks once the loop resolves). **8 are frontend tools** (proxy/frontend executes; lambda emits the tool_use and waits for your tool_result on the next request).

### Internal tools (you don't handle these)

| Tool | What it does |
|---|---|
| `get_chat_state` / `update_chat_state` | Read/write chat-scoped slots. |
| `get_user_profile` / `update_user_profile` | Read/write per-user durable profile. |
| `lookup_supplement_facts` | RAG over supplement KB. |
| `lookup_safety` | Safety/contraindication RAG. |
| `recommend_categories_from_goals` | Heavy ailment-classifier + matrix-scorer pipeline. |

These will appear in `messages` you receive (the lambda persists the assistant tool_use and the user-role tool_result it created internally). Render them in chat history if you want a debug view, but they don't require any frontend action.

### Frontend tools — search

You execute these against your product DB and return product data.

| Tool | Input | Returns (your `tool_result` content) |
|---|---|---|
| `search_products` | `{category, stated_use?, max_price?, min_price?, min_score?, third_party_tested?, origin_country?, form?, sort?, limit?}` — **see Section 5 for enum/range constraints** | Array of matching products (whatever shape your DB returns). |
| `get_product_detail` | `{product_id: string}` | Full product object with evaluation data. |
| `compare_products` | `{product_ids: string[]}` (2..5 items) | Array of product objects suitable for comparison. |

### Frontend tools — display

You render these as UI components. No data lookup — they're presentation-only. The lambda already supplies the content to render in `input`.

| Tool | Input | What to render |
|---|---|---|
| `show_product_recommendations` | `{products: [{id, verdict?}], heading?, reasoning?}` | Product cards with buy CTAs. |
| `show_product_detail` | `{product, highlights: [{label, score, note?}], answer_context?}` | Inline evaluation card with score bars. |
| `show_product_comparison` | `{products: [...], verdict?}` | Side-by-side comparison. |
| `show_supplement_suggestions` | `{supplements: {<slug>: <explanation_text>}}` | Category-level suggestions. |
| `show_multiple_choice_questions` | `{title?, questions: [{question_text, options: string[], multi_select?: boolean}]}` | MCQ form. **See Section 4.** |

---

## 4. Render-tool ack & user-interaction protocol

Render tools (`show_*`) split into two outcomes:

**(a) Display-only** (`show_product_recommendations`, `show_product_detail`, `show_product_comparison`, `show_supplement_suggestions`):
The user looks at it, eventually types something or asks a follow-up. The frontend pattern:

1. Receive assistant message with the `show_*` tool_use → render immediately.
2. **Ack convention**: send a follow-up request with a `tool_result` whose content is `{"json": {"displayed": true}}` matching the prior `toolUseId`.
3. The lambda persists this ack to chat history but **skips the LLM round-trip** — no Bedrock call, no charge. Cheap save.
4. When the user types a new message later, send it as a new turn with no special handling.

**(b) Interactive** (`show_multiple_choice_questions`, or a future variant of `show_product_recommendations` that captures clicks):
User actually responds to the rendered widget. Send the response as the `tool_result` content:

```json
{
  "toolResult": {
    "toolUseId": "<id from the assistant's show_mcq call>",
    "content": [{
      "json": {
        "answers": [
          {"question_text": "What's your goal?", "selected": ["muscle gain"]},
          {"question_text": "Form?", "selected": ["powder", "tablet"]}
        ]
      }
    }]
  }
}
```

`selected` is **always a list** — length 1 for single-select questions, length 0..N for `multi_select: true` questions.

If the user types text alongside the response, include both: a `ToolResultBlock` AND a `TextBlock` in the same user-role message. The lambda treats this as a real turn (LLM is invoked).

### Why both shapes matter (lambda-side)

The lambda implements an `is_ack_only_request` check. It returns `true` only when the entire request is a single user-role message containing **only** `tool_result` blocks whose content is exactly `{"displayed": true}`. Any other content (text, real data, multiple acks plus a non-ack) → not an ack, LLM is invoked.

So the proxy is free to ack-and-skip, ack-and-bundle-with-real-input, or skip-the-ack-and-bundle-only-when-user-interacts. The lambda handles all three correctly.

---

## 5. Schema constraints (enums + ranges)

These are enforced by Bedrock when the model emits a tool call. The frontend can use the same enums to validate user-side input or build dropdowns.

| Where | Constraint |
|---|---|
| `search_products.category` | enum: `["ashwagandha", "collagen", "creatine", "magnesium", "melatonin", "omega-3", "prebiotics", "probiotics", "shilajit", "vitamin-b-complex", "whey-protein", "yeast-protein"]` |
| `search_products.form` | enum: `["powder", "capsule", "tablet", "gummy", "liquid"]` |
| `search_products.sort` | enum: `["price_asc", "price_desc", "score_desc", "popularity", "newest"]` |
| `search_products.min_price`, `max_price` | `minimum: 0` |
| `search_products.min_score` | `0..10` |
| `search_products.limit` | `1..20` |
| `compare_products.product_ids` | `minItems: 2, maxItems: 5` |
| `update_user_profile.updates.activity_level` | enum: `["sedentary", "light", "moderate", "heavy", "athlete"]` |
| `update_user_profile.updates.gender` | enum: `["male", "female", "other", "prefer_not_to_say"]` |
| `update_user_profile.updates.dietary_preferences[]` | item enum: `["vegetarian", "vegan", "eggetarian", "jain"]` |

Source of truth: [`utils/constants.py`](../utils/constants.py). Tracked under Linear KYA-68 to become a CI-generated artifact (catalog source → constants module → tool specs auto-update on deploy).

---

## 6. State the agent maintains (you don't have to)

The lambda owns these and keeps them in sync per-turn. The proxy doesn't need to read or pass them — the agent injects them automatically as a trailing `<state>` block in the last user message *at request time* (never persisted).

| Slot | Where | Used for |
|---|---|---|
| `category_in_focus`, `primary_goal`, `budget_min/max`, `constraints`, `asked_questions`, `shown_product_ids`, `pending_profile_updates`, `scratch_notes` | `ChatStateRecord` (per-chat) | Drives the agent's lane (novice/narrowing/search) and prevents repeat questions. |
| `age`, `gender`, `dietary_preferences`, `allergies`, `health_conditions`, `medications`, `currently_taking`, `ever_tried`, `long_term_goals`, `typical_budget_*`, `preferred_brands`, `avoided_brands` | `UserProfileRecord` (per-user, durable) | Cross-chat user context. |

If you ever want to inspect them from the frontend, the lambda has internal handlers — but currently not exposed via a frontend route. Reach out if you need this.

---

## 7. Conversational lanes (FYI)

The agent operates in one of three lanes per turn. Lane is *derived from `ChatStateRecord`*, not branched in code. Communicated to the model via the trailing state block.

| Lane | Trigger | Behavior |
|---|---|---|
| `novice` | `category_in_focus is None` | Asks goal-eliciting MCQ, OR calls `recommend_categories_from_goals`. Won't `search_products` yet. |
| `narrowing` | category locked AND fewer than 3 narrowing signals (budget + constraint count) | Asks one within-category question. Uses `lookup_supplement_facts` for trade-offs. |
| `search` | category locked AND ≥ 3 narrowing signals | Calls `search_products`, then `show_product_recommendations`. Calls `lookup_safety` first if user has health_conditions/medications. |

The frontend doesn't need to do anything lane-specific — it just renders whatever tool calls the agent emits.

---

## 8. Recent changes (since Phase 1)

- **Persistence locking** — both `ChatStateRecord` and `UserProfileRecord` now use proper optimistic locking. Required no frontend change.
- **Mixed-turn dispatch** — when the model emits internal + frontend tool_uses in one assistant message, lambda strips the frontend tool_uses, dispatches internals, and re-invokes. Persisted assistant message has only internal tool_uses; the frontend tool_use comes on the next iteration. Required no frontend change.
- **`show_multiple_choice_questions`** gained `multi_select?: boolean` per question. Return shape `{ answers: [{ question_text, selected: string[] }] }`.
- **`ReasoningBlock` should be hidden** — model now reliably wraps internal reasoning in `<thinking>` tags (system prompt explicit instruction). Lambda converts these to `ReasoningBlock` on the response. Frontend must not render these as visible text.
- **Render-tool ack** — proxy may send `{"displayed": true}` ack for any frontend tool; lambda persists but does NOT call Bedrock for these. No frontend change required, but worth knowing this is now fast and free.
- **Schema tightening** — enums + range constraints added across `search_products`, `compare_products`, `update_user_profile.updates`. See Section 5.
- **Chat sharing & duplicate-on-mutate** — see Section 10. Response shape now includes `chat_id`. New `temp-` user-id prefix is the share-eligibility marker. New 403 status code.

---

## 9. Open questions for the frontend team

1. Does the search backend actually accept the sort keys listed (`price_asc`, etc.)? If not, send the canonical list — we'll update `utils/constants.py`.
2. Are there forms beyond the listed five (powder/capsule/tablet/gummy/liquid)?
3. Are there dietary preferences beyond vegetarian/vegan/eggetarian/jain commonly used in your user base?
4. Does the proxy currently pre-ack for ALL render tools, or only some?
5. For interactive `show_*` tools beyond MCQ — what shape do you return user clicks?

---

## 10. Chat sharing & duplicate-on-mutate

A chat owned by a `temp-` prefixed user_id is shareable: the URL `/chat/<chat_id>` is openable by anyone. A chat owned by a non-`temp-` user is private — only that user can read or mutate it.

### User-id convention

Frontend mints guest user_ids by replacing the first 5 chars of a uuid4 with `temp-`. e.g. `temp-7c4b-9f33-4e22-8a91-b5d3e6f7a8c9`. Signed-in users keep their canonical id.

Existing localStorage uuids predating this change stay as-is. They're not migrated and not shareable — that's fine; the user wasn't sharing them anyway.

### Access matrix

Behavior keys off the **owner's** user_id, not the viewer's.

| Owner | Viewer | Action | Lambda behavior | Response `chat_id` |
|---|---|---|---|---|
| any | == owner | * | normal flow | echoes `request.chat_id` |
| `temp-` | != owner | GET | read canonical, no writes anywhere | echoes `request.chat_id` |
| `temp-` | != owner | APPEND, EDIT | duplicate canonical under viewer (new uuid4 chat_id), apply mutation on the duplicate | **new** uuid |
| `temp-` | != owner | UNDO, DELETE, MIGRATE | 403 (owner-only) | — |
| not `temp-` | != owner | * | 403 | — |

### Frontend rule

After every successful response, compare `response.chat_id` to the chat_id you posted:

```ts
if (response.chat_id !== requestedChatId) {
  router.replace(`/chat/${response.chat_id}`);
  // subsequent turns now route to the duplicate via PK directly
}
```

Treat the response's `chat_id` as authoritative. Don't cache the request id.

### What carries over on duplication

- `msg_history`: copied verbatim (the full conversation up to this turn).
- `msg_undo_buffer`: **reset to empty**. Viewer cannot UNDO past the moment of duplication — there's no pre-dup state for them to revert to.
- `ChatStateRecord` slots (primary_goal, category_in_focus, budget, constraints, etc.): copied verbatim. Lane behavior continues seamlessly.
- `UserProfileRecord`: NOT copied. The viewer keeps their own per-user profile.

The original temp- chat is unchanged — both records (canonical + viewer's duplicate) coexist independently.

### Status codes

- `403` (new) — viewer not permitted (private chat, or owner-only action on shared chat).
- `404` — chat_id resolves to nothing.
- `409` — version mismatch (existing).
- `429` — rate-limit / lock contention (existing).
- `200` — success, with `chat_id` echo or new dup uuid.
