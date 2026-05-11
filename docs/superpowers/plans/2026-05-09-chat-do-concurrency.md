# ChatDO Concurrency Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove long `blockConcurrencyWhile` from ChatDO turn execution and replace in-memory scheduling with a durable, alarm-driven `turn_runs` registry.

**Architecture:** ChatDO persists inbound trigger messages, writes a `turn_runs(status='pending')` row, and schedules an immediate Durable Object alarm. The alarm claims one pending row atomically, runs `runTurn` inline, records completion or frontend-tool wait, and re-arms itself when more pending work exists. SQLite is the source of truth across hibernation and reset.

**Tech Stack:** TypeScript Workers + Durable Objects (SQLite-backed) · Drizzle ORM (`drizzle-orm/durable-sqlite`) · Vitest with `@cloudflare/vitest-pool-workers` · pnpm.

**Spec:** `docs/superpowers/specs/2026-05-09-chat-do-concurrency-design.md`

---

## File Structure

| File | Verb | Responsibility |
|---|---|---|
| `docs/superpowers/specs/2026-05-09-chat-do-concurrency-design.md` | Modify | Canonical design for durable alarm-backed turn scheduling. |
| `docs/superpowers/specs/2026-05-04-llm-layer-design.md` | Modify | Amend `ctx.waitUntil` and runTurn idempotency sections. |
| `CLAUDE.md`, `AGENTS.md` | Modify | Replace stale invariant requiring `blockConcurrencyWhile` around the tool loop. |
| `src/database/schemas/chat.ts` | Modify | Add `turnRuns` table. |
| `src/database/migrations/0003_turn_runs.sql` | Create | SQLite migration for `turn_runs`. |
| `src/database/migrations-list.ts` | Modify | Inline migration 0003. |
| `src/database/chat-store.ts` | Modify | Add turn-run helpers, placeholder filtering, and replayable/allocated seq helpers. |
| `src/llm/tool_loop.ts` | Modify | Return `RunTurnOutcome`. Reserve/fill assistant placeholders atomically. |
| `src/durable-objects/chat.ts` | Modify | Replace `scheduleRunTurn` with alarm scheduling and `alarm()` processing. |
| `src/wire/frames.ts` | Modify | Add `tool_pending` error code. |
| `tests/database-stores.test.ts` | Modify | Store-level turn-run and placeholder tests. |
| `tests/llm/integration_chat_do.test.ts` | Modify | ChatDO alarm scheduling, tool wait, and ordering tests. |

---

## Task 1: Spec and Invariant Update

- [x] Replace the TurnQueue/`waitUntil` concurrency design with durable `turn_runs` + alarm scheduler design.
- [x] Amend LLM-layer spec section 6.4 to state that `runTurn` is launched from ChatDO alarm handlers, not `ctx.waitUntil`.
- [x] Amend LLM-layer spec section 6.7 to describe persisted run rows and placeholder replay semantics.
- [x] Update `CLAUDE.md` and `AGENTS.md` invariant #6 so it forbids `blockConcurrencyWhile` around LLM streaming and requires alarm-backed scheduling.

Verification:

```bash
rg -n "TurnQueue|ctx.waitUntil|blockConcurrencyWhile|turn_runs|tool_pending" \
  docs/superpowers/specs/2026-05-09-chat-do-concurrency-design.md \
  docs/superpowers/specs/2026-05-04-llm-layer-design.md \
  CLAUDE.md AGENTS.md
```

Expected:

- No remaining spec text says `ctx.waitUntil` is what keeps ChatDO turn execution alive.
- `blockConcurrencyWhile` remains documented only for constructor migration work.

---

## Task 2: Drizzle Schema and Migration

- [x] Write failing tests in `tests/database-stores.test.ts` for:
  - `createPendingTurnRun`
  - `claimNextPendingTurnRun`
  - `markTurnRunWaitingForFrontendTool`
  - `completeTurnRun`
  - stale running requeue/fail behavior
  - placeholder filtering in `listMessages`, `replayAfter`, and `maxReplayableSeq`
- [x] Run:

```bash
pnpm vitest run tests/database-stores.test.ts
```

Expected: FAIL because methods/table do not exist.

- [x] Add `turnRuns` to `src/database/schemas/chat.ts`.
- [x] Generate/repair migration `0003_turn_runs.sql`, `_journal.json`, and `0003_snapshot.json`.
- [x] Inline migration SQL in `src/database/migrations-list.ts`.
- [x] Implement store helpers in `src/database/chat-store.ts`.
- [x] Re-run:

```bash
pnpm vitest run tests/database-stores.test.ts
```

Expected: PASS.

---

## Task 3: Tool Loop Outcome and Placeholder Reservation

- [x] Write failing tests that prove placeholder rows are not replayable while reserved.
- [x] Change `runTurn` to return `RunTurnOutcome = 'completed' | 'waiting_frontend_tool'`.
- [x] Replace `nextSeq()` + later `insertMessage()` for assistant rows with `reserveAssistantRow()` + `fillAssistantContent()`.
- [x] Replace synthetic internal tool result `nextSeq()` use with atomic `insertSyntheticUserMessage()`.
- [x] Use `maxReplayableSeq()` for `turn_end`.

Verification:

```bash
pnpm vitest run tests/llm/tool_loop.test.ts tests/llm/integration_chat_do.test.ts
```

Expected: PASS.

---

## Task 4: ChatDO Alarm Scheduler

- [x] Write failing tests in `tests/llm/integration_chat_do.test.ts` for:
  - user message inserts pending run and schedules immediate alarm
  - alarm claims and completes a run
  - second pending run starts after the first turn ends
  - waiting frontend tool rejects `user_msg` with `tool_pending`
  - matching `tool_result` resolves the waiting row and creates a new pending run for the tool-result turn id
- [x] Remove `scheduleRunTurn`.
- [x] Add `alarm()`.
- [x] Add constructor wake sweep for runnable persisted rows.
- [x] Call `setAlarm(Date.now())` after real user/tool-result inserts.
- [x] Add `tool_pending` to `src/wire/frames.ts`.

Verification:

```bash
pnpm vitest run tests/llm/integration_chat_do.test.ts tests/chat-ws.test.ts
rg -n "blockConcurrencyWhile" src/durable-objects/chat.ts
```

Expected:

- Tests pass.
- `blockConcurrencyWhile` appears only in the constructor.

---

## Task 5: Full Verification

- [x] Run:

```bash
pnpm typecheck
pnpm test
```

Expected: both pass.

- [ ] Review final diff:

```bash
git diff --stat
git diff -- src/durable-objects/chat.ts src/database/chat-store.ts src/llm/tool_loop.ts
```

Expected: no unrelated files were reverted, and the old `waitUntil(blockConcurrencyWhile(runTurn))` path is gone.
