# Data Layer Design (Plan 2)

**Date:** 2026-05-02
**Status:** Draft, awaiting approval
**Repo:** `kyaloonAI`
**Scope:** KYA-82, KYA-83, KYA-70, KYA-74 — all SQL/persistence work + the WS skeleton up to but not including LLM calls.
**Authoritative for:** Plan 2 deliverables (data + WS lifecycle + throttle).
**Defers to master spec on:** architecture (`2026-05-01-cloudflare-migration-design.md` §3), content blocks (§6.5), tool dispatch (§7), RAG (§8), sharing (§9), observability (§11).

If this doc and the master spec conflict, master spec wins. If the master spec leaves something open and this doc resolves it, this doc wins for Plan 2 scope.

---

## 1. Goals & non-goals

### 1.1 Goals
1. Echo-chat works end-to-end with real persistence: client connects → sends `user_msg` → server persists with monotonic `seq` → broadcasts to all attached WSes → client disconnects → reconnects with `resume` → missed messages replay.
2. Two windows on the same chat receive each other's messages.
3. Hibernation-safe — DOs survive wake-from-sleep with no in-memory state.
4. UserDO is a real RPC service for profile, chat index, and throttle (not stubs).
5. Migrations run atomically — partial failure leaves no half-applied schema.
6. Throttle hits are observable and recoverable (clear error frame, no connection drop).

### 1.2 Non-goals (explicit out-of-scope, deferred to later plans)
- LLM calls of any kind (Plan 3).
- Tool dispatch — internal or frontend (Plan 3).
- Streaming `delta` frames for assistant turns (Plan 3 — Plan 2 only emits `block_end` for finalized user messages).
- `runTurn`, ack-only fast path beyond `render_ack` persistence (Plan 3).
- RAG / `lookup_*` tool dispatch (Plan 4).
- Chat sharing — `temp-` flow, `KV_SHARES`, `cloneInto` (Plan 4).
- `/debug` static page, `/rag/*` endpoints (Plan 4).
- Structured `log()` helper, AI Gateway metadata wiring (Plan 4).
- `pending_json` profile column gets created (it already exists from Plan 1) but is **not used** in Plan 2 — its lifecycle (pending→commit) belongs to the LLM tool loop.
- Frontend changes.

---

## 2. Schema deltas

Plan 1 established five tables (`messages`, `chat_meta`, `profile`, `user_chats`, `throttle_events`). Plan 2 ships **one additive migration** (`0001_messages_turn_id.sql`):

```sql
ALTER TABLE messages ADD COLUMN turn_id TEXT;
CREATE UNIQUE INDEX messages_turn_id_unique ON messages(turn_id);
```

- `turn_id` is set on rows whose source frame carries one (`user_msg`, `tool_result`), NULL on assistant rows and on synthetic rows that have no client-side turn (`render_ack`).
- The UNIQUE index dedupes user-supplied `turn_id`s. SQLite treats NULL as distinct in UNIQUE indexes by default, so multiple assistant/synthetic rows with NULL `turn_id` coexist freely — no need for a partial `WHERE turn_id IS NOT NULL` clause. (We tried partial first; SQLite's `ON CONFLICT(turn_id)` requires a non-partial UNIQUE as the conflict target, so we reverted to the plain form. Same observable behavior, marginally larger index footprint.)
- `user_msg` and `tool_result` use disjoint `turn_id` namespaces in practice (clients mint a fresh turn_id per `user_msg`; `tool_result` carries the turn_id of the LLM turn that produced the `tool_use`), so the global UNIQUE is intentional — a duplicate across both kinds is a client bug, not a legitimate retry.
- This migration also doubles as the test fixture for KYA-82's transactional runner (a real second migration, not a synthetic one).

No other schema changes. The Drizzle file `src/database/schemas/chat.ts` gets the column; `migrations-list.ts` gets the second entry.

---

## 3. Migration runner (KYA-82, KYA-83)

### 3.1 Transactional application (KYA-82)

Each migration's body + the `_sql_schema_migrations` INSERT must be atomic. If statement N of migration M fails, statements 1..N-1 must be rolled back (so re-running won't fail with "table already exists"). Wrap each migration in `ctx.storage.transaction`:

```ts
export function applyMigrations(ctx: DurableObjectState, migrations: readonly Migration[]): number {
  const sql = ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS _sql_schema_migrations (...)`);
  const version = Number(sql.exec('SELECT COALESCE(MAX(id),0) AS v FROM _sql_schema_migrations').one().v ?? 0);
  let applied = 0;
  for (const m of migrations) {
    if (m.id <= version) continue;
    ctx.storage.transaction(() => {
      for (const stmt of m.sql.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)) {
        sql.exec(stmt);
      }
      sql.exec('INSERT INTO _sql_schema_migrations (id, name) VALUES (?, ?)', m.id, m.name);
    });
    applied += 1;
  }
  return applied;
}
```

Both DO constructors update the call site to pass `ctx`:
```ts
ctx.blockConcurrencyWhile(async () => { applyMigrations(ctx, migrations); });
```

`blockConcurrencyWhile` stays at the constructor level — it ensures no request handler runs until migrations finish. The new transaction is per-migration, not across the whole batch (so partial progress between migrations is preserved on failure of a later one).

### 3.2 SqlExec type (KYA-83)

The hand-rolled `SqlExec` type in `src/database/migrate.ts` is replaced by the real `SqlStorage` from `worker-configuration.d.ts`. Since the runner now takes `ctx: DurableObjectState`, the signature change collapses naturally:

```ts
export function applyMigrations(ctx: DurableObjectState, migrations: readonly Migration[]): number;
```

No `Pick<SqlStorage, 'exec'>` indirection needed when we already have the full `ctx`.

### 3.3 Test for transactional behavior

Add a synthetic 2-statement migration in a test-only fixture where stmt 2 is invalid SQL. Apply it once → expect throw. Re-apply on a fresh DO → expect throw again, but **without** "table already exists" from stmt 1. (Equivalently: assert `_sql_schema_migrations` has no row for the failed migration after a re-run.)

---

## 4. UserDO RPC contracts (KYA-70)

```ts
class UserDO extends DurableObject<Env> {
  // ... constructor as today (migrate via blockConcurrencyWhile + setAlarm if null) ...

  async getProfile(user_id?: string): Promise<Profile>;
  async updateProfile(patch: Record<string, unknown>, by_chat_id?: string): Promise<Profile>;
  async addChat(chat_id: string, opts?: { title?: string; last_msg_at?: number }): Promise<void>;
  async listChats(): Promise<UserChat[]>;
  async checkThrottle(): Promise<{ ok: true } | { ok: false; reason: 'rate_limited' }>;
  async alarm(): Promise<void>;
}
```

### 4.1 `getProfile`

Lazy materialize the singleton on first call:

```sql
INSERT OR IGNORE INTO profile (id, user_id, last_updated_at) VALUES (1, ?, ?);
SELECT * FROM profile WHERE id = 1;
```

`ctx.id.toString()` returns the hex DO id, not the original `user_id` we passed to `idFromName(user_id)` — there's no API to recover the name. So the first call must supply `user_id`. Signature:

```ts
type GetProfileResult =
  | { ok: true; profile: Profile }
  | { ok: false; reason: 'mismatched_user' | 'user_id_required' };

async getProfile(user_id?: string): Promise<GetProfileResult>
```

`user_id` is **required only when no `profile` row exists yet** (the lazy INSERT path). On all subsequent calls it can be omitted.

**Why Result instead of throw:** in workerd, throws across the RPC bridge leak as `unhandled rejection` warnings *before* the awaiting caller catches them — observability noise that could be mistaken for real bugs. Both failure cases here ("misrouted RPC" and "missing required arg on first call") are **expected/recoverable** failures the caller must explicitly handle, not "should never happen" panics — Result is the right shape.

Every other UserDO RPC (`addChat`, `updateProfile`) is called from a context that already has `user_id` (the WS attachment), so passing it through is cheap.

### 4.2 `updateProfile` — atomic merge

No `blockConcurrencyWhile`. Single SQL statement using SQLite's `json_patch` (RFC 7396 merge):

```sql
UPDATE profile
SET data_json       = json_patch(data_json, ?),
    last_updated_at = ?,
    last_updated_by = ?
WHERE id = 1;
SELECT * FROM profile WHERE id = 1;
```

`json_patch` semantics for `update_user_profile.updates` (per Lambda contract): top-level keys in patch replace top-level keys in `data_json`; setting a key to JSON `null` removes it. This matches the Lambda's shallow-merge behavior on UserProfileRecord.

**Concurrency:** two parallel `updateProfile` calls each issue one atomic UPDATE. SQLite serializes them at the storage layer. Both patches land in some serial order; no lost updates. The returned `Profile` reflects state immediately after that caller's UPDATE (the SELECT is part of the same handler invocation, which runs without other interleavings on `await` between two adjacent statements with no async boundary).

If we ever need cross-key invariants (e.g. "if you set X, also unset Y"), revisit. Plan 2 has none.

### 4.3 `addChat` — idempotent upsert

```sql
INSERT INTO user_chats (chat_id, title, last_msg_at, created_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(chat_id) DO UPDATE SET last_msg_at = excluded.last_msg_at;
```

Upserts `last_msg_at` so subsequent `addChat` calls (e.g. on every WS connect or every persisted `user_msg`) keep the chat list freshly sorted by recency.

**Deviation from brief:** the brief said `INSERT OR IGNORE`, but pure ignore would freeze `last_msg_at` at chat-creation time — `listChats() ORDER BY last_msg_at DESC` would then sort by the wrong signal. Upsert is the right call for this column.

### 4.4 `listChats`

```ts
return db.select().from(userChats).orderBy(desc(userChats.last_msg_at));
```

Replaces the Plan 1 stub. `db.select()` builder per Drizzle skill convention — no `db.query.*`.

### 4.5 `checkThrottle` — sliding window, two-tier internally, single error externally

```ts
async checkThrottle(): Promise<{ ok: true } | { ok: false; reason: 'rate_limited' }> {
  const now = Date.now();
  const sql = this.ctx.storage.sql;
  const minuteCount = Number(sql.exec(
    'SELECT COUNT(*) AS c FROM throttle_events WHERE ts > ?', now - 600_000,
  ).one().c);
  if (minuteCount >= 100) return { ok: false, reason: 'rate_limited' };
  const dayCount = Number(sql.exec(
    'SELECT COUNT(*) AS c FROM throttle_events WHERE ts > ?', now - 86_400_000,
  ).one().c);
  if (dayCount >= 1000) return { ok: false, reason: 'rate_limited' };
  sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now);
  return { ok: true };
}
```

- Limits `100 / 10-min`, `1000 / 24h` match the Lambda's current `LIMIT_PER_MINUTE_USER` / `LIMIT_PER_DAY_USER`.
- Single `reason: 'rate_limited'` on the wire — the per-window distinction stays internal.
- INSERT only on `ok: true`. (Don't count denied requests against the user's quota.)

### 4.6 `alarm` — daily prune

Constructor (post-migrate, inside `blockConcurrencyWhile`):
```ts
const pending = await ctx.storage.getAlarm();
if (pending === null) await ctx.storage.setAlarm(Date.now() + 86_400_000);
```

Handler:
```ts
async alarm(): Promise<void> {
  this.ctx.storage.sql.exec('DELETE FROM throttle_events WHERE ts < ?', Date.now() - 86_400_000);
  await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
}
```

Idempotent re-arm — only sets if no alarm pending.

---

## 5. ChatDO WS lifecycle (KYA-74)

### 5.1 Upgrade

Replaces the current `server.accept()` placeholder. **Hibernation-safe** via `ctx.acceptWebSocket`:

```ts
async fetch(request: Request): Promise<Response> {
  if (request.headers.get('Upgrade') !== 'websocket') {
    return new Response('expected websocket', { status: 426 });
  }
  const url = new URL(request.url);
  const userId = url.searchParams.get('user_id');
  const chatId = url.searchParams.get('chat_id');
  if (!userId || !chatId) return new Response('missing user_id/chat_id', { status: 400 });

  const { 0: client, 1: server } = new WebSocketPair();
  this.ctx.acceptWebSocket(server);
  server.serializeAttachment({ user_id: userId, chat_id: chatId });

  // Lazy chat_meta init — single atomic INSERT OR IGNORE.
  const now = Date.now();
  this.ctx.storage.sql.exec(
    `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at)
     VALUES (1, ?, ?, ?, ?)`,
    chatId, userId, now, now,
  );
  // Mirror in user's chat index (idempotent).
  await this.env.USER_DO.get(this.env.USER_DO.idFromName(userId)).addChat(chatId, { last_msg_at: now });

  return new Response(null, { status: 101, webSocket: client });
}
```

### 5.2 user_id propagation — URL-param, not header

The Worker forwards `request.raw` unchanged via `stub.fetch(c.req.raw)`. ChatDO reads `user_id` from `new URL(request.url).searchParams.get('user_id')`. **The header injection in `src/index.ts:52-54` is removed.**

Rationale: URL preservation through any `Request` clone is trivial and risk-free. Header propagation through the WS upgrade path is fragile (Sec-WebSocket-Key and friends are sensitive to clones), and any platform change could break it silently. We pick URL-param unconditionally; no ship-then-test fork.

A regression test in KYA-74 asserts that the routing layer in `src/index.ts` does **not** add an `x-user-id` header to the forwarded request. (The forwarded request must equal the inbound request, plus or minus the upgrade plumbing.) This is purely defensive — to catch a future re-introduction.

### 5.3 Hibernation contract

No instance variables. Every handler reloads `{user_id, chat_id}` from `ws.deserializeAttachment()`. ChatDO state lives in SQLite (`chat_meta`, `messages`). The constructor runs on every wake from hibernation — it must be cheap and idempotent (it already is: `applyMigrations` is a no-op when fully applied).

### 5.4 Handlers

```ts
async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void>;
async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void>;
async webSocketError(ws: WebSocket, err: unknown): Promise<void>;
```

`webSocketClose` and `webSocketError` are `console.log` / `console.error` only. No special cleanup — the WS is already detached by the runtime; no instance state to release.

---

## 6. Frame protocol & validation (`src/wire/frames.ts`)

### 6.1 Types (per master spec §6.3)

```ts
export type ClientFrame =
  | { type: 'user_msg'; turn_id: string; content: ContentBlock[] }
  | { type: 'tool_result'; turn_id: string; tool_use_id: string; content: ContentBlock[] }
  | { type: 'render_ack'; tool_use_id: string }
  | { type: 'resume'; last_seq: number };

export type ServerFrame =
  | { type: 'turn_begin'; turn_id: string; seq: number }
  | { type: 'delta'; seq: number; block: Partial<ContentBlock> }
  | { type: 'block_end'; seq: number; block: ContentBlock }
  | { type: 'tool_use'; seq: number; block: ToolUseBlock }
  | { type: 'turn_end'; turn_id: string; seq: number }
  | { type: 'error'; code: ErrorCode; message: string; turn_id?: string }
  | { type: 'pong' };

export type ErrorCode =
  | 'invalid_frame'      // parser rejection
  | 'rate_limited'       // throttle hit
  | 'unknown_chat'       // chat_meta missing & lazy init not run
  | 'not_owner'          // viewer != owner (Plan 4 sharing flow; reserved here)
  | 'internal_error';    // catch-all
```

Plan 3 will extend `ErrorCode` with LLM-loop codes (`tool_loop_exhausted`, `model_unavailable`, etc).

### 6.2 Validator — hand-rolled, no Zod

```ts
export type ParseResult<T> =
  | { ok: true; frame: T }
  | { ok: false; code: 'invalid_frame'; message: string };

export function parseClientFrame(raw: string | ArrayBuffer): ParseResult<ClientFrame>;
export function buildServerFrame(f: ServerFrame): string;
```

Hand-rolled discriminated-union check — no Zod dep (saves 8KB; frame schema is small + stable). Validator covers:
- Top-level `type` is one of 4 client frame types.
- Per-type required fields present + correct primitive type.
- `content` is an array (don't validate content blocks themselves — Plan 3's translator owns that).
- `last_seq` is a non-negative integer.

Rejection returns `{ok: false, code: 'invalid_frame', message: '<reason>'}`. ChatDO emits `{type:'error', code:'invalid_frame', message}` to the **sender only** (not broadcast).

### 6.3 Frame dispatch in ChatDO

```ts
async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
  const result = parseClientFrame(raw);
  if (!result.ok) {
    ws.send(buildServerFrame({ type: 'error', code: result.code, message: result.message }));
    return;
  }
  const { user_id, chat_id } = ws.deserializeAttachment();
  const frame = result.frame;
  switch (frame.type) {
    case 'user_msg':     return this.handleUserMsg(ws, frame, user_id, chat_id);
    case 'tool_result':  return this.handleToolResult(ws, frame, user_id);
    case 'render_ack':   return this.handleRenderAck(ws, frame);
    case 'resume':       return this.handleResume(ws, frame);
  }
}
```

---

## 7. Persistence invariants

| Invariant | Mechanism |
|---|---|
| `seq` monotonic per chat, no gaps from concurrent writers | Single-statement `INSERT … VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0)+1, …)` — atomic at storage layer. No window for interleaving. |
| `chat_meta` singleton init under racing connects | Single-statement `INSERT OR IGNORE INTO chat_meta (id=1, …)`. SQLite UNIQUE on PK serializes; second caller no-ops. |
| `turn_id` dedup for `user_msg` retries | `messages.turn_id` UNIQUE (non-partial — SQLite `ON CONFLICT` requires it; NULLs distinct so assistant rows coexist freely). ChatDO uses `INSERT … ON CONFLICT(turn_id) DO NOTHING RETURNING seq, content_json`. If a row is returned, this was a fresh insert — broadcast `block_end`. If no row returned (dedup hit), `SELECT seq, content_json FROM messages WHERE turn_id = ?` and emit `block_end` only to the **sender** (so the retrying client confirms its message landed earlier). Other windows already saw it the first time. |
| `profile.data_json` shallow-merge under concurrent updaters | Single-statement `UPDATE profile SET data_json = json_patch(data_json, ?) WHERE id = 1` — atomic. Two callers' patches serialize; both land. |
| Migrations atomic per migration | `ctx.storage.transaction` wraps each migration's body + tracking-table INSERT. Failure rolls back partial schema changes. |
| Broadcast semantics | `ctx.getWebSockets()` enumerates all attached WSes for this chat. `block_end` emitted to **all attached WSes including sender** (sender uses it to confirm landing + sync `seq`). |
| Resume cursor monotonic | `SELECT * FROM messages WHERE seq > ? ORDER BY seq` then per row emit `block_end`, finally `turn_end` with the highest seq. |
| `render_ack` persistence | Synthesize a user-role `messages` row with content `[{type:'tool_result', tool_use_id, content:[{type:'text', text:'displayed'}]}]`. `turn_id` is NULL. No broadcast (the ack is for the LLM's history, not other windows). |
| `tool_result` persistence (Plan 2 has no LLM) | Persist as user-role `messages` row, content = the frame's content blocks. `turn_id` is the frame's `turn_id`. No broadcast. Plan 3's tool loop reads it from history naturally on the next `user_msg`. |
| `chat_meta.last_msg_at` reflects most recent persisted message | Every `messages` INSERT path (in `handleUserMsg`, `handleToolResult`, `handleRenderAck`) follows with `UPDATE chat_meta SET last_msg_at = ? WHERE id = 1`. Single statement, atomic. |
| `user_chats.last_msg_at` reflects most recent persisted message | Same handlers also call `env.USER_DO.get(idFromName(user_id)).addChat(chat_id, { last_msg_at: now })` (the upsert from §4.3). One cross-DO RPC per persisted message — same cost as the throttle check; piggyback on the same handler. |

---

## 8. Throttle flow

### 8.1 Two-tier enforcement

**HTTP path (Worker):**
```
// Per master spec §10: throttle EVERYTHING under /chat/*, including the WS upgrade.
// (Earlier draft excluded the upgrade for reconnect-UX reasons; flagged in code
// review as a deviation from the spec, reverted in commit <fix-throttle-ws>.)
Worker.app.use('/chat/*', async (c, next) => {
  const userId = requireUserId(new URL(c.req.url));
  const result = await c.env.USER_DO.get(c.env.USER_DO.idFromName(userId)).checkThrottle();
  if (!result.ok) return c.text('rate_limited', 429);
  return next();
});
```

**WS path (ChatDO, in `handleUserMsg`):**
```ts
async handleUserMsg(ws, frame, user_id, chat_id) {
  const result = await this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id)).checkThrottle();
  if (!result.ok) {
    ws.send(buildServerFrame({
      type: 'error', code: 'rate_limited',
      message: 'too many requests', turn_id: frame.turn_id,
    }));
    return;
  }
  // ... persist + broadcast ...
}
```

### 8.2 Frame-level exemptions

| Frame | Throttled? | Why |
|---|---|---|
| `user_msg` | Yes | Real turn — counts. |
| `tool_result` | No | Forced by client in response to a `tool_use` we emitted; throttling here breaks tool-loop semantics in Plan 3. |
| `render_ack` | No | Display ack — no compute cost. |
| `resume` | No | Read-only replay. |

### 8.3 Cost

Throttle adds ~5ms cross-DO RPC per `user_msg`. Negligible vs LLM latency (Plan 3+). For HTTP control endpoints (e.g. `/chat/list`), one extra RPC per request — also fine.

---

## 9. Test strategy

WebSocket handshake + message exchange via `SELF.fetch` is unreliable in `vitest-pool-workers` (Phase 3 reviewer flagged). Strategy splits by what's being tested:

### 9.1 Direct DO inspection — `runInDurableObject`

For all non-handshake assertions:
```ts
await runInDurableObject(stub, async (instance, ctx) => {
  // Construct a synthetic WS pair, attach manually:
  const { 0: client, 1: server } = new WebSocketPair();
  server.serializeAttachment({ user_id: 'u-1', chat_id: 'c-1' });
  // Drive the handler directly:
  await instance.webSocketMessage(server, JSON.stringify({ type: 'user_msg', ... }));
  // Assert via ctx.storage.sql or via spy on server.send.
});
```

Use this for: persistence assertions, `seq` monotonicity, broadcast count, `turn_id` dedup, frame parsing, throttle outcomes, resume replay.

### 9.2 Handshake survival — minimal `SELF.fetch`

One test only: `GET /chat?user_id=u-1&chat_id=c-1` with `Upgrade: websocket` returns 101. Asserts the routing layer's WS upgrade end-to-end. Does NOT exchange frames over the resulting WS (that's §9.1's job).

### 9.3 Concurrency

- Two parallel `updateProfile` RPCs with disjoint patches → both land (read final `data_json`, assert both keys present).
- Two parallel WS-connect simulations on a fresh chat (drive `ChatDO.fetch` twice via `runInDurableObject`) → exactly one `chat_meta` row (id=1), `addChat` called twice (idempotent — verify via `user_chats` row state, not call count).
- 100 sequential `checkThrottle` then 1 more → assert 101st returns `ok:false`.
- 1000 (mocked time-spread) → assert 1001st returns `ok:false` with day-window logic exercised.

### 9.4 Hibernation

Skip explicit hibernation testing — the runtime contract is documented and brittle to test. Trust the constructor-runs-on-wake model. Compensate via a code-review checklist: ChatDO and UserDO classes have **no instance variables** beyond `ctx` and `env` (provided by the base class). If a hibernation bug ever ships, write the regression test then.

### 9.5 Migration transaction

KYA-82 test: install a 2-statement test fixture migration where stmt 2 throws. Apply → expect throw. Inspect schema via `sqlite_master` → assert stmt 1's table is NOT present. Re-apply (still throws) → assert no "already exists" error from a successful first half.

---

## 10. Branch + delivery

- **Spec branch:** `rohan/cf-data-layer-spec` off `rohan/cf-foundation` (this doc + the plan land here).
- **Implementation branch:** `rohan/cf-data-layer` off `main` **after** Plan 1 PR merges, with this spec + plan rebased forward.
- **Order of commits in the implementation branch:**
  1. KYA-83 (tighten `SqlExec` type) — one commit, smallest blast radius.
  2. KYA-82 (transactional migration runner) — one commit + the new fixture test.
  3. Migration `0001_messages_turn_id.sql` (schema delta from §2) — one commit.
  4. KYA-70 (UserDO core) — bite-sized commits per RPC method.
  5. KYA-74 (ChatDO WS skeleton) — bite-sized commits per handler.
- **One PR at the end.**

---

## 11. Open questions / deferred decisions

1. **`getProfile` user_id source.** Spec calls for either `setUserId` RPC or `user_id?` parameter on first call. Plan 2 default: parameter on `getProfile(user_id?)`, required only when no row exists yet. Reconsider in Plan 3 if profile RPCs become hot.
2. **Throttle limits configurability.** Hard-coded `100 / 1000` matches Lambda. If we want runtime-tunable, move to `KV_CONFIG`. Plan 4 owns `KV_CONFIG` rollout.
3. **`json_patch` SQLite version availability.** DO SQLite is recent enough (>= 3.38, json1 always linked) — confirmed in spec assumption. If a constraint-test reveals it missing, fall back to a single read-then-write under `blockConcurrencyWhile` — costs a bit but works. Verify in KYA-70 first task (single SELECT json_patch test).
4. **`tool_result` persistence shape pre-LLM.** §7 says "persist as user-role messages row, no broadcast". Plan 3 may want a different content-block shape (e.g. wrapping in an Anthropic-style `ToolResultBlock` envelope). Coordinate at Plan 3 spec time. For Plan 2: store the frame's `content` blocks verbatim — Plan 3 can re-shape on read if needed.

---

## 12. Cross-references

- Plan 1 spec sections still authoritative: §3 (architecture), §4 (bindings), §6.5 (content blocks), §13 (dev/deploy).
- Plan 1 doc: `docs/superpowers/plans/2026-05-01-foundation.md`.
- Plan 2 brief (superseded by this spec for design intent; brief stays as the original scope record): `docs/superpowers/plans/2026-05-02-data-layer-brief.md`.
- Plan 2 implementation plan (will land alongside): `docs/superpowers/plans/2026-05-02-data-layer.md`.
- Drizzle skill: `.agents/skills/drizzle/SKILL.md`. Reminder: `db.select()` builder only, no `db.query.*`.
- Lambda contract being preserved: `docs/reference/lambda-frontend-integration.md` §3 (tool surface), §4 (render-tool ack), §6 (state slots).
