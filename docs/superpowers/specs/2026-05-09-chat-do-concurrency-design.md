# ChatDO turn-execution concurrency fix - design

**Date:** 2026-05-09
**Status:** Draft, implementation started
**Repo:** `kyaloonAI`
**Branch:** `rohan/cf-llm-layer`
**Scope:** Fix the ChatDO runTurn launch and serialization mechanism. Amends LLM-layer spec section 6.4 and section 6.7, plus project DO-discipline invariants.

---

## 1. Goals and non-goals

### Goals

1. Remove `ctx.blockConcurrencyWhile` from the `runTurn` path. It remains valid only for cheap constructor migration work.
2. Stop relying on `ctx.waitUntil` for Durable Object correctness. Cloudflare documents `DurableObjectState.waitUntil` as API-compatible but no-op; DOs instead stay active while request/event handlers, ongoing work, or pending I/O are active.
3. Persist the turn execution queue in SQLite so hibernation, eviction, reset, and constructor re-runs do not lose pending turns.
4. Serialize turns per chat: a pending turn starts only after the current active turn is complete, waiting for a frontend tool, or failed.
5. Preserve the existing WebSocket protocol, with one added error code: `tool_pending`.
6. Preserve frontend-tool ordering. A new `user_msg` is rejected while the chat has an unresolved frontend `tool_use`.

### Non-goals

- Adopt `@cloudflare/ai-chat` or `AIChatAgent` in this change.
- Replace `seq` with UUID message IDs.
- Implement resumable token streaming. Current replay-by-persisted-row resume semantics stay.
- Implement client-side frontend-tool cancellation. A future frame can add explicit cancel/resume behavior.
- Complete the broader ToolRegistry and ChatStream refactors from the earlier draft. Those remain useful but are not required to fix this incident class.

---

## 2. Bugs being fixed

### 2.1 `blockConcurrencyWhile` across LLM I/O

Current `ChatDO.scheduleRunTurn()` wraps the entire LLM streaming loop in:

```ts
this.ctx.waitUntil(this.ctx.blockConcurrencyWhile(async () => runTurn(...)));
```

That can exceed the Durable Object input-gate timeout and produce:

```txt
A call to blockConcurrencyWhile() in a Durable Object waited for too long.
The call was canceled and the Durable Object was reset.
```

It also blocks unrelated frames such as `resume`, `render_ack`, and the `tool_result` frame needed to continue a frontend-tool turn.

### 2.2 In-memory queue and `waitUntil` are not durable

The earlier TurnQueue-only draft serialized in-memory promises and launched them through `ctx.waitUntil`. That is not sufficient:

- Hibernation/eviction resets all instance variables, including an in-memory queue.
- `ctx.waitUntil` has no correctness effect in Durable Objects.
- A reset during an in-memory queued run can lose pending work.

### 2.3 Frontend tool wait was not an active state

The tool loop uses emit-and-exit for frontend tools. If the DO frees the turn queue immediately after emitting a frontend `tool_use`, a later user message can run before the required `tool_result`. That creates invalid model history:

```txt
assistant tool_use
user new message
tool_result for older tool_use
```

The fix must model "waiting for frontend tool result" as an active run state.

### 2.4 Placeholder assistant rows can poison resume cursors

The atomic seq-reservation fix uses assistant placeholder rows with `content_json = '[]'`. If `resume` or `turn_end` treats placeholders as replayable history, the client can advance `last_seq` past a row whose real content is filled later. Replay methods must distinguish allocated seq from replayable seq.

---

## 3. Data model

Add `turn_runs` to ChatDO SQLite:

```ts
export const turnRuns = sqliteTable(
  'turn_runs',
  {
    turn_id: text('turn_id').primaryKey(),
    user_id: text('user_id').notNull(),
    chat_id: text('chat_id').notNull(),
    status: text('status', {
      enum: ['pending', 'running', 'waiting_frontend_tool', 'completed', 'failed'],
    }).notNull(),
    thinking_strategy: text('thinking_strategy', {
      enum: ['none', 'last', 'turn', 'all'],
    }).notNull(),
    pending_tool_use_id: text('pending_tool_use_id'),
    attempt_count: integer('attempt_count').notNull().default(0),
    last_error: text('last_error'),
    created_at: integer('created_at').notNull(),
    started_at: integer('started_at'),
    updated_at: integer('updated_at').notNull(),
  },
  (t) => [
    index('turn_runs_status_idx').on(t.status),
    index('turn_runs_updated_at_idx').on(t.updated_at),
  ],
);
```

Rules:

- `turn_id` is the trigger row's turn id. It must always point to the message row `runTurn()` should load.
- `pending` means eligible for the next alarm sweep.
- `running` means an alarm handler claimed the row and is executing `runTurn`.
- `waiting_frontend_tool` means `runTurn` emitted a frontend `tool_use` and exited.
- `completed` means no more execution is needed for that trigger.
- `failed` means execution ended in an unexpected scheduler-level failure. The `runTurn` envelope still emits client errors for LLM/tool-loop failures.

---

## 4. Execution design

### 4.1 Persist first, schedule alarm second

`handleUserMsg`:

1. Check throttle.
2. If any row is `waiting_frontend_tool`, emit `{type:'error', code:'tool_pending', turn_id}` and do not insert the user message.
3. Insert the user message with existing turn-id dedup.
4. On real insert, insert `turn_runs(status='pending')`.
5. Broadcast the user's `block_end` frames.
6. Call `setAlarm(Date.now())`.

Dedup hits do not create a run.

`handleToolResult`:

1. Find the current `waiting_frontend_tool` row.
2. Validate `frame.tool_use_id === pending_tool_use_id`.
3. On mismatch, emit `{type:'error', code:'tool_pending', turn_id}` and do not insert the tool_result.
4. Insert the tool_result message with existing turn-id dedup.
5. Mark the waiting row `completed` and clear `pending_tool_use_id`.
6. On real insert, insert a new `turn_runs(status='pending')` for the tool-result frame's `turn_id`.
7. Call `setAlarm(Date.now())`.

This keeps each run row tied to the exact trigger message it will run.

`handleRenderAck` remains an ack-only fast path. It appends a synthetic tool result to history, completes a matching `waiting_frontend_tool` row, and does not create a new run.

### 4.2 Alarm is the scheduler

The alarm handler is the only place that starts `runTurn`:

```ts
async alarm(): Promise<void> {
  const store = new ChatStore(this.ctx.storage);
  store.requeueStaleRunning(Date.now());

  const run = store.claimNextPendingRun(Date.now());
  if (run === undefined) return;

  try {
    const outcome = await runTurn(
      this.ctx,
      this.env,
      run.turn_id,
      run.user_id,
      run.chat_id,
      run.thinking_strategy,
    );

    if (outcome === 'waiting_frontend_tool') {
      const toolUseId = store.latestFrontendToolUseId();
      store.markRunWaitingForFrontendTool(run.turn_id, toolUseId, Date.now());
      return;
    }

    store.completeTurnRun(run.turn_id, Date.now());
  } catch (err) {
    store.failTurnRun(run.turn_id, err, Date.now());
  } finally {
    if (store.hasPendingTurnRuns() && !store.hasWaitingFrontendToolRun()) {
      await this.ctx.storage.setAlarm(Date.now());
    }
  }
}
```

`runTurn` already has a top-level try/catch and normally resolves after emitting `error + turn_end`, so `failTurnRun()` is mostly for scheduler bugs or unexpected exceptions outside that envelope.

### 4.3 Constructor wake sweep

The constructor remains cheap and idempotent:

```ts
ctx.blockConcurrencyWhile(async () => {
  applyMigrations(ctx, migrations);
  const store = new ChatStore(ctx.storage);
  if (store.hasRunnableTurnRuns() && await ctx.storage.getAlarm() === null) {
    await ctx.storage.setAlarm(Date.now());
  }
});
```

This is not an in-memory cache. It only ensures that a wake triggered by WebSocket activity also notices pending persisted work.

### 4.4 Stale running recovery

If a DO resets while a row is `running`, it can stay stuck. The scheduler must recover rows where:

```txt
status = 'running' AND updated_at < Date.now() - STALE_RUNNING_MS
```

Initial constant:

```ts
export const STALE_RUNNING_MS = 5 * 60 * 1000;
```

Recovery policy:

- If `attempt_count < 3`, move stale `running` rows back to `pending`.
- Otherwise mark them `failed` and record `last_error = 'stale running turn exceeded retry budget'`.

### 4.5 Frontend tool wait policy

While any row is `waiting_frontend_tool`:

- `user_msg` is rejected with `tool_pending`.
- Matching `tool_result` resolves the waiting row and creates a new pending run for the tool-result turn id.
- Non-matching `tool_result` is rejected with `tool_pending`.

`render_ack` can also resolve the wait when the frontend tool only needs display acknowledgement. It writes the synthetic ack result, completes the waiting row, and re-arms the alarm if unrelated pending work already exists.

This is intentionally stricter than queueing new user messages behind the tool wait. Queueing would require a separate pending-client-message store so the model history remains valid.

---

## 5. Seq reservation and replay

Assistant seq reservation remains necessary because streaming frames need a seq before the final row content exists.

`ChatStore` should expose two max-seq concepts:

- `maxAllocatedSeq()`: includes placeholders. Used only for allocation and collision avoidance.
- `maxReplayableSeq()`: excludes `content_json = '[]'`. Used by `resume` and `turn_end`.

`nextSeqExpression()` must continue using all rows, including placeholders:

```sql
COALESCE((SELECT MAX(seq) FROM messages), 0) + 1
```

Replay rules:

- `listMessages()` excludes placeholders so the model never sees empty assistant messages.
- `replayAfter(last_seq)` excludes placeholders.
- `turn_end.seq` uses `maxReplayableSeq()`, not `maxAllocatedSeq()`.

---

## 6. Tool loop outcome

`runTurn()` returns:

```ts
export type RunTurnOutcome = 'completed' | 'waiting_frontend_tool';
```

Pure frontend-tool output returns `waiting_frontend_tool` after emitting the `tool_use` frame.

Pure text, pure internal, mixed internal+frontend after re-iteration, LLM failures caught by the envelope, and iteration-cap exits return `completed`.

The alarm handler records the outcome in `turn_runs`.

---

## 7. Tests

Minimum test coverage for this fix:

1. `ChatStore` inserts, claims, completes, waits, fails, and recovers turn runs.
2. `ChatDO.handleUserMsg` creates a `pending` run and sets an immediate alarm on real insert.
3. `ChatDO.alarm()` claims one pending run, calls `runTurn`, and completes the run.
4. Two quick `user_msg` frames result in the second run beginning after the first `turn_end`.
5. `waiting_frontend_tool` causes a new `user_msg` to fail with `tool_pending` and no message row.
6. A matching `tool_result` resolves the waiting row and creates a pending run for the tool-result turn id.
7. A stale `running` row is requeued or failed according to retry budget.
8. Placeholder rows are excluded from `listMessages`, `replayAfter`, and `maxReplayableSeq`.
9. `src/durable-objects/chat.ts` contains no `blockConcurrencyWhile` outside the constructor.

---

## 8. Rollout

Backend-only change. The frontend only needs to tolerate the existing `error` frame shape with a new code, `tool_pending`.

Commit sequence:

1. Spec and invariant updates.
2. Drizzle schema + migration + ChatStore tests.
3. ChatDO alarm scheduler tests and implementation.
4. Tool-loop outcome and placeholder replay tests.
5. Full verification: `pnpm test` and `pnpm typecheck`.

---

## 9. Decisions

- SQLite `turn_runs` is the source of truth. In-memory `TurnQueue` may be used as a helper later, but cannot be required for correctness.
- The alarm handler runs turns inline. This keeps the DO alive through normal event execution instead of depending on `waitUntil`.
- New user messages are rejected while a frontend tool is unresolved. This preserves tool-call ordering without a larger client-message queue.
- `tool_result` creates a new run for its own turn id. The original waiting run is completed, not reused.
- Placeholder rows stay for now. Removing them would either lose live token streaming or require a larger stream-buffer protocol change.
