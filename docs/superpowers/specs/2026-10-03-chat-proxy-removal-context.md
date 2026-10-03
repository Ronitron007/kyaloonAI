# Chat Proxy Removal — Context and Decision Record

- **Date:** 2026-10-03
- **Owner:** Rohan
- **Companion to:** [`2026-10-03-chat-tools-remove-tool-rpc-design.md`](./2026-10-03-chat-tools-remove-tool-rpc-design.md). That file is spec 2: moving proxy tools off the WebSocket relay.
- **Input for:** spec 1, the direct app → Worker connection. Not written yet.

In this file, "Phase 1" means spec 2 (tools) and "Phase 2" means spec 1 (direct connection). The owner numbers them the other way around: spec 1 is the direct connection, and spec 2 is the tool move, written first.

## Why this file exists

The Phase 1 spec records the design. This file records the background:

- the audit that started the work;
- what the owner decided, in order, including corrections to scope;
- the findings that belong to Phase 2.

Read this file before you write the Phase 1 implementation plan or the Phase 2 spec. If this file and the Phase 1 spec disagree, the spec wins for Phase 1.

## 1. The starting question

The owner asked: what does the Fastify proxy on Railway (`RealDose/api/src/routes/chat-worker-ws.ts`) do that we lose if kyaloon-app connects directly to the kyaloonAI Worker?

The owner named two jobs: **auth** and **tool_rpc**. The owner's view: using Railway as a proxy is a bad idea. The owner's idea for tool_rpc: turn it into API calls that the Worker makes from its internal tool path.

**Terms used in this file**

- **Proxy:** the Fastify WebSocket route `/api/chat/ws` on Railway, plus its helpers in `RealDose/api/src/chat/`.
- **tool_rpc:** today's relay for data tools. The Worker sends a `tool_use` frame, the proxy runs the tool and sends `tool_result` back over the socket.
- **Phase 1:** remove tool_rpc and redesign tool frames for the UI. Spec: the companion file.
- **Phase 2:** the app connects directly to the Worker. Covers auth and socket mechanics.

## 2. Code versions behind the line numbers

| Source | RealDose | kyaloonAI | kyaloon-app |
|---|---|---|---|
| Audit (sections 3–6, 8, 9 of this file) | `staging` 30372833 | `staging` 1a3de9c | `main` ce89954 |
| Phase 1 spec | `origin/staging` 89e2ad46 | `origin/staging` a93e411 | — |

Line numbers shift between these versions. For Phase 1, use the spec's numbers.

## 3. Topology today (verified at the audit versions)

```mermaid
flowchart LR
  App["kyaloon-app iOS RN"] -- "wss EXPO_PUBLIC_API_URL/chat/ws?user_id&chat_id<br/>subprotocol kyaloon-auth + JWT" --> API["RealDose Fastify on Railway<br/>/api/chat/ws"]
  App -- "POST /api/chat/get, GET /api/chat/history<br/>Bearer JWT" --> API
  API -- "auth.getUser JWT, publishable key" --> SBA["Supabase Auth"]
  API -- "wss CLOUDFLARE_CHAT_WORKER_URL/chat?user_id&chat_id<br/>x-kyaloon-proxy-secret + authorization" --> W["kyaloonAI Worker, Hono"]
  API -- "GET /chat/get, /chat/list" --> W
  W --> CDO["ChatDO per chat_id: messages, turn_runs"]
  CDO --> UDO["UserDO: profile, chat index, throttle"]
  CDO --> AI["Workers AI Kimi via AI Gateway, AI Search"]
  API -- "tool executors, secret key" --> PG["Supabase Postgres"]
  API --> EXT["Buyhatke, QC engine, Redis"]
```

**Configuration**

- **App:** `EXPO_PUBLIC_API_URL`. Staging `https://api.kyaloon.in/api`, prod `https://api.kyaloon.com/api` (`kyaloon-app/.env.example:6-10`). The app builds `…/chat/ws` (`kyaloon-app/src/lib/chat/stream/worker-frames.ts:28-38`). It sends the JWT as the subprotocol `['kyaloon-auth', token]` (`kyaloon-app/src/lib/chat/stream/ChatSession.ts:102-104`).
- **API:** `CLOUDFLARE_CHAT_WORKER_URL`, `CLOUDFLARE_CHAT_WORKER_SECRET` (`RealDose/api/src/config.ts:14-17`).
- **Worker:** secret `PROXY_SHARED_SECRET`. Workers `kyaloon-ai-staging` and `kyaloon-ai` on `workers.dev` (`kyaloonAI/wrangler.jsonc:8-21`).

**Frames**

- **App → Worker (the proxy relays them unchanged):** `user_msg`, `tool_result`, `render_ack`, `resume` (`kyaloonAI/src/wire/frames.ts:23-28`).
- **Worker → App:** `turn_begin`, `delta`, `block_end`, `tool_use` (display, MCQ and unknown tools only; the proxy swallows data-tool `tool_use`), `tool_use_start`, `agent_activity` (the proxy flattens it), `chat_meta`, `turn_end`, `error`. `pong` is defined but never sent.
- **Frames the proxy creates:**
  - To the app: `tool_progress`, and errors `proxy_error`, `proxy_timeout`, `proxy_handler_error`, `proxy_invalid_worker_frame`, `proxy_missing_turn_id`.
  - To the Worker: `tool_result`, `render_ack`.

**Why the proxy exists (git history and docs)**

- In the Lambda era, Fastify was the chat backend and ran the data tools against Supabase. The Worker copied that "trust-proxy" contract (kyaloonAI spec §6.1; RealDose brief `docs/superpowers/briefs/2026-05-05-cloudflare-worker-integration.md` §2).
- The proxy was added in RealDose `23728196` (2026-05-05).
- The shared secret was added in RealDose `02a07e5b` (2026-09-30), because the Worker is reachable on `workers.dev`.
- Guest users were removed in RealDose `30372833` (2026-10-02).
- The stated reason the Worker does not check JWTs was "Temp users have no JWT" (spec §6.1 update). Guests are gone, so that reason no longer holds.
- The capability spec already listed the Phase 1 question as open (`kyaloonAI/docs/superpowers/specs/2026-05-09-capability-oriented-agent-architecture-design.md:1313`).

## 4. What the proxy does, and which phase handles each job

Rows 1–3 are the jobs the owner named (auth covers rows 1–2). The others came from the audit.

| # | Job | Evidence (audit versions) | Handled in |
|---|---|---|---|
| 1 | Verifies the Supabase JWT from the subprotocol or `Authorization` header with `supabaseAnon.auth.getUser`. No token → `authentication required`, close 1008. | `RealDose/api/src/routes/chat-worker-ws.ts:289-309`, `RealDose/api/src/plugins/auth.ts:15-24`, `RealDose/api/src/chat/workerProxy.ts:117-146` | Phase 2 |
| 2 | Vouches for `user_id`: sends the shared secret, so the Worker trusts `user_id` from the query string | `RealDose/api/src/chat/workerHttp.ts:112-120`, `kyaloonAI/src/auth.ts:1-8`, `kyaloonAI/src/index.ts:250-261` | Phase 2 (Worker takes the id from JWT `sub`) |
| 3 | Runs the data tools in-process and returns `tool_result` (tool_rpc) | `RealDose/api/src/chat/workerProxy.ts:334-412`, `RealDose/api/src/tools/executors.ts:505-521` | Phase 1 |
| 4 | Hides tool inputs and results from the app: sends `tool_progress` (label, status, `result_summary`) instead of `tool_use`; maps every failure to "Product search temporarily unavailable" | `RealDose/api/src/chat/workerProxy.ts:80-107, 349-411`, `kyaloon-app/src/lib/chat/agent-steps.ts:19-51` | Phase 1 (`agent_activity` only) |
| 5 | HTTP `/api/chat/get` and `/api/chat/history`: token required, 403 on id mismatch, error mapping, history envelope cleanup | `RealDose/api/src/routes/chat-v2.ts:83-96, 109-144`, `RealDose/api/src/chat/workerHttp.ts:61-93` | Phase 2 (open: go direct or stay) |
| 6 | Checks that `chat_id` is a UUID. The Worker accepts any non-empty string. | `RealDose/api/src/chat/workerProxy.ts:109-111`, `kyaloonAI/src/auth.ts:17-31` | Phase 2 |
| 7 | Origin allow-list | `RealDose/api/src/routes/chat-worker-ws.ts:235-246, 284` | Drop for the app (bearer token, and React Native sends the target host as Origin, `kyaloon-app/src/lib/chat/socket.ts:10-15`). Needed only for a browser client. |
| 8 | Per-IP upgrade rate limit, 100 per 10 minutes (see section 9) | `RealDose/api/src/routes/chat-worker-ws.ts:279`, `RealDose/api/src/index.ts:99` | Phase 2 |
| 9 | Connect timeout and resume-sentinel timeout, 10 s each → `proxy_timeout`, close 1011 | `RealDose/api/src/routes/chat-worker-ws.ts:17-18, 90-142, 339-345` | Phase 2 |
| 10 | Error-frame contract the app depends on (section 8) | `RealDose/api/src/routes/chat-worker-ws.ts:254-257, 300-309`, `kyaloon-app/src/lib/chat/stream/ChatSession.ts:31-34, 147-152, 178-180, 328-344` | Phase 2 |
| 11 | Server-side adapter between the Worker protocol and shipped app builds. Protocol fixes do not need an App Store release. | `RealDose/api/src/chat/workerProxy.ts:185-211, 313-323` | Phase 2 (version the wire protocol) |
| 12 | Picks the staging or prod Worker through each Railway environment's URL | `RealDose/api/src/config.ts:14-17` | Phase 2 |
| 13 | Chat logs in Axiom: connection timing, resume timing, turn duration, tool timing, `user_id_spoof` warnings, lat/lon redaction | `RealDose/api/src/index.ts:42-54`, `RealDose/api/src/routes/chat-worker-ws.ts:96-166, 305, 376-393`, `RealDose/api/src/chat/workerProxy.ts:126-135, 358-400` | Tool logs: Phase 1. Connection logs: Phase 2. |
| 14 | Relay plumbing: frame queue until upstream opens, close-code cleanup, close cascade, fork swap, automatic `render_ack` (already a no-op) | `RealDose/api/src/routes/chat-worker-ws.ts:176-233, 331, 356-361, 410-487`, `kyaloonAI/src/llm/tool_loop.ts:241-246` | Drop in Phase 2 |
| 15 | Keeps server secrets out of the app: proxy secret, Supabase secret key, QC engine secret, Redis URL, Amazon tag | `RealDose/api/src/config.ts:6-36` | Unchanged. External tools stay in the API. The Worker gains a read-only DB login and a signing secret (Phase 1). |

## 5. What the proxy does not do (checked)

- **No context or profile injection.** Client frames pass through byte for byte (`RealDose/api/src/routes/chat-worker-ws.ts:461-467`). Three comments say otherwise and are wrong: `RealDose/web/src/lib/chat/stream/worker-frames.ts:39-47`, `kyaloon-app/src/lib/chat/stream/worker-frames.ts:41-45`, `RealDose/docs/practices/chat.md:100-103`. The Worker reads the profile from the UserDO. The app writes the profile to Supabase `user_profiles`. That split between two profile stores is unrelated to the proxy.
- **No chat persistence.** The ChatDO's SQLite is the source of truth.
- **No plan, tier, feature-flag or admin checks.**
- **No message-size limit or per-user concurrency cap.** `@fastify/websocket` has no options (`RealDose/api/src/index.ts:100`), so the `ws` default `maxPayload` of 100 MiB applies.
- **No validation of app → Worker frames.** This was a choice in the 2026-05-05 proxy spec.
- **No heartbeats, backpressure handling or reconnect logic.** The app and the DO drive reconnect.
- **No analytics, token accounting or cost tracking.** AI Gateway covers tokens and cost.
- **No client-version gating, no backend feature flags, no LLM keys.**
- **No token-expiry check on long-lived sockets.** Nothing is lost here. Phase 2 should add one.

## 6. Bugs found in the relay design

| Bug | Evidence | Fixed in |
|---|---|---|
| `turn_end` is sent after the iteration loop returns, also when the run is still waiting on a tool. The app ends the turn on it. | `kyaloonAI/src/llm/tool_loop.ts:76-86`, `kyaloon-app/src/lib/chat/stream/ChatSession.ts:393-397` | Phase 1 |
| Only the first data tool per iteration is sent. The frame goes to every socket on the chat, so with two sockets the tool runs twice. | `kyaloonAI/src/llm/tool_loop.ts:229-233`, `kyaloonAI/src/llm/stream.ts:16-25` | Phase 1 |
| A Railway restart mid-tool leaves the run in `waiting_frontend_tool` forever. Only `running` runs are recovered. | `kyaloonAI/src/database/chat-store.ts:504-528` | Phase 1 |
| The proxy awaits `getUser` before it attaches its message listener, so it drops the first app frame. The app's 8 s resume watchdog exists for this. | `RealDose/api/src/routes/chat-worker-ws.ts:289-298`, `kyaloon-app/src/lib/chat/stream/ChatSession.ts:169` | Phase 2 (goes away with the proxy) |
| A QC call with lat/lon is stored verbatim in the chat transcript, against the QC "never stored" rule. Found while writing the Phase 1 spec. | Phase 1 spec, Appendix A | Phase 1 (lat/lon nulled in the stored transcript) |

## 7. Owner decisions, in order (2026-10-03)

1. **Two specs, written one after the other. Specs only, no implementation yet.**
   - Phase 1: tool_rpc, tool frames for the UI, and moving tool mechanics into the Worker. Written first.
   - Phase 2: direct connection, covering auth and socket mechanics. Written after Phase 1.
2. **First framing:** move all DB logic into the Worker, give the Worker a direct Supabase connection, and drop Railway from the chat path.
3. **Correction to the tool split:**
   - `get_prices`, `qc_deliverable_products` and `recommend_stack` stay on Railway as solid HTTP APIs. The owner calls them **external tool calls**. The Worker calls them over HTTPS. In the UI they are still `agent_activity`.
   - `search_products`, `get_product_detail` and `compare_products` move into the Worker with direct, read-only Supabase access.
   - Result: no Railway in the WebSocket path and no tool_rpc. Railway stays an HTTP dependency for the three external tools.
4. **The frame question, clarified.** The question is about the tool_rpc frames (data-tool `tool_use` that the proxy turns into `tool_progress`) versus `agent_activity`. It is not about display or MCQ `tool_use` (cards the app draws, questions it asks the user). Phase 1 answer: `agent_activity` is the only frame for server-side tool work; display and MCQ `tool_use` stay.
5. **Open decisions in the Phase 1 spec, resolved:**

| # | Decision | Answer |
|---|---|---|
| R1 | External users of the iOS app today? | No |
| R2 | Staging API URL for external tools | `api.kyaloon.in` (overrides the spec's `railway.app` default) |
| R3 | Keep the old Railway catalog-tool code for a 14-day rollback window? | Yes |
| R4 | Keep the QC live check in chat, with lat/lon nulled in the stored transcript? | Keep |
| R5 | Hyperdrive 60 s query cache for catalog reads | On |
| R6 | Tool arguments, including coordinates, in AI Gateway logs | Accept now, track a follow-up |
| R7 | Send Worker logs to Axiom too? | No; join on `tool_use_id` |
| R8 | Separate DB login for the daily CI contract job? | No; reuse the Worker's read-only login (overrides the spec's default) |

## 8. Phase 2 input

**Checklist the owner confirmed (raised by another review):**

- **JWT verification before the throttle.** Check `aud`, `iss`, `exp` and `sub`. If the Supabase project still signs with the legacy HS256 shared secret, verifying locally puts a secret in the Worker that can mint tokens for any user. Asymmetric signing keys checked against JWKS are safer. Nothing re-checks token expiry on long-lived sockets today; the direct design should.
- **Subprotocol handling.** The Worker must echo `Sec-WebSocket-Protocol: kyaloon-auth` in its 101 reply; `ws` did this automatically, and the DO returns no header (`kyaloonAI/src/durable-objects/chat.ts:141`). The alternative is an `Authorization` header from the app; React Native supports it and `kyaloon-app/src/lib/chat/socket.ts:21-28` already wires it.
- **Input limits and lockdown.** UUID check on `chat_id`, size limits on `user_msg`, a per-IP limit before auth, and a custom domain with `workers_dev: false`.
- **Release order.** The app turns every `tool_use` frame into a card (`kyaloon-app/src/lib/chat/stream/worker-frames.ts:130-142`). Phase 1 removes data-tool `tool_use` frames, so Phase 1 must ship before Phase 2.

**More from the audit:**

- **Auth error frames.** The app refreshes its token once and retries only on `code: 'proxy_error'` with the exact message "authentication required" or "user_id does not match authenticated user". Any `proxy_*` error before `user_msg` makes the app reconnect. The Worker must send the same frames: accept the upgrade, send the error, close 1008. Inferred: React Native cannot read the body of a rejected upgrade, so an HTTP 401 would never trigger the retry.
- **Per-user throttle order.** The UserDO throttle exists (`kyaloonAI/src/durable-objects/user.ts:72-84`, `kyaloonAI/src/index.ts:263-274`). JWT verification must run before it; otherwise an attacker can spend other users' quota and create DOs for free.
- **Connect timeout.** The app has no connect timeout before `onopen` (`kyaloon-app/src/lib/chat/stream/ChatSession.ts:289-294, 482-484`). Keep the 8 s resume watchdog (`ChatSession.ts:169-176`).
- **Environment routing.** An app env var per EAS build profile, plus Worker custom domains.
- **Connection logs.** Workers Logpush or a Tail Worker. Make sure logs do not capture `Authorization` or subprotocol headers.
- **`/chat/get` and `/chat/history`.** The Worker already has `/chat/history` (`kyaloonAI/src/index.ts:283-297`). If these routes stay on the API, the API keeps the Worker secret.
- **Origin check.** Drop it for the app. Add it, with CORS and the subprotocol echo, only if a browser client returns (the owner decided "no website" in the RealDose p0 spec).
- **History filtering.** Old chats' tool "steps" depend on history filtering (`kyaloonAI/src/wire/public-content.ts:34-49`). Phase 1 converts legacy data-tool blocks to `agent_activity`.
- **Branch drift** (local refs at audit time, not fetched):
  - kyaloonAI `origin/main` has no shared-secret gate.
  - RealDose `origin/main` sends no secret and still allows `temp-` guests.
  - kyaloonAI `origin/staging` still had guest-share code that `main` removed (`dcda0db`).
  - Reconcile these before adding new auth.
- **Supabase keys.** The untracked plan `RealDose/docs/superpowers/plans/2026-10-01-supabase-key-replacement.md` changes how keys work. It lists "move Supabase Auth to JWT signing keys" as out of scope, which suggests the project still uses HS256 (inferred).

**Open questions for Phase 2:**

1. Which JWT signing mode is the Supabase project on?
2. Does the iOS React Native socket fail if the server does not echo the subprotocol?
3. Does Railway have WebSocket idle or duration limits? Docs report only observed idle drops (`RealDose/docs/superpowers/specs/2026-05-09-ws-lifecycle-design.md:327`).
4. What is deployed for `kyaloon-ai` production, given that `main` has no secret gate?
5. Does Kimi accept unpaired `tool_calls` left in history by dropped data tools?
6. Should `/chat/get` and `/chat/history` go direct?
7. Will a website come back? A browser client needs an Origin check, CORS and the subprotocol echo.
8. Is `api.kyaloon.com` behind Cloudflare? If so, Access service tokens could replace the HMAC for Worker → API calls.

## 9. How the proxy's rate limit works

This answers the inline comment at `RealDose/api/src/routes/chat-worker-ws.ts:279` ("STILL DUNNO HOW THIS REALLY RESOLVES").

- `@fastify/rate-limit` 10.3.0 is registered with `global: false`. Only routes with `config.rateLimit` get a limit.
- It runs at `onRequest` on the HTTP upgrade request, before the 101 reply. The key is `req.ip`. With `trustProxy`, that is the visitor's IP (`RealDose/api/src/lib/trust-proxy.ts:26-28`).
- The store is in memory, one per replica. Production runs 2 replicas, so the real ceiling is about 200 per IP per 10 minutes.
- Request 101 gets HTTP 429 instead of 101, and the socket never opens.
- It counts connection attempts only, never messages.
- Inferred: carrier-grade NAT on Indian mobile networks can put many users behind one IP.

## 10. Discrepancies found while writing the Phase 1 spec

- Both repos moved after the audit. RealDose `origin/staging` is 89e2ad46 and kyaloonAI `origin/staging` is a93e411. Both tips revert `get_prices`.
- `search_products` stripped prices only at the audit commit. It returns prices again now.
- `recommend_stack` also reads `current_prices`, `interaction_rules` and `personalization_config`.
- The QC engine runs on Railway ("QC runner prod"), reachable only over Railway's private network, behind a residential proxy, because Blinkit blocks datacenter IPs. This is a reason to keep `qc_deliverable_products` in the API.
- App step labels come from the app's own map. The app parses the proxy's message, summary and error text but never displays them.
- The ws-lifecycle spec lives in RealDose, not kyaloonAI.

## 11. Not verified

- Whether Hyperdrive reaches Supabase's IPv6-only direct host. Phase 1 staging check V1 tests it. Fallback: Supabase's IPv4 session pooler.
- Whether the `pg` driver returns numbers and timestamps the same way as today's Supabase client. Phase 1 parity test T-K3 guards this.
- Latency from the Worker to Supabase and to the Railway API. Nothing measured.
- The Railway API's region and instance count.
- Whether `api.kyaloon.com` sits behind Cloudflare rules that would challenge Worker requests.
- Whether Fastify's request log ever includes request bodies.
- The actual Railway values of `CLOUDFLARE_CHAT_WORKER_URL`. Not read, to avoid calling production APIs.
