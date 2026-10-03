# Chat Tools Without tool_rpc — Catalog Reads in the Worker, External Tools over HTTP

**Date:** 2026-10-03
**Status:** Owner decisions recorded 2026-10-03 (§19). Ready for implementation planning.
**Repos:** `kyaloonAI` (this spec), `RealDose` (`api/`), `kyaloon-app`
**Phase:** 1 of 2. Phase 2 (a separate spec) moves the app to a direct Worker connection. See §16.
**Scope:** Remove the WebSocket tool relay ("tool_rpc") between the Worker and the RealDose proxy. Three catalog read tools run inside the Worker and read Supabase directly. Three external tools stay in the RealDose API, and the Worker calls them over HTTPS. All server-side tool work reaches the app as one frame type, `agent_activity`.
**Supersedes:**
- `2026-05-01-cloudflare-migration-design.md` §7, the table row that dispatches `search_products`, `get_product_detail`, `compare_products` as "frontend" tools (line 294).
- `2026-05-09-agent-runtime-final-design.md` §2 decision 1 and §3 ("product tools are `executor: 'proxy'`"), §6.2 (the tool RPC lane), §7 (the product query flow through the proxy). It resolves §16 open decision 4.
- `2026-05-09-capability-oriented-agent-architecture-design.md` §19 open decision 1 (line 1313).
- `2026-05-15-internal-tool-activity-design.md` §2 and §7, the three-category taxonomy that keeps proxy data tools on `tool_use`.

**Code citations.** `kyaloonAI` at `origin/staging` `a93e411`. `RealDose` at `origin/staging` `89e2ad46`. `kyaloon-app` at `main` `ce89954`. A citation marked `@30372833` (RealDose) or `@306d140` (kyaloonAI) is git history: the `get_prices` work that was reverted on both `staging` branches. A statement marked *(inferred)* was not read directly in code or docs.

---

## 1. Executive Summary

Today every chat data tool travels Worker → RealDose proxy → Supabase → back over the same WebSocket. The Worker emits a `tool_use` frame, the proxy swallows it, runs `executeTool` in process, sends `tool_progress` frames to the app, and sends a `tool_result` frame back to the Worker (`RealDose/api/src/chat/workerProxy.ts:332-411`). This relay causes three verified bugs (§11), and it puts tool logic in the WebSocket proxy, which Phase 2 wants to remove.

After this spec:

1. **Catalog tools run in the Worker.** `search_products`, `get_product_detail` and `compare_products` read the two materialized views `llm_products` and `llm_evaluations` through Hyperdrive. They connect as a dedicated read-only Postgres role. The shaping logic (score notes, the Amazon affiliate tag, and price removal once `get_prices` returns) moves with them.
2. **External tools stay in the RealDose API.** `recommend_stack`, `qc_deliverable_products` and `get_prices` keep their engines on Railway: the interaction-rules cache, the QC engine and its residential proxy, Redis, the Buyhatke client, the price breaker, and the `qc_availability` writes. The Worker calls each tool on a new internal route, `POST /internal/chat-tools/:tool`. Each request is signed with HMAC.
3. **No tool_rpc.** The Worker never sends a data-tool `tool_use` frame and never waits for a data-tool `tool_result`. The only run that waits on the client is a human-input (MCQ) run.
4. **One frame for server work.** All server-side tools (7 internal + 3 catalog + 3 external; 12 until `get_prices` returns) report progress as `agent_activity`, with the shape unchanged. `tool_progress` goes away. `tool_use` stays only for tools the app must draw or answer.
5. **The proxy becomes a thin auth relay.** It checks the token, opens the Worker socket with the shared secret, and relays frames. It knows no tool names (§13.4).

Railway stays an HTTPS dependency for the three external tools. It leaves the WebSocket tool path.

---

## 2. Current Behavior (as-is)

### 2.1 Tool classes today

| Tool | Executor today | Frames the app sees |
|---|---|---|
| 7 internal tools (`get_chat_state` … `recommend_categories_from_goals`) | Worker (`kyaloonAI/src/llm/tool_loop.ts:391-447`) | `agent_activity` (`tool_loop.ts:248-252`) |
| `search_products`, `get_product_detail`, `compare_products`, `recommend_stack`, `qc_deliverable_products` | RealDose proxy (`RealDose/api/src/chat/workerProxy.ts:48-54`, `api/src/tools/executors.ts:485-500`) | `tool_progress` built by the proxy (`workerProxy.ts:347-354, 384-391, 400-407`) |
| `get_prices` (reverted, expected back) | RealDose proxy (`workerProxy.ts:54 @30372833`, `executors.ts:320-338 @30372833`) | `tool_progress` |
| Display tools (`render_products`, `show_*`) | App | `tool_use_start` (`kyaloonAI/src/llm/stream.ts:132-138`), then `tool_use` |
| `show_multiple_choice_questions` | App (human input) | `tool_use`. The answer comes back as a `tool_result` frame. |

The Worker spec marks the proxy tools `executor: 'proxy'` (`kyaloonAI/src/llm/tool_specs.ts:194-356`). `INTERNAL_TOOL_NAMES` is every tool whose executor is not `proxy` or `frontend` (`tool_specs.ts:599-603`). None of the five proxy tools uses the user's identity: the proxy passes `authUserId` only to `executeGetUserProfile` (`executors.ts:497`), and the Worker never sends that tool to the proxy. It serves `get_user_profile` from UserDO (`tool_loop.ts:401-404`).

### 2.2 The relay path

1. The model emits a data tool. If the iteration holds no internal tool, the Worker emits only the **first** proxy data tool as a `tool_use` frame and returns `waiting_tool_result` (`tool_loop.ts:229-233`).
2. `runTurn` emits `turn_end` after `runIterationLoop` returns, whatever the outcome (`tool_loop.ts:76-86`).
3. The sink sends every frame to **every** socket on the chat (`kyaloonAI/src/llm/stream.ts:16-26`).
4. The alarm marks the run `waiting_frontend_tool` (`kyaloonAI/src/durable-objects/chat.ts:271-276`).
5. The proxy reads the frame, takes the turn id from its last `turn_begin` (`workerProxy.ts:287-296, 336-345`), sends `tool_progress running`, runs `executeTool`, sends `tool_progress complete|error`, and sends `tool_result` to the Worker (`workerProxy.ts:347-409`). Every failure becomes `Product search temporarily unavailable` (`workerProxy.ts:406-408`).
6. `handleToolResult` stores the result as a synthetic user row and moves the run back to `pending` (`chat.ts:508-515`). The next alarm runs `runTurn` again for the same `turn_id`, which emits a second `turn_begin` (`tool_loop.ts:72`).

### 2.3 What the app does with these frames

- `tool_progress` and `agent_activity` both become one "step" keyed by `tool_use_id` (`kyaloon-app/src/lib/chat/reduce-entry.ts:185-190`, `src/lib/chat/agent-steps.ts:43-98`).
- For proxy tools, the step label comes from the app's own map (`agent-steps.ts:24-30`). The proxy's `message` text is ignored.
- A step renders as `label · status` only (`kyaloon-app/src/components/chat/ChatScreen.tsx:226, 244`). The app parses `result_summary` and `error_message` (`src/lib/chat/stream/worker-frames.ts:144-167`) but never displays them.
- Every `tool_use` frame becomes a render card (`worker-frames.ts:130-142`).
- `turn_end` with the current `turn_id` ends the turn: `done`, then `finishTurn` (`src/lib/chat/stream/ChatSession.ts:388-399`).
- History: steps come from `agent_activity` blocks and from data-tool `tool_use` blocks (`src/lib/chat/history-decode.ts:161-170, 203-212`).

### 2.4 External-tool dependencies (stay in RealDose)

- `recommend_stack` → `buildStack` (`RealDose/api/src/lib/build-stack.ts:54-64`). It reads `llm_efficacy`, `llm_products`, `current_prices` (`api/src/db/queries.ts:1453-1513`), and interaction rules that load from `interaction_rules` + `personalization_config` once at boot, with a filesystem fallback (`api/src/lib/interaction-rules.ts:44-95`, `api/src/index.ts:141-144`). The chat payload is trimmed field by field (`executors.ts:388-391, 461-464`). The public route `POST /api/goals/:goalId/recommend` returns the untrimmed stack and has no auth (`api/src/routes/goals.ts:35-62`).
- `qc_deliverable_products` reads `product_listings` + `llm_products`. With lat/lon it runs a live check for the top 3 rows (`api/src/quickcomm/qc-deliverable.ts:35-100`). The live check reads through a cache with in-process single-flight (`api/src/quickcomm/availability-cache.ts:31-67`), calls the engine once per product in sequence (`api/src/quickcomm/availability.ts:126-158`), upserts `qc_availability`, and inserts `qc_availability_observations` (`availability.ts:191-202`). The engine is either remote (`QC_ENGINE_URL` + `QC_ENGINE_SECRET`) or an in-process Playwright session (`api/src/quickcomm/engine.ts:136-212`). The remote engine is the Railway service "QC runner prod" (`RealDose/docs/superpowers/plans/2026-10-01-supabase-key-replacement.md:82`, `api/railway.qc-engine.toml:1-13`). It is reachable only on Railway private networking (`api/src/quickcomm/README.md:154-168`). Its Chromium uses a residential proxy, because Blinkit returns 403 to datacenter egress (`README.md:178-190`). A remote product read can wait 30 s (Blinkit) or 150 s (Zepto) (`api/src/quickcomm/engine-remote.ts:32-40`).
- `get_prices` (`@30372833`) is a read-through price cache with process-wide in-flight dedupe, a breaker, and a concurrency cap of 2 (`api/src/pricing/cache.ts:33-36 @30372833`). It has a 3.3 s fetch budget (`api/src/pricing/types.ts:17-26 @30372833`) and writes cache rows (`cache.ts:246-263 @30372833`). When it returns, the chat tools drop price fields (spec `RealDose/docs/superpowers/specs/2026-09-30-price-cache-per-listing-design.md:217-218`, R35/R36; implementation `executors.ts:132-140 @30372833`).

None of these dependencies runs natively on Workers. Redis is TCP, the QC engine needs a residential proxy and a private network, and the breaker and dedupe are process state. That is why the owner kept these three tools in the API.

---

## 3. Target Architecture

### 3.1 Before and after

```mermaid
flowchart LR
  subgraph Before
    A1[App] -- WS --> P1[RealDose proxy · Railway]
    P1 -- WS --> D1[ChatDO]
    D1 -. "tool_use (data tool)" .-> P1
    P1 -- "executeTool" --> S1[(Supabase)]
    P1 -. "tool_progress" .-> A1
    P1 -. "tool_result" .-> D1
  end
  subgraph After
    A2[App] -- WS --> P2[RealDose proxy · auth relay only]
    P2 -- WS --> D2[ChatDO]
    D2 -- "Hyperdrive · SELECT as chat_catalog_read" --> S2[(Supabase llm_products / llm_evaluations)]
    D2 -- "HTTPS + HMAC · /internal/chat-tools/*" --> R2[RealDose API · Railway]
    R2 --> S2
    R2 --> X2[QC engine · Buyhatke · Redis]
    D2 -. "agent_activity" .-> P2 -. "agent_activity" .-> A2
  end
```

### 3.2 Tool classes after Phase 1

| Class | Tools | Executor value | Runs in | Reaches the app as |
|---|---|---|---|---|
| Internal | 7 existing internal tools | `worker`, `user_do`, `ai_search` (unchanged) | ChatDO | `agent_activity` |
| Catalog | `search_products`, `get_product_detail`, `compare_products` | `catalog_db` (new) | ChatDO → Hyperdrive → Supabase | `agent_activity` |
| External | `recommend_stack`, `qc_deliverable_products`, `get_prices` | `realdose_api` (new) | ChatDO → RealDose API | `agent_activity` |
| Display | `render_products`, `show_*` | `frontend` (unchanged) | App | `tool_use_start`, `tool_use` |
| Human input | `show_multiple_choice_questions` | `frontend` (unchanged) | App | `tool_use`; the answer comes as a `tool_result` frame |

The executor value `proxy` is deleted. `INTERNAL_TOOL_NAMES` becomes "executor is not `frontend`", so every server-side tool shares one dispatch path (`dispatchInternalTool`, `tool_loop.ts:339-388`), one parallel batch (`Promise.all`, `tool_loop.ts:254-266`), one activity trace, and one privacy projection (`kyaloonAI/src/wire/public-content.ts:34-49`).

### 3.3 Components per repo

**kyaloonAI**
- `src/catalog/` (new): `db.ts` (Hyperdrive client), `contract.ts` (columns read), `search_products.ts`, `get_product_detail.ts`, `compare_products.ts`, `shaping.ts` (score notes, affiliate tag, price removal).
- `src/realdose_api/client.ts` (new): HMAC signing, timeouts, error mapping.
- `src/llm/tool_specs.ts`: executors `catalog_db` and `realdose_api`. Drop `proxy`, `PROXY_DATA_TOOL_NAMES` and `isProxyDataTool`, and drop the "Executed by the RealDose proxy" text (`tool_specs.ts:202, 261, 287`).
- `src/llm/tool_loop.ts`: delete the proxy branch (`:229-233`). Add the six cases to `dispatchCore`. Rename the waiting outcome (§11.1).
- `src/llm/agent_activity.ts`: labels for the six tools (§9.4).
- `src/wire/public-content.ts`: legacy step projection (§9.6).
- `src/durable-objects/chat.ts` and `src/database/chat-store.ts`: delete the proxy branch in `handleToolResult` (`chat.ts:508-515`) and `requeueWaitingFrontendToolRun` (`chat-store.ts:442-457`). Add the legacy self-heal (§11.3).
- `wrangler.jsonc`: Hyperdrive binding, vars, and the new secret (§8.8).

**RealDose**
- `api/src/routes/internal-chat-tools.ts` (new): five routes now and `get_prices` in release D, plus the HMAC check, limits, and logs (§8).
- `api/src/quickcomm/qc-deliverable.ts`: a live-check budget option (§8.5).
- `supabase/migrations/<ts>_chat_catalog_read_role.sql` (new): the group role and its grants (§5.4).
- The proxy deletions (§13.1).

**kyaloon-app**
- No change is required for Phase 1. A later cleanup deletes the `tool_progress` code (§13.3).

---

## 4. Evidence on Release State (drives §10)

- The project is "pre-alpha with no users" (`RealDose/docs/superpowers/plans/2026-10-01-supabase-key-replacement.md:15`).
- The app repo started on 2026-09-30 (`kyaloon-app/CLAUDE.md:7`, root commit `d426153`). `app.json` has version `1.0.0` (`kyaloon-app/app.json:5`). The repo has no git tags. An EAS `production` profile exists (`kyaloon-app/eas.json:16-20`), but no doc mentions TestFlight or an App Store submission.
- The app has decoded `agent_activity` since its first commit `d426153` (`git log -S agent_activity` on `src/lib/chat/stream/worker-frames.ts`). At `ce89954` it accepts both the flat proxy shape and the nested Worker shape (`kyaloon-app/src/lib/chat/stream/worker-frames.ts:169-201`). The proxy sends the flat shape today (`RealDose/api/src/chat/workerProxy.ts:201-209, 319`) and keeps doing so in Phase 1 (§13.4).
- The owner decided "There will be no website" (`RealDose/docs/superpowers/specs/2026-09-30-p0-hygiene-chat-and-qc-auth-design.md:15`). The web client gets no change, and the owner accepts that web paths break (`:326-333`).

---

## 5. Decision 1 — Worker → Supabase Access (catalog tools)

The Worker needs `SELECT` on `llm_products` and `llm_evaluations` only. It writes nothing.

### 5.1 Options

| | A. Hyperdrive + `pg` + dedicated role | B. supabase-js / PostgREST + secret key | C. PostgREST + custom-role JWT |
|---|---|---|---|
| Credential | Postgres login role that holds `SELECT` on two views | `sb_secret_…` = role `service_role`, which skips RLS and can write every table (`2026-10-01-supabase-key-replacement.md:23`) | A JWT signed with the project's JWT secret, `role` claim = custom role |
| Blast radius if the Worker leaks it | Read two catalog views | Read and write the whole database | Whoever holds the JWT secret can mint any user's token |
| Where it is stored | Inside the Hyperdrive config. The Worker code never sees a key. | Worker secret | Worker secret |
| Pooling | Hyperdrive pools near the database and caches reads (60 s default) | HTTP per call. No database connections. | Same as B |
| Port effort | Rewrite the 3 PostgREST builder queries as parameterized SQL | Near verbatim (`executors.ts:172-313`) | Same as B |
| Matches the key plan | Adds no Supabase API key to kyaloonAI. Fact 7 ("kyaloonAI: no file in `src/` calls Supabase", plan `:59`) changes to "reads two views as a read-only role". | Adds a fourth secret key holder outside the plan's table (`:70-86`) | Adds the most dangerous secret |
| Cloudflare guidance | "Always use Hyperdrive for external PostgreSQL/MySQL connections" (local skill `workers-best-practices/SKILL.md:62`) | — | — |

**Recommendation: A.** The brief prefers least privilege. The secret key cannot be scoped below `service_role`, and C hands out the JWT secret. A costs one-time SQL rewrites for three queries.

### 5.2 Connection

- Endpoint: the Supabase **direct connection** `db.jcwjehiiilfougysswis.supabase.co:5432`, as Cloudflare's Supabase guide says ("use the Direct connection connection string rather than the pooled connection strings", https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/supabase/). The direct connection is IPv6 unless the project buys the IPv4 add-on (https://supabase.com/docs/guides/database/connecting-to-postgres, table "Endpoints and IP versions"). Hyperdrive reaches IPv6 origins *(inferred: Cloudflare's own Fly.io Hyperdrive guide recommends IPv6, https://developers.cloudflare.com/hyperdrive/llms-full.txt)*. Staging validation step V1 (§14.3) proves it. Fallback if it fails: the shared pooler in session mode, `aws-1-ap-southeast-1.pooler.supabase.com:5432`, user `chat_catalog_staging.jcwjehiiilfougysswis` or `chat_catalog_production.jcwjehiiilfougysswis` (IPv4, custom roles allowed, same Supabase page).
- Driver: `pg`, Cloudflare's recommended driver (local skill `cloudflare/references/hyperdrive/README.md:58-63`). `nodejs_compat` is already on (`kyaloonAI/wrangler.jsonc:6`). Open one `Client` per tool call and close it in `finally`. Hyperdrive makes the connect cheap.
- Type parsing must match PostgREST: `pg` returns `numeric` as a string and `timestamptz` as a `Date`, while PostgREST returns a JSON number and an ISO string *(inferred from driver defaults; parity test T-K3 in §15 proves it)*. Set parsers for OID 1700 (numeric → number), and for 1184/1114/1082 (timestamps/date → raw string). `final_score` is `numeric(4,2)` (`RealDose/docs/practices/architecture.md:47`). A string there would break every `score_scale` comparison.
- Query time: role-level `statement_timeout = '5s'` (§5.4), plus a 6 s client abort. Hyperdrive's own query limit is 60 s (https://developers.cloudflare.com/hyperdrive/platform/limits/).
- Caching: keep Hyperdrive's default cache (`max_age` 60 s, `stale_while_revalidate` 15 s, https://developers.cloudflare.com/hyperdrive/concepts/query-caching/). Both views change only on `refresh_llm_views()`, at ingest and at a nightly job (`RealDose/docs/practices/pricing.md:28,72`), so 60 s of staleness is harmless. The queries call no `STABLE` or `VOLATILE` function, so they are cacheable (same page).
- Connections: a Worker invocation can have 6 connections waiting for headers at one time, and a seventh queues (https://developers.cloudflare.com/workers/platform/limits/, "Simultaneous open connections"). A parallel batch of tools therefore queues; it does not fail.

### 5.3 Latency

A Durable Object is placed near its first request, unless it gets a location hint (https://developers.cloudflare.com/durable-objects/reference/data-location/). Smart Placement does not move Durable Objects (https://developers.cloudflare.com/workers/configuration/placement/, section "Durable Objects"). Indian users' ChatDOs therefore run in Asia-Pacific *(inferred)*, and the database is in `ap-southeast-1` (pooler host, key plan `:227`). Hyperdrive keeps warm connections near the origin. A catalog query costs about one DO → Singapore round trip plus query time, with no TLS or auth handshake. The relay costs a Worker → Railway → Worker WebSocket hop plus a Railway → Supabase HTTPS call *(inferred; Railway region Singapore per `RealDose/docs/superpowers/specs/2026-09-30-price-cache-per-listing-design.md:148`)*. V2 (§14.3) records p50/p95 from the `tool_dispatch` logs. No latency number is promised.

### 5.4 Role, grants, secrets, environments

There is **one** Supabase project for staging and production (the key plan puts both Railway environments on `jcwjehiiilfougysswis`, `:70-86`). Hence:

- **Migration (in git, RealDose):** `CREATE ROLE chat_catalog_read NOLOGIN; GRANT USAGE ON SCHEMA public TO chat_catalog_read; GRANT SELECT ON public.llm_products, public.llm_evaluations TO chat_catalog_read;`. Add a guard that raises if `chat_catalog_read` holds any other privilege in `public`, or holds any `INSERT`, `UPDATE`, or `DELETE` anywhere. The group role inherits nothing from `anon` or `authenticated`. The lockdown's default-privilege revokes (`supabase/migrations/20260928120000_public_schema_rls_lockdown.sql:105-106`) give it nothing. Grants are explicit only.
- **Owner step (never in git, never in chat):** create two login roles in `chat_catalog_read`: `chat_catalog_staging` and `chat_catalog_production`. Each gets a random password, `CONNECTION LIMIT 20`, and `statement_timeout = '5s'`. There is no third login for CI (§19 R8). Apply with the repo's partial-release recipe (`psql -1` + `supabase migration repair`), because `db push` applies every pending file (`RealDose/docs/practices/db-migrations.md:73-81`).
- **Hyperdrive:** one config per Worker environment (`catalog-staging`, `catalog-production`), each with its own login. The password lives only in the Hyperdrive config. Rotate production by changing `chat_catalog_production`'s password and updating `catalog-production` only. Rotating staging also updates the CI secret, because CI reuses that login (§7).
- **No Supabase API key** goes into kyaloonAI. The RealDose API keeps its secret key for the external tools, unchanged.

---

## 6. Decision 2 — Code Ownership and Drift (catalog tools)

### 6.1 Options

| | Port into kyaloonAI | Extract to `@kyaloon/shared`, consumed by both | Leave in RealDose behind HTTP |
|---|---|---|---|
| Copies after soak | 1 (kyaloonAI) | 1 | 1 (RealDose) |
| Cross-repo packaging | None | `@kyaloon/shared` is a `file:` package (`RealDose/docs/practices/architecture.md:14-21`). kyaloonAI would need a published package or a git dependency. | None |
| Fits the goal | Yes | Yes | No. The owner moved these three into the Worker. |
| Other RealDose callers | None. `executeTool` is imported only by the proxy route (`RealDose/api/src/routes/chat-worker-ws.ts:5,372`). `definitions.ts` is imported only by tests. | — | — |

**Recommendation: port into kyaloonAI `src/catalog/`, then delete the RealDose copies.** The RealDose versions of the three executors have no caller other than the proxy, so there is nothing to keep in sync after deletion.

### 6.2 Drift controls

- **Soak window.** For 14 days after production cutover, RealDose keeps its three executors behind `POST /internal/chat-tools/{search_products,get_product_detail,compare_products}` as the per-tool rollback path (§14.2). During the soak, the RealDose copies are frozen. A behavior fix lands in kyaloonAI only, and a frozen copy that needs a fix is deleted instead of fixed. Release C (§14.1) deletes the copies after the soak.
- **Parity fixtures.** Before the port, capture the RealDose executors' outputs for a fixed set of inputs as JSON fixtures. Capture them from staging with a script run by the owner, or from the existing mocked-builder tests (`RealDose/api/tests/db/listing-score-contract.test.ts` pattern). The kyaloonAI tests replay the fixture rows through the new shaping code and compare outputs (T-K3).
- **Shared rules duplicated on purpose.** Two small rules exist in both repos: the score scale (`'v3'` → /10, else /5, `executors.ts:157-166`) and the Amazon tag rule (`executors.ts:139-150`; `queries.ts` `tagBuyLinks` for other surfaces). Each repo tests them. They are one-line rules, and a shared package costs more than the duplication.
- **Price removal** moves with the tools. When `get_prices` is enabled (§14.1, release D), the catalog tools drop `price_inr`, `normalized_unit_price`, `price_unit`, `median_unit_price`, `p25_unit_price`, `p75_unit_price`, and `buy_links[].price_inr` (list from `executors.ts:132-140 @30372833`). They still filter and sort on price (R36). Their descriptions say "carry no prices" (`tool_specs.ts` text at `@306d140`). `recommend_stack`'s own price trimming stays in RealDose.

---

## 7. Decision 3 — Schema Contract

Two different failures matter: a renamed or dropped column, and a lost grant. A migration that drops and re-creates a materialized view loses grants (the composer prepare migration had to re-grant, `supabase/migrations/20260914133841_products_composer_listing_prepare.sql:233`). Staging and production share one database, so a bad apply breaks both at once.

**Contract owner: the consumer.** `kyaloonAI/src/catalog/contract.ts` lists, per view, every column the Worker selects, filters, or sorts on. Today that is the union of `SEARCH_PRODUCTS_SELECT`, `DETAIL_PRODUCT_SELECT`, `EVALUATION_SELECT` (`executors.ts:13-100`) plus the filter/sort columns `listing_score_fraction`, `badges`, `tags`, `stated_use`, `origin_country`, `form`, `category_slug`, `price_inr`, `normalized_unit_price` (`executors.ts:180-221`). The SQL builders build their column lists from these constants, so a query cannot use a column the contract does not name.

Four checks, in order of when they catch a break:

1. **RealDose migration checklist** (doc change, §17): a migration that drops, renames, or retypes a column of `llm_products` or `llm_evaluations`, or re-creates either view, must (a) read `kyaloonAI/src/catalog/contract.ts`, (b) `GRANT SELECT … TO chat_catalog_read` after the re-create, and (c) end with a guard that raises when a contract column is missing. The guard copies the pattern of `supabase/migrations/20261001120000_products_split_drops.sql:153-160`.
2. **RealDose static test** (`api/tests/db/chat-catalog-grant.test.ts`): every migration newer than the role migration that contains `CREATE MATERIALIZED VIEW … llm_products` or `… llm_evaluations` also contains `GRANT SELECT ON … TO chat_catalog_read`. It is a text scan, like the existing migration tests in `api/tests/db/`.
3. **kyaloonAI live contract job** (`.github/workflows/catalog-contract.yml`): on every PR to `staging` or `main`, and daily, it connects as `chat_catalog_staging` through the shared pooler (GitHub runners are IPv4) and runs `SELECT <contract columns> FROM public.<view> LIMIT 0` for each view. A missing column or a lost grant fails the job. `information_schema.columns` never lists materialized views, so this `SELECT` is the check; the role's existing `SELECT` grant is enough, and no extra grant is added. The GitHub secret holds the staging login's pooler URL. This copies the existing `categories-sync.yml` model of a CI job reading the live project (key plan `:59`).
4. **Runtime:** a query error becomes a tool error result with friendly text (§8.6), never a stuck run.

---

## 8. External Tools over HTTP (and Decision 4)

### 8.1 Decision 4 — non-Worker-native dependencies

They all stay inside the RealDose API, so Phase 1 needs no Worker replacement for any of them:

| Dependency | Decision |
|---|---|
| Redis over TCP (QC cache) | Stays in the API |
| QC engine, residential proxy, in-process Playwright fallback | Stays on Railway. A Worker could not reach the engine anyway: it sits on Railway private networking, and Blinkit 403s datacenter egress (§2.4). |
| Interaction-rules boot cache | Stays in the API |
| Price dedupe, breaker, concurrency cap | Stay in the API process |
| Buyhatke egress IP | Stays Railway's. No change to the BuyHatke findings (`price-cache-per-listing-design.md:148-149`). |
| `QC_ENGINE_URL` / `QC_ENGINE_SECRET` | Stay API env |
| Amazon tag | The API keeps `AMAZON_ASSOCIATE_TAG` (`RealDose/api/src/config.ts:12`). The Worker gets the same value as a var for the catalog tools (§8.8). |

### 8.2 Routes: reuse or new

| Existing route | Why it cannot serve the tool |
|---|---|
| `POST /api/goals/:goalId/recommend` (`goals.ts:35-62`) | It returns the untrimmed stack: alternates, conditions, studies. The chat shape is trimmed field by field (`executors.ts:388-391, 461-464`). It has no caller identity, so it cannot apply a per-user limit. |
| `POST /api/qc/availability` (`api/src/routes/qc-availability.ts:30-68`) | Different operation: live readings for 1–3 given ids, not "rated catalog ∩ QC map". It needs a user JWT (`:34`). |
| Price routes | None serves `get_prices` (`/internal/refresh-prices` is the sweep, `api/src/routes/internal-prices.ts:10-16`). |

**Recommendation: one new internal route family, `POST /internal/chat-tools/:tool`.** Each route calls the same executor function the proxy calls today, so the payload the model sees does not change. Permanent routes: `recommend_stack` → `executeRecommendStack`, `qc_deliverable_products` → `executeQcDeliverableProducts`, `get_prices` → `executeGetPrices` (when it returns). Soak-only routes, deleted in release C: the three catalog executors. The `/internal/` prefix follows `/internal/refresh-prices`.

### 8.3 Request contract

```http
POST /internal/chat-tools/recommend_stack
content-type: application/json
x-kyaloon-ts: 1791043200000
x-kyaloon-signature: v1=5f2c…(64 hex)
idempotency-key: functions.recommend_stack:0

{"input":{"goal_id":"sleep","health_flags":["thyroid_med"]},
 "context":{"user_id":"…","chat_id":"…","turn_id":"…","tool_use_id":"functions.recommend_stack:0"}}
```

- `input` is the model's tool input, unchanged.
- `context` carries the Worker-known ids: `user_id` and `chat_id` from the turn run (`chat.ts:262-268`), `turn_id` = the trigger turn id, `tool_use_id` = the block id. The user's JWT is **not** forwarded, because it can expire mid-turn.
- Responses:
  - `200 {"result": <executor output>}`. This includes executor-level `{error: …}` payloads such as `goal_id is required` (`executors.ts:394`), which the model must see as data (today's behavior: `tool_progress complete`).
  - `400 {"error":"<input problem>"}`
  - `401 {"error":"unauthorized"}`
  - `404 {"error":"unknown_tool"}`
  - `429 {"error":"rate_limited"}`
  - `503 {"error":"unavailable"}` when the executor throws.

### 8.4 Service-to-service auth

| | Static bearer secret | **HMAC over timestamp + body** | Signed service JWT |
|---|---|---|---|
| Precedent | `x-kyaloon-proxy-secret` (`kyaloonAI/src/auth.ts:44-52`), `x-refresh-secret` (`internal-prices.ts:11-12`), `x-qc-engine-secret` (`RealDose/api/src/qc-engine-server.ts:21`) | — | — |
| Secret on the wire | Every request | Never | Never |
| Replay if a request is captured | Forever | Within the time window only | Until `exp` |
| Body integrity (`user_id` cannot be swapped) | TLS only | Yes, signed | Only if the body hash is a claim |
| Cost | Least | ~40 lines per side and a raw-body hook | A JWT library or a hand-rolled JWS |

**Recommendation: HMAC v1.** This is a new path over the public internet, the API trusts `context.user_id` for limits and logs, and the cost is small.

- Signing string: `v1\n<x-kyaloon-ts>\nPOST\n<path>\n<hex sha256(raw body)>`, with `x-kyaloon-signature: v1=<hex HMAC-SHA256(CHAT_TOOLS_HMAC_SECRET, signing string)>`.
- The API checks: the timestamp is within ±60 s of now; the HMAC is compared with `crypto.timingSafeEqual` over the raw body bytes. The route plugin registers its own JSON content-type parser that keeps the raw string. A missing or bad signature → `401` and log `chat_tool.auth_failed`, without logging the body.
- The Worker uses Web Crypto (`crypto.subtle.sign('HMAC')`) and `fetch(..., { redirect: 'manual' })`, so a wrong URL never forwards a signed request to another host.
- Both repos test one shared vector: fixed secret, timestamp, path, and body → a known hex signature (T-K5, T-R1).

### 8.5 Timeouts, retries, idempotency, limits

| Tool | Worker timeout (`AbortSignal.timeout`) | API-side budget | Per-user limit (API) | Writes |
|---|---|---|---|---|
| `recommend_stack` | 10 s | — | 30 / min | none |
| `get_prices` | 8 s | existing 3.3 s fetch budget | 30 / min | price cache rows (existing) |
| `qc_deliverable_products` | 20 s | **new: live check ≤ 12 s** | 30 / min | `qc_availability` upsert, `qc_availability_observations` insert (with lat/lon only) |
| catalog tools (soak routes) | 8 s | — | none | none |

- **QC live budget (new, RealDose).** Today one call can wait up to 3 serial engine reads × 30 s (`availability.ts:126-158`, `engine-remote.ts:32-36`). `executeQcDeliverableProducts` gets a `liveBudgetMs` option (default 12 000 for the chat route). The route races the live layer against the budget. On expiry it returns the mapped rows without `qc.live`, plus `note: "live check timed out"`. That matches the existing "live layer is best-effort" contract (`qc-deliverable.ts:97`). An engine call still in flight finishes in the background and writes its observation row. That is acceptable: the ledger is append-only, and the projection upsert is idempotent (`availability.ts:189-202`).
- **No retries.** The Worker sends each `tool_use_id` exactly once. A failure becomes a tool error, and the model may call the tool again (a new `tool_use_id`). This keeps the QC writes free of duplicate-request logic. The `idempotency-key` header is logged for tracing only, and the API keeps no dedupe store (YAGNI).
- **Per-user limits.** `@fastify/rate-limit` is already registered with `global: false` (`RealDose/api/src/index.ts:100`). Each route sets `keyGenerator` to `chat-tool:<tool>:<context.user_id>` and runs at `preHandler`, after the signature check, as `qc-availability.ts:34-43` does. These limits only stop runaway loops: a turn makes at most 5 model iterations (`tool_loop.ts:34`), and UserDO caps user messages (`2026-05-01-cloudflare-migration-design.md` §10).

### 8.6 Error mapping

The Worker turns every outcome into exactly one `tool_result` and one terminal `agent_activity`:

| Outcome | `tool_result` sent to the model | `agent_activity` | Log `outcome` |
|---|---|---|---|
| 200 | `text: JSON.stringify(result)` | `complete` | `ok` |
| 400 | `is_error`, `text: "Invalid input: <body.error>"` (our own message, safe) | `error` | `bad_input` |
| 429 | `is_error`, "Too many <tool phrase> requests right now. Try again in a minute." | `error` | `rate_limited` |
| 401 / 404 | `is_error`, friendly text | `error` | `auth_failed` / `unknown_tool` (operator alert) |
| 5xx, network error, abort | `is_error`, friendly text | `error` | `api_5xx` / `network` / `timeout` |

Friendly text per tool (it replaces the one-size `Product search temporarily unavailable`, `workerProxy.ts:406-408`):
- `search_products`, `get_product_detail`, `compare_products`: "Product search temporarily unavailable"
- `recommend_stack`: "Stack builder temporarily unavailable"
- `qc_deliverable_products`: "Quick-delivery check temporarily unavailable"
- `get_prices`: "Price lookup temporarily unavailable"

Catalog-tool query errors use the same table (`db_error`, `timeout`). Not-found keeps today's data result (`{error:'Product not found'}`, `executors.ts:264`).

Today the proxy wraps results as `[{type:'json', json}]` (`workerProxy.ts:211-229`), and the translator stringifies the wrapper (`kyaloonAI/src/llm/translator.ts:86-90`). After the move, results use the internal-tool shape `[{type:'text', text: JSON.stringify(result)}]` (`tool_loop.ts:276-299`). The model loses the `{"type":"json","json":…}` envelope around the same data. This is a prompt-visible change, so the staging evals (V3) watch for it.

### 8.7 Railway down or restarting

```mermaid
sequenceDiagram
  participant DO as ChatDO (alarm)
  participant API as RealDose API
  DO->>DO: agent_activity running (recommend_stack)
  DO->>API: POST /internal/chat-tools/recommend_stack (signed, timeout 10 s)
  Note over API: Railway restarts
  API--xDO: connection reset / 502 / abort at 10 s
  DO->>DO: tool_result is_error "Stack builder temporarily unavailable"
  DO->>DO: agent_activity error
  DO->>DO: next model iteration (model explains or retries)
  DO->>DO: turn_end (run completed)
```

The call runs inside the alarm handler, which may run for 15 minutes (https://developers.cloudflare.com/workers/platform/limits/, "Duration"). Every external call is capped at ≤ 20 s, so the run always reaches a stable outcome. No run state waits on Railway.

### 8.8 Configuration per environment

| Holder | Name | Staging | Production |
|---|---|---|---|
| Worker var | `REALDOSE_API_URL` | `https://api.kyaloon.in` (§19 R2; DNS confirmed 2026-10-03, CNAME `jsfsyxop.up.railway.app`) | `https://api.kyaloon.com` |
| Worker var | `AMAZON_ASSOCIATE_TAG` | same value as Railway `api` staging | same as Railway `api` production |
| Worker secret (`secrets.required`, `wrangler.jsonc:19-21` and each env block) | `CHAT_TOOLS_HMAC_SECRET` | random, staging only | random, production only |
| Worker binding | `CATALOG_DB` (Hyperdrive) | `catalog-staging` id | `catalog-production` id |
| Worker KV (`KV_CONFIG`, bound and unused today, `wrangler.jsonc:64-67`) | key `tool_routes` | §14.2 | §14.2 |
| Railway `api` env | `CHAT_TOOLS_HMAC_SECRET` | = Worker staging | = Worker production |

The owner creates and pastes every secret and password. An agent never asks for a value in chat (key plan, Global Constraints).

---

## 9. Decision 5 — Frame Model for Server-Side Tool Work

### 9.1 The question

Should data-tool `tool_use` (which the proxy turns into `tool_progress`) and `agent_activity` stay two frame types, or collapse into one?

### 9.2 Semantic difference

- `tool_use` means "the client must act": draw this card, or ask the user this question and send back a `tool_result`. Display tools and MCQ use it for exactly that (`worker-frames.ts:130-142`, `reduce-entry.ts:165-184`).
- A data-tool `tool_use` never meant that for the app. The proxy intercepted it and invented `tool_progress` for the app. The only reason it was a `tool_use` was that the proxy executed it.
- `agent_activity` means "the server is working on a step". To the user, the internal, catalog, and external tools are all this: server-side work they watch but do not act on.

So the real split is "client must act" against "server is working", not "Worker" against "proxy". After Phase 1 every server-side tool runs from the Worker, and the executor location drops out of the wire protocol.

### 9.3 Options

| | Keep two (Worker emits `tool_progress` for data tools) | New unified frame (e.g. `tool_status`) | **`agent_activity` for all server work** |
|---|---|---|---|
| Frames for "a step" | 2 forever | 1, under a new name | 1, existing |
| Old app builds | Work | Break, or need dual emission | Work, because every build parses `agent_activity` (§4) |
| History | Two block shapes | Migration needed | One block shape (old chats: §9.6) |
| Privacy allowlist | Second allowlist | New allowlist | Existing allowlist (`2026-05-15-internal-tool-activity-design.md` §10) |

**Recommendation: `agent_activity` becomes the single frame for all server-side tool work.** Data-tool `tool_use` frames and `tool_progress` are removed. `tool_use_start`, `tool_use` and `render_ack` keep their current meaning for display and human-input tools.

### 9.4 Shape: unchanged

```ts
type AgentActivityBlock = {
  type: 'agent_activity';
  tool_use_id: string;
  name: string;            // tool name, e.g. 'search_products'
  label: string;           // Worker-chosen phrase
  status: 'running' | 'complete' | 'error';
};
type AgentActivityFrame = { type: 'agent_activity'; seq: number; block: AgentActivityBlock };
```

(`kyaloonAI/src/wire/frames.ts:12-18, 36`.) Here is what `tool_progress` carries against what the app uses:

| `tool_progress` field (`workerProxy.ts:347-407`) | App use | Under `agent_activity` |
|---|---|---|
| `tool_use_id`, `name` | step key | same fields |
| `status` | shown (`ChatScreen.tsx:226,244`) | same values |
| `message` (`TOOL_PROGRESS_MESSAGES`, `workerProxy.ts:79-85`) | ignored; the app uses its own labels (`agent-steps.ts:24-30, 43-51`) | `label` |
| `lane` | ignored | dropped |
| `result_summary {count, top_ids}` (`workerProxy.ts:87-105`) | parsed, never shown | dropped (YAGNI, and the privacy rule forbids raw output) |
| `error_message` | parsed, never shown | dropped. The friendly text goes only to the model's `tool_result` (§8.6). The privacy rule already forbids error text on `agent_activity` (`internal-tool-activity-design.md` §10). |

No new field is needed.

**Labels.** `kyaloonAI/src/llm/agent_activity.ts` extends its map (`:3-11`). The data-tool labels copy the app's current wording, so live steps, history, and old chats read the same as today:

| Tool | Label |
|---|---|
| `search_products` | Searching products |
| `get_product_detail` | Opening product details |
| `compare_products` | Comparing products |
| `recommend_stack` | Building your stack |
| `qc_deliverable_products` | Checking quick-delivery options |
| `get_prices` | Checking current prices |

### 9.5 Emission, persistence, replay

- `dispatchInternalTool` already emits `running`, then `complete` or `error`, and appends each block to the iteration's assistant row (`tool_loop.ts:248-252, 350-373`). Catalog and external tools take this path, so nothing new is needed.
- The model's `tool_use` blocks for these tools are persisted (`tool_loop.ts:220-223`), and their `tool_result` blocks go into a synthetic user row (`tool_loop.ts:301`). Both are private: the projection drops `tool_use` and `tool_result` blocks of any tool in `INTERNAL_TOOL_NAMES` (`public-content.ts:34-49`), which now includes all six.
- `/chat/get` returns the `agent_activity` blocks (`chat.ts:152-163`). `resume` replays them as `agent_activity` frames and never replays a server-tool `tool_use` (`chat.ts:368-372`).
- **App reducer:** no change. The `agent_activity` case calls `applyAgentStep` keyed by `tool_use_id` (`reduce-entry.ts:188-190`, `agent-steps.ts:67-98`). Parallel tools have different ids. A repeated running → complete pair for one id updates one row.
- **Privacy:** the proxy's allowlist validator (`workerProxy.ts:183-199`) and the app's decoder (`worker-frames.ts:169-201`) already accept exactly this shape.
- **Location:** lat/lon never appear on the frame. Only `input_keys` reach Worker logs (`tool_loop.ts:363, 381`). See §12 for storage.

### 9.6 Old chats

Rows written before cutover hold data-tool `tool_use` blocks with no `agent_activity`, plus their `tool_result` rows. Once those tools join `INTERNAL_TOOL_NAMES`, the projection hides those blocks. Old chats would lose their steps, and a resume would no longer replay them (which is what we want: §13.1 makes the proxy forward `tool_use` frames untouched, and the app turns any `tool_use` into a card, `worker-frames.ts:130-142`).

**Rule L1 (projection only, stored rows unchanged).** In `projectPublicContent`, take a `tool_use` block whose name is one of the six data tools and for which the chat holds no `agent_activity` block with the same `tool_use_id`. Replace it in place with:

```ts
{ type: 'agent_activity', tool_use_id: block.id, name: block.name,
  label: activityLabel(block.name),
  status: erroredOrMissing.has(block.id) ? 'error' : 'complete' }
```

`erroredOrMissing` holds every id whose `tool_result` has `is_error: true`, or that has no `tool_result` at all (bug 2 and bug 3 leftovers). The index pass that `collectInternalToolUseIds` runs today (`public-content.ts:18-32`) builds it from all rows. `getHistory` and `handleResume` both already call that pass on every row (`chat.ts:161`, `chat.ts:355`). The synthesized block keeps the row's `seq`. L1 covers only the six data tools: old internal-tool `tool_use` blocks from before `agent_activity` existed stay hidden, as today.

With L1, the app's history decoder renders old chats through its `agent_activity` branch (`history-decode.ts:161-170`). Its data-tool branch (`:203-212`) never fires again.

---

## 10. Decision 6 — Backward Compatibility

**Recommendation: no compat window, no dual emission, no version negotiation.**

- Every app build parses the flat `agent_activity` shape that the proxy forwards (§4), so old builds render the new steps. Their `tool_progress` code just stops receiving frames.
- The project has no external users (§4, §19 R1).
- The RealDose web client gets no change (owner: no website). Its data-tool step rows may disappear *(inferred)*.

The real compatibility hazard is **deploy order**, not app versions:

| Proxy | Worker | Result |
|---|---|---|
| old (executes tools) | new (no data `tool_use`) | Works. The old proxy never sees a data `tool_use`, forwards `agent_activity` unchanged (`workerProxy.ts:311-321`), and keeps sending `render_ack`, which the Worker ignores (`chat.ts:476-487`). |
| new (tool code deleted) | old (emits data `tool_use`) | **Broken.** The app gets a bogus card, and the run waits forever. |

So the Worker ships before the proxy deletion, in both staging and production (§14.1).

---

## 11. Decision 7 — Fixing the Three Relay Bugs

### 11.1 Bug 1: `turn_end` while the run is not finished

- **Now:** `runTurn` emits `turn_end` after every `runIterationLoop` return (`tool_loop.ts:76-86`), including `waiting_tool_result` for a proxy data tool (`:229-233`). The app finishes the turn on it (`ChatSession.ts:394-398`), so input unlocks while the tool runs. The continuation arrives later under a second `turn_begin` with the same `turn_id` (`chat.ts:508-515`, `tool_loop.ts:72`).
- **MCQ uses the same path** (`tool_loop.ts:235-239`), and there `turn_end` is **correct**. The app ends the turn and remembers the pending question (`reduce-entry.ts:182`). The answer is a new client event with its own `turn_id` (`worker-frames.ts:55-68`), which starts a new run (`chat.ts:517-534`). Display tools complete the run (`tool_loop.ts:241-246`).
- **New:** `RunTurnOutcome` becomes `{ status: 'completed' } | { status: 'waiting_human_input'; tool_use_id }`. Only the human-input branch can return the waiting outcome. Server-side tools are dispatched inside the loop and never end it. `turn_end` stays where it is and now fires once per run, at a stable outcome: completed, failed, or paused for human input. `markTurnRunWaitingForFrontendTool` is called only for human-input tools. Test T-K8 asserts both rules.

### 11.2 Bug 2: only the first data tool runs, and every socket runs it

- **Now:** a pure-external iteration emits only `proxyDataUses[0]` (`tool_loop.ts:229-233`). The others stay in the persisted assistant row with no `tool_result` (`:220-223`). The translator then sends tool calls that never got an answer (`translator.ts:174-183`). The frame goes to every socket (`stream.ts:16-26`), and each attached proxy runs the tool (`workerProxy.ts:332-411`). With two sockets the tool runs twice: two QC live checks and two sets of observation rows. The second `tool_result` gets `tool_pending` (`chat.ts:494-503`).
- **New:** every server-side `tool_use` in an iteration is dispatched once, inside the DO, in the existing `Promise.all` (`tool_loop.ts:254-266`). Each gets exactly one `tool_result`. Only `agent_activity` goes out to the sockets, and it is display-only and idempotent per `tool_use_id`. Test T-K9 checks two parallel data tools and two sockets.
- The existing mixed-iteration rule still applies: when server tools and client tools share one iteration, the client tools are dropped and the model re-emits them (`tool_loop.ts:220-222`). Data tools now count as server tools for this rule.

### 11.3 Bug 3: a Railway restart strands the run

- **Now:** if the proxy dies mid-tool, no `tool_result` ever arrives. The run stays `waiting_frontend_tool` forever: stale recovery covers only `running` (`chat-store.ts:504-528`), and a waiting row also stops the alarm from re-arming (`chat.ts:282-286`). On reconnect, `resume` replays the data `tool_use` (`chat.ts:368-371`) to a new proxy with no `activeTurnId`, which answers `proxy_missing_turn_id` (`workerProxy.ts:336-345`). The app then closes its socket when that arrives before the user message (`ChatSession.ts:341-344`).
- **New:**
  1. No server-side tool creates a waiting state (§11.1).
  2. External calls are capped and end as tool errors (§8.7).
  3. `resume` never replays a server-tool `tool_use` (§9.5), and the `proxy_missing_turn_id` code is deleted (§13.1).
  4. **Self-heal for legacy rows:** at the start of `alarm()`, beside `recoverStaleRunningTurnRuns` (`chat.ts:256`), fail any `waiting_frontend_tool` run whose pending tool is not a human-input tool, with `last_error = 'legacy proxy tool wait'`. This clears rows stranded before cutover and unblocks re-arming. Test T-K10.
- **Not changed:** if the DO itself is evicted mid-run (for example by a Worker deploy), the run still recovers after the 5-minute stale window (`chat-store.ts:14, 504-528`), as today.

### 11.4 Out of scope

The proxy drops the first client frame while it awaits `getUser` (`chat-worker-ws.ts:289-298` runs before the client `message` handler is attached at `:448`). That is a Phase 2 item (§16).

---

## 12. Decision 8 — Limits, Logging, Observability

- **Per-user limits:** API-side on the external routes (§8.5), keyed on the signed `context.user_id`, which is the DO-known user id. The catalog tools need no new limit: they are read-only and cached, and Hyperdrive caps origin connections (https://developers.cloudflare.com/hyperdrive/platform/limits/). The existing UserDO throttle and the 5-iteration cap bound the volume.
- **Lat/lon redaction:**
  - Worker logs keep only `input_keys` (`tool_loop.ts:363, 381`). The RealDose client never logs request bodies.
  - The API route logs `redactToolLocation(input)` at debug level only. The function moves from `workerProxy.ts:124-133` into the route module. Request logs record the path only. The pino request log does not include bodies *(inferred from Fastify defaults)*.
  - **Storage:** today a `qc_deliverable_products` call with coordinates is persisted verbatim in the DO assistant row (`tool_loop.ts:220-223`). That contradicts the QC rule "never stored" (`qc-deliverable.ts:33-34`). New: before `fillAssistantContent`, the Worker replaces `lat` and `lon` in that tool's persisted `input` with `null`. Dispatch still uses the in-memory original. AI Gateway logs of the model's raw output remain a gap (Decision R6).
- **Tool timing logs:**
  - Worker: the existing `tool_dispatch` line (`tool_loop.ts:356-366, 374-384`) gains `user_id`, `tool_use_id`, `executor`, `outcome` (§8.6), and `http_status` where present. It goes to Workers Logs, which are enabled and persisted (`wrangler.jsonc:23-37`, 7-day retention per master spec §11.1).
  - API: each internal route logs `chat_tool.result` with `user_id`, `chat_id`, `turn_id`, `tool_use_id`, `tool`, `duration_ms`, `status`, plus the existing result summary (`api/src/chat/logger.ts:43-66`) to Axiom (`api/src/index.ts:41-51`).
  - Join the two on `tool_use_id`. These replace today's proxy `tool.execute` / `tool.result` lines (`workerProxy.ts:356-383`).

---

## 13. Decision 9 — What Gets Deleted or Simplified

### 13.1 RealDose

- Release B (after the Worker is live):
  - `workerProxy.ts:48-105` (tool sets, lane classifier, progress messages, summarizer)
  - `:211-233` (tool-result and render-ack builders)
  - `:323-427` (the `tool_use` interception and the lane switch), which collapse to one `deps.sendClient(frame)`. Display and MCQ `tool_use` frames reach the app unchanged.
  - `HandleWorkerFrameDeps.executeTool` (`:275`) and `WorkerProxyState.pendingInterruptToolUseId` (`:255`, plus its tracking at `chat-worker-ws.ts:455-459`)
  - the `executeTool` import and injection (`chat-worker-ws.ts:5, 372`)
  - `ToolProgressEvent` in `api/src/chat/stream/events.ts`
  - the proxy-tool tests in `api/tests/chat/workerProxy.test.ts` and `api/src/routes/__tests__/chat-worker-ws-persistent.test.ts`
- Release C (after the 14-day soak):
  - `executeSearchProducts`, `executeGetProductDetail`, `executeCompareProducts` and their helpers (`executors.ts:10-313`), except `applyAffiliateTags` (`:139-150`), which `get_prices` uses (`executors.ts:330 @30372833`)
  - `executeGetUserProfile` (`:315-366`, dead since the Worker serves profiles)
  - the `executeTool` router (`:482-500`)
  - `api/src/tools/definitions.ts` (test-only importers) and its tests
  - the three soak routes
  - `executeRecommendStack` and `executeQcDeliverableProducts` stay, as the route bodies

### 13.2 kyaloonAI

One release (§3.3):
- delete the `proxy` executor, `PROXY_DATA_TOOL_NAMES` and `isProxyDataTool` (`tool_specs.ts:31, 605-609, 641-643`)
- delete the proxy branch (`tool_loop.ts:229-233`), the proxy branch of `handleToolResult` (`chat.ts:508-515`), and `requeueWaitingFrontendToolRun` (`chat-store.ts:442-457`)
- delete the "Executed by the RealDose proxy" text (`tool_specs.ts:202, 261, 287`)
- `isExternalToolUse` keeps display and human-input tools only (`tool_loop.ts:136-138`)

### 13.3 kyaloon-app

Cleanup, any time after production release B. Not required for correctness:
- `ToolProgressEvent` (`src/lib/chat/stream/events.ts:35-46`)
- the `tool_progress` decoder (`worker-frames.ts:144-167`) and reducer case (`reduce-entry.ts:185-187`)
- `PROXY_TOOL_LABELS`, `labelForProxyTool`, `stepFromToolProgress` (`agent-steps.ts:19-51`)
- the data-tool history branch (`history-decode.ts:203-212`)
- `tool_progress` in the timeout-renew list (`ChatSession.ts:314`)
- the `tool_progress` fixtures in `src/opus-code-review-attack.test.ts:56-78`

### 13.4 What the proxy still does after Phase 1

1. `/api/chat/ws`: origin check, `user_id` and `chat_id` validation, Supabase `getUser` on the subprotocol token, and the `user_id` = token-user check (`chat-worker-ws.ts:285-309`).
2. Opens the Worker socket with `x-kyaloon-proxy-secret` (`chat-worker-ws.ts:259-268`).
3. Relays frames both ways. It keeps the existing `agent_activity` validation and flattening (`workerProxy.ts:183-209, 311-321`), lifecycle timers, fork `chat_meta` adoption, close-code cleanup, and `turn_end` logging (`chat-worker-ws.ts:339-430`).
4. HTTP `/api/chat/get` and `/api/chat/history` (unchanged; Phase 2).

It knows no tool name, runs no tool, and sends no `tool_progress`, `tool_result` or `render_ack`.

---

## 14. Decision 10 — Rollout and Rollback

### 14.1 Release order

| Step | Repo | Content | Gate before the next step |
|---|---|---|---|
| 0 | Owner | Role migration applied (§5.4), 3 logins created, 2 Hyperdrive configs, Worker secrets/vars, Railway `CHAT_TOOLS_HMAC_SECRET` (staging + production) | `\du chat_catalog_*` shows the logins in the group *(owner check)* |
| A | RealDose → `staging` | Internal routes (5: `recommend_stack`, `qc_deliverable_products`, and the 3 soak routes), HMAC, limits, QC live budget, static grant test. The proxy is unchanged. | API tests green; signed smoke call returns 200 on staging |
| K | kyaloonAI → `staging` | Catalog tools, RealDose client, labels, L1, outcome rename, self-heal, `tool_routes` | Staging validation V1–V8 (§14.3) |
| B | RealDose → `staging` | Proxy deletions (§13.1) | V1–V8 again on staging |
| Prod | both, `staging` → `main` | Promote A, then K, then B, **in that order** (each repo has its own promotion PR; the operator enforces the order) | V1, V2, V6 on production |
| Soak | — | 14 days, catalog tools on `worker` | zero rollbacks |
| C | RealDose | Delete the soak routes and dead executors (§13.1) | — |
| D | RealDose then kyaloonAI | `get_prices` returns: RealDose route + `recommend_stack` price trim first, then the Worker tool spec + catalog price removal | its own spec (`price-cache-per-listing-design.md`) |
| App | kyaloon-app | Cleanup (§13.3) | — |

All PRs target `staging` and use `rohan/<descriptor>` branches (RealDose invariant 4, kyaloonAI invariant 2). Release D depends on the price-cache migrations A1/A2 (RealDose `89e2ad46` commit subject). It slots in whenever they land, because nothing in A, K, or B depends on `get_prices`.

### 14.2 Per-tool routing and rollback

`KV_CONFIG` key `tool_routes` holds JSON read once per `runTurn`, with defaults in code when the key is absent:

```json
{ "search_products": "worker", "get_product_detail": "worker", "compare_products": "worker",
  "recommend_stack": "http", "qc_deliverable_products": "http", "get_prices": "http" }
```

An entry for a tool that is not in the tool list yet (`get_prices` before release D) is ignored.

| Value | Meaning |
|---|---|
| `worker` | catalog tool runs in the Worker (catalog tools only) |
| `http` | tool runs on `/internal/chat-tools/<tool>` (any tool; catalog tools only while the soak routes exist) |
| `disabled` | the tool is removed from the model's tool list for the turn. `runIterationLoop` switches from `TOOL_SPECS` (`tool_loop.ts:184`) to `snapshotCapabilities({disabledTools})` (`tool_specs.ts:653-667`). The system prompt still names the tool (`system_prompt.ts:45-47`), so a model that calls it anyway gets a tool error. That is acceptable for an emergency switch. |

- **Roll back one catalog tool** (during the soak): set it to `http`. The next turn uses the RealDose copy, with no deploy.
- **Roll back one external tool:** set it to `disabled`, or fix the API.
- **Roll back the whole Worker before step B reaches production:** `wrangler rollback` to the previous version. The old proxy still executes relay tools. After B, the relay is gone. Rollback means `tool_routes` or a fix forward, never a return to tool_rpc.

### 14.3 Staging validation (V1–V8)

1. **V1** Catalog tools from the app: `agent_activity` running → complete with the §9.4 labels; no `tool_progress`; `/chat/get` shows the activity and no data `tool_use`; a reload renders the same steps. This also proves Hyperdrive reaches the IPv6 direct host.
2. **V2** Latency: p50/p95 `latency_ms` per tool from `tool_dispatch` logs, recorded in the PR.
3. **V3** Behavior: the existing integration scenarios (`tests/llm/integration/end_to_end.integration.test.ts`) plus a manual "creatine under 1500" and "stack for sleep on thyroid meds" (the `blocked` array must still be reported).
4. **V4** Two app sessions on one chat: one API call per `tool_use_id` (Axiom) and one dispatch (Workers Logs).
5. **V5** Restart Railway staging during `recommend_stack`: a tool error, the turn completes with text, and the DO holds no waiting run.
6. **V6** An old chat from before cutover: steps appear through L1.
7. **V7** MCQ: `turn_end` after the question; the answer starts a new turn.
8. **V8** Security and privacy: an unsigned or stale request gets 401; a `qc_deliverable_products` call with typed coordinates leaves no coordinate in Axiom, Workers Logs, or the DO transcript; the `tool_routes` flip to `http` and back shows in the logs.

---

## 15. Decision 11 — Testing

Conventions: kyaloonAI runs Vitest with `@cloudflare/vitest-pool-workers` (`vitest.config.ts:1-32`); `pnpm test` and `pnpm typecheck` both gate a commit (`kyaloonAI/CLAUDE.md:47-50`). RealDose uses dependency injection, not `vi.mock`, for Supabase, and tests live under `api/tests/` (`RealDose/docs/practices/testing.md:50, 55-58`). The app runs Vitest in a node environment (`kyaloon-app/CLAUDE.md:26`).

**kyaloonAI**
- **T-K1** SQL builders: each search filter and sort maps to the same SQL and parameters as the PostgREST call it replaces (`executors.ts:180-223`). Covers the 0.6 score floor for `price_asc`/`value` with no `min_score`, `min_score/5`, nulls last, and the `listing_score_fraction` tiebreak.
- **T-K2** Contract: the builders reference only `contract.ts` columns.
- **T-K3** Shaping parity: fixture rows → the same output as the RealDose fixtures, covering the affiliate tag, the quick-tier score note, `score_scale`, `buy_links` given as a JSON string, numeric and timestamp parsing, and price removal with the flag on and off.
- **T-K4** The catalog DB is injected (`CatalogDb` interface). No test opens a real connection.
- **T-K5** RealDose client: the HMAC vector shared with RealDose; every row of §8.6 through `fetchMock`; abort at the timeout; `redirect: 'manual'`.
- **T-K6** `agent_activity` for each of the six tools contains only allowlisted fields and uses the §9.4 labels.
- **T-K7** Projection L1: a legacy data `tool_use` → synthesized activity (complete / error / missing result); a block that has matching activity is not synthesized; old internal-tool blocks stay hidden; `resume` replays the synthesized frame with the row `seq`.
- **T-K8** Outcomes: `turn_end` is emitted exactly once per run; only human input returns `waiting_human_input`; a run with data tools finishes in one `runTurn`.
- **T-K9** Two data tools in one iteration plus two sockets: two dispatches, two `tool_result`s, and no `tool_use` frame on either socket.
- **T-K10** Self-heal: a legacy `waiting_frontend_tool` row for `search_products` → `failed`, and the alarm re-arms.
- **T-K11** `tool_routes`: defaults, `http`, `disabled`, and a malformed value (falls back to defaults and logs).
- **T-K12** Lat/lon are nulled in the persisted `qc_deliverable_products` input.
- **CI** `catalog-contract.yml` (§7).

**RealDose**
- **T-R1** HMAC verify: the shared vector, ±60 s skew, a tampered body, a tampered `user_id`, and a missing header.
- **T-R2** Routes via `app.inject`: each tool's 200 body equals its executor output; 400, 404, 429 (per user), and 503.
- **T-R3** QC live budget: a fake `availability` that never resolves → rows without `live`, plus the note, within the budget.
- **T-R4** Logs: a spy logger sees no lat/lon values and no body at info level.
- **T-R5** Static grant test (§7).
- **T-R6** Proxy after B: a `tool_use` of any name is forwarded unchanged; no `executeTool` dependency exists; no `tool_progress` and no `render_ack` are sent.

**kyaloon-app** (cleanup PR only)
- **T-A1** History with synthesized `agent_activity` blocks → one `agent_steps` row per message, with the expected labels and statuses.
- **T-A2** The `tool_progress` tests are deleted with the code.

---

## 16. Phase 2 (out of scope here)

These belong to the Phase 2 spec. This design leaves the proxy as a pure auth relay so that Phase 2 can remove it:

- JWT verification in the Worker, and a direct app → Worker connection
- subprotocol echo
- per-IP edge limits
- custom domain and `workers_dev: false` (`wrangler.jsonc:7-12`)
- `chat_id` UUID validation in the Worker
- connect timeouts
- the first-frame-drop bug (§11.4)
- routing for `/chat/get` and `/chat/history`

The `/internal/chat-tools/*` contract does not change in Phase 2: the Worker keeps signing with the DO-known `user_id`.

---

## 17. Decision 12 — Docs to Update Later (do not edit now)

- RealDose `docs/practices/chat.md:24-43`: the two-repos table and "Adding a proxy-executed data tool". Replace them with "catalog tool (kyaloonAI only)" and "external tool (RealDose route + kyaloonAI spec)".
- RealDose `docs/practices/chat.md:102`: "The proxy owns server-side enrichment". The proxy does no enrichment (`chat-worker-ws.ts` reads no profile).
- RealDose `web/src/lib/chat/stream/worker-frames.ts:37-47` and kyaloon-app `src/lib/chat/stream/worker-frames.ts:41-45`: comments that claim the proxy reads `user_profiles` and the Worker injects it.
- RealDose `docs/practices/db-migrations.md:62`: add `chat_catalog_read` to the matview grant rule and the contract checklist (§7).
- RealDose `docs/practices/architecture.md:136-139`: the matview consumers and the internal routes.
- RealDose `api/src/quickcomm/README.md:202`: the "workerProxy DATA_TOOLS" two-repos note.
- RealDose `docs/practices/pricing.md`: the `get_prices` path once release D lands.
- kyaloonAI `CLAUDE.md` and `AGENTS.md`, TL;DR dispatch list (`CLAUDE.md:92-96`): add Hyperdrive and the RealDose API.
- kyaloonAI master spec §6.3 and §7, `2026-05-09-agent-runtime-final-design.md` §6–§7, `2026-05-15-internal-tool-activity-design.md` §2/§7: mark them superseded by this spec, as `2026-07-13-lazy-chat-creation-design.md` did for §6.2.
- The key plan Fact 7 (`2026-10-01-supabase-key-replacement.md:59`): kyaloonAI now reads two views as `chat_catalog_read`.

---

## 18. Risks

- **Hyperdrive to the IPv6 direct host** is inferred, not tested. V1 proves it; the session-pooler fallback is in §5.2.
- **Type parity** between `pg` and PostgREST (§5.2) is the most likely source of silent behavior change. T-K3 guards it.
- **Shared database:** the staging Worker reads the production catalog. The staging API already does the same.
- **Prompt-visible result wrapper** change (§8.6). V3 watches it.
- **Railway is still on the path** for three tools. Their failure is now bounded and visible (§8.7), not a stuck run.
- **CI holds the staging database password.** The contract job reuses `chat_catalog_staging` (§19 R8). A leak of that GitHub secret is a leak of the staging Worker's catalog access. Rotating it updates the staging Hyperdrive config and the CI secret together. Production's login stays separate.
- **API hosts are not behind Cloudflare.** Checked 2026-10-03: `api.kyaloon.com` CNAMEs to `p2w0rcza.up.railway.app` and `api.kyaloon.in` CNAMEs to `jsfsyxop.up.railway.app`. A request to `https://api.kyaloon.com/` returned `server: railway-hikari` and no `cf-ray`. Worker calls to either host are not challenged by Cloudflare.

---

## 19. Decisions (resolved 2026-10-03)

Rohan answered each item. The rest of the spec uses these answers. Background and the order of earlier scope decisions: [`2026-10-03-chat-proxy-removal-context.md`](./2026-10-03-chat-proxy-removal-context.md).

| # | Question | Answer |
|---|---|---|
| R1 | Do external users run any iOS build today? | No |
| R2 | Staging API base URL for the Worker | `https://api.kyaloon.in`. DNS on 2026-10-03 CNAMEs it to `jsfsyxop.up.railway.app`. The key plan's "no DNS record" note (`:63`) is stale. |
| R3 | Keep the RealDose catalog executors for a 14-day soak as the rollback path? | Yes |
| R4 | Keep the chat QC live check (lat/lon)? | Keep, behind the 12 s budget and the redaction in §12 |
| R5 | Hyperdrive query cache (60 s) for the catalog tools | On |
| R6 | Model tool-call arguments, including any coordinates, sit in AI Gateway logs | Accept for this spec, and track a follow-up |
| R7 | Ship Worker logs to Axiom as well? | No. Workers Logs and the API logs join on `tool_use_id` |
| R8 | A separate login for the contract CI job? | No. CI reuses `chat_catalog_staging` (§5.4, §7). Check 3 stays. |

---

## 20. Scope Check

This fits one implementation plan with three tracks (RealDose A/B, kyaloonAI K, owner step 0), ordered by §14.1. Release C (soak deletion), release D (`get_prices`) and the app cleanup are small follow-ups. The plan may list them as separate tasks or defer them to their own plans without changing this design.

---

## Appendix A — Discrepancies Against the Audit Brief

- RealDose `origin/staging` moved to `89e2ad46` (the 09b price-cache revert). The audit used `30372833`, which still had `get_prices`. Line numbers moved: `executeTool` `executors.ts:485-500` (audit 505-521); search `:172-242` (175-245); detail `:246-277` (249-280); compare `:281-313` (284-316); `recommend_stack` `:392-480` (417-500); proxy tool lane `workerProxy.ts:332-411` (334-412); progress messages `:79-105` (80-107); activity flatten `:183-209` (185-211).
- kyaloonAI `origin/staging` moved to `a93e411` (revert of the `get_prices` spec `306d140`, which was an ancestor of the audit's `1a3de9c`). `INTERNAL_TOOL_NAMES` is at `tool_specs.ts:599-603` (audit 653-663). `tool_loop.ts`, `stream.ts`, `chat.ts` and `chat-store.ts` are unchanged.
- "`search_products` strips prices": true only at `30372833`. At `89e2ad46` the catalog executors return prices again (the revert removed `withoutPrices`).
- `recommend_stack` also reads `current_prices` (`queries.ts:1494-1509`), and `interaction_rules` / `personalization_config` (`interaction-rules.ts:75-95`). The audit listed only `llm_efficacy` + category products.
- The QC engine runs on Railway ("QC runner prod"), on private networking only, behind a residential proxy (§2.4).
- The app's step labels come from the app's own map, not from the proxy's `message`, and `result_summary` / `error_message` are never displayed (§2.3).
- `2026-05-09-ws-lifecycle-design.md` is in RealDose `docs/superpowers/specs/`, not in kyaloonAI.
- Today a `qc_deliverable_products` call with coordinates stores lat/lon in the DO transcript, against the QC privacy rule (§12).
- The key plan says `api.kyaloon.in` has no DNS record (`2026-10-01-supabase-key-replacement.md:63`). On 2026-10-03 it CNAMEs to `jsfsyxop.up.railway.app`, and `api.kyaloon.com` CNAMEs to `p2w0rcza.up.railway.app`. Neither host is proxied by Cloudflare (§18).
