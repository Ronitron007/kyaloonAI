# Plan 3 — LLM Layer (Brief)

> **STATUS: BRIEF** — promote to full plan after Plan 2 PR merges. Format: see `2026-05-01-foundation.md`.

**Goal:** Real Kimi K2.6 chat over WS, with the full tool surface, streaming token-by-token. Internal tools dispatch transparently; frontend tools emit on the wire and wait for `tool_result` frames. RAG calls are stubbed (real RAG = Plan 4) but the dispatch table is in place.

**Spec sections:** §6.5 (canonical content blocks + translator), §7 (tool dispatch), §8 (Workers AI Kimi K2.6), §11 (AI Gateway metadata), §6.3 (delta/block_end frames).

**Tickets in this plan:**
- [KYA-75](https://linear.app/kyaloon/issue/KYA-75) — Phase 6: LLM translator (Anthropic ↔ OpenAI shape)
- [KYA-76](https://linear.app/kyaloon/issue/KYA-76) — Phase 7: Tool loop + internal tool dispatch
- [KYA-77](https://linear.app/kyaloon/issue/KYA-77) — Phase 8: Streaming via WS

**Depends on:** Plan 2 merged. Branch: `rohan/cf-llm-layer`.

**Order:** KYA-75 first (pure functions, easiest to TDD heavily). Then KYA-76 (composes the translator). Then KYA-77 (composes both into the streaming runtime). The dependency chain is strict.

---

## Deliverables by ticket

### KYA-75: LLM translator
- `src/llm/translator.ts` — pure functions only, no I/O, no DO access.
  - `toOpenAI(history: ContentBlock[][]): OpenAIMessage[]` — converts our canonical Anthropic-style blocks to Workers AI's OpenAI-shape (`messages: [{role, content, tool_calls?}]`).
  - `fromOpenAI(response: OpenAIResponse): ContentBlock[]` — converts the model's reply back to Anthropic blocks (text, tool_use, thinking).
  - `toOpenAITools(tools: ToolSpec[]): OpenAITool[]` — converts our tool specs to OpenAI's `{type:'function', function: {name, description, parameters}}` shape.
- Fixture capture step: capture ~10 representative turns from the current Lambda's Bedrock Converse output (text-only, single tool_use, mixed-tool, thinking blocks, tool_result chains, multi-iter loops). Store under `tests/fixtures/bedrock/`.
- Round-trip tests: `fromOpenAI(toOpenAI(anthropic)) ≡ anthropic` for every fixture (modulo unrepresentable cases — document those explicitly).
- Edge cases tested: empty content arrays, tool_use with empty inputs, thinking blocks (which OpenAI shape doesn't natively support — decide: drop or stash in metadata).
- This module is the ONLY file in the repo that knows Workers AI's wire format. Enforced by import discipline in subsequent files.

### KYA-76: Tool loop + internal tool dispatch
- `src/llm/tool_loop.ts` — orchestrator called from ChatDO per user turn.
- Dispatch table (`src/llm/dispatch.ts` or inline):
  | Tool | Type | Implementation |
  |---|---|---|
  | `get_chat_state` / `update_chat_state` | local | `chat_meta.state_json` SELECT/UPDATE |
  | `get_user_profile` / `update_user_profile` | UserDO RPC | `env.USER_DO.get(idFromName(user_id)).getProfile()` etc |
  | `lookup_supplement_facts` | RAG (stubbed) | returns `{chunks:[], note:'KYA-71 will implement'}` |
  | `lookup_safety` | RAG (stubbed) | same |
  | `recommend_categories_from_goals` | local TS port | from current Lambda's Python pipeline |
  | `search_products` / `get_product_detail` / `compare_products` / `show_*` (8 frontend tools) | frontend | emit `{type:'tool_use', block: ...}` over WS, await matching `tool_result` frame from client |
- Tool loop main path:
  ```
  iterations = 0
  while iterations < 5:
    response = env.AI.run('@cf/moonshotai/kimi-k2.6', {
      messages: toOpenAI(history),
      tools: toOpenAITools(TOOL_SPECS),
    }, { gateway: { id: env.AI_GATEWAY_ID, metadata: { chat_id, user_id, turn_id, iteration: iterations } } })

    blocks = fromOpenAI(response)
    persist + emit block_end frames

    tool_uses = blocks.filter(b => b.type === 'tool_use')
    if tool_uses.length === 0: return

    if any frontend tool_use:
      emit tool_use frames; persist; await tool_result frames; loop
    
    for each internal tool_use:
      result = dispatch(tool_use)
      append synthetic user-role tool_result to history; persist
    iterations += 1
  
  emit error: 5-iter cap reached
  ```
- Mixed-turn handling: if the model emits internal + frontend tool_uses in the same turn, strip frontend tool_uses, dispatch internals, re-call the model — only emit the frontend tool_use on the iteration where it stands alone (matches current Lambda).
- Render-tool ack-only fast path: when client sends `{type:'render_ack', tool_use_id}`, persist a synthetic tool_result with `{json: {displayed: true}}` and DO NOT call `env.AI.run`. Mirrors current Lambda's `is_ack_only_request`.
- Internal tool implementations live in `src/internal_tools/{chat_state,user_profile,recommend}.ts`. Each is a pure-ish function taking `(input, ctx, env)` and returning a `ToolResult`.
- Tests:
  - Each dispatch path has a unit test using captured fixtures.
  - Mixed-turn test: model emits 1 internal + 1 frontend tool_use → dispatcher strips frontend, dispatches internal, re-calls; second iteration emits the frontend tool_use cleanly.
  - 5-iter cap test: model that always emits an internal tool_use → loop terminates with error frame after 5.
  - Ack-only test: sending `render_ack` does NOT increment AI Gateway log count (mock or assert via metadata).

### KYA-77: Streaming via WS
- Convert the tool loop's `env.AI.run` call to streaming (`stream: true` in options).
- For each chunk from the AsyncIterable response:
  - If `delta.content` text: emit `{type:'delta', seq, block: {type:'text', text: chunk.delta}}` to all attached WSes.
  - If `delta.tool_calls`: buffer the partial JSON until a complete tool_use is assembled (Workers AI may emit incremental JSON; assemble before emitting). Then emit `{type:'tool_use', seq, block: {type:'tool_use', id, name, input}}`.
  - On final chunk: emit `{type:'block_end', seq, block: <complete block>}` and persist to `messages` table.
- After the full assistant turn finishes (all blocks streamed and persisted): emit `{type:'turn_end', turn_id, seq}`.
- Backpressure: split outbound delta payloads at ≤256 KiB. (Workers WS allows up to 32 MiB inbound; outbound is uncapped but generous chunking avoids edge issues.)
- Mid-stream disconnect resilience: wrap the tool loop body in `ctx.waitUntil(...)` so if the client drops mid-stream, the loop completes and persists. Client reconnects → `{type:'resume', last_seq}` → catches up on the persisted assistant turn.
- AI Gateway: `{ gateway: { id: env.AI_GATEWAY_ID, metadata: { chat_id, user_id, turn_id, iteration } } }` on every `env.AI.run` call. Use `env.AI.aiGatewayLogId` to capture the log id and include in our own structured logs (Plan 4 will add the log helper; just stash it for now).
- CPU limit: confirm `wrangler.jsonc` has `"limits": { "cpu_ms": 300000 }` (set in Plan 1). LLM I/O wait doesn't count as CPU, but a 5-iter loop with parsing might.
- Tests:
  - Streaming test: mock `env.AI.run` to yield 5 text chunks; assert 5 `delta` frames emitted in order, then 1 `block_end` with concatenated text.
  - Tool-use streaming: mock yielding partial tool_call JSON across 3 chunks; assert ONE complete `tool_use` frame emitted (assembled).
  - Mid-stream disconnect: open WS, send user_msg, kill the WS while the mock stream is still yielding; reconnect with `resume`; assert assistant turn was persisted and is replayed.
  - AI Gateway metadata: assert `metadata` contains chat_id, user_id, turn_id, iteration (verify via `env.AI` mock).

---

## Cross-cutting concerns

- **Anthropic prompt caching** — spec §11 / open question: Workers AI Kimi auto-prefix-caches, but we lose the explicit `cache_control` markers we had on Bedrock. Confirm cache-hit rate parity by inspecting AI Gateway logs after a few real chats. If cache hit rate is dramatically worse, we may need to revisit (e.g., switch to Anthropic Claude via AI Gateway).
- **Tool spec source-of-truth** — port the 15 tool specs from the current Lambda (`utils/converse_types.py` + `stages/orchestration/*.py`) to TS. Keep enums and range constraints (current spec §5). Likely lives in `src/llm/tool_specs.ts` as a typed const.
- **AI binding in tests** — Plan 1 used `remoteBindings: false` to skip remote auth. Plan 3 actually needs to call `env.AI.run`. Two strategies: (a) `wrangler login` in CI + `remoteBindings: true` for tests that exercise real LLM (slow, costs $$); (b) mock `env.AI.run` in test setup, only test against real API in dedicated integration tests behind a gate. Decide before starting KYA-75.
- **Recommend tool port** — `recommend_categories_from_goals` is the heavy ailment-classifier + matrix-scorer pipeline in current Lambda. Spike effort: 1 day minimum, possibly a week if it has many edge cases. Surface this risk early; consider stubbing the tool in KYA-76 and porting in a separate ticket if needed.
- **Frontend tool wait pattern** — when ChatDO emits a `tool_use` frame for a frontend tool, the tool loop has to PAUSE and wait for the matching `tool_result` frame. Two implementation options: (a) await a Promise stored in instance vars (loses across hibernation), (b) persist the "waiting" state to chat_meta and resume on next `tool_result` arrival. (b) is the right answer — hibernation can hit between user message and frontend tool result.

---

## Open questions / risks

1. **(a) vs (b) wait pattern for frontend tools** — needs decision before KYA-76. Likely (b).
2. **Workers AI Kimi tool-use streaming** — does it stream partial tool_use JSON correctly, or all-at-once at the end? Spec called this out as a spike. Run a manual test in dev before writing KYA-77's buffering logic; the answer changes the implementation shape.
3. **Cache hit rate parity** — only knowable post-deploy. Plan a metric in observability (Plan 4) to track it.
4. **`recommend_categories_from_goals` port effort** — unknown until we actually look at the current Python pipeline. Spike + estimate before committing this to KYA-76.
5. **Reasoning blocks (`thinking`)** — Anthropic-shape supports them; OpenAI-shape doesn't. Decision: drop them on the way to OpenAI (translator strips), or stash in OpenAI's `metadata` field. Affects whether reasoning survives a round-trip.
6. **Test costs** — if we run real `env.AI.run` in CI, every PR costs LLM tokens. Mocked tests + a small set of "real" integration tests gated behind a manual workflow is probably the right balance.

---

## Out of scope for Plan 3

- Real RAG (KYA-71 in Plan 4 — `lookup_*` tools stay stubbed here).
- Sharing flow / temp- chats (KYA-78).
- Structured logging helper (KYA-79 — ad-hoc `console.log` for now, audit pass later).
- Debugger endpoint (KYA-80).
- Frontend changes (out of scope entirely).

---

## Promotion criteria

- Plan 2 PR merged + reviewed.
- AI binding test strategy decided (mock vs real-with-auth).
- Frontend-tool wait pattern decided (in-memory vs persisted).
- Bedrock fixture capture done (have ~10 turns saved under `tests/fixtures/bedrock/`).
- Estimate for `recommend_categories_from_goals` port confirmed (or split into separate ticket).
