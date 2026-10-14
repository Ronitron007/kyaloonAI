# Node 14 · Browser tools and the task model: implementation plan

**Goal:** The chat agent drives the phone browser through tools. It works inside a durable task with fixed limits (option A, decision #14).

**Spec:** `docs/superpowers/specs/2026-10-14-node-14-browser-tools-design.md`. The decision ids N14-D1 to N14-D46 refer to it. Grounding: `docs/superpowers/specs/2026-10-14-node-14-browser-tools-context.md`.

**Base:** `origin/staging` at `9187174` (contract release 4). **Branch:** `abhay/node-14-browser-tools`. **Worktree:** `/Users/abhaygodara/Documents/Projects/kyaloonAI/.worktrees/abhay/node-14-browser-tools`.

**Second repo:** RealDose, for unit U11 only.

## How to run this plan

1. One owner agent runs the units in order, U1 to U11, in this worktree.
2. Read the spec and the context document in full before U1.
3. Read `CLAUDE.md`, the node 07 spec and the node 07 plan before U1.
4. Write the failing tests of a unit first. Run them and see them fail.
5. Then write the code until the tests pass.
6. Run `pnpm typecheck` and `pnpm test` at the end of each unit.
7. Commit after each green unit. Use one conventional-commit message for each unit.
8. Write each commit message to a file and use `git commit -F <file>`.
9. End each commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
10. Prefix every git command with `git -C <worktree path>`. Check the branch before each commit.
11. Never push to `main`. Never open a PR against `main`.
12. Open the kyaloonAI PR with `gh pr create --base staging`.
13. Do not use Fable models for any part of this work.
14. Do not change `src/contracts/agent-contracts.ts`. Node 14 makes no contract release (N14-D41).
15. Keep `BUYING_AGENT_ENABLED` at `"false"` in `wrangler.jsonc` and in `vitest.config.ts`.
16. Write prose in docs, comments and commit messages in ASD-STE100 style.

**Rules that every unit keeps.**

- `ctx.storage.transactionSync` holds no `await`, no RPC, no model call and no socket send.
- Every hook member stays synchronous.
- Drizzle uses the `db.select()` builder only.
- Strict TypeScript: no `any`, no `@ts-ignore`, no non-null escape that hides a real gap.
- Logs use the closed allowlist in `src/llm/log.ts`. No message text, tool input, tool result or page text reaches a log.
- Each test names the defect that it catches. A test asserts an observable result, not a call count of an internal function.

**Unit order.** The riskiest unknown goes first (the stream shape for cost). The limit spine goes second, because every later unit depends on the hook interface. The order follows the code coupling in `tool_loop.ts` and `results.ts`.

| Unit | Title | Commit type |
|---|---|---|
| U1 | Usage capture | `feat(llm)` |
| U2 | Schema, migration 0006, transitions, TaskStore | `feat(buying)` |
| U3 | Limit spine | `feat(buying)` |
| U4 | UserDO reservation, ChatDO probe, release outbox | `feat(buying)` |
| U5 | Tool surface | `feat(buying)` |
| U6 | Start and grant | `feat(buying)` |
| U7 | Device path | `feat(buying)` |
| U8 | Model view | `feat(buying)` |
| U9 | Jev seam | `feat(buying)` |
| U10 | End-to-end test | `test(buying)` |
| U11 | RealDose `get_buy_targets` executor | `feat(quickcomm)` in RealDose |

## U1. Usage capture

**Files.**

- Edit `src/llm/model-step.ts`.
- Edit `tests/llm/model-step.test.ts`.
- Create, when the capture works: `tests/fixtures/kimi/2026-10-14-tool_call_streamed.jsonl`.

**Build.**

1. Try one fresh capture of a streamed tool call.
   - The script `scripts/capture-kimi-fixtures.ts` writes fixed file names under `<cwd>/tests/fixtures/kimi`.
   - Do not run it from the worktree root. It overwrites the existing real fixtures (repo invariant 3).
   - Make a scratch directory with an empty `tests/fixtures/kimi` inside it.
   - Run `pnpm --dir <worktree> exec tsx <worktree>/scripts/capture-kimi-fixtures.ts <accountId>` from that scratch directory.
   - Copy only the new `tool_call_streamed.jsonl` into the repo as `tests/fixtures/kimi/2026-10-14-tool_call_streamed.jsonl`.
   - The script needs the wrangler OAuth token in `~/Library/Preferences/.wrangler/config/default.toml`. Ask the user for the account id.
2. If the token is missing or expired, skip the capture. Use the existing real fixture `tests/fixtures/kimi/tool_call_streamed.jsonl` (2026-05-05).
3. Record which fixture the tests use in the commit message.
4. The REST capture shows the REST stream shape. The binding path through AI Gateway stays unverified (spec open question 12).
5. Change `StepAssembler`:
   - Keep the newest valid `usage` from any event. Read it before the skip at `model-step.ts:129-130` and the empty-choices return at `:136`.
   - A valid usage has `prompt_tokens` and `completion_tokens` as non-negative safe integers. Ignore any other usage.
   - Note when a valid usage arrives after `finish_reason`.
   - After `finish_reason`, keep parsing events for usage only. A malformed event after `finish_reason` does not fail the step.
6. Change `runModelStep`:
   - After the verdict is `completed`, read until `[DONE]`, the end of the stream, or `USAGE_GRACE_MS` (1500 ms).
   - The total timeout and the fence still apply during the grace read.
7. Add `usage: StreamUsage | null` to the `completed` and `model_failed` results. `StreamUsage` is `{ input_tokens, output_tokens, final }`.

**Tests first** (`tests/llm/model-step.test.ts`).

| Test | Defect it catches |
|---|---|
| `reads the final usage that arrives after finish_reason` (real fixture) | The reader stops at `finish_reason` and misses the final usage. |
| `keeps the newest usage when a later chunk has usage null` | The finish chunk overwrites a good usage with null. |
| `marks usage final only when it arrives after finish_reason` | A running count passes as the exact count. |
| `returns usage null when no event carries usage` | The reader invents numbers. |
| `stops the grace read after 1.5 s with no [DONE]` | A stream that never ends holds the run. |
| `a malformed event after finish_reason keeps the completed verdict` | Trailing garbage turns a good step into a failure. |
| `ignores a usage with a negative or fractional count` | Bad provider data reaches the cost meter. |
| `a model_failed result carries the usage seen so far` | A failed step looks free. |

**Verify.**

```bash
pnpm vitest run tests/llm/model-step.test.ts
pnpm typecheck
pnpm test
```

**Done when:** the real fixture gives `usage = { input_tokens: 136, output_tokens: 101, final: true }`.

## U2. Schema, migration 0006, transitions, TaskStore

**Files.**

- Edit `src/database/schemas/chat.ts`: add `buyingTasks` with the partial unique index `buying_tasks_live_chat_unique`. Add `toolCalls.guard_verdict`.
- Edit `src/database/schemas/user.ts`: add `taskReservation`.
- Create `src/database/migrations/0006_buying_tasks.sql` with `pnpm db:generate`. Rename the output to that name.
- Create `src/database/migrations/meta/0006_snapshot.json`. Add journal entry idx 6 with tag `0006_buying_tasks`.
- Edit `src/database/migrations-list.ts`: add `{ id: 7, name: '0006_buying_tasks', sql: M0006_BUYING_TASKS }` with the SQL inline.
- Edit `src/database/call-ledger.ts`: add `guard_verdict` to `NewCall` and `LedgerCall`. Add `latestAccepted(name)` and `deviceIntervals(task_id)`.
- Create `src/buying/transitions.ts` and `src/buying/task-store.ts`.
- Create `tests/database/buying-tasks-migration.test.ts`, `tests/buying/transitions.test.ts` and `tests/buying/task-store.test.ts`.

**Build.**

1. Write the columns of spec Q1. Use integer micro-USD for money.
2. Write the partial index with the five final statuses of `FINAL_TASK_STATUSES` (`agent-contracts.ts:1312`).
3. Write the pure table of spec Q2 in `transitions.ts`: `TRANSITIONS`, `holdsLock`, `transition`, `eventForIssue`, `eventForClosure`.
4. Type the table as a mapped type over `TaskStatus`, so a missing status fails `pnpm typecheck`.
5. Write `TaskStore` as the only SQL against `buying_tasks`. `apply` does a CAS on `revision`.
6. Make `apply` return null and log `task_transition_refused` for an illegal event. It never throws.
7. Write `currentTaskState(storage)`. It derives `pending` from the open ledger call and the `expires_at` of its run.
8. Check every `TaskState` with `validateTaskState` before it leaves the store.

**Tests first.**

| Test | Defect it catches |
|---|---|
| `migration 7 creates buying_tasks, task_reservation and guard_verdict in the ChatDO and the UserDO` | A missing list entry or a wrong journal index. |
| `the partial index refuses a second live task in one chat` | An index with no `WHERE` clause, or no index. |
| `the partial index accepts a new task after the first is final` | A plain unique index that blocks every later task. |
| `every status and event pair matches the spec table` (exhaustive) | A wrong or missing edge. |
| `a final status accepts no event` | A late result revives a task. |
| `a user cancel gives abandoned and Stop gives aborted` | The two outcomes share one status (N14-D9). |
| `leaving a lock-holding status arms the release` | A reservation that never goes back. |
| `awaiting_confirmation gives back the reservation and no event reaches ordered` | Node 14 claims an order (N14-D40). |
| `apply with a stale revision changes nothing` | A lost update between two writers. |
| `an illegal event leaves the row and the revision unchanged` | A refused event that still writes. |
| `the same event twice changes the row once` | A double transition on a retry. |
| `currentTaskState passes validateTaskState in every status` | An I09 break in a snapshot. |
| `pending comes from the open ledger call and the run deadline` | A stored copy of `pending` that drifts. |

**Verify.**

```bash
pnpm vitest run tests/database/buying-tasks-migration.test.ts tests/buying/transitions.test.ts tests/buying/task-store.test.ts
pnpm typecheck
pnpm test
```

Update any existing test that counts migrations, for example `tests/migrate.test.ts`.

**Done when:** migration 7 applies in both DOs, and the exhaustive transition test passes.

## U3. Limit spine

**Files.**

- Edit `src/buying/hooks.ts`: the revised interface of spec "Type sketch". Update `NO_BUYING`.
- Create `src/buying/meter.ts` and `src/buying/runtime.ts`.
- Edit `src/llm/tool_loop.ts`: lines `:147-178` and the three `scheduleNextAlarm` calls at `:159`, `:188` and `:343`.
- Edit `src/llm/run-outcome.ts`, `src/llm/recovery.ts` and `src/durable-objects/chat.ts` (the call at `:299`).
- Edit `src/llm/log.ts`: add `input_tokens`, `output_tokens`, `cost_micro_usd` and `estimated` to the allowlist.
- Edit the node 07 test fakes that list hook members, for example `tests/direct/agent.test.ts:58` (`taskHooks`).
- Create `tests/buying/limits.test.ts` and `tests/buying/run-end.test.ts`.

**Build.**

1. Change the hook interface in one commit. Replace `buyingTools`, `taskForRun` and `modelStepCap` (spec Q3).
2. Give `NO_BUYING` a member for each new hook. `admitModelStep` returns `{ kind: 'chat' }`. `screenCall` returns the call.
3. Keep node 07 behavior under `NO_BUYING`. A device call with no task still closes `no_running_task`.
4. In `runSteps`, build the messages before the step transaction.
5. Run the fence, `bumpModelSteps` and `admitModelStep` in one `transactionSync`.
6. Return `{ status: 'limit', scope: 'task' }` for a refused admission. Keep `{ status: 'limit', scope: 'chat' }` for `step > ITERATION_CAP`.
7. After `runModelStep` (`tool_loop.ts:172`), run `settleModelStep` in its own transaction, before the early returns. Do not check the fence there.
8. Add `task_id` to the gateway metadata at `tool_loop.ts:165`.
9. Write `meter.ts`: `priceMicroUsd`, `projectedUsage`, `activeMs` with the 120 s allowance, and `decideStep`.
10. Write the usage rule of spec Q5: exact for a final usage, else an estimate with the flag `estimated`.
11. Log `llm_usage` once per step.
12. Add `onRunEnded` to `applyRunOutcome` for `completed`, `limit`, `failed`, and `infra_failed` with verdict `failed`.
13. Add the copy `task_limit` to `FIXED_ERRORS`. Pick it when the outcome scope is `task`.
14. Add a `hooks` parameter to `recoverExpiredLeases`. Call `onRunEnded('failed')` on a `failed` verdict. Pass the hooks from `runRecovery`.
15. Pass the hooks to the three bare `scheduleNextAlarm(ctx)` calls in `tool_loop.ts`.
16. Write the closing-step rule (2 steps) in `decideStep`.

**Tests first.**

| Test | Defect it catches |
|---|---|
| `step 41 makes no model call and ends the task failed/limit` (Notion test 2) | A per-run cap, or a model call before the check. |
| `the turn ends with reason limit and the task_limit copy` | The old "5 iterations" copy for a task limit. |
| `a task that spans two runs counts steps across both runs` | The counter resets at the Start run boundary. |
| `16 active minutes refuse the next step` | No minute limit. |
| `a 20-minute handoff inside 25 minutes of wall time still admits a step` | Human waits count as active time. |
| `browser_step phone time counts up to 120 s for each step` | Phone work counts zero, so the cap never fires. |
| `cost at the cap refuses the step` | No cost limit. |
| `settle replaces the reservation with the real cost` | A double charge or a missing charge. |
| `a crash between admit and settle leaves the reservation charged` | A crash makes a step free. |
| `a stale attempt that settles late still pays for its step` | The fence drops spent money. |
| `missing usage charges the projection with the flag estimated` | A step with no usage costs zero. |
| `a failed model step is still charged` | Recovery looks free. |
| `a text-only end of the driving run fails the task cannot_proceed` | A silent agent holds the reservation. |
| `a final lease failure fails the task internal_error` | `recoverExpiredLeases` skips the task. |
| `a task that goes final in its own run gets at most 2 closing steps` | An endless run after `abort_task`. |
| `the loop alarm calls include the hook deadlines` | `scheduleNextAlarm(ctx)` misses task deadlines. |
| `gateway metadata carries task_id` | Gateway logs that cannot join a task. |
| `the llm_usage log keeps the token and cost fields` | The allowlist drops the meter fields. |

Seed tasks through `TaskStore` and claimed runs through `seedClaimedRun` (`tests/llm/loop-kit.ts:45`). Drive the model with `callsReply` and `queueReplies`.

**Verify.**

```bash
pnpm vitest run tests/buying/limits.test.ts tests/buying/run-end.test.ts tests/llm/tool_loop.test.ts tests/llm/recovery.test.ts
pnpm typecheck
pnpm test
```

**Done when:** Notion test 2 passes, and the full node 07 suite stays green under `NO_BUYING`.

## U4. UserDO reservation, ChatDO probe, release outbox

**Files.**

- Edit `src/durable-objects/user.ts`: add `reserveTask` and `releaseTask`.
- Edit `src/database/user-store.ts`: the reservation row reads and writes.
- Create `src/buying/effects.ts`: `decideReserve`, `sweepTasks`, `announceTaskStates`, `drainReleases`.
- Edit `src/durable-objects/chat.ts`: add the RPC `taskHoldsReservation`. Change the alarm order (N14-D46).
- Edit `src/buying/runtime.ts`: `deadlines()`.
- Create `tests/buying/reservation.test.ts` and `tests/buying/effects.test.ts`.

**Build.**

1. Write `decideReserve(holder, task_id)` as a pure function: `take`, `already` or `probe`.
2. In `reserveTask`, run the decision in a transaction. Await the probe outside any transaction, with a 3 s bound.
3. Replace a holder only with a CAS on its old `task_id`.
4. Make `releaseTask(task_id)` run `DELETE ... WHERE task_id = ?`.
5. Make `taskHoldsReservation(task_id)` read the ChatDO row and return `holdsLock(status)`. A missing row returns false.
6. Write the release outbox: `pending`, then `done`. Use the backoff 1 s, 5 s, 30 s, then 5 minutes.
7. Make `deadlines()` return `now` for a due release or a due `task_state` send. Return `release_next_at` during a backoff.
8. Change the alarm: closeLapsed, `runRecovery`, `announceRunEnd`, `sweepTasks`, `announceTaskStates`, `runNextTurn`, `syncChatIndex`, `drainReleases`.

**Tests first.**

| Test | Defect it catches |
|---|---|
| `a reserve for a free user takes the reservation` | No reservation row. |
| `a reserve for the holding task returns reserved again` | A retry looks like a conflict. |
| `a reserve while a live task holds the reservation returns busy` | Two lock-holding tasks for one user. |
| `a reserve takes over when the holding task is final` | A lost release blocks the user forever. |
| `a reserve takes over when the holding chat has no task row` | A deleted chat blocks the user forever. |
| `a probe that times out answers busy` | A slow ChatDO grants a second task. |
| `release deletes only the matching task_id` | A release frees the reservation of another task. |
| `a failed release retries after 1 s, 5 s, 30 s, then 5 minutes` | A release that never retries, or retries in a tight loop. |
| `deadlines return now while a release is due` | The alarm never runs the outbox. |
| `two chats that probe each other at the same time both finish` | A deadlock between two ChatDOs and one UserDO. |
| `the sweep fails a lock-holding task whose run is terminal` | A missed hook leaves a task running. |
| `the release RPC runs after the claimed run` | A slow UserDO delays a claimed run. |

**Verify.**

```bash
pnpm vitest run tests/buying/reservation.test.ts tests/buying/effects.test.ts tests/user-do.test.ts
pnpm typecheck
pnpm test
```

**Done when:** the pool runs the probe across two ChatDOs and one UserDO with no deadlock.

## U5. Tool surface

**Files.**

- Create `src/buying/tools.ts` and `src/buying/prompt.ts`.
- Edit `src/llm/tool_specs.ts`: join `BUYING_DEFINITIONS` to `CAPABILITY_DEFINITIONS`. Filter `TOOL_SPECS` by contract release.
- Edit `src/buying/runtime.ts`: `surface()`.
- Edit `src/llm/server_tools.ts`: check the `get_buy_targets` result (N14-D43).
- Edit `tests/llm/tool_specs.test.ts:51`: 17 definitions become 20.
- Create `tests/buying/surface.test.ts` and `tests/buying/tool-schemas.test.ts`.

**Build.**

1. Write `toModelSchema(zod)` with `z.toJSONSchema(schema, { io: 'input', reused: 'inline' })` from `zod/v4`. Remove `$schema`.
2. Make `toModelSchema` throw at load on a `$ref` or on a root that is not an object.
3. Write `flattenBrowserStepSchema()` by a walk over the branches of the `Action` union (`agent-contracts.ts:1693`).
4. Write `describeBrowserStep(BROWSER_ACTION_CONTRACTS)`: one line per type, then the batch rules.
5. Write `BUYING_DEFINITIONS` with the kinds and executors of spec Q7. Do not add a capability kind.
6. Write a `ToolSpec` for each device tool. Device tools get no `CapabilityDefinition`.
7. Filter `TOOL_SPECS` with `getCapabilityContract(name)?.release !== 'buying_v1'`.
8. Write `surface()` with the three phases of spec Q7. Read the open sockets for a buying-ready socket.
9. Write the buying section of spec "Page text and the system prompt section". Add it only when the surface offers a buying tool.
10. Write `taskBlock(spec)` as canonical JSON of the projected TaskSpec.
11. Parse the `get_buy_targets` result with `BuyTargets` and `validateBuyTargets`. Throw a `ToolCallError` with friendly text on a failure.
12. Install the hooks in the ChatDO constructor only when `agentGate()` is true (N14-D45).

**Tests first.**

| Test | Defect it catches |
|---|---|
| `TOOL_SPECS holds no buying_v1 tool` | Buying tools reach every ordinary chat. |
| `with BUYING_AGENT_ENABLED false the model gets no buying tool and no buying prompt` (frame predicate 4) | The gate does not hold. Drive a ChatDO with the gate off and read the tools of the `env.AI.run` request. |
| `surface offers get_buy_targets and start_purchase_task only with a buying-ready socket` | Start reaches a phone that cannot run it. |
| `surface offers the five task tools only to the active run of a running task` | Browser tools leak to another run. |
| `surface hides Start while a task holds the reservation` | Two tasks in one chat. |
| `schemaErrors never refuses a value that zod accepts` | The two validators drift. Use the samples in `tests/contracts/samples.ts`. |
| `the derived schemas have no $ref and an object root` | Kimi gets a schema that it cannot resolve. |
| `the flat browser_step schema lists all 31 action types` | An action type goes missing (N14-D29). |
| `describeBrowserStep gives the same bytes twice and one line per type` | A prompt that breaks the cache prefix. |
| `the buying tool specs stay under 24 KB` | A schema that eats the token budget. |
| `get_buy_targets and abort_task dispatch as internal tools` | `isInternalTool` refuses them. |
| `an invalid BuyTargets result reaches the model as tool error text` | The model plans a Start from a broken result. |

**Verify.**

```bash
pnpm vitest run tests/buying/surface.test.ts tests/buying/tool-schemas.test.ts tests/llm/tool_specs.test.ts tests/llm/server_tools.test.ts
pnpm typecheck
pnpm test
```

**Done when:** the frame predicate 4 test passes, and the surface phase test is green.

## U6. Start and grant

**Files.**

- Create `src/buying/task-spec.ts` and `src/buying/start-grant.ts`.
- Edit `src/direct/frames.ts` (a `task_start` case near `:241`).
- Edit `src/durable-objects/chat-direct.ts` (route `task_start` after the barrier at `:195-199`, and `:237` for `resume_complete.task`).
- Edit `src/direct/results.ts` (`:109-115` for `controlFacts`, `:121` for the Start submitter check).
- Edit `src/llm/tool_loop.ts` (`admitWait` for Start, the `no_targets` cause at `:259`, the Start card at `:303-306`).
- Edit `src/buying/runtime.ts` (`admitWait` for Start, `controlFacts`, the Start events in `onCallClosed`).
- Edit `src/buying/effects.ts` (`task_state` sends).
- Create `tests/buying/start.test.ts`. Extend `tests/buying/reservation.test.ts`.

**Build.**

1. Write `buildTaskSpec` with the `max_total_inr` default (N14-D31). `validateTaskSpec` must return no error.
2. Write `mintTaskId` to match the `TaskId` pattern (`agent-contracts.ts:424`).
3. In `admitWait` for Start, read `latestAccepted('get_buy_targets')`. Parse it with `BuyTargets`.
4. Close the Start call with `no_targets` when no eligible target exists.
5. Create the task as `created`. Pin `task_id` and `contracts_hash` on the Start row.
6. Send the Start card only to buying-ready sockets. Keep the Start input `{}` (N14-D30).
7. Parse `task_start` only on a ready socket with `parseContract('TaskStartRequest', ...)`.
8. Write `decideGrant` as a pure function with the checks of spec Q4.
9. Write `handleTaskStart` with the five steps of spec Q4. Echo only owned and validated ids in an error.
10. Write `grant_ref` on the Start ledger row in the grant transaction.
11. Add `...hooks.controlFacts(store, call)` to `PersistedCall`. Give a granted Start its grant, spec and contracts.
12. Extend the submitter check at `results.ts:121` to a granted Start, with phase `start`.
13. Map the Start closures to the events of spec Q2 in `onCallClosed`.
14. Send `task_state` to owner sockets when `revision > announced_revision`.
15. Fill `resume_complete.task` with `currentTaskState`.

**Tests first.**

| Test | Defect it catches |
|---|---|
| `a second task for the same user is refused with task_busy while one runs` (Notion test 3) | Two lock-holding tasks across two chats. |
| `after the first task aborts and its release drains, the same request is granted` | A refusal that never clears. |
| `a throw between the reserve and the grant, then a retry, gives one grant` | A crash leaves a half grant. |
| `the same request twice replies replayed true with no second RPC` | A retry takes a second reservation. |
| `the same request id with another digest gets request_conflict` | A replay with changed settings. |
| `a second request id for a granted Start gets task_busy` | Two phones race one Start. |
| `settings above the caps are refused` | A client raises a server cap. |
| `Start with no eligible target closes no_targets and the model hears it` | A task with no target. |
| `Start creates a created task pinned to the newest accepted get_buy_targets result` | A stale or wrong spec. |
| `the Start card and task_state(created) go only to buying-ready sockets` | A v1 socket gets a buying card. |
| `task_start on a socket that is not ready is an invalid frame` | A non-negotiated socket starts a task. |
| `started with the granted target moves the task to running under the new run id` | The wrong run drives the task. |
| `started with another target closes invalid_result and fails the task internal_error` | A result that does not match the grant. |
| `cancelled gives abandoned and arms the release` | A user cancel holds the reservation. |
| `Start expiry gives expired and arms the release` | An expired Start holds the reservation. |
| `a late started cannot revive a final task` | A late result restarts a task. |
| `a granted Start result from another connection gets executor_mismatch` | Another phone answers the Start. |
| `resume_complete carries the current task state` | A reconnecting phone loses the task. |
| `every task_state frame passes validateTaskState` | An I09 break on the wire. |

Use `mustConnect` and `Client` from `tests/direct/kit.ts`. Turn the gate on for one instance, as `gated` does in `tests/direct/agent.test.ts:25`.

**Verify.**

```bash
pnpm vitest run tests/buying/start.test.ts tests/buying/reservation.test.ts tests/direct/frames.test.ts tests/direct/results.test.ts
pnpm typecheck
pnpm test
```

**Done when:** Notion test 3 passes through two ChatDOs, one UserDO and two direct sockets.

## U7. Device path

**Files.**

- Edit `src/llm/tool_loop.ts`: `screenCall` after `checkCall` (`:180`), `admitWait` for device calls (`:240-293`), and `case 'abort_task'` in `dispatchCore` (`:440`).
- Edit `src/direct/agent.ts`: the redispatch gate at `:96`, and the closure at `:145`.
- Edit `src/llm/recovery.ts`: the expiry gate at `:98-101`.
- Edit `src/direct/results.ts`: `onCallClosed` with a `CallClosure` at `:219-222`.
- Edit `src/buying/runtime.ts`: `screenCall`, `admitWait` for device calls, `eventForIssue`, the device events, and `abortTaskForRun`.
- Create `tests/buying/device-wait.test.ts` and `tests/buying/invalid-result.test.ts`.

**Build.**

1. Make `screenCall` run `validateBrowserStepForTask` for a valid `browser_step` of a running task.
2. Return an `InvalidCall` with reason `invalid_input` and the error paths on a failure.
3. Make `admitWait` for a device call check `running`, then the executor and the connection.
4. Apply `eventForIssue` in the issue transaction.
5. Pin `task_id`, `executor_id`, `contracts_hash` and `guard_verdict` on the device row.
6. Pass the validated payload and the continuation run id to `onCallClosed`. Apply `eventForClosure` there.
7. Change the `redispatchPending` gate to "the task is not final" (N14-D22).
8. Change the `expireWaits` gate to "the task is not final and no Stop exists".
9. Write `abortTaskForRun`: apply `model_aborted(code)` and return `AbortTaskResult`.

**Tests first.**

| Test | Defect it catches |
|---|---|
| `a browser_step call waits, its result continues the same turn, and the next model call sees the result` (Notion test 1) | A second wait path, or a lost resume. Use real hooks, not `seedDeviceWait`. |
| `the raw device call goes only to the bound socket` | An observer socket gets raw device input. |
| `a browser_step with an unpinned target_id closes invalid_input with paths and is never sent` | I08 runs too late or not at all. |
| `a new_tab url outside the scope closes invalid_input` | The phone opens an outside host. |
| `request_handoff moves the task to needs_user at issue and back to running on its result` | A task stuck in `needs_user`. |
| `stop_at_payment moves the task to at_payment and user_says_ordered moves it to awaiting_confirmation` | A wrong payment edge. |
| `a reconnect during a handoff redispatches the open call` | The `running` gate drops the call. |
| `an expired handoff resumes the run and the task becomes expired` | The user gets no explanation. |
| `a device call on a task that is not running closes no_running_task` | A new device call while the user holds control. |
| `abort_task fails the task with its code and the model gets AbortTaskResult` | An abort that leaves the task running. |
| `a device result with cancelled gives abandoned` | A user cancel looks like Stop. |
| `a StepResult with 5 actions closes once as invalid_result with a rejected ACK and the run resumes` (Notion test 5) | The Notion "keep waiting" rule instead of spec 7.5. |
| `a StepResult with an unknown action status closes once as invalid_result` (Notion test 5) | A bad status reaches the model as data. |
| `the task stays running after an invalid result` | An invalid result ends the task. |
| `an envelope failure keeps the call open` | A broken frame closes the call. |

**Verify.**

```bash
pnpm vitest run tests/buying/device-wait.test.ts tests/buying/invalid-result.test.ts tests/direct/agent.test.ts tests/llm/recovery.test.ts
pnpm typecheck
pnpm test
```

**Done when:** Notion tests 1 and 5 pass with real hooks.

## U8. Model view

**Files.**

- Create `src/buying/page-text.ts` and `src/buying/compaction.ts`.
- Edit `src/direct/results.ts`: replace `forModel` (`:69-74`) with `modelCopy` at `:200-202`. Sanitize in `lateNoteText` (`:63-66`).
- Edit `src/llm/translator.ts`: the `compaction` input of `toOpenAI` (`:123`).
- Edit `src/llm/tool_loop.ts`: pass `surface.systemSuffix` and `surface.compaction` to `toOpenAI`.
- Create `tests/buying/compaction.test.ts` and `tests/buying/page-text.test.ts`.

**Build.**

1. Write the sanitize step of spec "Page text and the system prompt section".
2. Make `modelCopy` sanitize every string and wrap the three observation fields, each with its own nonce.
3. Store device and Start results through `modelCopy`. Keep the content shape. Replace only the `json` value.
4. Write `compactionPlan(results, every)` with the boundary of spec Q6.
5. Render a compacted result as one line in `toOpenAI`. Never change a stored row.
6. Put the buying section and the task block after `COMPLETE_SYSTEM_PROMPT` in the system message.
7. Check that `replayFrames` and the public projection still read the stored Start result (spec open question 9).

**Tests first.**

| Test | Defect it catches |
|---|---|
| `results 1 to 12 become one line each and keep every status line and per-action status` (Notion test 4) | Compaction drops a status. |
| `the newest result stays in full` (Notion test 4) | The model loses the current page. |
| `the output for n = 13 and n = 14 is byte-identical through result 12` | The cache prefix changes on each step. |
| `the same input gives the same bytes` | A nondeterministic line. |
| `no compacted line holds detail, ref_hint or page text` | Page text escapes its wrapper. |
| `for n = 1 to 60 the prefix changes only when (n - 1) % 12 == 0` | A drifting boundary. |
| `the stored rows do not change` | Compaction rewrites history. |
| `zero-width, BiDi, private-use and tag characters leave every string of the payload` | Hidden text reaches the model. |
| `observation, page.observation and confirmation.observation each get their own wrapper` | A nested observation stays unwrapped. |
| `the Start result is stored through modelCopy` | The Start page skips the wrapper. |
| `the nonce stays stable across renders` | The prefix changes on each attempt. |
| `the submission digest uses the raw frame` | Dedup breaks after sanitize. |
| `a late note is sanitized` | A late result skips the strip. |
| `the task block sits in the system message and stays the same across the steps of one task` | The task spec moves and breaks the prefix. |
| `replay and the public projection read the stored Start result` | The new storage shape breaks reconnect. |

**Verify.**

```bash
pnpm vitest run tests/buying/compaction.test.ts tests/buying/page-text.test.ts tests/llm/translator.test.ts tests/direct/results.test.ts tests/wire/public-content.test.ts
pnpm typecheck
pnpm test
```

**Done when:** Notion test 4 passes.

## U9. Jev seam

**Files.**

- Create `src/buying/guard.ts`.
- Edit `src/llm/tool_loop.ts`: `TurnDeps.guard` (`:57-66`) and the seam at `:185-187`.
- Edit `src/buying/runtime.ts`: `admitWait` writes the verdict.
- Edit `src/direct/agent.ts`: `redispatchPending` needs `guard_verdict === 'allow'` (`:93`).
- Create `tests/buying/guard.test.ts`.

**Build.**

1. Write `DeviceCallGuard` and `ALLOW_ALL`.
2. Review only the wait call, and only when it is a device call.
3. Wrap the review in `boundedAwait`. Treat a throw or a timeout as `deny` (N14-D20).
4. Pass the verdict into `commitBatch`. Let `admitWait` write it on the row.
5. Close a denied call `invalid_input` with paths `[]` and `continueModel: true`.
6. Log `guard_denied` with `task_id`, `tool_use_id` and `code`.

**Tests first.**

| Test | Defect it catches |
|---|---|
| `a denied device call closes invalid_input with paths [] and logs guard_denied` | A deny that still issues. |
| `a denied call is never sent and never redispatched` | A reconnect bypasses the deny. |
| `a call with a null verdict is never redispatched` | An old row skips the seam. |
| `an allowed call redispatches after a reconnect` | The check blocks good calls. |
| `a guard that throws or times out denies the call` | A broken guard fails open. |
| `a stale attempt after the guard await writes nothing` | The await opens a race. |

**Verify.**

```bash
pnpm vitest run tests/buying/guard.test.ts tests/direct/agent.test.ts
pnpm typecheck
pnpm test
```

**Done when:** the deny and redispatch tests pass.

## U10. End-to-end test

**Files.**

- Create `tests/buying/kit.ts` (a `FakePhone` that answers from `tests/contracts/samples.ts` and echoes `ref` and `target_id`).
- Create `tests/buying/e2e.test.ts`.
- Edit `src/durable-objects/chat.ts`: add `protected turnDeps` beside `protected hooks`, so a test passes a `fetch` stub.

**Build.**

1. Serve a `BuyTargets` fixture for one Blinkit target through the `fetch` stub.
2. Connect one negotiated socket and one observer socket.
3. Run the flow:
   1. A `user_msg` goes in. The model calls `get_buy_targets`, then `start_purchase_task`.
   2. The Start card and `task_state(created)` reach only the agent socket.
   3. The phone sends `task_start` and gets a grant.
   4. The phone returns `started`, and run 2 claims.
   5. The model sends 3 `browser_step` calls, then `stop_at_payment`.
   6. Assert that the task is `at_payment` while the `stop_at_payment` call waits.
   7. The phone returns `user_says_ordered`. The task becomes `awaiting_confirmation`. The model sends the final text.

**Tests first** (`tests/buying/e2e.test.ts`).

| Assertion | Defect it catches |
|---|---|
| The task is `at_payment` while `stop_at_payment` waits (frame predicate 3). | A wrong payment edge. |
| Every ledger row closes exactly once. | A double close or an open call. |
| `step_count` equals the model steps after Start. | A wrong counter. |
| The task cost is greater than 0. | No usage capture. |
| The UserDO reservation is empty after the effects pass. | A reservation that never goes back. |
| The `task_state` revisions rise strictly. | Out-of-order snapshots. |
| Every `task_state` snapshot passes `validateTaskState`. | An I09 break. |
| No raw device input reaches the observer socket. | A raw call leaks to another socket. |

**Verify.**

```bash
pnpm vitest run tests/buying/e2e.test.ts
pnpm typecheck
pnpm test
pnpm contracts:check
```

**Done when:** the e2e test passes with every assertion in the table.

## U11. RealDose `get_buy_targets` executor

**Repo:** `/Users/abhaygodara/Documents/Projects/RealDose`. **Branch:** `abhay/node-14-get-buy-targets` from `origin/staging`. **Worktree:** `.worktrees/abhay/node-14-get-buy-targets` inside the RealDose repo. **PR base:** `staging`.

**Before code.**

1. Read RealDose `CLAUDE.md`, `docs/practices/architecture.md` and `docs/practices/testing.md`.
2. Commit a short plan pointer in RealDose before any code (RealDose invariant 2). Use `docs/superpowers/plans/2026-10-14-node-14-get-buy-targets.md`. It links to this plan and the spec.
3. Keep RealDose invariant 11. The executor reads an existing listing map. It decides no match and no grade.

**Files.**

- Create `api/src/quickcomm/get-buy-targets.ts`.
- Create `api/src/quickcomm/__tests__/get-buy-targets.test.ts`.
- Edit `api/src/routes/internal-chat-tools.ts`: add `get_buy_targets` to `EXTERNAL_CHAT_TOOLS` (`:21`). Add the executor to `defaultChatToolExecutors` (`:45`). Map `ChatToolInputError` to 400 `{ error }`.
- Edit `api/src/routes/__tests__/internal-chat-tools.test.ts`.

**Build.** Follow the seven steps in the spec section "The RealDose alpha `get_buy_targets` executor". Import the contracts from `@kyaloon/shared/agent-contracts`.

**Tests first.**

| Test | Defect it catches |
|---|---|
| `a Blinkit-mapped product returns contract-valid BuyTargets` | A target that the Worker refuses. |
| `the target url is the Blinkit web PDP and its host is in scopeHosts` | An I08 failure at Start. |
| `a fresh qc_availability row gives priceSource live and its availability` | A stale price shown as live. |
| `with no fresh row the price is the catalog price with priceSource seed` | A missing price breaks the target. |
| `maxUnitPriceInr equals maxUnitPriceInrFor of the first eligible target` | `validateBuyTargets` refuses the result. |
| `a product with no form or strength answers 400 not buyable by the agent yet` | The executor invents a dose. |
| `a product with no Blinkit listing answers 400` | An empty target list reaches the Worker as a success. |
| `the route serves get_buy_targets behind the HMAC check` | A 404 `unknown_tool` (the two-repo trap). |
| `an unsigned request gets 401` | The route skips the signature. |

**Verify.**

```bash
cd /Users/abhaygodara/Documents/Projects/RealDose/.worktrees/abhay/node-14-get-buy-targets/api
npx vitest run src/quickcomm/__tests__/get-buy-targets.test.ts src/routes/__tests__/internal-chat-tools.test.ts
npm run typecheck
npm test
```

**Read-only staging check.**

1. Ask the user which env file points at the staging database.
2. Run `executeGetBuyTargets` once for one Blinkit-mapped product, read-only, through a one-off `npx tsx` call.
3. Parse the output with `BuyTargets` and `validateBuyTargets`.
4. Record the product id and the result in the RealDose PR body.
5. If no staging credentials exist, record the check as INCONCLUSIVE in the PR body.

**Done when:** the unit tests pass. The staging check returns contract-valid BuyTargets, or the PR records it as INCONCLUSIVE.

## Close

**Final gates in kyaloonAI.**

```bash
pnpm typecheck
pnpm test
pnpm contracts:check
```

Then run the review gates of `.audit/frame.md`: interrogate (opus, sonnet, haiku), code review, deslop and no-comments. Open the PR with `gh pr create --base staging`.

**Notion tests.**

| Notion test | Unit | Test that proves it |
|---|---|---|
| A `browser_step` call waits, its result continues the same turn, and the next model call sees the result. | U7 | `tests/buying/device-wait.test.ts`: `a browser_step call waits, its result continues the same turn, and the next model call sees the result` |
| Step 41 returns a limit error and ends the task as failed. | U3 | `tests/buying/limits.test.ts`: `step 41 makes no model call and ends the task failed/limit` |
| A second task for the same user gets refused while one runs. | U6 | `tests/buying/reservation.test.ts`: `a second task for the same user is refused with task_busy while one runs` |
| Compaction keeps all status lines and the latest observation. | U8 | `tests/buying/compaction.test.ts`: `results 1 to 12 become one line each and keep every status line and per-action status`, `the newest result stays in full` |
| The Worker rejects a result with 5 actions or an unknown status. | U7 | `tests/buying/invalid-result.test.ts`: the two Notion test 5 cases. Each closes once as `invalid_result` (spec 7.5). |

**Frame predicates (`.audit/frame.md`).**

| Predicate | Unit | Proof |
|---|---|---|
| 1. `pnpm test` and `pnpm typecheck` pass at the PR head. | All | The final gates above. |
| 2. The five new tests pass. | U3, U6, U7, U8 | The Notion test table above. |
| 3. One end-to-end test reaches `at_payment`. | U10 | `tests/buying/e2e.test.ts` |
| 4. With `BUYING_AGENT_ENABLED=false` the model gets no buying tool. | U5 | `tests/buying/surface.test.ts`: `with BUYING_AGENT_ENABLED false the model gets no buying tool and no buying prompt` |
| 5. RealDose returns contract-valid BuyTargets for a Blinkit-mapped product. | U11 | `get-buy-targets.test.ts` and the read-only staging check |
| 6. The Notion "Done when" (S3 on the staging Worker, S4 with 20 tasks). | None | INCONCLUSIVE. See below. |

**The Notion "Done when" is out of reach.** S3 needs a real phone run on the staging Worker. S4 needs 20 tasks through these tools. Both need the phone agent client (node 21), which does not exist yet. Node 28 owns the S3 and S4 runs. The PR records this predicate as INCONCLUSIVE. It does not claim it.
