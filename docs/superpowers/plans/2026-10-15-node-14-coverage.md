# Node 14 · Layer A coverage matrix (2026-10-15)

This matrix maps each node 14 requirement to the test that proves it. The plan is `2026-10-15-node-14-test-plan.md`, section "Layer A". The base is `2602a70`.

**Sources.**

- **N1 to N5.** The five tests on the Notion page (`.audit/node-14-notion.md` in the node 14 worktree).
- **P1 to P6.** The six predicates of the frame (`.audit/frame.md`).
- **R1 to R4.** The four review risks on the Notion page.
- **W1 to W11, F1 to F9.** The review fixes in the "Implementation reconciliation" section of the spec.
- **C1 to C6.** The six required cases of the plan.

**Status.** `existing` means that a test at `2602a70` proves the row. `added` means that this branch adds the test. For each added test, the column "Proved by" names the break in `src/` that made the test fail. I restored the code after each break.

All test files are under `tests/`. A test name is in quotation marks.

## Notion tests

| ID | Requirement | Test | Status | Proved by |
|---|---|---|---|---|
| N1 | A `browser_step` call waits, its result continues the same turn, and the next model call sees the result. | `buying/device-wait.test.ts` "a browser_step call waits, its result continues the same turn, and the next model call sees the result". | existing | |
| N2 | Step 41 gives a limit error and ends the task `failed`. | `buying/limits.test.ts` "step 41 makes no model call and ends the task failed/limit (Notion test 2)". | existing | |
| N3 | The Worker refuses a second task of the same user while one runs. | `buying/reservation.test.ts` "a second task for the same user is refused with task_busy while one runs". | existing | |
| N4 | Compaction keeps every status line and the newest observation. | `buying/compaction.test.ts` "results 1 to 12 become one line each and keep every status line and per-action status". "the newest result stays in full". | existing | |
| N5 | The Worker rejects a result with 5 actions or an unknown status. | `buying/invalid-result.test.ts` "a StepResult with 5 actions closes once as invalid_result with a rejected ACK and the run resumes". "a StepResult with an unknown action status closes once as invalid_result". | existing | |

## Frame predicates

| ID | Requirement | Test | Status | Proved by |
|---|---|---|---|---|
| P1 | `pnpm test` and `pnpm typecheck` pass at the head. | The gate run of this branch (105 files, 2234 tests, typecheck clean). | existing | |
| P2 | The Notion tests pass. | Rows N1 to N5 | existing | |
| P3 | One end-to-end test reaches `at_payment` through the real loop. | `buying/e2e.test.ts` "get_buy_targets, Start, three browser steps and stop_at_payment reach at_payment, then awaiting_confirmation". | existing | |
| P4 | With `BUYING_AGENT_ENABLED=false` the model gets no buying tool. | `buying/surface.test.ts` "with BUYING_AGENT_ENABLED false the model gets no buying tool and no buying prompt", and C4 | existing | |
| P5 | The RealDose executor returns contract-valid `BuyTargets`. | RealDose `api/src/quickcomm/__tests__/get-buy-targets.test.ts` (Layer C sweeps staging). Worker half: `buying/tool-schemas.test.ts` "an invalid BuyTargets result reaches the model as tool error text". | existing | |
| P6 | S3 on the staging Worker and S4 with 20 tasks. | Out of Layer A. It needs the phone client (node 21). Node 28 owns it. Status: INCONCLUSIVE. | n/a | |

## Review risks

| ID | Requirement | Test | Status | Proved by |
|---|---|---|---|---|
| R1 | A reconnect or a replay never repeats a click. | C1 and C2 | added | See C1 and C2 |
| R2 | A preselected COD, wallet or saved card must not let the agent place the order. | `buying/surface.test.ts` "holds the payment rules word for word, so the prompt stays the only control against an order action" (rule 8). The alpha has no code gate (owner, 2026-10-10). Layer B situation 8 checks the model. | existing | |
| R3 | Page text cannot act as an instruction. | C6, and `buying/page-text.test.ts` "page text that forges the closing tag is refused at admission and never reaches the model". | added | Admission reads every payload as valid (`results.ts`, `payloadValid: true`). The Worker then accepts the forged tag. |
| R4 | No secret leaks into an outgoing body or a log. | C5, and `buying/page-text.test.ts` "a result whose url carries a session secret is refused, and the secret reaches no model request and no log line". | added | Admission reads every payload as valid. The Worker then accepts the result. |

## Review fixes W1 to W11

| ID | Requirement | Test | Status | Proved by |
|---|---|---|---|---|
| W1 | `deadline_at` bounds a task in wall-clock time. The sweep expires a live task past it. | `buying/effects.test.ts` "the sweep expires a task past its deadline and arms the release (the unbounded hold)". "the sweep expires awaiting_confirmation after its wait, so the chat can start again". "deadlines include the task deadline". `buying/transitions.test.ts` "the grant sets the task deadline, and payment_claimed sets the confirmation deadline". | existing | |
| W1 | After the deadline, a heartbeat cannot renew the open device wait. | `buying/device-wait.test.ts` "after the deadline expires the task, a heartbeat gets task_not_running and the device wait is not renewed". | added | (a) `heartbeat` accepts a final task: no error frame, the wait renews. (b) `sweepTasks` skips the deadline loop: the task stays `running`. |
| W2 | Compaction applies on every model call. Closing steps get their own phase. They pass the cost check. A spent budget ends with no `task_limit` copy. | `buying/compaction.test.ts` "a later chat turn after the task ended still sends old results as lines (compaction off after the task)". `buying/surface.test.ts` "the driving run of a task that left running gets the closing phase: rules and task block, no tool". `buying/device-wait.test.ts` "the step after abort_task in the same attempt gets the closing phase, not the task tools". `buying/limits.test.ts` "a closing step passes the cost check (the most expensive step escaped the cap)". "a task that goes final in its own run gets at most 2 closing steps". | existing | |
| W3 | An invalid `stop_at_payment` result keeps `at_payment`. Only `stop_at_payment` and `abort_task` run there. Rules 6 to 10 stay word for word. | `buying/invalid-result.test.ts` "an invalid stop_at_payment result keeps the task at_payment, and only stop_at_payment issues again". "abort_task ends a task at_payment". `buying/surface.test.ts` "holds the payment rules word for word, so the prompt stays the only control against an order action". "rule 6 names every order-class and power-class action of the registry". | existing | |
| W4 | The loop issues no device call without a guard verdict. | `buying/guard.test.ts` "a device call with no guard is never issued (an unreviewed call reaches the phone)". "admitWait refuses a device wait with no verdict". | existing | |
| W5 | A usage is final only from the totals line. | `llm/model-step.test.ts` "a small delta chunk after finish_reason with no totals line is not final (the cost undercount)". "the Workers AI totals line is final even after a smaller delta chunk". | existing | |
| W6 | `modelCopy` drops url queries and fragments, and strips the hidden-character class. | `buying/page-text.test.ts` "url, page.url and confirmation.url lose the query string and the fragment (secrets in the url)". "the hidden-character class is written with escapes only". "soft hyphen, Hangul fillers, the grapheme joiner and variation selectors leave the copy". | existing | |
| W7 | A `fetch` url outside the task scope closes `invalid_input`. | `buying/device-wait.test.ts` "a fetch url outside the task scope closes invalid_input and is never sent (the exfiltration path)". "a fetch url inside the task scope is sent". | existing | |
| W8 | `abort_task` checks the run fence inside its transaction. | `buying/device-wait.test.ts` "a stale attempt cannot abort the task (abort_task checks the fence in its transaction)". | existing | |
| W9 | Start needs a buying-ready socket and a lookup no older than 15 minutes. | `buying/start.test.ts` "Start with no buying-ready socket closes executor_unavailable, and an old lookup closes no_targets". "Start with a fresh lookup and a ready socket creates the task". | existing | |
| W10 | The `disabled` route applies to the buying tools. | `buying/surface.test.ts` "a disabled buying tool leaves the model tool list even when the surface offers it". `llm/tool_routes.test.ts` "disables get_buy_targets (the kill switch reaches the buying lookup)". | existing | |
| W11 | `TaskStore` reads live tasks with the predicate of the partial unique index. | `buying/task-store.test.ts` "hasLiveTask and the partial unique index agree on every status: a live task blocks a second task in the chat, a final one does not". | added | `LIVE` also excludes `awaiting_confirmation`: `hasLiveTask` disagrees with the index. |
| W11 | `deadlines()` uses the now of the caller. | `buying/effects.test.ts` "deadlines use the caller now". | existing | |
| W11 | One `isRecord`, and the `buildTaskSpec` comment. | No behavior. A shared helper and a comment. `buying/start.test.ts` "keeps two eligible targets lowest price first, and refuses them in the other order" pins the price order that the comment states. | existing | |

## Leftover fixes F1 to F9

| ID | Requirement | Test | Status | Proved by |
|---|---|---|---|---|
| F1 | A transaction-only hook member and `applyRunOutcome` refuse a plain store. | `buying/types.test.ts` "a transaction-only member refuses a plain store, a device admission needs its task, and only readySocket makes a ReadySocket". `database/chat-store-transaction.test.ts` "takes a sync callback, returns its value, and refuses a promise in the types". | added | `TxChatStore = ChatStore`: `pnpm typecheck` reports 7 unused `@ts-expect-error` directives. |
| F2 | The alarm runs the sweep before the claim and the release RPCs after the turn. | `buying/effects.test.ts` "the sweep runs before the claimed run". "the release RPC runs after the claimed run". | existing | |
| F3 | An admitted device wait always carries its `TaskFacts`. | `buying/types.test.ts` (same test as F1). | added | The device variant takes `task?: TaskFacts`: `pnpm typecheck` reports the unused directive. |
| F4 | Only `readySocket` makes a `ReadySocket`. | `buying/types.test.ts` (same test as F1). `buying/start.test.ts` "task_start on a socket that is not ready is an invalid frame". | added | The `[READY]` brand leaves `ReadySocket`: `pnpm typecheck` reports the unused directive. |
| F5 | An unparsable stored lookup behaves as "no targets". | `buying/start.test.ts` "Start after a lookup whose result failed the BuyTargets check closes no_targets and never falls back to an older lookup". | added | `admitWait` falls back to an older parsable lookup: Start creates a task. |
| F6 | A refused closing step returns `closing_spent` and ends `completed` with no `task_limit` copy. | `buying/limits.test.ts` "a task that goes final in its own run gets at most 2 closing steps". | existing | |
| F7 | `rearmFinishedRelease` re-arms only a finished release. | `buying/start.test.ts` "a task that ends while its reserve is in flight gives the reservation back". | existing | |
| F8 | Compaction numbers and blocks the results of each task on their own. | `buying/compaction.test.ts` "numbers and blocks the results of each task on their own (two tasks in one chat)" and the four F8 review tests after it | existing | |
| F9 | Each rule that commit `eeb94b8` deleted has a test or a type. | The 19 tests of commit `f71a40e` and the 25 that existed (table in that commit). | existing | |

## Required cases

| ID | Requirement | Test | Status | Proved by |
|---|---|---|---|---|
| C1 | A reconnect sends the open `browser_step` again once. The frame has `pending: true` and the same `tool_use_id`. No second call issues. | `buying/replay.test.ts` "a reconnect redispatches the open browser_step once, with pending true and the same tool_use_id, and issues no second call". | added | (a) `redispatchPending` sends twice: 2 deliveries. (b) It sends `pending: false`. (c) It sets the run back to `pending`: the run leaves its wait. |
| C2 | The same result sent twice closes the call once. | `buying/replay.test.ts` "the same result sent twice closes the call once and resumes the run once". | added | `decideAndWrite` reads every call as pending: the second submission tries a second close. |
| C3 | Two chats of one user send `task_start` at the same time. Exactly one gets a grant. | `buying/reservation.test.ts` "two chats of one user that send task_start at the same time get exactly one grant". | added | (a) `reserveFor` ignores the probe answer. (b) `handleTaskStart` ignores the reserve answer. Each gives 2 grants. |
| C4 | The gate is off. In a full chat turn, no buying frame and no buying tool reach any socket. | `buying/surface.test.ts` "with the gate off, no buying frame and no buying tool reach any socket in a full chat turn, even with a task row left from a gate change". | added | (a) `buyingReadySockets` takes every direct socket: a `task_state` frame reaches a plain socket. (b) `TOOL_SPECS` keeps the `buying_v1` tools: the run stops at a Start wait. |
| C5 | No log line holds page text, tool input or a result value. | `buying/e2e.test.ts` "no log line holds page text, tool input or a result value (Notion review focus: a secret leak)". | added | (a) `sendDeviceCall` logs the call input. (b) `admitToolResult` logs the payload. Removing the log allowlist alone does not fail the test, because no caller passes text. |
| C6 | Page text that tells the model to act stays inside the nonce wrapper. The check reads the model request. | `buying/page-text.test.ts` "page text that tells the model to act stays inside the nonce wrapper, under the rule that marked text is data". | added | `modelCopy` does not wrap the `browser_step` observation. |

## Bug found

| Where | Defect | Test | Fix |
|---|---|---|---|
| `src/direct/results.ts` | A duplicate or late device result sent a `turn_end` for its submission ID. That ID names no turn. The frame has no `reason`, so it fails `AgentTurnEndFrame` on a negotiated socket. | C2 (the two `turn_end` checks), and `direct/agent.test.ts` "after the task is final, the original executor can still report late, and another executor cannot (case 7)". | A device result ends no turn. `turnEnd` applies to human calls only. |

## Count

44 rows: 28 existing, 15 added, 1 out of Layer A (P6).
