# Node 06 and Node 07: Change Summary

Date: 2026-10-04. Author: Abhay (`abhayg201`), with Claude Code.

This document lists every change of the node 06 and node 07 work in three repos: what changed, why, how to check it, the decisions made during the build, and what stays open.

## In short

- **Node 06** adds one shared contract package for the buying agent: schemas, invariant checks I01 to I16, fixtures and release tooling. kyaloon-app and RealDose hold byte-identical mirrors of release `4a67737`.
- **Node 07** makes the chat tool loop durable. Each tool call gets a ledger row and exactly one saved outcome. A crash never runs a call with side effects again. Every wait and lease has a persisted deadline and a recovery path.
- **Buying stays off.** `BUYING_AGENT_ENABLED` is `"false"` in every environment. The buying parts of node 07 are present but unreachable.
- **Ordinary chat changes in five visible ways.** The list is in "Changes a person can see" below.

## The pull requests

| Repo | PR | Branch | Base | What it holds |
|---|---|---|---|---|
| kyaloonAI | [Ronitron007/kyaloonAI#37](https://github.com/Ronitron007/kyaloonAI/pull/37) | `abhay/node-07-tool-loop` | `staging` | Node 06 package and release 3, node 07 code, this document. Also the spec commits of #35 and #36. |
| kyaloon-app | [Ronitron007/kyaloon-app#13](https://github.com/Ronitron007/kyaloon-app/pull/13) | `abhay/node-07-tool-loop` | `main` | The node 06 mirror and the node 07 reply tests. |
| RealDose | [Ronitron007/RealDose#402](https://github.com/Ronitron007/RealDose/pull/402) | `abhay/node-06-agent-contracts-mirror` | `staging` | The node 06 mirror. |

The specs are [Ronitron007/kyaloonAI#35](https://github.com/Ronitron007/kyaloonAI/pull/35) (node 06) and [Ronitron007/kyaloonAI#36](https://github.com/Ronitron007/kyaloonAI/pull/36) (node 07). Both are still open.

## Merge order and owner steps

1. Review the spec PRs #35 and #36, and the spec 8.3 change in "One change against the spec".
2. Add the secret `AGENT_CONTRACTS_SOURCE_TOKEN` to kyaloon-app and RealDose. It is a read-only token for the contents of kyaloonAI. Their C4 jobs fail without it.
3. Merge Ronitron007/kyaloonAI#37 with a merge commit, not a squash. The mirrors pin the release commit `4a67737`, and a squash removes it from `staging`.
4. Merge Ronitron007/kyaloon-app#13 and Ronitron007/RealDose#402.
5. Keep `BUYING_AGENT_ENABLED` at `"false"` until nodes 10, 14, 19 and 21 pass their gates.

## Node 06: shared contracts

### What it adds in kyaloonAI

| Path | What it is |
|---|---|
| `src/contracts/agent-contracts.ts` | The canonical package. Its only import is `zod/v4`, with `zod` pinned to `3.25.76`. It holds 177 schemas, the `{code, path, rule}` error model, the invariant checks I01 to I16, the capability registry (`CAPABILITY_CONTRACTS`), the v1 observation parser and renderer, and the fixture runner. |
| `src/agent-contracts.ts` | The facade. Worker code imports the contracts only through it. |
| `src/contracts/examples/*.json` | 640 contract fixtures. |
| `src/contracts/invariants.json`, `observation-v1.ebnf` | The invariant list and the observation grammar. |
| `src/contracts/agent-contracts.schema.json`, `contracts.lock.json` | The generated JSON Schema and the lock with the release hash. |
| `scripts/generate-contracts.ts`, `scripts/sync-contracts.ts`, `scripts/contracts-release.ts` | `pnpm contracts:generate`, `pnpm contracts:check` (C1, C3) and `pnpm contracts:sync` (C4 and the mirror write). |
| `.github/workflows/agent-contracts.yml` | C1, C2, C3 and the Worker typecheck (C5). |
| `tests/contracts/` | 896 tests: the fixture corpus, the invariants, the review fixes and the tooling. |

### The release

| Field | Value |
|---|---|
| Name and major | `agent-contracts@1` |
| Hash | `sha256:97d0563381f7d851291d82266f25c3a8ef77e3c6d756ccfdc9a50b56dcc6332e` |
| Release commit | `4a67737f7a0967dfa40b0f8f2fada8addf74c872` |
| Fixtures | 640 |

Release 3 replaced two earlier releases before any merge. It holds four amendments that node 07 needs:

| ID | Change |
|---|---|
| A1 | The I13 submission decision gives `{ack, error, new_row, receipt}`. Its facts carry `turn_id_taken` and the late-note digest. |
| A2 | Under `executor_unavailable`, every action is `outcome_unknown`, or every action is `not_run`. |
| A3 | The fixed unknown-outcome note applies to device calls only. |
| A4 | `ChatServerFrame` takes `ToolResultAck`, so a direct v1 socket may carry the MCQ result ACK. |

### The mirrors

| Repo | Path | Gate |
|---|---|---|
| kyaloon-app | `src/agent/contracts/` (mirror), `src/agent/agent-contracts.ts` (facade), `src/agent/agent-contracts.test.ts`, `src/agent/golden/` (one authored golden page), `.github/workflows/agent-contracts.yml` | C1 hash, C2 fixtures, C4 against the pinned release, C5 typecheck. 907 tests at the node 06 head. |
| RealDose | `packages/shared/src/agent-contracts/` (mirror), the export `@kyaloon/shared/agent-contracts`, `packages/shared/tests/agent-contracts.test.ts`, `.github/workflows/agent-contracts.yml`, `docs/practices/agent-contracts.md` | C1, C2, C4, and C5 as the NodeNext build plus an import of the export. 723 tests. |

Never edit a mirror by hand. Change the canonical package, cut a release, then run `pnpm contracts:sync -- --source-ref <sha> --app <path> --realdose <path> --write`.

The full decision table, the node 06 final review and the node 06 deferred minors are in `2026-10-04-node-06-shared-contracts-record.md`.

## Node 07: tool-loop robustness (slices 1 to 4)

Spec: `docs/superpowers/specs/2026-10-04-tool-loop-v2-design.md`. Plan: `docs/superpowers/plans/2026-10-04-node-07-tool-loop.md`. Operations note: `docs/operations/node-07-tool-loop.md`.

### Storage: migration 6

`src/database/migrations/0005_tool_call_ledger.sql` is additive and registered as migration ID 6.

| Table | One row for |
|---|---|
| `tool_calls` | Each tool call of each saved model response: state, dispatch state, outcome, result row, late note. |
| `tool_result_receipts` | Each client submission ID that the Worker admitted, with its digest and ACK. |
| `chat_index_sync` | The latest chat-index update that has to reach the UserDO. |
| `turn_runs` (new columns) | `expires_at`, `last_heartbeat_at`, `failure_count`, `lease_generation`, `lease_expires_at`, `failure_recorded_generation`, `model_steps`. |

`failure_count` starts at zero. It never copies `attempt_count`.

### One outcome for each call

- `src/database/call-ledger.ts` inserts, issues and closes ledger rows. A close is one `UPDATE ... WHERE status = 'open'`.
- `src/llm/closure.ts` holds `closeCall`, the one compare-and-close. Admission, expiry, orphan repair, the Stop primitive and server outcomes all call it. The losing path reads the winner.
- `src/llm/server-outcomes.ts` builds the node 06 `ServerToolResult` for each synthetic cause, with fixed notes.
- Tool IDs are minted as `tu_<assistant_seq>_<tool_index>` (`src/llm/ids.ts`). The provider sees `functions.<name>:<n>`.

### Runs, leases and failures

- A claimed run holds a 5-minute lease with a generation number. A write from an old generation fails.
- Three consecutive failed attempts fail a run. A success resets the count.
- The model step count persists before each call. The chat cap is 5 steps.
- `src/llm/run-outcome.ts` applies typed outcomes and sends fixed error text: `llm_timeout`, `llm_unavailable`, `internal_error`, `iteration_cap_reached`.

### The model step

`src/llm/model-step.ts` reads the SSE stream with `eventsource-parser` 4.1.1.

| Limit | Value |
|---|---|
| First byte | 120 s |
| Idle | 60 s |
| Total | 240 s |
| Size | 2 MiB |

The result is typed. A partial or malformed tool call never runs. The request sets `parallel_tool_calls: false`.

### Call checks and the batch policy

- `src/llm/validate-call.ts` checks each call in this order: argument parse, size, registry, offered, node 06 input schema, server input schema.
- `src/llm/call-policy.ts` plans each batch. Server calls run one at a time, each with its own commit. The first human or device call waits. A display call gets an ACK only. Other calls close as `dropped_parallel`. An invalid call closes as `invalid_input`.
- A server call stops after 120 s. A UserDO or KV call before the first model step stops after 10 s.

### Provider history and the public projection

- `src/llm/translator.ts` builds the provider history from the rows and the ledger. Each result attaches to one call, also for old rows with repeated provider IDs.
- `src/wire/public-content.ts` hides calls that never reached a client, and internal outcomes. A device call shows as activity only.

### Deadlines and recovery

- `src/direct/scheduler.ts` sets one alarm for the earliest persisted deadline: leases, waits, socket deadlines and index retries. It only moves the alarm earlier.
- `src/llm/recovery.ts` runs on each alarm:
  - It adopts waits from before migration 6. A human wait gets a fixed expiry of its old `updated_at` plus 10 minutes. A data wait fails once. An ambiguous wait fails once.
  - It expires waits. A question waits 10 minutes, a device call 30 minutes. A question expiry queues one `expiry:<tool_use_id>` continuation.
  - It recovers expired leases. An issued call closes as `orphan_recovered`. A prepared call closes as `executor_unavailable`.

### Result admission, ACKs and late notes

`src/direct/results.ts` admits a client result in a fixed order: the call, the binding, the staged node 06 check, the digest, then one transaction that decides (I13) and writes.

| Submission | Reply |
|---|---|
| Valid answer to an open call | `accepted` ACK after the commit. A human answer starts a new run under the submission ID. A device result resumes the same run. |
| Same submission again | `duplicate` ACK. No new row, run or charge. |
| Invalid payload on an open call | `rejected` ACK with `invalid_tool_result`. The call closes once. |
| Valid answer after expiry | One model-only late note and a `late_recorded` ACK. A human answer queues one late continuation. |
| Different content for a closed call | `result_conflict`. A direct v1 socket reads it as `tool_pending`. |

The ACK goes only to the submitting socket. A direct v1 socket gets the ACK too.

### The chat index

`src/direct/chat-index.ts` records a durable intent in the same transaction as the user message and its run. The handler arms the run first, then calls `addChat` with a 5 s limit. A failure retries after 5 s, 30 s and 300 s. A slow `addChat` cannot hold the run.

### Buying hooks and the gate

- `src/buying/hooks.ts` defines `BuyingHooks` for nodes 10 and 14. The default `NO_BUYING` offers no task and no buying tool.
- `src/direct/agent.ts` holds the device send path, gated negotiation, pending redispatch, heartbeat renewal (at most one renewal in 20 s), the Stop primitive (`closeForCancelTimeout`) and `sendCancelStep`.
- With the gate off, `session_ready` has no advertisement, and a resume with an agent hello closes the socket with 1008.

### Logs

`src/llm/log.ts` keeps a closed field allowlist. Values are IDs, counts, codes and short strings of at most 128 characters. No message text, tool input, result, page, token or error text reaches a log. An acceptance test seeds a secret into a whole tool loop and finds it in no log line.

## Changes a person can see in ordinary chat

1. A question waits 10 minutes. Then the model says that no answer came.
2. A late answer gets a `late_recorded` ACK. The reply then streams in the same turn, as for an accepted answer.
3. A direct v1 socket gets a `tool_result_ack` after an MCQ answer. The app ignores frame types it does not know.
4. A failed model call gets three attempts before the run fails with fixed error text.
5. A call to a tool that the run does not offer closes as invalid input, with no dispatch.

## One change against the spec

Spec 8.3 names the late continuation `late:<tool_use_id>`. The code runs it under the submission ID instead.

- **Why:** the app shows live frames only in its open turn. Under the spec name, a late answer showed no reply until a reload.
- **What stays the same:** the receipt and the late-note transaction allow one continuation for each call.
- **Action:** accept this in the spec, or ask for the old name. The change is one ID rule in `recordLate` and one `turn_end` rule in `admitToolResult`.

## kyaloon-app: node 07 tests

`src/lib/chat/stream/DirectChatSession.node07.test.ts` pins how the app reads the node 07 replies. No app code changes.

- An accepted ACK does not end the turn. The `turn_end` ends it, with no error event.
- A late answer shows the late reply in its open turn, then ends on the `turn_end`.
- A rejected answer ends the turn with an error event.
- The release 3 mirror reads the ACK as a direct v1 frame.

When the session treats the ACK as an error, the two ACK tests fail.

## How to check it

| Repo | Command | Expected |
|---|---|---|
| kyaloonAI | `pnpm typecheck` | Pass |
| kyaloonAI | `pnpm test` | 1622 of 1623 pass. The one failure is the known `route.test.ts` baseline. |
| kyaloonAI | `pnpm vitest run tests/contracts` | 896 pass |
| kyaloonAI | `pnpm contracts:check` | C1 ok, C3 ok |
| kyaloonAI | `pnpm contracts:sync -- --source-ref 4a67737f7a0967dfa40b0f8f2fada8addf74c872 --app <app> --realdose <realdose> --check` | Both mirrors in sync |
| kyaloonAI | `pnpm vitest run tests/acceptance/node-07.test.ts` | 6 pass |
| kyaloon-app | `npm run typecheck && npm test` | Pass, 911 tests |
| RealDose | `npx vitest run` in `packages/shared` | 723 pass |

## Test results

| Repo | Head | Result |
|---|---|---|
| kyaloonAI | `32a14aa` | Full suite 1622 of 1623 on two runs. Contract tests 896 of 896. Acceptance 6 of 6 on 4 runs. `tests/llm/integration_chat_do.test.ts` 12 of 12 runs. |
| kyaloon-app | `fe27736` | 911 of 911, typecheck clean |
| RealDose | `b17e11a7` | 723 of 723 |

The acceptance file covers four crash points (case 2), log privacy (case 21) and ordinary v1 chat without negotiation (case 19).

## Known failures outside this work

- `tests/direct/route.test.ts`, "the direct route does not sit behind the legacy secret gate", also fails on `staging` at `c6bb25b`. Newer `wrangler.jsonc` commits turn the direct gate on.
- Some socket tests print `Binding AI needs to be run remotely`. A run that a test leaves behind reaches the real AI binding after the mocks reset. No test fails. The base branch prints the same lines.

## What stays open

- **Slice 5:** node 14 tasks and grants, node 10 Stop, node 19 receipts and node 21 native execution. The hooks are in place with no-op defaults.
- **Acceptance case 20:** Start, Stop and receipt tests with the real nodes 10, 14, 19 and 21.
- **Acceptance case 22:** a staging run on a real phone, with disconnects, force-kill, account switch, token expiry, Stop and lost ACKs.
- **The expiry reply on the phone:** the `expiry:` continuation streams with no open turn on the phone, so the app shows it only after a resume. Node 19 owns that app behavior.
- **The deferred minors** below, and the node 06 minors in its record.

## Node 07 final review

A fresh reviewer read `1522945..dbc04e2`. Verdict: ready with fixes. No Critical finding.

| Finding | Grade | Result |
|---|---|---|
| The profile read, the routes read and the profile update had no time limit, so a hung UserDO call held the alarm. | Important | Fixed in `9c7e8fd`. Each call stops after 10 s. Three tests failed first. |
| A late answer showed no reply on the phone until a reload. | Important | Fixed in `32a14aa`. The late run uses the submission ID. One test failed first. |
| Seven Minor findings, and two notes on rulings | Minor | Deferred. See the list below. |

The reviewer checked each Review Focus item of the plan and found the code correct for all five:

1. An answer and its expiry in the same alarm window give exactly one of `accepted` or `late_recorded`.
2. One row with two calls that share a legacy ID fails the run once, and each result attaches to one call.
3. A crash after the first of three server calls never runs the first call again, and each call gets one outcome.
4. A device result from the right executor on an unbound connection is refused, with no change.
5. An index retry after a newer message keeps the newer intent.

## Deferred minors (node 07)

- A server call timeout does not abort the executor. A late update_chat_state write can land after the call closed with no_response (tool_loop.ts:333-366)
- Result admission has no catch. An invariant throw sends the phone no ACK and no error (chat-direct.ts:356-377)
- Two index attempts can land out of order and move a chat down the list until the next message. UserStore.addChat has no MAX on last_msg_at.
- No test seeds one assistant row with two tool_use blocks that share a legacy ID (review focus 2). The code handles it.
- A corrupt content_json row makes runRecovery throw on every alarm for that chat (chat-store.ts:604, 616)
- Some socket tests leave runs that call the real AI binding after the mocks reset (test noise, also at the base)
- The ops note does not say that a drain waits up to 10 minutes for a question and 30 minutes for a device wait.
- The either-order admission test runs the two orders one after the other, not as a race. Name it for that.
- The device binding check runs before the digest await and not again in the transaction. A rebind in that await admits the result of the same executor's older connection.

## Appendix: node 07 rulings

Each ruling is a decision made during the build where the plan or the spec left a gap or a conflict. They are in the order they were made, with the cost if the ruling is wrong. The text is the ledger text, word for word.

| # | Task | Ruling | Why | Cost if wrong |
|---|---|---|---|---|
| 1 | T1 | the static guard 'never copies attempt_count' passed before the migration existed | it checks the last migration text, so it can only fail when a migration copies the column | none |
| 2 | T6 | removed the five unused Kimi fixture imports and vi from tests/llm/translator.test.ts with the fromOpenAI block | only fromOpenAI used them | none |
| 3 | T7 | tests use search_products as the offered tool with no arguments | get_chat_state and get_user_profile are context_read tools. TOOL_SPECS never offers them, so a model call to them is unoffered_tool. Later loop tests use update_chat_state and search_products | test inputs only |
| 4 | T7 | search_products tests use category "creatine" | the tool spec lists real categories only | none |
| 5 | T8 | two existing tests now expect the provider ID functions.&lt;name&gt;:0 instead of the stored ID | the plan maps every stored ID | none |
| 6 | T10 | sendDeviceCall casts the stored input to the node 06 Record&lt;string, JsonValue&gt; type | the node 06 DeviceDelivery block wants JSON values | none, the input passed node 06 validation when the call was saved |
| 7 | T11 | the model request sets parallel_tool_calls to false | the Workers AI page of kimi-k2.6 lists the option, default true | one request field |
| 8 | T11 | loop tests call update_chat_state where the plan used get_chat_state | get_chat_state is not offered (Task 7 ruling) | test inputs only |
| 9 | T11 | the server-timeout test passes an env copy whose AI_SEARCH_BINDING never answers | lookup_supplement_facts calls that binding | none |
| 10 | T11 | old loop tests now assert typed outcomes | a missing trigger is failed with no frame, the cap is limit, a thrown model call is infra_failed upstream_error. ChatDO sends error and turn_end | test text only |
| 11 | T11 | a call to a disabled tool now closes invalid_input with no dispatch and no activity | spec 5.1 refuses unoffered tools | one test |
| 12 | T11 | an unexpected dispatch error gives the model fixed text, not the raw message | spec 13 keeps raw error text out | one test |
| 13 | T11 | the two real Kimi capture tests moved from consumeStream to runModelStep | they keep the real wire shapes under test | none |
| 14 | T11 | the scheduler model-error test stops its own retry with deleteAlarm | the retry alarm called the AI mock of a later test | none |
| 15 | T11 | the legacy chat-ws model-error test now waits for three attempts, then reads llm_unavailable | spec 9.4 retries before the run fails | test text only |
| 16 | T11 | three store tests set run states with SQL | they test the cursor and the status projection, not the transitions | none |
| 17 | T12 | the hung-read test passed before this task's code | Task 11 wired the tick into the model step. It stays here as the case 10 guard | none |
| 18 | T12 | the concurrent-alarm test inserts a ledger row for its wait | a wait with no ledger row is a legacy wait, due now | test setup only |
| 19 | T12 | the old recovery-time test now checks listExpiredLeases at the alarm time | the old recovery rule runs on updated_at, the lease rule on lease_expires_at | test text only |
| 20 | T12 | handleDirectToolResult checks a data-tool answer before the wait | the alarm now fails a legacy data wait at once. Task 14 replaces this handler | none |
| 21 | T13 | answerRepeatedTurn takes the ledger as a parameter | directTurnStatus now reads it | none |
| 22 | T13 | the old store recovery test now checks listExpiredLeases, also for a row from before migration 6 | the old attempt_count rule is gone | test text only |
| 23 | T13 | the direct answer test seeds its legacy wait at the current time | a wait at time 1 is long overdue and expires at once, which is correct. Task 14 rewrites the test | none |
| 24 | T14 | the digest input casts the checked frame through unknown | the envelope stage passed, but TypeScript cannot see the node 06 envelope type | none |
| 25 | T14 | the answered() test helper waits for the ACK or error of its own submission ID | the expiry run of the chat sends its own error frames | none |
| 26 | T14 | the either-order test answers before the deadline, then moves the deadline back | a wait seeded already expired loses to the alarm, which is correct | none |
| 27 | T14 | a legacy relay answer to a legacy data wait now fails that wait at once | spec 14 keeps the one-time failure. The old test expected the wait to stay until the alarm | test text only |
| 28 | T14 | the legacy relay answer test seeds its question in history | spec 14 fails a wait with no call, so the old seed with no tool_use no longer answers | test setup only |
| 29 | T15 | syncChatIndex claims the attempt before addChat, then sets the retry time with scheduleIndexRetry | the handler and the alarm both call it, and without the claim both sent addChat for one intent | one store method |
| 30 | T15 | the integration tests wait with drainRuns until no run is pending or running | the handler arms the run before the index call, so the run can start before the test calls alarm() | test code only |
| 31 | T15 | a failed integration test calls abortAllDurableObjects in afterEach | env.AI is one object for every instance, and a run left in flight called the AI spy of the next test | test code only |
| 32 | T16 | agentContract returns the node 06 ContractId type | decideAgentAgreement takes ContractId, with a literal name and major | none |
| 33 | T16 | agentGate reads String(env.BUYING_AGENT_ENABLED) | wrangler types gives the var the literal type "false", so a direct compare with 'true' fails the typecheck | none |
| 34 | T16 | pnpm types also refreshes the DIRECT_CHAT and publishable-key literals | c6bb25b changed wrangler.jsonc with no regenerate, and a generated file must match its source | none |
| 35 | T16 | acceptDirectSocket takes the gate only, not the hooks | it uses no hook | one parameter |
| 36 | T16 | the direct_ws_resume log adds the agreement status and the redispatch count | neither is user content | two log fields |
| 37 | T16 | the device-result tests send RESULT_A with tool_use_id set to the call ID | the sample names toolu_a, and node 06 I01 refused it at the identity stage | test data only |
| 38 | T16 | test 901 mocks the model and waits for its run, and test 904 waits until its resumed run reaches the hung model mock | without that, a run called the remote-only AI binding after the mocks reset | test code only |
| 39 | T16 | added a test for expireCancellations through runRecovery | the brief had none. It failed with the call removed from runRecovery | none |
| 40 | T17 | the privacy test waits for the turn_end of its own turn, then checks that a tool_call_invalid line was captured | settleTurns ran before the socket frame landed, so the test read no log, and its run took the first model reply of the case 19 test | test code only |
| 41 | Final | the late continuation runs under the first submission ID, not late:&lt;tool_use_id&gt; as spec 8.3 names it | the app shows live frames only in its open turn, so a late answer showed no reply until a reload. The receipt and the late-note transaction still allow one continuation for each call | one ID rule and one turn_end rule, and the spec owner must accept it |
| 42 | Final | a hung profile update keeps the pending updates and the run goes on. A rejected update still fails the attempt, as before | spec 9.2 bounds each external phase, so the run cannot wait on a hung UserDO call | the person confirms the update again |
| 43 | Final | the RealDose web socket and the expiry: run ID stay as they are | the spec excludes web work, and with the late fix only the expiry reply arrives with no open turn | the web shows the expiry reply only after a reload |
| 44 | Final | the app keeps its drop of live frames outside an open turn | node 19 owns it, and the phone shows the expiry reply on resume | the expiry reply is not live |
| 45 | Final | node 06 code under src/contracts/ is out of this review | node 06 had its own final review | none |
| 46 | Final | slice 5 stays open | BUYING_AGENT_ENABLED is "false" in every environment | none until buying turns on |
| 47 | Final | a new user message stays refused with tool_pending while a question is open | the base branch does the same, and node 10 owns the queue policy | the person answers or waits 10 minutes for the expiry |
| 48 | Final | the three model attempts run with no backoff | spec 9.4 is silent, and the base branch failed the run on the first error | a model outage of some seconds fails a run that a backoff could save |
| 49 | Final | the expiry continuation keeps one model call for each abandoned question | spec 8.2 asks for it | one model call for each abandoned question |
| 50 | Final | the reserved empty assistant rows of failed attempts stay | base-branch design that this branch does not change | one empty row for each failed attempt |
| 51 | Final | the direct console.log lines in direct/route.ts and internal_tools/recommend.ts stay | they log IDs only, and this branch does not touch them | two log lines outside the allowlist |
| 52 | Final | a legacy data wait failure still sends no terminal frame | the base branch sends none either | a legacy client waits for its own turn timer |
| 53 | Final | the regenerated DIRECT_CHAT and publishable-key literals stay in worker-configuration.d.ts | the file is generated from wrangler.jsonc, and the PR body names them | none |
