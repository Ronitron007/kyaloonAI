# Dispatch — Clone idempotency fix (PR #16 review item A)

- **Date:** 2026-06-02
- **Branch:** rohan/rag-onboarding-orchestrator
- **Model:** opus
- **Mode:** background, main working tree (files disjoint from concurrent heuristic work)
- **Source finding:** wf_4850daa3-5b2 CONSOLIDATED-REPORT.md, Theme A (3/3 confirmed ×3 dimensions)
- **Approach chosen by user:** deterministic fork id keyed on (viewer_user_id, source_chat_id); turn the dead `target_exists` guard into a live idempotency arbiter. Orphan-cleanup + last_msg_at sort = OUT OF SCOPE (separate pending decisions).

## Full prompt

(see Agent dispatch in conversation — identical to below)

---

You are fixing a confirmed HIGH-severity bug on branch `rohan/rag-onboarding-orchestrator` in /Users/rohanmalik/kyaloonAI (TypeScript Cloudflare Workers + Durable Objects backend, Drizzle ORM, Vitest with @cloudflare/vitest-pool-workers, pnpm).

### The bug: temp-chat cloning is not idempotent
Two code paths clone a temp chat into a signed-in user, each minting a **fresh random UUID** as the destination chat_id every call:
- `handleChatAssociate` → `cloneTempChat` → `cloneInto(newUserId, createChatId())` in `src/index.ts`
- `routeChatWebSocket` → `cloneInto(userId, createChatId())` in `src/index.ts`

The only idempotency guard is `ChatStore.loadFromClone` (`src/database/chat-store.ts:113`): `if (this.getMeta() !== undefined) return false;`. Because the destination id is always a NEW random UUID, the destination DO never has meta, so the guard never fires. Result: every `/chat/associate` retry, every WS reconnect/refresh/2nd-tab to a shared temp chat, and concurrent associate calls all produce DUPLICATE forks in the signed-in user's chat list. `CloneIntoResult` already has a `reason: 'target_exists'` and `routeChatWebSocket` maps it to 409 — dead code today.

### The fix (deterministic fork id)
Make the destination chat_id a deterministic function of `(viewer_user_id, source_chat_id)` so repeated calls resolve to the SAME destination DO, where `loadFromClone`'s `getMeta() !== undefined` now returns false → reuse the existing fork instead of creating a new one. Because DO storage writes are serialized, this also kills the concurrent-associate race for free (first insert wins; second sees the existing fork).

Concretely:
1. Add to `src/sharing.ts` a deterministic, opaque id helper:
   ```ts
   export async function forkChatId(viewerUserId: string, sourceChatId: string): Promise<string> {
     const data = new TextEncoder().encode(`${viewerUserId}\n${sourceChatId}`);
     const digest = await crypto.subtle.digest('SHA-256', data);
     const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
     return `fork_${hex}`;
   }
   ```
   (Web Crypto `crypto.subtle` is available in the DO/Workers runtime and vitest-pool-workers.)
2. In `src/durable-objects/chat.ts`, change `cloneInto` so it DERIVES the destination id internally from `(viewer_user_id, source.chat_id)` via `forkChatId` — drop the `new_chat_id` parameter so callers can't reintroduce a random id. On `loadFromClone` returning `target_exists`, treat it as a successful REUSE: still ensure the UserDO chat index + KV_SHARES entry exist (idempotently), and return `{ ok: true, chat_id: destId, version, title }` (version = `maxCloneSeq(source.messages)`, title = `titleFromCloneMessages(source.messages)` — both valid for the reused fork since contents are identical). Remove `'target_exists'` from the error arm of `CloneIntoResult` (it's now handled as ok internally).
3. Update both call sites in `src/index.ts`: `cloneTempChat` → `sourceStub.cloneInto(newUserId)`; `routeChatWebSocket` → `sourceStub.cloneInto(userId)` and forward the WS to `cloned.chat_id`. Remove the now-unreachable `clone_target_exists`/409 branch (keep `not_found`/`not_shareable`). Keep the existing `createChatId` export only if still used elsewhere; otherwise leave it.
4. VERIFY `UserDO.addChat` (in `src/durable-objects/user.ts`) UPSERTS on chat_id (re-adding the same chat_id must not create a duplicate index row). If it does not, the reuse path must guard against double-adding. Read the file and confirm; adjust if needed.

### OUT OF SCOPE (do NOT touch — separate pending decisions)
- Orphan temp-chat teardown (deleting/tombstoning the source after associate).
- Changing `last_msg_at` sort semantics (keep `source.last_msg_at` as-is).
- The write-only `KV_SHARES` reader question (Theme D).
- The clarification heuristic in `src/llm/tool_loop.ts` (another agent owns it — DO NOT edit that file).

### TDD — write failing tests FIRST (tests/routing.test.ts)
Follow the existing harness exactly (`seedChatHistory`, `SELF.fetch`, `firstServerFrame`, `runInDurableObject`). Add:
1. `POST /chat/associate` called TWICE for the same (old_user_id, new_user_id) → both responses return the SAME `new_chat_id`, and the signed-in user's `listChats()` has length 1 (not 2).
2. `GET /chat` (WS upgrade) to a shared temp chat TWICE for the same user → both `chat_meta` frames carry the SAME `chat_id`, and the user's `listChats()` has length 1.
3. (chat-store unit) `loadFromClone` against an already-initialized target returns false (target_exists path).
Run each new test BEFORE the implementation to confirm it FAILS for the right reason, then implement, then confirm it passes.

### Project invariants (MANDATORY)
- Drizzle: `db.select()` builder ONLY — never `db.query.*` relational API.
- Strict TS: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, no `any`.
- DO discipline: no instance-var caches (reload from SQLite each handler); never wrap external fetch in `blockConcurrencyWhile`.
- Never commit to `main`. You are already on `rohan/rag-onboarding-orchestrator`.

### Verification + commit (REQUIRED before you report done)
- Run `pnpm typecheck` — must be clean.
- Run `pnpm test` — all tests must pass (278 currently pass; you are adding more). Note: local AI-binding / WebSocket-disconnect log lines are expected noise as long as the final tally is all-pass.
- Commit ONLY your files on the current branch:
  `git add src/sharing.ts src/durable-objects/chat.ts src/index.ts src/database/chat-store.ts tests/routing.test.ts` (plus user.ts only if you changed it), then commit with:
  ```
  fix(chat): make temp-chat clone idempotent via deterministic fork id

  Derive fork chat_id from (viewer, source) so repeat /chat/associate
  calls and WS reconnects converge on one fork instead of duplicating.
  target_exists is now a reuse, not an error. Kills the concurrent
  associate race (DO insert is the arbiter).

  Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
  ```
- Do NOT push or open a PR. Do NOT `git add -A`.

### Report back
Summarize: files changed, the deterministic-id scheme, addChat upsert finding, tests added, and paste the final `pnpm typecheck` + `pnpm test` summary lines.

---

## Outcome (completed 2026-06-02, verified by main thread)
- **Commit:** `ef4d2ca` on `rohan/rag-onboarding-orchestrator` (not pushed).
- **Scheme:** `forkChatId = fork_<sha256hex(viewer + "\n" + source)>`. `cloneInto` derives the id internally (param dropped); `target_exists` → idempotent reuse (re-assert UserDO index + KV, return same chat_id/version/title). Both call sites pass only `viewer_user_id`; the `clone_target_exists` 409 branch removed; `createChatId` import dropped from index.ts.
- **addChat finding:** `UserStore.addChat` (user-store.ts:56) already `onConflictDoUpdate` on `userChats.chat_id` PK — reuse path inherently safe, no change.
- **Tests:** +2 routing idempotency (repeat `/chat/associate`, WS reconnect both reuse one fork) + 1 chat-store `target_exists` guard. Confirmed red pre-fix.
- **Verification (independent re-run):** `tsc --noEmit` clean; `Tests 281 passed (281)`.
- **Deferred (separate items):** orphan temp-chat teardown, `last_msg_at` sort, KV_SHARES reader (Theme D).
