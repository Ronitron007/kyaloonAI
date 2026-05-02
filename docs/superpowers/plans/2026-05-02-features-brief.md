# Plan 4 — Features (Brief)

> **STATUS: BRIEF** — promote to full plan after Plan 3 PR merges. Format: see `2026-05-01-foundation.md`.

**Goal:** Feature parity with the current Lambda. RAG works against AI Search, chat sharing (`temp-` flow) preserves the Lambda's access matrix, every chat turn is observable end-to-end, and the debugger HTML is served at `/debug`. After this plan, we're ready to cut over.

**Spec sections:** §8 (RAG), §9 (sharing), §11 (observability), §12 (debugger).

**Tickets in this plan:**
- [KYA-71](https://linear.app/kyaloon/issue/KYA-71) — Phase 9: RAG (AI Search × 2 + ingest/query endpoints)
- [KYA-78](https://linear.app/kyaloon/issue/KYA-78) — Phase 10: Chat sharing (temp- flow + KV index + cloneInto)
- [KYA-79](https://linear.app/kyaloon/issue/KYA-79) — Phase 11: Observability (AI Gateway + structured logging)
- [KYA-80](https://linear.app/kyaloon/issue/KYA-80) — Phase 12: Debugger endpoint

**Depends on:** Plan 3 merged. Branch: `rohan/cf-features`.

**Order:** Tickets are largely independent; can be parallelized into separate sub-branches if useful. Recommended sequential order: KYA-71 → KYA-79 → KYA-78 → KYA-80. Reasoning: RAG wiring touches the dispatch table (depends on Plan 3 baseline); observability helper benefits from being introduced before sharing (so sharing's complex flows are well-logged from the start); sharing is the most complex feature and benefits from prior observability; debugger is trivial and can land last.

---

## Deliverables by ticket

### KYA-71: RAG (AI Search × 2 + ingest/query endpoints)
- **Provisioning** (one-time, separate script `scripts/provision-ai-search.ts` or Cloudflare dashboard):
  - R2 bucket `kyaloon-rag-source` with prefix layout `facts/` and `safety/`.
  - Two AI Search instances: `supplement-facts` (source: `R2 kyaloon-rag-source/facts/`) and `supplement-safety` (source: `R2 kyaloon-rag-source/safety/`).
  - Embedder: `@cf/baai/bge-base-en-v1.5` (768d) — set at instance creation, immutable.
  - Reranker: built-in, enabled.
- **Endpoints** (in `src/index.ts`):
  - `POST /rag/upload` — multipart form. Fields: `index=facts|safety`, `file=<binary>`, `key=<optional path>`. Worker writes to `env.R2_KB.put('${index}/${key}', file)`. Returns 202. AI Search picks up on next 6h auto re-index, or via force-sync (rate-limited 30s).
  - `GET /rag/query?index=facts|safety&q=...&topK=5&rerank=true` — calls `env.AI.autorag(env.AI_SEARCH_FACTS).search(q, { topK, rerank })` (or `AI_SEARCH_SAFETY`). Returns `{chunks: [{text, score, source, metadata}], rerank_scores: [...]}`. This is the user-facing reranker test surface.
- **Wire `lookup_supplement_facts` / `lookup_safety` in the dispatch table** (`src/llm/dispatch.ts`):
  - Replace Plan 3 stubs with real calls to `env.AI.autorag(...).search(query)`.
  - Tool result shape: `{chunks: [...]}` returned to the model.
- **Tests:**
  - Round-trip an uploaded test doc: upload → force-sync (or wait 6h, but tests force-sync) → query returns it with non-zero score.
  - Rerank scores visible in `/rag/query` response.
  - `lookup_supplement_facts` tool dispatch returns chunks (mock `env.AI.autorag` in tests; real round-trip in a manual integration test).
- **New file: `src/rag/{upload,query,client}.ts`** — split for clarity.

### KYA-78: Chat sharing (temp- flow + KV index + cloneInto)
- **Worker resolver** (`src/sharing.ts`):
  - On any `/chat/...` request with `user_id != owner`, resolve via `env.KV_SHARES.get(chat_id)`:
    - KV miss → 404.
    - KV hit, owner == requester → forward to ChatDO (the normal owned path, but we save a Worker-DO RPC).
    - KV hit, owner != requester, owner.startsWith('temp-') → SHARED_READ for GET, SHARED_DUPLICATE for APPEND/EDIT.
    - KV hit, owner != requester, owner not temp- → 403.
  - For UNDO/DELETE/MIGRATE on a non-owned chat → 403 (matches current Lambda).
- **KV write on chat creation when owner is `temp-`**:
  - In ChatDO's lazy chat_meta init (Plan 2 KYA-74), if `owner_user_id.startsWith('temp-')`, also `env.KV_SHARES.put(chat_id, owner_user_id)`. Eventually consistent — accept the ~60s propagation window for shares.
- **`ChatDO.cloneInto(viewer_user_id, new_chat_id)` RPC**:
  - SELECT all messages + chat_meta from source ChatDO.
  - Create stub for destination ChatDO via `env.CHAT_DO.idFromName(new_chat_id)`.
  - RPC the destination's `loadFromClone({ messages, state_json, owner_user_id: viewer_user_id, chat_id: new_chat_id })`.
  - Destination INSERTs all rows in a transaction; resets `msg_undo_buffer` semantics (whatever Plan 2 implements).
  - Worker also calls `env.USER_DO.get(idFromName(viewer_user_id)).addChat(new_chat_id)`.
  - Worker writes KV_SHARES if viewer is also `temp-` (so it's re-shareable).
- **Access matrix tests** — full coverage of the 6-row matrix from spec §9: owned/owned, owned/non-owner-temp, owned/non-owner-private, plus mutate vs read distinctions.

### KYA-79: Observability (AI Gateway + structured logging)
- **`src/util/log.ts`** — typed event vocabulary.
  - Discriminated union: `LogEvent = TurnBegin | LlmCall | ToolDispatch | RagQuery | TurnEnd | Error`.
  - Each has required fields: `event` (literal), `chat_id`, `user_id`, `ts`. Plus event-specific fields:
    - `LlmCall`: `iteration`, `model`, `input_tokens`, `output_tokens`, `gateway_log_id`, `latency_ms`.
    - `ToolDispatch`: `tool`, `input_keys`, `latency_ms`, `error?`.
    - `RagQuery`: `index`, `q`, `topK`, `n_results`, `top_score`.
    - `TurnEnd`: `turn_id`, `total_iterations`, `total_latency_ms`, `output_block_count`.
  - `log(event: LogEvent): void` writes to `console.log(JSON.stringify(event))` with `correlationId = chat_id` always present.
- **AI Gateway metadata** — already added in Plan 3 (KYA-77). Audit to confirm consistent shape on every `env.AI.run` and capture `env.AI.aiGatewayLogId` into the LlmCall log event.
- **Audit pass** — replace every `console.log` / `console.error` in src/ with `log({...})`. Lint rule (or grep guard in CI) preventing future raw `console.*`.
- **README section** (`README.md` or new `docs/observability.md`) — "How to query logs by chat_id" with example Workers Logs queries.
- **DO PITR** — confirm enabled (default for SQLite DOs). No code change; document in README.
- **Tests:**
  - Each `log({event:'X', ...})` call serializes correctly.
  - A full chat turn produces the expected sequence: `turn_begin → llm_call → (tool_dispatch+ → llm_call)* → turn_end`.

### KYA-80: Debugger endpoint
- `GET /debug` route in `src/index.ts`.
- Serves `docs/reference/debugger.html` — already in the repo.
- Implementation: read the file at build time (text import) or use the `[[assets]]` binding. Likely text import (simpler, file is small).
- Tests:
  - `curl /debug` returns 200 with `Content-Type: text/html`.
  - File content matches `docs/reference/debugger.html` byte-for-byte.
- Frontend-side updates (the JS in debugger.html switching from HTTP to WS) are out of scope — proxy team handles that. We just serve the file.

---

## Cross-cutting concerns

- **Branch hygiene:** `rohan/cf-features` off main post-Plan-3-merge. Each ticket can be a sub-branch (`rohan/cf-features-rag`, `-sharing`, `-obs`, `-debug`) with its own PR if you want finer granularity, or one big PR. Recommend sub-branches for KYA-78 (sharing is the most complex) and KYA-79 (touches every file via the audit pass).
- **AI Search instance provisioning is manual / one-shot** — write the provisioning script, run it once, commit the resulting instance IDs/names to `wrangler.jsonc` `vars`. Document the steps in README so anyone can recreate the staging env.
- **Sharing flow is the highest-risk ticket** — preserves a complex access matrix from the current Lambda. Add fixture tests covering every row of spec §9's matrix before claiming done.
- **Observability audit pass touches every file** — do it as a single mechanical commit after the `log()` helper lands. Easier to review.

---

## Open questions / risks

1. **AI Search 6h re-index cycle** — uploads aren't queryable for up to 6h unless force-sync triggered. Acceptable for slow-moving supplement KB, but operationally surprising. Consider exposing a `force_sync=1` flag on `/rag/upload` for admin convenience.
2. **`temp-` chat eventual consistency** — KV's ~60s propagation means a freshly-shared chat might 404 from another region for up to a minute. Spec acknowledges this. Decide: accept the surprise, or fall back to ChatDO probing on KV miss.
3. **Cross-DO transaction in `cloneInto`** — RPC-based, not transactional. If the source DO crashes mid-clone, we have a partial duplicate. Mitigate with: (a) stage all data in destination DO's "pending" state, then commit atomically once full; (b) accept the rare partial state and let user retry.
4. **Workers Logs cardinality** — every chat session produces many log events. At scale, head-sampling or Logpush to external sink may be needed. 7-day retention is fixed; document it.
5. **Tail Workers** — could route errors-only to a dedicated channel. Not in scope here but worth noting in the README.
6. **Debugger HTML drift** — current `debugger.html` is tightly coupled to the Lambda's HTTP shape. The Phase 12 / KYA-80 deliverable just serves it; the actual update for WS is the proxy team's job. We should NOT modify the HTML here.

---

## Out of scope for Plan 4

- Frontend WS client implementation.
- Production cutover (Plan 5).
- Performance tuning / caching beyond what AI Gateway gives us by default.
- Anthropic Claude as a fallback model behind AI Gateway.

---

## Promotion criteria

- Plan 3 PR merged + reviewed clean.
- Cache-hit-rate metric for Workers AI Kimi available (so observability dashboards have something to display).
- Provisioning script for AI Search written or instances manually created in dev account.
- KYA-78 sharing access-matrix table confirmed against current Lambda's actual behavior (spot-check live Lambda traffic if possible).
