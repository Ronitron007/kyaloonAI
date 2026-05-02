# Plan 2 — Data Layer (Brief)

> **STATUS: BRIEF** — not yet a full executable plan. Promote to full plan after KYA-69 PR merges. Format-of-record: see `2026-05-01-foundation.md` for the full-plan shape (TDD-style bite-sized steps).

**Goal:** Echo-chat works end-to-end with real persistence + reconnect-resume. No LLM yet. Two windows on same chat resume independently. Everything that touches DO state from a real handler is exercised.

**Spec sections:** §5.1 (messages, chat_meta), §5.2 (profile, user_chats, throttle_events), §6.2 (lazy chat init), §6.3 (WS frames), §6.4 (reconnect), §10 (throttle), §11 (PITR).

**Tickets in this plan:**
- [KYA-70](https://linear.app/kyaloon/issue/KYA-70) — Phase 4: UserDO core (profile, chat index, throttle)
- [KYA-74](https://linear.app/kyaloon/issue/KYA-74) — Phase 5: ChatDO WS skeleton + lazy chat init
- [KYA-82](https://linear.app/kyaloon/issue/KYA-82) — Wrap `applyMigrations` in DO storage transaction
- [KYA-83](https://linear.app/kyaloon/issue/KYA-83) — Tighten `SqlExec` to `Pick<SqlStorage, 'exec'>`

**Depends on:** Plan 1 merged (foundation = KYA-72 + KYA-73 + KYA-69). Branch off `main` post-merge: `rohan/cf-data-layer`.

**Order:** KYA-82 + KYA-83 first (one commit each — they touch the migration runner; do them before any second migration ships) → KYA-70 → KYA-74. Two windows of work cleanly separable.

---

## Deliverables by ticket

### KYA-82: transactional migration runner (do first)
- Modify `src/database/migrate.ts:applyMigrations` to take `ctx: DurableObjectState` (or at least `ctx.storage`) instead of just `sql`.
- Wrap each migration's body + the tracking-table INSERT in `ctx.storage.transaction(...)`.
- Update both DO constructors (`chat.ts`, `user.ts`) to pass `ctx` through.
- New test: synthetic 2-statement migration where stmt 2 is invalid; assert that re-running from a fresh DO does NOT fail with "table already exists" (i.e., stmt 1 was rolled back).

### KYA-83: tighten SqlExec type
- Replace hand-rolled `SqlExec` type in `migrate.ts` with the real `SqlStorage` from `worker-configuration.d.ts`.
- Likely just `Pick<SqlStorage, 'exec'>` if the runner only uses `.exec()`. If KYA-82's signature change pulls in `ctx.storage`, this collapses naturally.
- Test surface unchanged.

### KYA-70: UserDO core
- RPC methods on `src/durable-objects/user.ts`:
  - `getProfile(): Profile` — returns the singleton profile row, INSERT OR IGNORE if missing.
  - `updateProfile(patch): Profile` — RMW under `ctx.blockConcurrencyWhile` (because two ChatDOs can RPC concurrently). Merges patch into `data_json`, bumps `last_updated_at`.
  - `addChat(chat_id, title?, last_msg_at): void` — INSERT OR IGNORE into `user_chats`.
  - `listChats(): UserChat[]` — `db.select().from(userChats).orderBy(desc(userChats.last_msg_at))`. Replaces the Phase 3 stub.
  - `checkThrottle(): { ok: boolean, reason?: string }` — sliding window: count `throttle_events` rows in last 10 min and last 24 h; if either window exceeds limit (100/10-min, 1000/day), return `ok: false`. On `ok: true`, INSERT a new `throttle_events` row with `ts: Date.now()`.
- Daily prune alarm: `setAlarm(now + 24h)` from constructor (idempotent — only set if no alarm pending). `alarm()` handler runs `DELETE FROM throttle_events WHERE ts < now - 86400000` then re-arms.
- Tests:
  - Each RPC method has at least one test using `runInDurableObject`.
  - Concurrency test: two parallel `updateProfile` calls don't lose updates (proves `blockConcurrencyWhile`).
  - Throttle test: 100 inserts in <10 min triggers `ok: false`; 1000 in <24h triggers same.
  - Alarm test: simulate alarm fire, verify rows older than 24h are deleted.

### KYA-74: ChatDO WS skeleton + lazy chat init
- Replace `server.accept()` placeholder in `src/durable-objects/chat.ts` with `ctx.acceptWebSocket(server)` — hibernation-safe.
- `ws.serializeAttachment({ user_id, chat_id })` on connect (read user_id from forwarded `x-user-id` header per Phase 5 reviewer note).
- Lazy chat_meta init on first connect:
  - SELECT chat_meta WHERE id=1.
  - If no row: INSERT chat_meta with chat_id (from URL) + owner_user_id (from x-user-id header) + created_at + last_msg_at.
  - RPC `env.USER_DO.get(idFromName(user_id)).addChat(chat_id, ...)` — idempotent INSERT OR IGNORE in user_chats.
- `webSocketMessage(ws, frame)` handler:
  - Parse + validate frame against `src/wire/frames.ts` discriminated union; reject unknowns with `{type:'error', code:'invalid_frame', ...}`.
  - On `{type: 'user_msg', turn_id, content}`: persist a `messages` row with `seq = MAX(seq)+1`, `role: 'user'`, `content_json: JSON.stringify(content)`, `created_at`. Emit `{type:'block_end', seq, block: {role:'user', content}}` back to ALL connected WS for this chat (broadcast).
  - On `{type: 'resume', last_seq}`: SELECT messages WHERE seq > last_seq ORDER BY seq; for each, emit `{type:'block_end', seq, block: {role, content}}`. Then emit `{type:'turn_end', seq}`.
  - On `{type: 'render_ack', tool_use_id}`: persist as a synthetic user-role tool_result message; do NOT call any LLM (no LLM yet anyway).
  - **No LLM call yet** — that's Plan 3.
- `webSocketClose(ws, code, reason, wasClean)`: log it. No special cleanup needed.
- New file: `src/wire/frames.ts` — discriminated union types per spec §6.3, plus a Zod (or hand-rolled) validator.
- Tests:
  - Connect → send user_msg → assert it persists with seq=1 and emits block_end.
  - Two simultaneous WS connections to the same DO: send from each, both see all messages (broadcast).
  - Disconnect → reconnect with `{type:'resume', last_seq: N}` → replays missed messages.
  - Hibernation verification: assert no instance vars survive across messages (use `runInDurableObject` to inspect, or send-disconnect-reconnect and check `this.x === undefined`).
  - Lazy init: first connect creates chat_meta row; second connect finds it.
  - UserDO.addChat is called once on first connect (verify via spy or by checking user_chats afterward).
  - Unknown frame type → error frame back to sender.

---

## Cross-cutting concerns

- **Branch hygiene:** new branch `rohan/cf-data-layer` off main after Plan 1 merges. All KYA-82, KYA-83, KYA-70, KYA-74 commits land on this branch. One PR at the end.
- **Tests pool:** vitest workers pool already wired (Plan 1). Use `runInDurableObject` for direct DO inspection; `SELF.fetch` only for HTTP control endpoints (don't try WS via SELF — Phase 3 reviewer flagged this is unreliable).
- **Drizzle skill:** now installed at `.agents/skills/drizzle/SKILL.md` (committed in `396c7d8`). Spawned agents will find it. Conventions: `db.select()` builder only, plural snake_case, `$inferSelect`/`$inferInsert`.
- **WS broadcast:** ChatDO needs to enumerate all attached WSes to broadcast. Use `ctx.getWebSockets()` (returns `WebSocket[]` of attached, hibernation-safe).
- **Frames file:** put it in `src/wire/frames.ts`. Both ChatDO (parsing inbound, building outbound) and Plan 3's tool loop (also building outbound deltas) will import from here. Single source of truth.

---

## Open questions / risks

1. **Header propagation for `x-user-id`** — Phase 3 added `new Request(c.req.raw, { headers: ... })` to inject it. Need to verify the WS upgrade preserves Sec-WebSocket-Key etc. through the clone. Phase 5 reviewer flagged. If broken, swap to URL-param-based or a bound subdomain pattern.
2. **`MAX(seq)+1` race** — DO is single-threaded, so `SELECT MAX + INSERT` within one handler is safe without explicit locking. Confirm: no `await` between SELECT and INSERT (otherwise a second handler could interleave). Document the constraint in code.
3. **Throttle: where to enforce 4xx?** — Worker layer (before forwarding) or in ChatDO `webSocketMessage` (after upgrade)? Spec leans Worker for HTTP, but WS already-connected throttling is more naturally in DO. Decision needed.
4. **chat_meta singleton init race** — if two WS connect simultaneously to a never-touched DO, both might try to INSERT id=1. SQLite UNIQUE constraint handles it, but the second one needs to swallow the conflict. Use `INSERT OR IGNORE`.
5. **Daily alarm + multiple users** — each UserDO has its own alarm. Fine. Just confirm alarms don't pile up if the constructor re-arms idempotently (only set if `getAlarm()` returns null).

---

## Out of scope for Plan 2

- LLM calls of any kind (Plan 3).
- Tool dispatch (Plan 3).
- Streaming token deltas (Plan 3 — we just emit `block_end` with full content here).
- RAG, sharing, observability helper, debugger (Plan 4).
- Any frontend changes.

---

## Promotion criteria — when to turn this into a full plan

- KYA-69 PR merged + reviewed clean.
- Any newly discovered platform constraints from Plan 1 retro incorporated (e.g., the workers-types cleanup, the seq-index dedup, etc).
- AI binding strategy for tests confirmed (Plan 1 used `remoteBindings: false` — fine for Plans 1-2, may need real auth in Plan 3 when LLM calls land).
