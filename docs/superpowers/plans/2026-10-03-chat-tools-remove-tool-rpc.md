# Chat Tools Without tool_rpc — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the WebSocket tool relay. Three catalog tools run in the Worker against a read-only database role. Three external tools stay in the RealDose API behind signed HTTPS routes. All server-side tool work reaches the app as `agent_activity`.

**Architecture:** kyaloonAI gets `src/catalog/` (Hyperdrive + `pg`, SQL builders, shaping) and `src/realdose_api/client.ts` (HMAC-signed `fetch`). The tool loop sends every non-frontend tool through `dispatchInternalTool`. RealDose gets `POST /internal/chat-tools/:tool`, a QC live-check budget, and a `chat_catalog_read` role migration. A second RealDose PR (release B) deletes the proxy tool lane after the Worker is live.

**Tech Stack:** Cloudflare Workers + Durable Objects, Hyperdrive, `pg` 8, Vitest with `@cloudflare/vitest-pool-workers` (kyaloonAI). Fastify 5, `@fastify/rate-limit`, Vitest in node (RealDose `api/`). Supabase Postgres.

**Spec:** `docs/superpowers/specs/2026-10-03-chat-tools-remove-tool-rpc-design.md` (this repo), with the context file `docs/superpowers/specs/2026-10-03-chat-proxy-removal-context.md`. The spec wins on any conflict.

## Global Constraints

- Branches: kyaloonAI work goes on `rohan/chat-tools-remove-tool-rpc` (PR #31). RealDose release A goes on `abhay/chat-tools-internal-routes`, release B on `abhay/chat-proxy-drop-tool-rpc`. Both RealDose branches start from `origin/staging`. Every PR targets `staging`.
- kyaloonAI: strict TS (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, no `any`). `pnpm test` and `pnpm typecheck` both pass before each commit.
- RealDose: `cd api && npx vitest run` and `npm run typecheck` pass before each commit. Supabase is injected, never reached over the network in a test.
- Labels, verbatim (§9.4): `search_products` → `Searching products`, `get_product_detail` → `Opening product details`, `compare_products` → `Comparing products`, `recommend_stack` → `Building your stack`, `qc_deliverable_products` → `Checking quick-delivery options`, `get_prices` → `Checking current prices`.
- Friendly error text, verbatim (§8.6): catalog tools → `Product search temporarily unavailable`. `recommend_stack` → `Stack builder temporarily unavailable`. `qc_deliverable_products` → `Quick-delivery check temporarily unavailable`. `get_prices` → `Price lookup temporarily unavailable`.
- Worker timeouts (§8.5): `recommend_stack` 10 s, `get_prices` 8 s, `qc_deliverable_products` 20 s, catalog soak routes 8 s. QC live budget in the API: 12 000 ms. Catalog query: role `statement_timeout = 5s` plus a 6 s client timeout.
- HMAC v1 (§8.4): signing string `v1\n<x-kyaloon-ts>\nPOST\n<path>\n<hex sha256(raw body)>`. Header `x-kyaloon-signature: v1=<hex HMAC-SHA256>`. Skew window ±60 s. `fetch(..., { redirect: 'manual' })`.
- Shared HMAC test vector (T-K5 and T-R1): secret `test-chat-tools-hmac-secret`, ts `1791043200000`, path `/internal/chat-tools/recommend_stack`, body `{"input":{"goal_id":"sleep","health_flags":["thyroid_med"]},"context":{"user_id":"u-vector","chat_id":"c-vector","turn_id":"t-vector","tool_use_id":"functions.recommend_stack:0"}}`, body sha256 `e1174e1b811cb309e6f0cd002aa4295eade3e2a4f41d90606d1bacc990a23209`, signature `94c14425835dbea90acd8feb557ec410ab96b322bf8be00f23365dc2ce168d42`.
- Per-user API limit: 30 per minute per external tool, key `chat-tool:<tool>:<context.user_id>`. No limit on the catalog soak routes.
- `tool_routes` defaults (§14.2): the three catalog tools `worker`, the three external tools `http`.
- Lat/lon never reach a log line or the stored transcript. Dispatch still uses the in-memory original.
- No docs edits from spec §17 in this plan. The spec says "do not edit now".
- Never ask for, print, or commit a secret or a password. The owner sets them (step 0).

## Review Focus

1. **`pg` returns `numeric` as a string and `date` as a `Date`.** A `final_score` of `"8.60"` breaks every `score_scale` comparison, and `evaluated_at` must stay `"2026-09-01"`. Task K2 pins the parsers, and Task K3 pins the end-to-end parity.
2. **A non-UUID `product_id` from the model.** PostgREST returned "Product not found" for a bad id. A raw `= $1` against a `uuid` column throws, which would turn a data answer into a tool error. Task K4 validates the id before the query.
3. **Coordinates in a log line through the parse-error path.** `stream.ts` and `translator.ts` log `args_raw` when tool arguments fail to parse. For `qc_deliverable_products` that string holds lat/lon. Task K7 redacts it.
4. **A model that calls a tool that `tool_routes` disabled.** The system prompt still names the tool. The call must end as one tool error, not as a crash or a silent success. Task K6 and Task K7 test it.
5. **An unsigned request with an invalid JSON body.** It must get 401, not 400, so that an attacker learns nothing about parsing. Task A3 verifies the signature on the raw string before it parses JSON.

---

## Owner step 0 (manual, not code)

Do these before release K deploys. The agent never sees a password.

1. Apply the role migration with the partial-release recipe (`docs/practices/db-migrations.md` in RealDose):
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f supabase/migrations/20261003120000_chat_catalog_read_role.sql \
     && supabase migration repair 20261003120000 --status applied
   ```
2. In `psql`, create the two logins. Type each password at the `\password` prompt, so it never enters shell history:
   ```sql
   CREATE ROLE chat_catalog_staging LOGIN CONNECTION LIMIT 20 IN ROLE chat_catalog_read;
   ALTER ROLE chat_catalog_staging SET statement_timeout = '5s';
   \password chat_catalog_staging
   CREATE ROLE chat_catalog_production LOGIN CONNECTION LIMIT 20 IN ROLE chat_catalog_read;
   ALTER ROLE chat_catalog_production SET statement_timeout = '5s';
   \password chat_catalog_production
   \du chat_catalog_*
   ```
3. Create the two Hyperdrive configs (direct host first, §5.2). Put each id into `wrangler.jsonc` in place of `PLACEHOLDER_STAGING_CATALOG_HYPERDRIVE_ID` and `PLACEHOLDER_PRODUCTION_CATALOG_HYPERDRIVE_ID`:
   ```bash
   pnpm wrangler hyperdrive create catalog-staging --connection-string="postgres://chat_catalog_staging:<password>@db.jcwjehiiilfougysswis.supabase.co:5432/postgres"
   pnpm wrangler hyperdrive create catalog-production --connection-string="postgres://chat_catalog_production:<password>@db.jcwjehiiilfougysswis.supabase.co:5432/postgres"
   ```
4. Set the signing secret on each Worker and on the matching Railway `api` service (same value per environment):
   ```bash
   pnpm wrangler versions secret put CHAT_TOOLS_HMAC_SECRET --env staging
   pnpm wrangler versions secret put CHAT_TOOLS_HMAC_SECRET --env production
   ```
5. Add the GitHub secret `CATALOG_CONTRACT_DATABASE_URL` on kyaloonAI: the `chat_catalog_staging` session-pooler URL (`aws-1-ap-southeast-1.pooler.supabase.com:5432`, user `chat_catalog_staging.jcwjehiiilfougysswis`).
6. Confirm `AMAZON_ASSOCIATE_TAG` in `wrangler.jsonc` equals the Railway `api` value for each environment.

---

## Track K — kyaloonAI (`rohan/chat-tools-remove-tool-rpc`)

### Task K1: Tool classes, executors, and labels

**Files:**
- Modify: `src/llm/tool_specs.ts`
- Modify: `src/llm/agent_activity.ts`
- Test: `tests/llm/tool_specs.test.ts`, `tests/llm/agent_activity.test.ts` (new)

**Interfaces:**
- Produces: `CapabilityExecutor = 'worker' | 'user_do' | 'ai_search' | 'catalog_db' | 'realdose_api' | 'frontend'`. `INTERNAL_TOOL_NAMES` = every executor except `frontend`. `FRONTEND_TOOL_NAMES` = executor `frontend`. `CATALOG_TOOL_NAMES`, `EXTERNAL_TOOL_NAMES` (`ReadonlySet<string>`). `activityLabel(name: string): string`. `PROXY_DATA_TOOL_NAMES` and `isProxyDataTool` are deleted.

- [ ] **Step 1: Update tests first.** In `tests/llm/tool_specs.test.ts`: `INTERNAL_TOOL_NAMES` now holds the 6 existing internal tools plus the 5 data tools. `FRONTEND_TOOL_NAMES` holds the 5 display tools plus MCQ. Replace the `PROXY_DATA_TOOL_NAMES` checks with `CATALOG_TOOL_NAMES = {search_products, get_product_detail, compare_products}` and `EXTERNAL_TOOL_NAMES = {recommend_stack, qc_deliverable_products}`. `recommend_stack` has executor `realdose_api`. No description contains `RealDose proxy`. Add `tests/llm/agent_activity.test.ts` (T-K6): for each of the 5 data tools, `buildAgentActivityBlock` returns exactly the keys `type, tool_use_id, name, label, status` and the §9.4 label.
- [ ] **Step 2: Run** `pnpm vitest run tests/llm/tool_specs.test.ts tests/llm/agent_activity.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Set executor `catalog_db` on the three catalog tools and `realdose_api` on the two external tools. Remove `'proxy'` from the union. Rewrite the three description sentences that name the proxy: `recommend_stack` "Runs on the RealDose API — the SAME engine…", `qc_deliverable_products` "Rated catalog joined with the QC listing map; rows carry qc.buyUrl.", `search_products` "Results come from the llm_products view." Add the six labels to the label map and export `activityLabel`.
- [ ] **Step 4: Run** the two test files. Expected: PASS. Other files fail to compile until K7; that is expected inside this task only if `pnpm typecheck` names `isProxyDataTool`. Fold K1 and K7 into one commit if needed.
- [ ] **Step 5: Commit** `refactor(tools): catalog_db and realdose_api executors replace proxy`.

### Task K2: Catalog contract, type parsers, database client

**Files:**
- Create: `src/catalog/contract.ts`, `src/catalog/pg_types.ts`, `src/catalog/db.ts`
- Modify: `vitest.config.ts` (alias `pg-protocol` to its CommonJS build), `package.json` (`pg`, `@types/pg`), `wrangler.jsonc` (Hyperdrive binding), `worker-configuration.d.ts` (`pnpm types`)
- Test: `tests/catalog/pg_types.test.ts`, `tests/catalog/contract.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // contract.ts
  export const SEARCH_PRODUCT_COLUMNS: readonly string[];      // = RealDose SEARCH_PRODUCTS_SELECT
  export const DETAIL_PRODUCT_COLUMNS: readonly string[];      // = RealDose DETAIL_PRODUCT_SELECT
  export const EVALUATION_COLUMNS: readonly string[];          // = RealDose EVALUATION_SELECT
  export const PRODUCT_FILTER_COLUMNS: readonly string[];      // id, category_slug, stated_use, price_inr, listing_score_fraction, badges, origin_country, form, tags, normalized_unit_price
  export const EVALUATION_FILTER_COLUMNS: readonly string[];   // product_id
  export const CATALOG_CONTRACT: { llm_products: readonly string[]; llm_evaluations: readonly string[] };
  export function quoteColumn(column: string): string;          // throws on a column outside the contract
  // pg_types.ts
  export function parsePgNumeric(text: string): number;
  export function parsePgInt8(text: string): number;
  export function parsePgDate(text: string): string;            // unchanged
  export function parsePgTimestamp(text: string): string;       // 'YYYY-MM-DD HH:MM:SS[.f]' → 'YYYY-MM-DDTHH:MM:SS[.f]'
  export function parsePgTimestamptz(text: string): string;     // also '+HH' → '+HH:MM'
  export const CATALOG_TEXT_PARSERS: Readonly<Record<number, (text: string) => unknown>>; // 20, 1700, 1082, 1114, 1184
  // db.ts
  export interface SqlQuery { text: string; values: unknown[] }
  export interface CatalogDb { query<Row extends Record<string, unknown>>(q: SqlQuery): Promise<Row[]>; close(): Promise<void> }
  export class CatalogQueryError extends Error { readonly kind: 'timeout' | 'db_error' }
  export function createCatalogDb(connectionString: string): CatalogDb; // one pg Client, lazy connect, query_timeout 6000
  ```
- [ ] **Step 1: Write failing tests.** `pg_types.test.ts`: `parsePgNumeric('8.60') === 8.6`, `parsePgInt8('42') === 42`, `parsePgDate('2026-09-01') === '2026-09-01'`, `parsePgTimestamptz('2026-09-01 12:34:56.789+00') === '2026-09-01T12:34:56.789+00:00'`, `parsePgTimestamptz('2026-09-01 12:34:56+05:30') === '2026-09-01T12:34:56+05:30'`, `parsePgTimestamp('2026-09-01 12:34:56') === '2026-09-01T12:34:56'`, `parsePgTimestamptz('infinity') === 'infinity'`. `contract.test.ts`: `quoteColumn('final_score') === '"final_score"'`, `quoteColumn('nope')` throws, and every RealDose select column is present.
- [ ] **Step 2: Run** them. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the three modules. `createCatalogDb` passes `types: { getTypeParser: (oid, format) => CATALOG_TEXT_PARSERS[oid] ?? pg.types.getTypeParser(oid, format) }` to `new pg.Client`. A pg error whose message matches `/timeout/i` becomes `CatalogQueryError('timeout')`, any other error `CatalogQueryError('db_error')`. `close()` swallows errors.
- [ ] **Step 4: Run** tests. Expected: PASS. Run `pnpm types` and `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(catalog): contract, pg type parsers, Hyperdrive client`.

### Task K3: Shaping and parity fixtures

**Files:**
- Create: `src/catalog/shaping.ts`, `tests/catalog/fixtures/realdose-parity.json`
- Test: `tests/catalog/shaping.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ShapeOptions { affiliateTag: string; stripPrices: boolean }
  export const QUICK_SCORE_NOTE: string;
  export const PRICE_FIELDS: readonly string[]; // price_inr, normalized_unit_price, price_unit, median_unit_price, p25_unit_price, p75_unit_price
  export function scoreScale(version: unknown): 5 | 10;
  export function parseBuyLinks(value: unknown): unknown[];
  export function applyAffiliateTags(links: unknown[], tag: string): unknown[];
  export function shapeProductRow(row: Record<string, unknown>, opts: ShapeOptions): Record<string, unknown>;
  export function asLegacyEvaluation(row: Record<string, unknown> | undefined): Record<string, unknown> | null;
  ```
- [ ] **Step 1: Generate the fixture** from the RealDose executors (`api/src/tools/executors.ts` at `origin/staging` `89e2ad46`) with a mocked `supabaseAdmin`, the pattern of `api/tests/db/listing-score-contract.test.ts`. Record for each case: the tool input, the PostgREST rows, and the executor output. Cover: v3 row (/10), v2 row (/5), quick-tier row, `buy_links` as a JSON string, an amazon.in link with and without `?`, a non-Amazon link, a link with no url, `evaluated_at` as a date string. Tag `supplemen0934-21`. Put the RealDose commit and the generator command in a `_source` key.
- [ ] **Step 2: Write failing tests.** For each fixture case, feed the rows through the Worker tool with a fake `CatalogDb` that returns pg-shaped rows (numeric fields already parsed by `CATALOG_TEXT_PARSERS`) and assert deep equality with the RealDose output. Add price removal cases: `stripPrices: true` drops every `PRICE_FIELDS` key and `buy_links[].price_inr`, `stripPrices: false` keeps them.
- [ ] **Step 3: Implement** `shaping.ts` as a port of `executors.ts:139-170`.
- [ ] **Step 4: Run** tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(catalog): shaping with RealDose parity fixtures`.

### Task K4: Catalog tools and SQL builders

**Files:**
- Create: `src/catalog/search_products.ts`, `src/catalog/get_product_detail.ts`, `src/catalog/compare_products.ts`
- Test: `tests/catalog/search_products.test.ts`, `tests/catalog/detail_compare.test.ts`

**Interfaces:**
- Consumes: K2 `CatalogDb`, `quoteColumn`, column lists. K3 `shapeProductRow`, `asLegacyEvaluation`.
- Produces:
  ```ts
  export function parseSearchInput(input: Record<string, unknown>): SearchInput;
  export function buildSearchQuery(params: SearchInput): { query: SqlQuery; scoreFloor: number | null };
  export async function searchProducts(input: Record<string, unknown>, deps: CatalogToolDeps): Promise<object>;
  export async function getProductDetail(input: Record<string, unknown>, deps: CatalogToolDeps): Promise<object>;
  export async function compareProducts(input: Record<string, unknown>, deps: CatalogToolDeps): Promise<object>;
  export interface CatalogToolDeps { db: CatalogDb; shape: ShapeOptions }
  export function isUuid(value: string): boolean;
  ```
- [ ] **Step 1: Write failing tests (T-K1, T-K2, T-K4).** Assert the exact SQL text and values for: no filter (`ORDER BY "listing_score_fraction" DESC NULLS LAST LIMIT $1`), every filter (`=`, `ILIKE '%x%'`, `<=`, `>=`, `min_score/5`, `("badges" -> 'third_party_tested') IS NOT NULL`, `"tags" && $n::text[]`), `price_asc` with no `min_score` (floor `0.6`, `scoreFloor` reported), `price_asc` with `min_score` (no floor), `value`, `price_desc`, the `listing_score_fraction` tiebreak, limit clamping 1–20, an unknown sort → `score`. Assert the builders reference only contract columns. Detail: a non-UUID id returns `{error:'Product not found'}` with zero queries. A missing row returns the same. Compare: fewer than 2 or more than 5 ids → `{error:'Provide 2-5 product_ids'}`. A non-UUID id → `{error:'Product not found: <id>'}`. The output keeps the input id order. A `CatalogQueryError` propagates.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** Port `executors.ts:120-313` to parameterized SQL. Detail runs its two queries in parallel on one `CatalogDb`.
- [ ] **Step 4: Run** tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(catalog): search_products, get_product_detail, compare_products in the Worker`.

### Task K5: RealDose API client

**Files:**
- Create: `src/realdose_api/client.ts`
- Test: `tests/realdose_api/client.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type ToolOutcome = 'ok' | 'bad_input' | 'rate_limited' | 'auth_failed' | 'unknown_tool'
    | 'api_5xx' | 'unexpected_status' | 'bad_response' | 'network' | 'timeout' | 'db_error' | 'disabled';
  export class ToolCallError extends Error { readonly outcome: ToolOutcome; readonly modelText: string; readonly httpStatus: number | undefined }
  export const FRIENDLY_TOOL_ERROR: Readonly<Record<string, string>>;
  export const HTTP_TOOL_TIMEOUT_MS: Readonly<Record<string, number>>;
  export async function signChatToolRequest(secret: string, ts: string, path: string, rawBody: string): Promise<string>; // 'v1=<hex>'
  export interface RealDoseCallContext { user_id: string; chat_id: string; turn_id: string; tool_use_id: string }
  export interface RealDoseClientConfig { baseUrl: string; secret: string; fetch: typeof fetch; now: () => number }
  export async function callRealDoseTool(tool: string, input: object, context: RealDoseCallContext, config: RealDoseClientConfig): Promise<{ result: unknown; httpStatus: number }>;
  ```
- [ ] **Step 1: Write failing tests (T-K5).** The shared vector gives the shared signature. A fake `fetch` records the request: method POST, path `/internal/chat-tools/<tool>`, headers `content-type`, `x-kyaloon-ts`, `x-kyaloon-signature`, `idempotency-key`, `redirect: 'manual'`, and an `AbortSignal`. Each §8.6 row: 200 → result. 400 → `Invalid input: <body.error>`. 429 → `Too many stack builder requests right now. Try again in a minute.` 401 → `auth_failed`. 404 → `unknown_tool`. 503 → `api_5xx`. A 302 → `unexpected_status`. A 200 with no `result` → `bad_response`. A throwing fetch → `network`. A fetch that waits past the timeout → `timeout`. An empty secret → `auth_failed` before any fetch.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with Web Crypto (`crypto.subtle.importKey('raw', …, {name:'HMAC', hash:'SHA-256'})`, `crypto.subtle.digest('SHA-256')`). Timeout uses `AbortSignal.timeout(HTTP_TOOL_TIMEOUT_MS[tool] ?? 8000)`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(realdose_api): signed client for external chat tools`.

### Task K6: Per-tool routes from KV

**Files:**
- Create: `src/llm/tool_routes.ts`
- Test: `tests/llm/tool_routes.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type ToolRoute = 'worker' | 'http' | 'disabled';
  export type ToolRoutes = Readonly<Record<string, ToolRoute>>;
  export const DEFAULT_TOOL_ROUTES: ToolRoutes;
  export function parseToolRoutes(raw: string | null): { routes: ToolRoutes; problems: string[] };
  export async function loadToolRoutes(kv: KVNamespace): Promise<ToolRoutes>; // logs tool_routes_invalid
  export function disabledTools(routes: ToolRoutes): string[];
  ```
- [ ] **Step 1: Write failing tests (T-K11).** Null → defaults. `{"search_products":"http"}` → that entry changes, others stay default. `{"recommend_stack":"disabled"}` → `disabledTools` lists it. `{"recommend_stack":"worker"}` → problem, entry stays `http`. Non-JSON → defaults plus one problem. An unknown key (`get_prices` before release D, or `foo`) → ignored, no problem. A KV read that throws → defaults.
- [ ] **Step 2–4:** Run, implement, run.
- [ ] **Step 5: Commit** `feat(tools): tool_routes switch in KV_CONFIG`.

### Task K7: Tool loop — one dispatch path, no relay

**Files:**
- Modify: `src/llm/tool_loop.ts`, `src/llm/stream.ts`, `src/llm/translator.ts`
- Create: `src/llm/server_tools.ts` (dispatch of catalog and external tools, so `tool_loop.ts` stays readable)
- Test: `tests/llm/tool_loop.test.ts`, `tests/llm/server_tools.test.ts` (new)

**Interfaces:**
- Consumes: K2–K6.
- Produces:
  ```ts
  export type RunTurnOutcome = { status: 'completed' } | { status: 'waiting_human_input'; tool_use_id: string };
  export interface TurnDeps { openCatalogDb?: () => CatalogDb; fetch?: typeof fetch; now?: () => number; toolRoutes?: ToolRoutes }
  export async function runTurn(ctx, env, triggerTurnId, user_id, chat_id, deps?: TurnDeps): Promise<RunTurnOutcome>;
  // DispatchCtx gains: serverTools?: ServerToolDeps
  export interface ServerToolDeps { routes: ToolRoutes; openCatalogDb: () => CatalogDb; realdose: RealDoseClientConfig; shape: ShapeOptions }
  export async function dispatchServerTool(block: ToolUseBlock, ctx: { user_id; chat_id; turn_id }, deps: ServerToolDeps): Promise<object>;
  export function redactPersistedToolInputs(blocks: ContentBlock[]): ContentBlock[];
  ```
- [ ] **Step 1: Write failing tests.** T-K8: a run with a data tool finishes in one `runTurn`, `turn_end` appears exactly once, the outcome is `completed`. MCQ returns `waiting_human_input`. T-K9: one iteration with `search_products` and `recommend_stack`, two sockets attached: two dispatches, two `tool_result` blocks in the synthetic user row, zero `tool_use` frames on either socket, `agent_activity` running and complete for each id. T-K12: a `qc_deliverable_products` call with lat/lon stores `lat: null, lon: null` in the assistant row, and the fake `fetch` still receives the real coordinates. Disabled tool: the tool list sent to `env.AI.run` omits it, and a call to it ends in `is_error` with the friendly text. Catalog `CatalogQueryError` → `is_error` `Product search temporarily unavailable`. `tool_dispatch` logs carry `user_id`, `tool_use_id`, `executor`, `outcome`, `http_status`. Replace the old "proxy data tool emits tool_use and waits" test.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Delete the proxy branch (`tool_loop.ts:229-233`) and `isProxyDataToolUse`. `isExternalToolUse` keeps display and human input only. Load routes once per `runTurn` (`deps.toolRoutes ?? await loadToolRoutes(env.KV_CONFIG)`). Pass `TOOL_SPECS` minus disabled names to `toOpenAITools`. Build `ServerToolDeps` from `env.CATALOG_DB.connectionString`, `env.REALDOSE_API_URL`, `env.CHAT_TOOLS_HMAC_SECRET`, `env.AMAZON_ASSOCIATE_TAG`, and `deps`. `stripPrices` = `snapshot has get_prices` (false until release D). `dispatchCore` routes the 5 data tools to `dispatchServerTool`. In `dispatchInternalTool`, a `ToolCallError` yields `error: err.modelText` and logs `outcome`. In `stream.ts` and `translator.ts`, log `args_raw: '[redacted]'` for `qc_deliverable_products`.
- [ ] **Step 4: Run** the full suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(tool_loop): run catalog and external tools in the Worker`.

### Task K8: ChatDO — outcome, legacy self-heal

**Files:**
- Modify: `src/durable-objects/chat.ts`, `src/database/chat-store.ts`
- Test: `tests/chat-ws.test.ts`

**Interfaces:**
- Produces: `ChatStore.failLegacyToolWaits(now: number, isHumanInput: (name: string) => boolean): number`. `requeueWaitingFrontendToolRun` is deleted.
- [ ] **Step 1: Write failing tests.** T-K10: a `waiting_frontend_tool` row whose pending tool is `search_products` becomes `failed` with `last_error = 'legacy proxy tool wait'` at the next alarm, and a pending run behind it runs. An MCQ wait is left alone. Replace "treats proxy data tool_result as same-run data" with: a `tool_result` for a legacy data-tool wait inserts no row and starts no run.
- [ ] **Step 2–4:** Run, implement (`alarm()` calls `failLegacyToolWaits` beside `recoverStaleRunningTurnRuns`, the waiting branch checks `waiting_human_input`, the proxy branch of `handleToolResult` is gone), run.
- [ ] **Step 5: Commit** `fix(chat): no tool_rpc waits; self-heal legacy proxy waits`.

### Task K9: Projection rule L1

**Files:**
- Modify: `src/wire/public-content.ts`, `src/durable-objects/chat.ts`
- Test: `tests/wire/public-content.test.ts` (new), `tests/chat-ws.test.ts` (resume)

**Interfaces:**
- Produces:
  ```ts
  export const LEGACY_DATA_TOOL_NAMES: ReadonlySet<string>;
  export interface ProjectionIndex { internalToolUseIds: Set<string>; activityToolUseIds: Set<string>; erroredOrMissingResultIds: Set<string> }
  export function collectProjectionIndex(rows): ProjectionIndex;
  export function projectPublicContent(blocks, index: ProjectionIndex): ContentBlock[];
  ```
- [ ] **Step 1: Write failing tests (T-K7).** A legacy `search_products` `tool_use` with a good result → `agent_activity` `complete`, label `Searching products`. With `is_error: true` → `error`. With no result → `error`. With a matching `agent_activity` already in the chat → hidden, not synthesized. An old `get_chat_state` `tool_use` → hidden. Resume replays the synthesized block as an `agent_activity` frame with the row `seq`.
- [ ] **Step 2–4:** Run, implement (map, not filter), run.
- [ ] **Step 5: Commit** `feat(history): show legacy data-tool steps as agent_activity`.

### Task K10: Configuration and the contract CI job

**Files:**
- Modify: `wrangler.jsonc`, `.dev.vars.example`, `vitest.config.ts`, `worker-configuration.d.ts`
- Create: `.github/workflows/catalog-contract.yml`, `scripts/check-catalog-contract.ts`
- Test: `tests/catalog/contract-script.test.ts` (the SQL the script sends)

- [ ] **Step 1:** `wrangler.jsonc`: add `CHAT_TOOLS_HMAC_SECRET` to every `secrets.required`. Add the `CATALOG_DB` Hyperdrive binding to the top level (placeholder id + `localConnectionString`), staging (`PLACEHOLDER_STAGING_CATALOG_HYPERDRIVE_ID`) and production (`PLACEHOLDER_PRODUCTION_CATALOG_HYPERDRIVE_ID`). Add vars `REALDOSE_API_URL` (local `http://127.0.0.1:3001`, staging `https://api.kyaloon.in`, production `https://api.kyaloon.com`) and `AMAZON_ASSOCIATE_TAG` (local empty, staging and production `supplemen0934-21`). Add `CHAT_TOOLS_HMAC_SECRET` to the vitest miniflare bindings and to `.dev.vars.example`.
- [ ] **Step 2:** `scripts/check-catalog-contract.ts` exports `contractQueries()` (one `SELECT <quoted contract columns> FROM public.<view> LIMIT 0` per view) and, when run, connects with `CATALOG_CONTRACT_DATABASE_URL` and runs each one. A missing env var exits 1 with a clear message. Test `contractQueries()`.
- [ ] **Step 3:** The workflow runs on `pull_request` to `staging` and `main`, on `schedule` daily, and on `workflow_dispatch`.
- [ ] **Step 4:** `pnpm types`, `pnpm typecheck`, `pnpm test`. Bundle check: `pnpm wrangler deploy --dry-run --outdir <scratch> --env staging`.
- [ ] **Step 5: Commit** `chore(config): Hyperdrive, RealDose API vars, catalog contract job`.

---

## Track A — RealDose release A (`abhay/chat-tools-internal-routes`)

All paths are relative to the RealDose repo root. Run tests from `api/`.

### Task A1: HMAC verification

**Files:**
- Create: `api/src/chat-tools/hmac.ts`
- Test: `api/tests/chat-tools/hmac.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const CHAT_TOOLS_TS_HEADER = 'x-kyaloon-ts'
  export const CHAT_TOOLS_SIGNATURE_HEADER = 'x-kyaloon-signature'
  export const CHAT_TOOLS_MAX_SKEW_MS = 60_000
  export function chatToolSigningString(ts: string, path: string, rawBody: string): string
  export function signChatToolRequest(secret: string, ts: string, path: string, rawBody: string): string // 'v1=<hex>'
  export type ChatToolAuthResult = 'ok' | 'missing_config' | 'missing_header' | 'stale' | 'bad_signature'
  export function verifyChatToolSignature(args: { secret: string | undefined; ts: string | undefined; signature: string | undefined; path: string; rawBody: string; nowMs: number }): ChatToolAuthResult
  ```
- [ ] **Step 1: Write failing tests (T-R1).** The shared vector (Global Constraints) signs to the shared hex. Verify `ok` at `ts`, `ok` at `ts ± 60 000`, `stale` at `ts ± 60 001`, `bad_signature` for a body with one changed character, `bad_signature` for a body whose `context.user_id` is swapped, `missing_header` for an absent ts or signature, `missing_config` for an empty secret, `bad_signature` for `v2=…` or a short hex. A non-numeric ts → `stale`.
- [ ] **Step 2: Run** `cd api && npx vitest run tests/chat-tools/hmac.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `node:crypto` (`createHash`, `createHmac`, `timingSafeEqual` on equal-length buffers — compare the 32-byte digests, never the strings).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): HMAC v1 for Worker chat-tool calls`.

### Task A2: QC live-check budget

**Files:**
- Modify: `api/src/quickcomm/qc-deliverable.ts`
- Test: `api/tests/quickcomm/qc-deliverable-budget.test.ts` (or the existing qc-deliverable test file if one exists)

**Interfaces:**
- Produces: `QcDeliverableDeps.liveBudgetMs?: number`. With the budget, a live layer that does not finish in time leaves the rows without `qc.live` and sets `note: 'live check timed out'`. Without the budget, behavior is unchanged.
- [ ] **Step 1: Write failing tests (T-R3).** A fake `availability` that never resolves plus `liveBudgetMs: 50` returns within ~50 ms, rows have no `live`, `note === 'live check timed out'`. A fake that resolves in time applies `live` and sets no note. A fake that rejects leaves no `live` and no note (best-effort, as today). A late resolution after the timeout does not mutate the returned rows.
- [ ] **Step 2–4:** Run, implement (race the readings promise against a timer, clear the timer, attach `.catch(() => {})` to the readings promise), run.
- [ ] **Step 5: Commit** `feat(qc): optional live-check budget for the chat route`.

### Task A3: Internal chat-tool routes

**Files:**
- Create: `api/src/routes/internal-chat-tools.ts`
- Modify: `api/src/index.ts` (register it), `api/src/config.ts` (`chatToolsHmacSecret: process.env.CHAT_TOOLS_HMAC_SECRET || ''`)
- Test: `api/src/routes/__tests__/internal-chat-tools.test.ts`

**Interfaces:**
- Consumes: A1, A2, `executeRecommendStack`, `executeSearchProducts`, `executeGetProductDetail`, `executeCompareProducts` (`api/src/tools/executors.ts`), `executeQcDeliverableProducts`.
- Produces:
  ```ts
  export type ChatToolExecutor = (input: Record<string, unknown>) => Promise<unknown>
  export interface InternalChatToolsDeps { secret?: string; now?: () => number; executors?: Partial<Record<ChatToolName, ChatToolExecutor>> }
  export const EXTERNAL_CHAT_TOOLS: readonly ['recommend_stack', 'qc_deliverable_products']
  export const SOAK_CATALOG_TOOLS: readonly ['search_products', 'get_product_detail', 'compare_products']
  export function redactToolLocation(input: unknown): unknown // moved copy of workerProxy.ts:124-133
  export async function registerInternalChatTools(app: FastifyInstance, deps?: InternalChatToolsDeps): Promise<void>
  ```
- [ ] **Step 1: Write failing tests (T-R2, T-R4)** with `Fastify()` + `@fastify/rate-limit` (`global: false`) + `app.inject`, fake executors, and a fixed `now`. Cases: a signed `recommend_stack` call → 200 `{result: <executor output>}`. An executor `{error:'goal_id is required'}` → 200 with that body as `result`. Unsigned → 401 `{error:'unauthorized'}`. Stale ts → 401. Unsigned with an invalid JSON body → 401. Signed invalid JSON → 400. Signed, `input` not an object → 400. Signed, `context.user_id` missing → 400. Unknown tool, signed → 404 `{error:'unknown_tool'}`. Unknown tool, unsigned → 401. Executor throws → 503 `{error:'unavailable'}`. The 31st call in a minute for one user and one external tool → 429 `{error:'rate_limited'}`, and another user still gets 200. Catalog soak routes have no limit. `qc_deliverable_products` passes `liveBudgetMs: 12000` (assert through a fake executor that receives deps, or a spy). A spy logger: no line at `info` contains a lat/lon value or the body, and `chat_tool.result` carries `user_id, chat_id, turn_id, tool_use_id, tool, duration_ms, status`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Register as an encapsulated plugin. In the scope, `removeContentTypeParser('application/json')` and add one with `parseAs: 'string'` that hands the raw string through unparsed. A `preHandler` verifies the signature over `req.body` (string) and the URL path, then parses JSON, validates `input` (object) and `context` (four non-empty strings), and stores the payload on the request. The rate limit runs at `preHandler` after it, `max: 30`, `timeWindow: '1 minute'`, `keyGenerator: chat-tool:<tool>:<user_id>`, `allowList` for soak tools, `errorResponseBuilder` → `{statusCode: 429, error: 'rate_limited'}`. Logs: `chat_tool.auth_failed` (warn, reason and path only), `chat_tool.input` (debug, `redactToolLocation(input)`), `chat_tool.result` (info), `chat_tool.error` (error).
- [ ] **Step 4: Run** the test file, then `npx vitest run` and `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(api): /internal/chat-tools routes for the Worker`.

### Task A4: Read-only catalog role migration and the static grant test

**Files:**
- Create: `supabase/migrations/20261003120000_chat_catalog_read_role.sql`
- Modify: `api/src/db/schema.sql` (mirror the role and grants after `llm_evaluations`)
- Test: `api/tests/db/chat-catalog-grant.test.ts`

- [ ] **Step 1: Write the failing test (T-R5).** Read every file in `supabase/migrations/` whose name sorts after `20261003120000`. A file that contains `CREATE MATERIALIZED VIEW` for `llm_products` or `llm_evaluations` must also contain `GRANT SELECT ON` that view `TO chat_catalog_read`. Also assert the role migration grants `SELECT` on exactly the two views and contains no `INSERT`, `UPDATE`, `DELETE`, or `ALL` grant to the role. Test the scanner with an in-memory bad migration text so the rule is proven to fire.
- [ ] **Step 2:** Run. Expected: FAIL (migration missing).
- [ ] **Step 3: Write the migration:** `DO $$ … IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chat_catalog_read') THEN CREATE ROLE chat_catalog_read NOLOGIN; END IF; … $$;`, `GRANT USAGE ON SCHEMA public TO chat_catalog_read;`, `GRANT SELECT ON public.llm_products, public.llm_evaluations TO chat_catalog_read;`, then a guard `DO` block that raises when the role holds any privilege in `public` beyond `SELECT` on the two views, or any `INSERT`, `UPDATE`, `DELETE`, or `TRUNCATE` in a non-system schema (`has_table_privilege` over `pg_class` relkinds `r, v, m, f, p`).
- [ ] **Step 4:** Run the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(db): chat_catalog_read role for the Worker catalog tools`.

---

## Track B — RealDose release B (`abhay/chat-proxy-drop-tool-rpc`)

Merge into RealDose `staging` only when both of these are true (spec §10, §14.1):

1. RealDose `main` contains release A.
2. kyaloonAI production runs release K, and V1–V8 pass on staging.

RealDose promotes the whole `staging` branch to `main`. If B sits on `staging` before production runs K, any unrelated promotion ships B first. Then an old Worker sends a data `tool_use` that nobody runs, and the run waits forever (§10, row 2). Keep the B PR a draft until both gates hold.

### Task B1: Proxy is a thin relay

**Files:**
- Modify: `api/src/chat/workerProxy.ts`, `api/src/routes/chat-worker-ws.ts`, `api/src/chat/stream/events.ts`
- Test: `api/tests/chat/workerProxy.test.ts`, `api/src/routes/__tests__/chat-worker-ws-persistent.test.ts`

- [ ] **Step 1: Rewrite tests (T-R6).** A Worker `tool_use` frame of any name (`search_products`, `render_products`, `show_multiple_choice_questions`, `mystery_tool`) is forwarded to the client unchanged. Nothing is sent to the Worker. No `tool_progress` frame is sent. `HandleWorkerFrameDeps` has no `executeTool`. `agent_activity` still flattens, and a malformed one is still dropped. Delete the tool-lane tests.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Delete** `workerProxy.ts:48-105` (tool sets, `classifyWorkerTool`, progress messages, summarizer), `redactToolLocation`, `buildWorkerToolResultFrame`, `buildRenderAckFrame`, the `tool_use` interception (`:323-427`, now one `deps.sendClient(frame)`), `HandleWorkerFrameDeps.executeTool`, `WorkerProxyState.pendingInterruptToolUseId` and its tracking in `chat-worker-ws.ts:455-459`, the `executeTool` import and injection in `chat-worker-ws.ts`, `ToolProgressEvent` in `events.ts` (if nothing else imports it). Remove types left with no user.
- [ ] **Step 4:** `npx vitest run`, `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `refactor(chat): the proxy relays frames and runs no tools`.

---

## Out of this plan

- Release C (delete the soak routes and dead executors after 14 days), release D (`get_prices`), and the kyaloon-app cleanup (§13.3) get their own PRs.
- Staging validation V1–V8 (§14.3) needs step 0 and a deploy. The owner runs it.
- Docs in spec §17.
