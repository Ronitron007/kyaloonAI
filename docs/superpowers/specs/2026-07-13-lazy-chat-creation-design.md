# Lazy Chat Creation — Decouple Chat Creation from WS Connect

**Date:** 2026-07-13
**Status:** Final proposal, ready for implementation planning
**Repo:** `kyaloonAI`
**Scope:** Make the `/chat` WebSocket connect side-effect-free. A `chat_meta` row, UserDO chat-index entry, and `KV_SHARES` mapping are created on the first `user_msg`, not on WS connect.
**Supersedes:** §6.2 ("Chat creation — lazy on first WS connect") and the connect-time half of §9 (KV_SHARES write timing) of `2026-05-01-cloudflare-migration-design.md`. Those sections are authoritative except where this doc overrides them; update them in the same commit (see §9 below).
**Motivating investigation:** `docs/audits/` cold-start latency work — first user message measured at 8–10s vs 2–3s for subsequent messages; ~3.5s of that is cold WS connect + DO instantiation. This spec is step 1 of a larger cold-start effort: it removes the correctness blocker that prevents the frontend from safely pre-connecting the socket while the user is still typing.

---

## 1. Executive Summary

Today a WebSocket connect to an unknown `chat_id` **creates the chat**: `ChatDO.fetch` inserts the `chat_meta` row, writes `KV_SHARES` for temp users, and mirrors the chat into the user's UserDO index (`src/durable-objects/chat.ts:102-133`). Connect is a write.

That coupling blocks the highest-value cold-start fix: **pre-connecting the WS when the user opens the chat drawer** (before they have typed or sent anything), so the ~3.5s of TCP/TLS/upgrade + cold-DO instantiation + migrations is paid under "typing time" instead of after the send. If connect creates a chat, every drawer-open that is never used litters an empty chat into the user's history list, the KV index, and a permanently-provisioned DO.

This spec makes connect **read-only at the application level**. The chat comes into existence when the first `user_msg` arrives ("claim-on-first-write"). After this change, a pre-connected-but-never-used `chat_id` leaves behind only an empty, materialized Durable Object (constructor ran, migrations applied, zero chat rows) — invisible in every user-facing surface and effectively free.

**This spec does NOT include:**

- Frontend pre-connect, draft `chat_id` handling, or any RealDose change. (Separate follow-up; this Worker change is its prerequisite.)
- The `getAccess` pre-RPC fold or non-blocking index/KV writes ("connect-path trims"). (Deliberately deferred to keep this increment small.)
- LLM prefix-cache prewarm, RAG latency, or answer-length work.

**Platform note (why connect can't be *fully* free).** `env.CHAT_DO.idFromName(chat_id)` maps any string to a DO address; the first `.fetch()` to that address materializes the instance on demand — constructor runs, migrations apply, empty SQLite attaches. That instantiation is unavoidable and is *exactly* the cold work pre-connect wants to pay early. What this spec defers is only the **application-level** existence of a chat (the `chat_meta` row + index + KV mapping), not the DO instance.

---

## 2. Current Behavior (as-is)

### 2.1 Connect path — `ChatDO.fetch` (`src/durable-objects/chat.ts:86-149`)

On WS upgrade, after validating `user_id`/`chat_id`:

1. `store.getMeta()`; if `undefined`:
   - `store.initChatMeta(chat_id, userId, now)` — INSERT the singleton `chat_meta` row (`id=1`).
   - if `isTempUser(userId)`: `await KV_SHARES.put(chatId, userId)`.
   - re-read `meta`.
2. Owner guard: reject `403 not_owner` if `meta.owner_user_id !== userId && !isTempUser(meta.owner_user_id)`.
3. `acceptWebSocket(server)` + `serializeAttachment({ user_id, chat_id })`.
4. If `meta.owner_user_id === userId`: `await USER_DO.get(userId).addChat(chatId, { last_msg_at: now })` — **the connect-time recency bump**.
5. Optional `announce_chat_meta` frame (fork flow only).
6. Return `101`.

### 2.2 Message path — `handleUserMsg` (`src/durable-objects/chat.ts:377-456`)

`ensureOwnerForMutation` (`chat.ts:318-342`) runs first for `user_msg`/`tool_result`/`render_ack`: if `getMeta() === undefined` it emits `error{code:'unknown_chat'}` and returns false — **so today a `user_msg` can never be the thing that creates the chat, because connect already did.** On success `handleUserMsg` persists the user message, creates a pending turn run, calls `updateLastMessageAt(now)` + `addChat(chatId, { last_msg_at, title? })`, broadcasts `block_end`, and sets the alarm.

### 2.3 The litter (documented, now being removed)

Master spec §6.2 line 204 explicitly accepts: *"Empty chats (WS opened, no message sent) appear in user list."* That was fine when connect only happened at send-time. It is not fine once the frontend pre-connects on drawer-open. This spec eliminates that behavior.

---

## 3. Target Behavior (to-be)

### 3.1 Connect path — side-effect-free

`ChatDO.fetch` when `meta === undefined`:

- **Do NOT** `initChatMeta`.
- **Do NOT** `KV_SHARES.put`.
- **Do NOT** `addChat`.
- Still `acceptWebSocket(server)` + `serializeAttachment({ user_id, chat_id })` and return `101`.

`ChatDO.fetch` when `meta` exists (an established chat being reopened):

- Owner guard unchanged: `403 not_owner` for a non-owner of a non-temp-owned chat.
- **Drop the connect-time `addChat` recency bump** (step 4 above). Reopening a chat to read it no longer reorders it in the history list. Recency is driven solely by `user_msg` (`chat.ts:441`), which already writes `last_msg_at`.
- `announce_chat_meta` fork path unchanged.

Net: connect performs zero writes for both the new-chat and reopen cases.

### 3.2 Claim-on-first-write — `handleUserMsg` only

`user_msg` is the **only** frame that may create (claim) a chat. In `handleUserMsg`, before the existing throttle/persist logic, if `getMeta() === undefined`:

1. `store.initChatMeta(chat_id, att.user_id, now)` — claims the chat; `att.user_id` is the socket's attachment identity, the same value used everywhere else in the handler.
2. if `isTempUser(att.user_id)`: `await KV_SHARES.put(chat_id, att.user_id)`.

Then proceed with the existing flow unchanged (throttle → `insertUserMessage` → `createPendingTurnRun` → `updateLastMessageAt` → `addChat` → broadcast → `setAlarm`). The existing connect-time behavior is thus reproduced at first-message-time, minus the litter for chats that never receive a message.

`ensureOwnerForMutation` is **not** the claim site. It keeps its current semantics: for `tool_result` and `render_ack`, `getMeta() === undefined` remains an `error{code:'unknown_chat'}`. Rationale: both frames presuppose a prior turn (a pending tool / a rendered card), which presupposes the chat already exists. A metaless chat receiving them is a protocol violation and must stay a loud error, not silently mint a chat owned by whoever sent a stray frame.

Ordering subtlety: `webSocketMessage` calls `ensureOwnerForMutation` *before* dispatching to `handleUserMsg` (`chat.ts:307`). For `user_msg` on a metaless chat, `ensureOwnerForMutation` currently returns false and short-circuits. This must change so `user_msg` reaches its claim logic. See §5.

### 3.3 `resume` on a metaless chat

Unchanged and already correct: `handleResume` (`chat.ts:344-375`) reads `replayAfter(last_seq)` (empty), collects internal tool-use ids (empty), and emits the `turn_end` sentinel. No meta required, no claim, no writes. A pre-connected socket's opening `resume{last_seq:0}` handshake works against a metaless chat exactly as it does today against a freshly-created one.

---

## 4. Data Flow

### 4.1 Pre-connect, never used (the case this enables)

```
drawer open → client mints chat_id → wss /chat?chat_id=NEW&user_id=Y
  Worker.fetch → routeChatWebSocket → getAccess(Y)  → {kind:'missing'} → stub.fetch(req)
  ChatDO.fetch: acceptWebSocket + serializeAttachment + 101   [NO writes]
  client → resume{last_seq:0}
  ChatDO.handleResume: replay ∅ → turn_end sentinel
  (user closes drawer without sending)
Result: empty materialized DO. No chat_meta, no user-index row, no KV key. Invisible.
```

### 4.2 Pre-connect, then used (the normal path)

```
... connect + resume as above (metaless) ...
  client → user_msg{turn_id, content}
  ChatDO.webSocketMessage → ensureOwnerForMutation (see §5) → handleUserMsg:
    getMeta()===undefined → initChatMeta(chat_id, Y, now)     [CLAIM]
                          → if temp: KV_SHARES.put            [CLAIM]
    → throttle → insertUserMessage → createPendingTurnRun
    → updateLastMessageAt → addChat(chat_id,{last_msg_at,title})   [index entry appears now]
    → broadcast block_end → setAlarm
Result: chat exists exactly as a today-created chat would, first message onward.
```

### 4.3 Concurrent claim race

DOs are single-threaded per event. If two sockets on the same fresh `chat_id` each send a `user_msg`:

- First `user_msg` runs `initChatMeta` → sets `owner_user_id`. `initChatMeta` uses `onConflictDoNothing({target: id})` (`chat-store.ts:67-79`), so it is idempotent on the singleton row.
- Second `user_msg`: `getMeta()` now returns the row. If its socket's `user_id` matches the owner (or the owner is temp), it proceeds; otherwise `ensureOwnerForMutation` returns `not_owner`. Identical trust model to today — claim simply moves from first-connect to first-write. `chat_id`s are client-minted UUIDs; the trust boundary is the proxy (invariant §7), unchanged.

---

## 5. `ensureOwnerForMutation` change

The one non-mechanical edit. Today (`chat.ts:318-342`): metaless → `error{unknown_chat}` → false, for all mutation frames. Target: `user_msg` must pass through to `handleUserMsg` when metaless (so it can claim), while `tool_result`/`render_ack` must still error.

Chosen approach — **make the guard frame-type aware** rather than duplicating meta checks in each handler:

- `webSocketMessage` already knows `frame.type` (`chat.ts:310`). Gate the call: run the existing `ensureOwnerForMutation` for `tool_result`/`render_ack` (metaless → `unknown_chat`, unchanged). For `user_msg`, **skip the metaless-rejection** but still enforce the **owner mismatch** check when meta *does* exist (a `user_msg` from a non-owner to an established owned chat must still be `not_owner`).

Concretely, `ensureOwnerForMutation` gains an "allow metaless" branch used only on the `user_msg` path:

- `getMeta() === undefined`:
  - caller is `user_msg` → return `true` (claim happens downstream in `handleUserMsg`).
  - caller is `tool_result`/`render_ack` → `error{unknown_chat}`, return `false` (unchanged).
- `getMeta()` defined → existing owner check for all frame types (unchanged).

Implementation may pass the frame type (or a boolean `allowMetaless`) into `ensureOwnerForMutation`, or split the metaless-vs-owner checks across call sites — an implementation choice for the plan, provided the truth table in §6 holds. Keep the logic in one function; do not scatter meta checks.

---

## 6. Truth Table (the contract tests must encode)

| Frame | `chat_meta` state | Sender vs owner | Result |
|---|---|---|---|
| connect (`fetch`) | none | — | 101, **no writes**, no meta |
| connect (`fetch`) | exists, owned | sender = owner | 101, **no recency bump** |
| connect (`fetch`) | exists, private | sender ≠ owner, owner not temp | 403 `not_owner` (unchanged) |
| connect (`fetch`) | exists, temp-owned | sender ≠ owner | 101 (shared-read; unchanged) |
| `resume` | none | — | replay ∅ + `turn_end` sentinel, no writes |
| `user_msg` | none | — | **claim** (initChatMeta + KV if temp) → normal turn |
| `user_msg` | exists, owned | sender = owner | normal turn (unchanged) |
| `user_msg` | exists, owned | sender ≠ owner | `error{not_owner}` (unchanged) |
| `tool_result` | none | — | `error{unknown_chat}` (unchanged) |
| `render_ack` | none | — | `error{unknown_chat}` (unchanged; handler no-ops on no waiting run) |

Behavioral deltas vs today: rows 2 (no recency bump on reopen) and 6 (claim moved to first `user_msg`). Everything else is invariant.

---

## 7. Ripple Effects (verified no-change)

- **`routeChatWebSocket` (`src/index.ts:187-216`).** `getAccess` on a metaless chat already returns `{kind:'missing'}`, routed to `stub.fetch` (`index.ts:195-197`). No change. (The redundant `getAccess` round trip is a known cost — deferred trim, not this spec.)
- **Fork / sharing flow (`cloneInto`, `loadFromClone`).** Creates `chat_meta` explicitly via `loadFromClone` (`chat-store.ts:112-132`), independent of connect-time init. Untouched.
- **`getHistory` / `getTitle` / `getAccess`.** Already handle `meta === undefined` (`chat.ts:159-199`). Untouched.
- **Throttle middleware (`index.ts:233-238`).** Runs on the upgrade via a UserDO RPC; independent of ChatDO meta. Pre-connect will consume one throttle event per connect — acceptable against 100/10min (see §8). Untouched here.
- **Master spec §6.2 / §9.** Superseded text; must be updated in-commit (invariant §1: spec is authoritative, no drift).

---

## 8. Risks & Mitigations

1. **Ownership claim moves from first-connect to first-write.** A different user connected to the same unclaimed id could claim it first by sending first. Same as today's "first INSERT wins" race, one step later in the lifecycle. Cross-check the reasoning in `docs/chat-failure-points/G1-spoofed-userid-profile-corruption.md`, `G2-mismatched-userid-silent-degrade.md`, and `A7-unvalidated-ws-attachment.md` — they assume connect-time claiming; confirm their conclusions still hold under write-time claiming (they should: the attachment `user_id` is the claim identity in both cases, and the proxy is the trust boundary either way).
2. **Recency-bump removal is user-visible.** Reopening an old chat to read no longer floats it to the top of history. Assessed as *correct* (read ≠ activity, matches mainstream chat UX), but it is a product decision — called out explicitly so it is a choice, not an accident. Reversible in one line if product disagrees.
3. **Throttle consumption by pre-connect (future).** When the frontend pre-connects, each drawer-open spends a throttle event even if unused. Bound is generous (100/10min); note it here so the frontend follow-up sizes it. Not addressed in this spec.
4. **Empty materialized DOs from pre-connect (future).** A never-used pre-connect leaves an empty DO (migrations ran, no rows). Storage-only cost, hibernates. No cleanup path today (`/chat/delete` is a placeholder, `index.ts:267`); acceptable — an empty SQLite DO is effectively free and indistinguishable from a warmed cache.

---

## 9. Documentation Updates (same commit)

Master spec `2026-05-01-cloudflare-migration-design.md`:

- **§6.2** — rewrite "Chat creation — lazy on first WS connect" → "lazy on first `user_msg`". Update the pseudocode: connect does `acceptWebSocket` + `serializeAttachment` only; move the `INSERT chat_meta` + `addChat` into the `user_msg` handler. Delete the idempotency line "Empty chats (WS opened, no message sent) appear in user list" (line 204) and replace with the new invariant: *connect creates nothing; empty pre-connected chats leave only a materialized DO, invisible to all user surfaces.*
- **§9** — note that the `KV_SHARES[chat_id] = temp-user_id` write for the primary (non-fork) path moves from connect to first `user_msg`. The fork path (`cloneInto`) is unchanged.
- **§6.1 endpoint table** (line 172) — update the `/chat` row note from "Lazy-creates the chat on first connect (see §6.2)" to "first `user_msg`".

`CLAUDE.md` TL;DR diagram — the "lazy chat_meta init if first connect" annotation on `ChatDO.fetch` becomes "first `user_msg`". One-line edit.

---

## 10. Testing

Extend `src/durable-objects/__tests__` ChatDO coverage. Update existing tests that assert meta-exists-after-connect; add:

1. **Metaless connect is write-free.** Connect a fresh `chat_id`; assert `getMeta() === undefined`, no UserDO index row (`listChats` excludes it), no `KV_SHARES` key. Assert 101 returned.
2. **Metaless resume.** After metaless connect, send `resume{last_seq:0}`; assert replay emits only the `turn_end` sentinel and still no meta/index/KV writes.
3. **Claim on first `user_msg`.** Send `user_msg`; assert `chat_meta` now exists with `owner_user_id === attachment user`, index row present, and (temp user) `KV_SHARES` key written. Assert normal turn proceeds (pending run + alarm).
4. **Temp vs non-temp KV timing.** Parameterize claim test: non-temp user writes no KV key; `temp-` user writes exactly one, at claim time not connect time.
5. **Second-user claim race.** User A connects+claims via `user_msg`; User B (different `user_id`) connects to same id and sends `user_msg` → `error{not_owner}`. Order-swap variant: B claims first → A gets `not_owner`.
6. **`tool_result` / `render_ack` on metaless chat.** Each → `error{unknown_chat}`; assert no meta created.
7. **No recency bump on reopen.** Create+message a chat (T0), disconnect; later connect again (no message) → assert index `last_msg_at` unchanged from T0.
8. **Owner mismatch on established chat.** `user_msg` from non-owner to an existing owned chat → `not_owner` (regression guard for §5's owner branch).

Full suite `pnpm test` + `pnpm typecheck` green before commit (invariant §5).

---

## 11. Out of Scope (explicit)

- Frontend pre-connect, draft `chat_id` lifecycle, auth-change handling on the draft — separate RealDose spec, gated on this landing.
- `getAccess` pre-RPC fold; non-blocking `addChat`/`KV_SHARES` on the connect path — "connect-path trims", deferred by decision.
- Throttle re-sizing for pre-connect load.
- Any LLM/RAG/answer-length latency work.

---

## 12. Open Questions

- None blocking. Recency-bump removal (§8.2) is a product call flagged for awareness, not a blocker — default is to remove it.
