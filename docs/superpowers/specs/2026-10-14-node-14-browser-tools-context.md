# Node 14 context: the Worker tool loop and where browser tools plug in

Date: 2026-10-14. Branch: `abhay/node-14-browser-tools`, cut from staging at `9187174` (contract release 4, kyaloonAI#41).

Sources: the node 14 Notion page (snapshot in `.audit/node-14-notion.md`), three code traces, and a direct check of the code. Where the Notion page and the code disagree, this document follows the code and the specs. The Gotchas section lists each disagreement.

## Overview

Node 07 already built the full device path. A model call to a device tool waits in a durable ledger row. The Worker sends the call to one bound phone. The phone result closes the call and puts the same run back in the queue. The next attempt of that run calls the model again with the result in history.

Node 14 does not build a new wait path. Node 14 fills one socket, the `BuyingHooks` interface in `src/buying/hooks.ts:22-39`. Today the ChatDO holds `NO_BUYING` (`src/buying/hooks.ts:42-51`, `src/durable-objects/chat.ts:83`). With `NO_BUYING`, the model sees no buying tool, and every device call closes with `no_running_task`.

Node 14 must also add four things that the socket cannot hold:

1. A task record and its transitions.
2. A one-active-task-per-user lock in the UserDO, plus the Start grant handler.
3. Server dispatch for `get_buy_targets` and `abort_task`.
4. Task limits, the scope check, page-text rules, compaction, and the system prompt text.

## Key Concepts

**Run.** One row in `turn_runs`. A user message or a valid Start answer creates a run. A device result does not create a run. It puts the same run back to `pending`.

**Attempt.** One call of `runTurn` (`src/llm/tool_loop.ts:90`) on a claimed run. Each attempt rebuilds the tool set, rereads the profile, and emits `turn_begin`. A run that waits on three device calls has four attempts.

**Step.** One model call inside an attempt. `bumpModelSteps` (`src/database/chat-store.ts:422`) persists the count on the run before each call. The count survives attempts of the same run.

**Role.** The contract decides how a tool call behaves. `CAPABILITY_CONTRACTS` (`src/contracts/agent-contracts.ts:1046-1062`) gives each tool a role: `server`, `display`, `human`, or `device`. `checkCall` (`src/llm/validate-call.ts:47-70`) copies the role into `capability_kind`. The `kind` field in `src/llm/tool_specs.ts:20-25` does not decide the wait path.

**Device call.** A call with role `device`. Release 4 has four: `browser_step`, `confirm_listing`, `request_handoff`, `stop_at_payment`. Each one waits up to `DEVICE_WAIT_MS` (30 minutes, `agent-contracts.ts:992`). Heartbeats extend the wait. Each one has continuation `same_run`.

**Start.** `start_purchase_task` has role `human`. It waits a fixed `HUMAN_WAIT_MS` (10 minutes, `agent-contracts.ts:991`). A valid answer completes the old run and creates a new run under the submission UUID.

**Executor.** The phone that runs a task. A task binds one `executor_id` and one `connection_id`. Only that socket gets raw device input.

**Ledger.** The `tool_calls` table (`src/database/schemas/chat.ts:76-111`, `src/database/call-ledger.ts`). Each model call gets one row. A row is `open` or `closed`. Its `dispatch_state` is `prepared` or `issued`.

**Closure.** `closeCall` (`src/llm/closure.ts:33`). Every path that ends a call goes through it: valid result, invalid result, expiry, Stop, and recovery. It closes the row, writes the result row, and applies one continuation: `none`, `resume_run`, `complete_run`, `fail_run`, or `new_run`.

## How It Works

### The run loop

1. A user message or a valid Start answer inserts a `pending` run and arms the DO alarm.
2. `ChatDO.alarm` (`src/durable-objects/chat.ts:270`) closes lapsed sockets and runs recovery. Then `runNextTurn` (`chat.ts:285`) calls `claimNextRunnable` (`chat-store.ts:393`). The claim refuses while another run in the chat is `running` or `waiting_frontend_tool`.
3. `runTurn` (`tool_loop.ts:90`) builds a fence. The fence is true only while the lease is current and `hooks.cancellation` returns null. It emits `turn_begin` and calls `runSteps` (`tool_loop.ts:128`).
4. `runSteps` builds the offered tool set once per attempt (`tool_loop.ts:135`). The set is `TOOL_SPECS` minus disabled tools, plus `hooks.buyingTools(store, run.turn_id)`. The step cap is `hooks.modelStepCap(...) ?? ITERATION_CAP` (`tool_loop.ts:147`). `ITERATION_CAP` is 5.
5. Each step bumps the counter and stops with `limit` when the step passes the cap (`tool_loop.ts:154`). Then `toOpenAI` rebuilds the full history (`tool_loop.ts:156`). The model call uses `parallel_tool_calls: false` (`tool_loop.ts:161-166`).
6. `checkCall` validates each call (`tool_loop.ts:180`). `planBatch` (`src/llm/call-policy.ts:19-34`) picks what to do. Server calls win and run in order. If no server call exists, the first valid human or device call waits. All other valid calls close `dropped_parallel`.
7. `commitBatch` (`tool_loop.ts:231`) runs one `transactionSync`. It saves the assistant row and inserts a ledger row for every call.
8. `deliverBatch` (`tool_loop.ts:297`) sends what the commit allowed. Then `runSteps` returns `waiting`, and `applyRunOutcome` (`src/llm/run-outcome.ts:35-36`) ends the turn with `waiting_tool`. On the wire, each device step ends a turn.

### The device call path

`commitBatch` reads `hooks.taskForRun` only when the batch holds a device call (`tool_loop.ts:240`). It pins `task_id`, `executor_id`, and `contracts_hash` on device rows only. Then it checks the waiting device call in this order:

- No task, or a task with a status other than `running`: close the call with `no_running_task` and call the model again (`tool_loop.ts:282-285`).
- No executor or no connection on the task: close the call with `executor_unavailable` and call the model again (`tool_loop.ts:286-289`).
- Otherwise: `markIssued`, then `enterWait` with a deadline of now plus 30 minutes (`tool_loop.ts:290-291`).

`deliverBatch` broadcasts an `agent_activity` line to every socket (`tool_loop.ts:310`). It sends the raw call only through `sendDeviceCall` (`src/direct/agent.ts:36`). That function picks the one direct socket with the bound `connection_id`, a finished resume, `agent.ready`, and the same executor. The loop ignores the return value. If the phone is offline, `redispatchPending` (`agent.ts:86`) resends the stored input with `pending: true` after the phone resumes (`src/durable-objects/chat-direct.ts:242`).

### The result path

1. The phone sends a `tool_result` frame on the direct socket. `onDirectMessage` (`chat-direct.ts:152`) routes it to `handleDirectToolResult` (`chat-direct.ts:356`).
2. `admitToolResult` (`src/direct/results.ts:85`) resolves the ledger row. It refuses any role other than `human` or `device` (`results.ts:107`).
3. `validateToolResultForCall` (`agent-contracts.ts:3354`) checks three stages: envelope, identity, then payload. The payload stage parses the result with the release 4 schema, for example `StepResult` (`agent-contracts.ts:2101`).
4. `deviceSubmitterAllowed` (`results.ts:147`) checks the executor binding through `hooks.taskFacts`.
5. One transaction runs `decideAndWrite` (`results.ts:169`). For an open call it runs `closePending` (`results.ts:196`).
6. `closePending` stores the payload as a `json` block. `forModel` (`results.ts:69-74`) wraps the top-level `observation` in a `<page-data nonce=...>` marker with a fresh nonce. The nonce is stored, so later attempts see the same bytes.
7. For a device call the continuation is always `resume_run` (`results.ts:212-216`). `leaveWait('pending')` puts the same run back in the queue and keeps `model_steps`.
8. `hooks.onCallClosed` runs in the same transaction with `accepted` or `invalid_result` (`results.ts:219-222`).
9. The ACK goes to the submitting socket after the commit. Then the handler arms the alarm (`chat-direct.ts:367-378`). The alarm claims the same run with the next lease generation, and a new attempt starts.

### Sequence of one device call

```mermaid
sequenceDiagram
    participant M as Model (Workers AI)
    participant L as runSteps (tool_loop.ts)
    participant C as commitBatch
    participant H as BuyingHooks (node 14)
    participant D as sendDeviceCall (agent.ts)
    participant P as Phone executor
    participant A as admitToolResult (results.ts)
    participant Q as closePending + closeCall
    participant R as ChatDO.alarm

    L->>M: step N, history from toOpenAI, offered tools include buyingTools()
    M-->>L: tool call browser_step {status_line, actions 1..4}
    L->>L: checkCall (role device, BrowserStep zod), planBatch (wait = browser_step)
    L->>C: one transactionSync
    C->>H: taskForRun(run_id)
    H-->>C: TaskFacts {task_id, status running, executor_id, connection_id, contracts_hash}
    C->>C: insertCalls, markIssued, enterWait(now + DEVICE_WAIT_MS)
    C-->>L: wait = device
    L->>D: deliverBatch, agent_activity broadcast, raw call to bound socket
    D->>P: tool_use frame with agent {task_id, executor_id, connection_id, contracts}
    L-->>R: outcome waiting, turn_end waiting_tool
    P->>A: tool_result with StepResult
    A->>A: envelope, identity, payload checks, executor binding, digest
    A->>Q: decideAndWrite in one transactionSync
    Q->>Q: store forModel(payload), close ledger row
    Q->>H: onCallClosed(call, accepted)
    Q->>Q: resume_run, leaveWait(pending), same run_id, model_steps kept
    A-->>P: tool_result_ack accepted
    A->>R: scheduleNextAlarm
    R->>L: claimNextRunnable, same run, lease generation + 1
    L->>M: step N + 1, history now holds the StepResult
```

### Expiry, heartbeat, and Stop

- `heartbeat` (`agent.ts:108`) renews each open device wait of the task. The new deadline is the later of the old deadline and now plus 30 minutes. It renews at most once every 20 seconds.
- `expireWaits` (`src/llm/recovery.ts:79`) closes a lapsed wait with `no_response`. For a device call it resumes the run only when `hooks.taskFacts` says `running` and no Stop exists (`recovery.ts:98-101`). Otherwise it completes the run. A lapsed Start completes the run with no new run.
- Stop belongs to node 10. `expireCancellations` calls `closeForCancelTimeout` (`agent.ts:134`), which closes the call with `cancel_timeout` and completes the run.

### Where node 14 plugs in

| Seam | Location | What node 14 adds |
|---|---|---|
| Tool set | `hooks.buyingTools`, read at `tool_loop.ts:135` | Return the buying tool specs only while the chat has a task in the right state. |
| Task facts | `hooks.taskForRun`, `hooks.taskFacts` | Read the new task table. |
| Transitions | `hooks.onCallClosed` at `results.ts:221`, `recovery.ts:112`, `agent.ts:145` | Move the task on Start success, Start cancel, Start expiry, and each device close. |
| Step cap | `hooks.modelStepCap` at `tool_loop.ts:147` | Return 40, or the task cap, for a run that owns a task. |
| Deadlines | `hooks.deadlines` in `workDeadlines` (`src/direct/scheduler.ts:35`) | Add the task expiry and the lock expiry. |
| Rebind | `hooks.rebindExecutor` at `agent.ts:98` | Attach the task to a new connection of the same executor after resume. |
| Async work | `TurnDeps` (`tool_loop.ts:57`) | Hold async dependencies, for example a UserDO lock client or the Jev check. |
| Jev seam | `tool_loop.ts` between `planBatch` (185) and `commitBatch` (187) | Check a device call after the model emits it and before it is saved or sent. |
| Hook install | `chat.ts:83` | Replace `NO_BUYING` with the node 14 implementation, behind `agentGate()` (`chat.ts:86-88`). |

## Where Things Live

| Concern | File and symbol |
|---|---|
| Hook interface and the empty default | `src/buying/hooks.ts:22-51` |
| ChatDO, alarm, claim, legacy relay | `src/durable-objects/chat.ts:83`, `:270`, `:285`, `:493` |
| Direct socket dispatch, resume, results | `src/durable-objects/chat-direct.ts:152`, `:237`, `:242`, `:356` |
| Tool loop | `src/llm/tool_loop.ts` `runTurn:90`, `runSteps:128`, `commitBatch:231`, `deliverBatch:297`, `runServerCall:326`, `dispatchInternalTool:409`, `dispatchCore:437` |
| Batch policy | `src/llm/call-policy.ts:19` `planBatch` |
| Call check | `src/llm/validate-call.ts:47` `checkCall` |
| Run outcome | `src/llm/run-outcome.ts:29` `applyRunOutcome` |
| Closure | `src/llm/closure.ts:33` `closeCall`, `:79` `repairOpenCalls` |
| Recovery | `src/llm/recovery.ts:79` `expireWaits`, `:120` `recoverExpiredLeases`, `:139` `expireCancellations` |
| Device send, redispatch, heartbeat | `src/direct/agent.ts:36`, `:86`, `:108`, `:134`, `:150` |
| Result admission | `src/direct/results.ts:85`, `:147`, `:169`, `:196`, `:231` |
| Alarm scheduler | `src/direct/scheduler.ts:35` `workDeadlines`, `:54` `scheduleNextAlarm` |
| Run state | `src/database/chat-store.ts` `claimNextRunnable:393`, `bumpModelSteps:422`, `enterWait:442`, `leaveWait:453`, `renewWait:495` |
| Ledger | `src/database/call-ledger.ts`, `src/database/schemas/chat.ts:76-111` |
| Migrations | `src/database/migrations-list.ts:155-162`, files `src/database/migrations/0000` to `0005` |
| Tool definitions | `src/llm/tool_specs.ts` `CAPABILITY_DEFINITIONS:579`, `TOOL_SPECS:599`, `INTERNAL_TOOL_NAMES:605`, `EXTERNAL_TOOL_NAMES:617` |
| History and context block | `src/llm/translator.ts:123` `toOpenAI`, `src/llm/state_block.ts:17` `PROFILE_FIELDS` |
| System prompt | `src/llm/system_prompt.ts` `COMPLETE_SYSTEM_PROMPT` |
| Contracts (release 4) | `src/contracts/agent-contracts.ts`: `CAPABILITY_CONTRACTS:1046`, `TaskCaps:1252`, `TaskSpec:1283`, `TaskStatus:1297`, `TaskState:1371`, `ActionType:1703`, `BROWSER_ACTION_CONTRACTS:1762`, `BrowserStep:1907`, `validateBrowserStepForTask:1925`, `StepResult:2101`, `ServerCause:2147`, `wrapObservationForModel:2886`, `AbortTaskInput:3187`, `validateToolResultForCall:3354` |
| Log allowlist | `src/llm/log.ts:8-13` (allows `task_id`) |
| RealDose receiver (other repo) | `api/src/routes/internal-chat-tools.ts:39` `SERVED`, `:143` 404 `unknown_tool` |
| RealDose Blinkit rows (other repo) | `api/src/quickcomm/qc-deliverable.ts:55` `executeQcDeliverableProducts` |

Test helpers: `tests/llm/loop-kit.ts` (fake model: `callsReply`, `queueReplies`, `seedClaimedRun`), `tests/direct/agent.test.ts` (`gated:25`, `seedDeviceWait:41`, `taskHooks:58`), `tests/direct/kit.ts`, `tests/llm/recovery.test.ts`, `tests/contracts/samples.ts`. Tests run on `@cloudflare/vitest-pool-workers` with `BUYING_AGENT_ENABLED` set to `'false'`.

## Gotchas

### Places where the Notion page is stale or wrong

1. **The `chat.ts:506-513` pointer shows the wrong pattern.** Those lines sit in the legacy `handleToolResult` (`chat.ts:493-514`). That handler accepts only `human` calls (`chat.ts:499`) and always uses `new_run` (`chat.ts:511`). The device pattern is `resume_run` in `closePending` (`results.ts:212-216`).
2. **The "waits like a proxy-data call" model is gone.** The proxy relay for data tools no longer exists (spec `2026-10-03-chat-tools-remove-tool-rpc-design.md` section 3.2). Server tools run inside the attempt through `runServerCall`. Device calls use the node 07 wait. Node 14 adds no new wait path.
3. **Migration 0004 is taken.** `0004_turn_charges` holds id 5 (`migrations-list.ts:160`). Files `0000` to `0005` exist. The next migration is file `0006_<name>.sql`, journal index 6, list id 7. `applyMigrations` runs the same list in the ChatDO and the UserDO (`src/durable-objects/user.ts:18`), so a task table also appears in every UserDO.
4. **`device_action` is not a capability kind, and the contract role decides.** The Notion page tells node 14 to add `device_action` to `tool_specs.ts`. The contract already gives these tools role `device`, and `checkCall` reads the role. A `device_action` kind would add a third name for one thing. The `idempotency` and `parallelism` fields have no reader. `planBatch` ignores them.
5. **Malformed results do not keep the call open.** The Notion page says "reject a malformed result with an error frame and keep waiting until the expiry". Spec `2026-10-04-tool-loop-v2-design.md` section 7, rule 5, and the code say otherwise. An invalid payload on an authorized open call closes once with cause `invalid_result`. The phone gets a `rejected` ACK with code `invalid_tool_result`. The run resumes (`results.ts:204-216`). Only envelope and identity failures leave the call open (`results.ts:117-120`).
6. **`handleToolResult` is the wrong place to parse device results.** The device path is `admitToolResult` (`results.ts:85`). It already parses every device result with the release 4 schema. A result with 5 actions or an unknown status already fails `StepResult`. The test for this case must expect a close with `invalid_result`, not a held wait.
7. **`REALDOSE_INTERNAL_SECRET` does not exist.** The Worker signs RealDose calls with `CHAT_TOOLS_HMAC_SECRET` (`src/realdose_api/client.ts:130-193`, `wrangler.jsonc:19-22`). The required secrets are `PROXY_SHARED_SECRET`, `RAG_ADMIN_TOKEN`, and `CHAT_TOOLS_HMAC_SECRET`.
8. **The profile is not the user details.** Decision #72 puts name, phone, email, and saved addresses with pins in model context on every turn. `PROFILE_FIELDS` (`state_block.ts:17-38`) holds only health and preference fields. No store for these details exists in either repo yet. Node 14 cannot type checkout fields from the current profile.
9. **`snapshotCapabilities` does not hide tools.** It has no caller in `src` (`tool_specs.ts:665`, used only in `tests/llm/tool_specs.test.ts:105`). The real mechanism is `hooks.buyingTools`, read once per attempt. A call to a tool that the attempt did not offer closes with `unoffered_tool` (`validate-call.ts:63-64`).
10. **`get_buy_targets` is not "data_query / proxy".** It has role `server` with continuation `continue_loop`. It needs a `CapabilityDefinition` with executor `realdose_api`, and a `SERVED` entry in RealDose. Without that entry, RealDose answers 404 `unknown_tool`. RealDose executors also get only `input`, not the user context (`internal-chat-tools.ts:174`). The alpha Blinkit target must come from `qc-deliverable.ts`. Its `price_inr` is the catalog price, not the Blinkit pack price.
11. **Start has two stages and a third result.** `StartPurchaseTaskResult` has `started`, `cancelled`, and `contract_mismatch`. Node 06 section 9 (`2026-10-04-node-06-shared-contracts-design.md:527`) requires a `task_start` frame (`TaskStartRequest`, `agent-contracts.ts:3445`), a UserDO reservation, and a `task_start_granted` reply before the phone loads the merchant. `src/direct/frames.ts` parses no `task_start` frame today. Node 14 must add it.
12. **The "15 active minutes" limit has no counter.** `leaveWait('pending')` and a retry set `started_at` to NULL (`chat-store.ts:458`, `:487`). No column holds active time.
13. **The cost cap has no data.** `model-step.ts:129-130` skips the Workers AI usage event on purpose. A real stream from 2026-05-05 (`tests/fixtures/kimi/tool_call_streamed.jsonl`) sends the final `usage` after the `finish_reason` chunk, and `runModelStep` stops reading at `finish_reason`. No `cost_usd` column exists. Gateway metadata holds `chat_id`, `user_id`, `turn_id`, and `iteration`, but no `task_id` (`tool_loop.ts:165`).
14. **"Step 41 ends the task as failed" needs a new seam.** The limit check exists (`tool_loop.ts:154`). But `applyRunOutcome` for `limit` (`run-outcome.ts:37-41`) calls no hook, and neither does `recoverExpiredLeases`. The error copy also says "in 5 iterations" (`run-outcome.ts:15`).
15. **The page-text marker partly exists.** The Notion page asks for a per-request marker. The code wraps once per stored result, at admission, to keep the cache prefix stable. Compaction must keep the stored nonce and must not wrap again. `forModel` wraps only the top-level `observation`. The nested observations in `StartPurchaseTaskResult.page`, `RequestHandoffResult.page`, and `StopAtPaymentResult.confirmation` stay unwrapped. `sanitizePageText` (`agent-contracts.ts:2235`) replaces only `<` and `{`. No code strips zero-width, BiDi, or private-use characters.
16. **"System prompt and task spec first" conflicts with the context block position.** `toOpenAI` puts `<context>` on the last user message (`translator.ts:176-186`). A task spec block needs a fixed slot right after the system message, or the cache prefix moves.
17. **The tool table dates from 2026-10-01.** Release 4 folds `answer_dialog` into `browser_step` as an action. `record_order` is reserved (`agent-contracts.ts:1064`). `abort_task` returns `task_status: 'failed'` and runs in the Worker.

### Code facts that shape the design

18. **All hooks are synchronous.** They run inside `transactionSync`. Spec section 4.4 bans RPC, model calls, and sends inside a transaction. The UserDO lock and an LLM Jev check cannot be hook methods. Copy the chat-index pattern: write an intent row in the transaction, then call the RPC after the commit, with a deadline in `workDeadlines`.
19. **Buying tools must stay out of `TOOL_SPECS`.** `TOOL_SPECS` is every definition except `context_read`, and every attempt offers it. Server dispatch reads `INTERNAL_TOOL_NAMES` and `EXTERNAL_TOOL_NAMES`, which come from `CAPABILITY_DEFINITIONS`. So `get_buy_targets` and `abort_task` must be dispatchable but filtered from the static list. `abort_task` also needs a `dispatchCore` case. `tests/llm/tool_specs.test.ts:51` asserts 17 definitions.
20. **Server inputs pass two checks.** `checkCall` runs the zod contract and then `schemaErrors` on the hand-written `inputSchema` (`validate-call.ts:67`). The two must agree.
21. **The scope check has no caller.** `validateBrowserStepForTask` (I08, `agent-contracts.ts:1925`) checks `navigate` and `new_tab` targets against the pinned `TaskSpec`. Only `tests/contracts/browser.test.ts` calls it. `TaskFacts` holds no spec, so `commitBatch` cannot call it today. Node 14 must run it before the call is saved as issued.
22. **Any status other than `running` blocks the next device call.** `commitBatch` closes a device call with `no_running_task` when the status is not `running` (`tool_loop.ts:282`). No hook runs when a call is issued. If `request_handoff` moves the task to `needs_user`, it must move back before the next device call.
23. **The step count is per run.** A valid Start answer creates a new run, so the count starts at zero after Start. Device results keep the same run, so the browser steps add up. `TaskState.step_count` caps at 200.
24. **The Start row has no task binding.** `commitBatch` sets `task_id` only on device rows and sets `grant_ref` to null on every row. `admitToolResult` does not pass a grant to `PersistedCall`, so the contract grant check (`agent-contracts.ts:3375-3387`) never runs.
25. **`resume_complete` always sends `task: null`** (`chat-direct.ts:237`). Node 14 must send the task state after a reconnect.
26. **Some alarm calls skip the hooks.** `scheduleNextAlarm(ctx)` at `tool_loop.ts:159`, `:188`, `:343` and in the ChatDO constructor passes no hooks, so `hooks.deadlines` is missing there. `alarm()` and the handlers pass `this.hooks`.
27. **Only one wait exists per chat, not per user.** `planBatch` allows one waiting call per batch, and `claimNextRunnable` allows one active run per chat. Nothing serializes two chats of one user. The UserDO lock is the only cross-chat guard.
28. **No test drives a model-emitted `browser_step` end to end.** Every current device test seeds the wait by direct writes (`tests/direct/agent.test.ts:41`). The first node 14 test should go from `callsReply` through `commitBatch`, `sendDeviceCall`, `admitToolResult`, and the next attempt.
29. **A contracts change needs a release in three repos (I11).** A new `ServerCause` such as `blocked` for a Jev rejection changes the contract. Run `pnpm contracts:sync` against kyaloon-app and RealDose in the same release.
