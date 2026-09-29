# Cloudflare Migration Design

**Date:** 2026-05-01
**Status:** Draft, awaiting approval
**Repo:** `kyaloonAI`
**Source repo:** `supplement-chat-lambda` (Python AWS Lambda)

## 1. Goals

1. Replace AWS Lambda + DynamoDB + Bedrock Converse + Bedrock KB with a single-platform Cloudflare backend.
2. Add WebSocket streaming (replace HTTP request/response — assistant tokens and tool_use blocks stream as produced).
3. Preserve the existing tool surface (15 tools — 7 internal, 8 frontend) and chat-sharing semantics (`temp-` prefix, duplicate-on-mutate).
4. Provide an endpoint to add docs to RAG and a way to test retrieval + reranker output.
5. Full observability: every chat turn, every tool call, every LLM call queryable.
6. A live `/debug` page equivalent to the current `debugger.html` (Worker serves the asset; frontend updates separately to use WS).

## 2. Non-goals

- Frontend rewrite. The proxy/frontend team will adapt to the new WS protocol; this spec only documents the contract.
- Migration of existing DynamoDB chat data. Product hasn't launched — greenfield.
- Multi-cloud or AWS fallback. Hard cutover by environment, no flag-based traffic split.
- AI Gateway BYOK / multi-provider routing. Single provider day 1 (Workers AI Kimi K2.6 behind AI Gateway for observability only).

## 3. Architecture

```
Frontend ──wss──► Worker (router) ──┬─► ChatDO  (per chat)
                                    │     - WS hibernation
                                    │     - SQLite: messages, chat_state
                                    │     - Tool loop, streams tokens
                                    │     - RPCs UserDO for profile
                                    │     - Calls the shared AI Search binding
                                    │     - Calls env.AI.run(Kimi) via AI Gateway
                                    │
                                    └─► UserDO  (per user)
                                          - SQLite: profile, chat_index, throttle
                                          - RPC methods only (no WS)

Worker bindings:
  CHAT_DO, USER_DO          DurableObjectNamespace
  KV_SHARES                 chat_id → owner_user_id (sharing index)
  KV_CONFIG                 enums, constants (replaces utils/constants.py)
  AI                        Workers AI binding (used for both env.AI.run and env.AI.autorag)
  R2_KB                     source bucket for AI Search source material
  AI_SEARCH_BINDING         shared AI Search instance for facts + safety retrieval
  vars.AI_SEARCH_INDEX      AI Search instance name
  AI_GATEWAY_ID             env var
```

**Topology rationale:** ChatDO per chat = true parallelism for two-windows-same-user. UserDO per user = single source of truth for cross-chat data (profile, chat list, throttle). Documented analysis in conversation log; trade-offs versus per-user-only DO and ChatDO+D1 considered and rejected.

## 4. Bindings (wrangler.jsonc shape)

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "kyaloon-ai",
  "main": "src/index.ts",
  "compatibility_date": "2026-04-23",
  "compatibility_flags": ["nodejs_compat"],
  "limits": { "cpu_ms": 300000 },

  "observability": {
    "enabled": true,
    "logs": { "invocation_logs": true, "head_sampling_rate": 1 }
  },

  "durable_objects": {
    "bindings": [
      { "name": "CHAT_DO", "class_name": "ChatDO" },
      { "name": "USER_DO", "class_name": "UserDO" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["ChatDO", "UserDO"] }
  ],

  // KV ids and R2 bucket name filled at provisioning (`wrangler kv namespace create`).
  "kv_namespaces": [
    { "binding": "KV_SHARES", "id": "<filled-at-provision>" },
    { "binding": "KV_CONFIG", "id": "<filled-at-provision>" }
  ],

  "r2_buckets": [
    { "binding": "R2_KB", "bucket_name": "kyaloon-rag-source" }
  ],

  "ai": { "binding": "AI" },

  "ai_search": [
    { "binding": "AI_SEARCH_BINDING", "instance_name": "supplement-rag", "remote": true }
  ],

  "vars": {
    "AI_GATEWAY_ID": "kyaloon-prod",
    "AI_SEARCH_INDEX": "supplement-rag"
  }
}
```

## 5. Data model (Drizzle schemas)

**Drivers:** `drizzle-orm/durable-sqlite` for the runtime, `drizzle-kit` for migration generation. Sync API matches DO storage. Schema files in `src/database/schemas/`.

### 5.1 ChatDO schema (`src/database/schemas/chat.ts`)

```ts
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';

// One row per turn-block. Order is `id` ascending.
// `seq` is server-assigned (MAX(seq)+1 on insert); used as the resume cursor.
export const messages = sqliteTable('messages', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  seq: integer('seq').notNull().unique(),       // monotonic per-chat (resume cursor); .unique() implies a unique index — sufficient for WHERE seq > ? range scans, no extra index needed.
  role: text('role', { enum: ['user', 'assistant'] }).notNull(),
  content_json: text('content_json').notNull(),  // Anthropic-style content blocks (see §6.5)
  created_at: integer('created_at').notNull(),   // ms epoch
});

// Singleton row (id=1). Holds the per-chat slots.
export const chatMeta = sqliteTable('chat_meta', {
  id: integer('id').primaryKey(),                // always 1
  chat_id: text('chat_id').notNull(),
  owner_user_id: text('owner_user_id').notNull(),
  state_json: text('state_json').notNull().default('{}'),  // ChatStateRecord slots
  created_at: integer('created_at').notNull(),
  last_msg_at: integer('last_msg_at').notNull(),
});

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
```

### 5.2 UserDO schema (`src/database/schemas/user.ts`)

```ts
import { sqliteTable, text, integer, primaryKey } from 'drizzle-orm/sqlite-core';

// Singleton row (id=1).
export const profile = sqliteTable('profile', {
  id: integer('id').primaryKey(),                // always 1
  user_id: text('user_id').notNull(),
  data_json: text('data_json').notNull().default('{}'),  // UserProfileRecord
  pending_json: text('pending_json').notNull().default('{}'),  // pending_profile_updates
  last_updated_at: integer('last_updated_at').notNull(),
  last_updated_by: text('last_updated_by'),
});

export const userChats = sqliteTable('user_chats', {
  chat_id: text('chat_id').primaryKey(),
  title: text('title'),
  last_msg_at: integer('last_msg_at').notNull(),
  created_at: integer('created_at').notNull(),
});

// Sliding-window throttle. Cleanup via daily alarm.
export const throttleEvents = sqliteTable('throttle_events', {
  ts: integer('ts').primaryKey(),                // ms epoch — used as PK because unique
});
```

**Initialization:** every DO constructor calls `migrate()` inside `blockConcurrencyWhile`. Use `_sql_schema_migrations` table to track applied versions (PRAGMA user_version not supported on DO SQLite). Drizzle migrations live in `src/database/migrations/`, embedded at build time and applied idempotently.

**Query discipline (from skill):** `db.select()` builder only. No `db.query.*` relational API. One-to-many = two queries.

## 6. Wire protocol

### 6.1 Endpoints

| Path | Method | Purpose |
|---|---|---|
| `/chat?chat_id=X&user_id=Y` | GET (Upgrade) | WS — main chat stream. Connect is side-effect-free; the chat is created on first `user_msg` (see §6.2). |
| `/chat/list?user_id=Y` | GET | List user's chats (RPC into UserDO) |
| `/chat/get?chat_id=X&user_id=Y` | GET | Read history (also for shared/temp- chats) |
| `/chat/delete?chat_id=X&user_id=Y` | POST | Delete (owner only) |
| `/rag/upload` | POST | Add doc to the shared AI Search instance |
| `/rag/query?index=facts|safety&q=...` | GET | Test retrieval + reranker (`index` is a retrieval mode) |
| `/debug` | GET | Static HTML — `debugger.html` port |

Auth: trusted-proxy model. Worker reads `user_id` from query param (signed by upstream proxy). No JWT validation in this Worker. Identical to current Lambda contract.

> **Updated (2026-09-27): shared-secret gates.** The Worker is reachable directly on its `workers.dev` URL. A direct caller can skip the proxy and send any `user_id`. The Worker now checks two secrets before any route handler runs:
>
> - `/chat` and `/chat/*` need the header `x-kyaloon-proxy-secret: <PROXY_SHARED_SECRET>`. Only the RealDose proxy knows this value. It sends the header on the WS upgrade and on each HTTP call.
>
> - `/rag/*` needs the header `Authorization: Bearer <RAG_ADMIN_TOKEN>`. Only operators and `scripts/rag-ingest.ts` use this token.
>
> - `GET /` stays public as a health check.
>
> A missing or wrong value gets `401`. If the Worker secret is not set, the Worker fails closed with `500` and logs `auth_misconfigured`. The secret check runs before the throttle. Thus a caller without the secret cannot use another user's throttle quota. The two secrets are separate, so a leak of one secret does not give the access of the other. The Worker still does not validate JWTs. Temp users (`temp-*`) have no JWT, so a JWT check cannot cover them. Code: `src/auth.ts` (`checkSharedSecret`), `src/index.ts`.

### 6.2 Chat creation — lazy on first `user_msg`

> **Superseded (2026-07-13) by `docs/superpowers/specs/2026-07-13-lazy-chat-creation-design.md`.** Chat creation moved from *first WS connect* to *first `user_msg`* (claim-on-first-write). WS connect is now side-effect-free: it writes no `chat_meta`, no `user_chats` index row, and no `KV_SHARES` entry, so the frontend can pre-connect the socket without littering empty chats. The pseudocode below documents the original connect-time flow and is kept for history — the `INSERT chat_meta` + `addChat` steps now run in the `user_msg` handler, not in `fetch`.

Frontend mints `chat_id` as `uuid4()` and opens the WS. The ChatDO creates the chat on the first `user_msg`, not on connect. **No separate `/chat/new` endpoint** — matches the current Lambda's CREATE-then-lazy-lookup flow.

```
client mints chat_id, opens wss://api/chat?chat_id=NEW&user_id=Y
  Worker.fetch():       upgrade detected → stub.fetch(req)
  ChatDO.fetch(req):
    1. ctx.acceptWebSocket(server)                     // hibernation-safe
    2. ws.serializeAttachment({ user_id, chat_id })    // survives wake
    3. const meta = sql.exec("SELECT * FROM chat_meta WHERE id=1").one() ?? null
       if (meta == null):
         INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at)
                       VALUES (1, ?, ?, ?, ?)
         RPC env.USER_DO.get(user_id).addChat(chat_id, ...)   // INSERT OR IGNORE in user_chats
    4. return new Response(null, { status: 101, webSocket: client })
```

Idempotency rules:
- Frontend retries WS open with same chat_id → row exists → no-op (chat resumes).
- Two windows on same fresh chat_id → DO is single-threaded, first INSERT wins, second sees row.
- `UserDO.addChat` is `INSERT OR IGNORE`, safe to re-call.
- Empty pre-connected chats (WS opened, no message sent) create **nothing** — no `chat_meta`, no `user_chats` row, no `KV_SHARES` entry; only a materialized (empty) DO remains, invisible in every user surface. (Changed 2026-07-13; previously such chats appeared in the user list.)

This is the only creation path for non-shared chats. Shared/duplicate creation (temp- flow, §9) is a separate path and uses `cloneInto` rather than this lazy-init logic.

### 6.3 WS frame types

```ts
// Client → server
type ClientFrame =
  | { type: 'user_msg'; turn_id: string; content: ContentBlock[] }   // turn_id for idempotency
  | { type: 'tool_result'; turn_id: string; tool_use_id: string; content: ContentBlock[] }
  | { type: 'render_ack'; tool_use_id: string }                       // {displayed: true} fast path
  | { type: 'resume'; last_seq: number };                             // reconnect

// Server → client
type ServerFrame =
  | { type: 'turn_begin'; turn_id: string; seq: number }
  | { type: 'delta'; seq: number; block: Partial<ContentBlock> }      // streaming token / partial tool_use
  | { type: 'block_end'; seq: number; block: ContentBlock }           // finalized assistant block
  | { type: 'tool_use'; seq: number; block: ToolUseBlock }            // frontend tool emitted
  | { type: 'turn_end'; turn_id: string; seq: number }
  | { type: 'error'; code: string; message: string; turn_id?: string }
  | { type: 'pong' };
```

### 6.4 Reconnect semantics

- `seq` is monotonic per chat, stored on every `messages` row.
- On reconnect client sends `{type:'resume', last_seq: N}`; ChatDO replays missed `messages` rows (seq > N).
- Mid-LLM disconnect: ChatDO persists a `turn_runs` row and executes pending turns from its alarm handler; the alarm event remains active while the LLM stream is awaited. Client gets the completed turn on reconnect via replay. **No mid-stream resume.**
- `turn_id` is client-supplied; ChatDO dedupes (idempotent retry of `user_msg` with same `turn_id` is a no-op).

### 6.5 Content block format (canonical)

Internal/persisted/wire format = **Anthropic-style content blocks**, identical to current Bedrock Converse shape minus `CachePointBlock`:

```ts
type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: object }
  | { type: 'tool_result'; tool_use_id: string; content: ContentBlock[]; is_error?: boolean }
  | { type: 'thinking'; thinking: string };       // was ReasoningBlock
```

Reasoning is `type: 'thinking'`; frontend continues to render with `display:none`. `CachePointBlock` is dropped (Workers AI Kimi handles prefix caching server-side automatically; no markers needed). **Frontend contract change:** if the proxy was forwarding `CachePointBlock` it should stop; the new ChatDO will reject unknown block types with a 400-ish WS `error` frame.

**Translation at the LLM boundary:** ChatDO converts Anthropic blocks → Workers AI OpenAI-shape (`messages: [{role, content, tool_calls?}]`) just before `env.AI.run(...)`, and converts the response back. Translation lives in `src/llm/translator.ts` and is the only file that knows about Workers AI's wire format.

## 7. Tool dispatch

```
ChatDO.runTurn():
  while iterations < 5:
    response = env.AI.run('@cf/moonshotai/kimi-k2.6', {
      messages: translateToOpenAI(history),
      tools: TOOL_SPECS,
      stream: true,
    }, { gateway: { id: env.AI_GATEWAY_ID, metadata: { chat_id, user_id, turn_id } } })

    for await (chunk of response):
      ws.send({ type: 'delta', ... })

    finalize assistant message → persist + ws.send({type:'block_end'})

    if no tool_use blocks:                  return
    if any frontend tool_use:               ws.send({type:'tool_use'}); persist; return
    for each internal tool_use:
      result = dispatch(tool_use)           // local SQL or UserDO RPC or AI_SEARCH
      append tool_result to history; persist
```

| Tool | Dispatch |
|---|---|
| `get_chat_state`, `update_chat_state` | local SQL (chat_meta.state_json) |
| `get_user_profile`, `update_user_profile` | RPC: `env.USER_DO.get(userId).{getProfile,updateProfile}` |
| `lookup_supplement_facts` | `env.AI.autorag('facts').search(query)` |
| `lookup_safety` | `env.AI.autorag('safety').search(query)` |
| `recommend_categories_from_goals` | local TS port of Python pipeline (`src/internal_tools/recommend.ts`) |
| `search_products`, `get_product_detail`, `compare_products`, `show_*` | frontend (emit `tool_use` over WS, wait for `tool_result` frame) |

**Render-tool ack-only fast path:** frame `{type:'render_ack'}` is appended to history with no LLM call (preserves `tool_use → tool_result` invariant for future turns). Mirrors current `is_ack_only_request` behavior.

**Mixed-turn handling:** if assistant emits internal + frontend tool_uses in one turn, ChatDO strips frontend tool_uses, dispatches internals, re-runs the model, and only emits the frontend tool_use on the iteration where it stands alone. Identical to current Lambda behavior.

## 8. RAG (AI Search)

### 8.1 Setup

- One AI Search instance: `supplement-rag`.
- `facts` and `safety` are logical retrieval modes, not separate physical indexes.
- Source material still uses deterministic keys under `facts/...` and `safety/...` so uploads remain traceable.
- Embedder: `@cf/qwen/qwen3-embedding-0.6b` — set at instance creation, immutable.
- Reranker: built-in, configurable via instance settings.
- Re-index cycle: 6h auto, force-sync available (rate-limited 30s).

### 8.2 Endpoints

```
POST /rag/upload
  Content-Type: application/json
  Body: { index: "facts"|"safety", key, content, source_kind?, source_file_name? }
  → 202 Accepted; Worker uploads the item to AI Search.

GET /rag/query?index=facts|safety&q=<query>&topK=5&rerank=true
  → 200 { search_query, chunks: [{id, text, score, source, reranking_score?}] }
  Calls env.AI_SEARCH_BINDING.search(...). The index parameter selects retrieval tuning.
```

Both routes need `Authorization: Bearer <RAG_ADMIN_TOKEN>` (see §6.1). Without it, the Worker returns `401`. An open `/rag/upload` lets any caller write items into the index that `lookup_supplement_facts` and `lookup_safety` read.

`/rag/query` is the test-the-reranker surface. Power-user query string supports `force_sync=1` to trigger re-index before query.

## 9. Chat sharing (`temp-` flow)

Preserved verbatim semantics. Implementation:

1. Frontend mints `temp-<uuid4>` user_ids for guests. Same convention as today.
2. On chat creation under `temp-` user, Worker writes `KV_SHARES[chat_id] = temp-user_id`. (Since 2026-07-13 this write happens on the first `user_msg` — the claim point — not on WS connect; see `2026-07-13-lazy-chat-creation-design.md`. The fork path in `cloneInto` is unchanged.)
3. On any request with non-owner viewer, Worker:
   - tries `env.CHAT_DO.idFromName(chat_id)` first (owned by viewer? read directly).
   - else KV lookup → owner. If owner is `temp-`: SHARED_READ for GET, SHARED_DUPLICATE for APPEND/EDIT. If not: 403.
4. SHARED_DUPLICATE: Worker calls `originalChatDO.cloneInto(viewer_user_id, new_chat_id)`. Original ChatDO RPCs its own SQLite into a new ChatDO under the viewer (also writes KV_SHARES if viewer is also temp-).

UNDO/DELETE/MIGRATE: 403 for non-owners (matches current).

## 10. Throttle

State lives in UserDO. `throttle_events(ts)` with daily and 10-min sliding windows. Daily alarm prunes rows older than 24h. Limits: 100 / 10-min, 1000 / day (matches current Python `LIMIT_PER_*`).

```sql
DELETE FROM throttle_events WHERE ts < ?_now - 86400000;
SELECT COUNT(*) FROM throttle_events WHERE ts > ?_now - 600000;     -- 10-min
SELECT COUNT(*) FROM throttle_events WHERE ts > ?_now - 86400000;   -- daily
INSERT INTO throttle_events VALUES (?_now);
```

**Enforcement is two-tier — both layers RPC into the same UserDO** (resolved 2026-05-02 in the Plan 2 brief):

- **Worker (HTTP path)** — `env.USER_DO.get(idFromName(user_id)).checkThrottle()` before forwarding any HTTP control endpoint or the WS upgrade. 429 on hit.
- **ChatDO (WS path)** — same RPC on every inbound `user_msg` frame (NOT per delta — only per real user turn). Hit emits `{type:'error', code:'rate_limited'}` over WS and skips the LLM call.

Worker-only enforcement isn't sufficient because WS frames after upgrade go client → CF edge → DO directly (Worker is out of the data path). ChatDO-only enforcement isn't sufficient because HTTP control endpoints (list, get, delete) bypass DO. Both layers, single counter.

Cost: ~5ms cross-DO RPC per user_msg frame. Negligible vs LLM latency.

## 11. Observability

### 11.1 Three log streams

1. **AI Gateway logs** — every `env.AI.run` call. Tagged with `metadata: { chat_id, user_id, turn_id, tool_use_id?, iteration }`. Searchable by chat_id. Token counts, latency, cache hit/miss visible.
2. **Workers Logs** — `console.*` from Worker + DOs. 7-day retention. Every log line includes `correlationId = chat_id`. (Built-in trace ctx caps at ~100 spans — too short for chat sessions, so we use an explicit ID.)
3. **DO PITR** — 30 days of replay for SQLite-DOs. Free. Recover any state at any past point.

### 11.2 Structured logging

A `log()` helper in `src/util/log.ts`:

```ts
log({ level: 'info', event: 'tool_dispatch', chat_id, user_id, tool: 'get_user_profile', latency_ms })
```

Every event has `event` enum, `chat_id`, plus event-specific fields. Query in Workers Logs by `event="tool_dispatch" AND chat_id="..."`.

### 11.3 What gets logged per turn

- `turn_begin` (chat_id, user_id, turn_id, msg_count, content_summary)
- `llm_call` (iteration, model, input_tokens, output_tokens, gateway_log_id, latency_ms)
- `tool_dispatch` (per tool_use: tool, input_keys, latency_ms, error?)
- `rag_query` (index, q, topK, n_results, top_score)
- `turn_end` (chat_id, turn_id, total_iterations, total_latency_ms, output_block_count)

## 12. Debugger

Port `debugger.html` from the current Lambda. Worker route `GET /debug` serves the asset (read from `src/static/debugger.html` via `assets` binding or inline string). Frontend changes (HTTP→WS) are out of scope here; we just serve the file. Contract: same WS endpoint as the production frontend (`/chat?...`).

## 13. Local dev / Deployment

### 13.1 Dev

```
pnpm install
pnpm wrangler types       # regenerate Env type
pnpm wrangler dev         # local Worker + DO + WS, fully functional
```

Bindings that don't run locally: AI, AI_SEARCH (set `"remote": true` in wrangler.jsonc to proxy to prod). KV/DO/R2 all run locally.

Drizzle:
```
pnpm drizzle-kit generate  # generate migration SQL from schema diff
# migrations applied automatically in DO constructor (idempotent)
```

### 13.2 Deploy

```
pnpm wrangler deploy --env staging
pnpm wrangler deploy --env production
```

Secrets: `wrangler.jsonc` lists `PROXY_SHARED_SECRET` and `RAG_ADMIN_TOKEN` in `secrets.required`. `wrangler deploy` and `wrangler versions upload` fail if a required secret is not set on the Worker. For `pnpm dev`, copy `.dev.vars.example` to `.dev.vars`.

- Set each secret with `pnpm wrangler versions secret put <NAME> --env <staging|production>`. This adds the secret to a new version and does not deploy it. Later uploads and deploys keep the secret.

- Do not use `wrangler secret put`. Workers Builds uploads a preview version for every branch, so the latest version is often not the deployed one. In that state, Cloudflare rejects `wrangler secret put`.

- Set both secrets on both Workers before `secrets.required` reaches `staging`. If you do not, every branch build cut from `staging` fails.

- The RealDose proxy must send the same `PROXY_SHARED_SECRET` value. After the Worker secrets are set, `secrets.required` no longer stops a production deploy. So merge `staging` into `main` only after the RealDose production proxy sends the header.

Wrangler envs (staging, production) = isolated Workers + isolated DO namespaces. Versions+Gradual Deployments deferred; use plain deploy day 1. DO migrations are atomic — no gradual rollouts on schema changes.

> **Updated (2026-09-29): Workers Builds.** Cloudflare Workers Builds (Git integration) runs the deploys, not GitHub Actions. Each trigger first runs `pnpm install --frozen-lockfile && pnpm typecheck && pnpm test`.
>
> | Worker | Branch | Command |
> |---|---|---|
> | `kyaloon-ai` | `main` | `wrangler deploy --env production` (live) |
> | `kyaloon-ai` | any other branch | `wrangler versions upload --env production` (preview only) |
> | `kyaloon-ai-staging` | `staging` | `wrangler deploy --env staging` (live) |
> | `kyaloon-ai-staging` | any other branch | `wrangler versions upload --env staging` (preview only) |
>
> Thus a merge to `main` deploys production. GitHub Actions runs only the `categories-sync` check on PRs.

## 14. Migration plan

Sequenced, each step independently reviewable:

1. **Scaffold** — `npm create cloudflare@latest`, wire bindings, get `wrangler dev` running with empty DO classes. **Out:** wrangler.jsonc, src/index.ts hello.
2. **Drizzle schemas + migrations** — define the tables in §5; generate SQL; verify migrations apply on cold-start of empty DO. **Out:** src/database/.
3. **Auth + routing** — Worker reads user_id from query param; routes /chat/* to ChatDO, /chat/list to UserDO. No LLM yet. **Out:** src/index.ts, control endpoints.
4. **UserDO core** — getProfile, updateProfile (with blockConcurrencyWhile), addChat, listChats, throttle. **Out:** src/durable-objects/user.ts.
5. **ChatDO WS skeleton** — `acceptWebSocket`, lazy chat-meta init on first connect (§6.2), `webSocketMessage` echo, persist messages by seq, resume support. No LLM. **Out:** src/durable-objects/chat.ts.
6. **LLM translator** — Anthropic-block ↔ Workers AI OpenAI-shape. Unit tests both directions on real fixtures from current Lambda. **Out:** src/llm/translator.ts.
7. **Tool loop** — internal tool dispatch table, mixed-turn handling, ack-only fast path, AI Gateway metadata. **Out:** src/llm/tool_loop.ts, src/internal_tools/.
8. **Streaming** — wire LLM stream → WS `delta` frames, finalize on done. **Out:** integration into ChatDO.
9. **RAG** — provision one AI Search instance + R2 source bucket; implement /rag/upload and /rag/query; wire `lookup_supplement_facts` / `lookup_safety` tool dispatch. **Out:** src/rag/.
10. **Chat sharing** — KV_SHARES, share resolver in Worker, ChatDO.cloneInto. **Out:** src/sharing.ts.
11. **Observability** — log() helper everywhere, AI Gateway metadata, structured event vocabulary. **Out:** src/util/log.ts + audit pass.
12. **Debugger** — serve debugger.html at /debug. **Out:** src/static/.
13. **Cutover** — frontend team updates proxy to use new WS endpoint; flip env.

Steps 1–4 land in week 1; 5–8 week 2; 9–12 week 3; cutover when frontend is ready.

## 15. Open questions / risks

1. **Anthropic prompt caching** — Workers AI Kimi auto-prefix caches, but we lose explicit `cache_control` markers we have on Bedrock. Confirm cache-hit rate parity in §11 metrics during week 2.
2. **Workers AI Kimi tool-use streaming** — verify it streams partial `tool_use` JSON correctly (vs all-at-once). Spike in step 8.
3. **AI Search 6h re-index** — acceptable for slow-changing supplement KB; flag if catalog becomes write-heavy (would force migration to Vectorize).
4. **DO CPU 5-min cap** — 5-iteration tool loops with large RAG payloads could approach this. Track via `turn_end.total_latency_ms`; raise as risk if p99 > 60s.
5. **`recommend_categories_from_goals` port** — the Python ailment-classifier + matrix-scorer pipeline needs a TS rewrite. Scope unclear; spike in step 7 will reveal whether it's a one-day port or a one-week port.
6. **No `temp-` chat upload to RAG** — current spec assumes RAG content is admin-uploaded only. Confirm: do guest users ever contribute to KB? (Assumed no.)
