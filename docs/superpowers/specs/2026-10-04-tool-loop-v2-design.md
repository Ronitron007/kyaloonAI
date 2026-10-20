# Node 07 · Tool-Loop Robustness v2 — Durable Calls, ACKs, Deadlines and Crash Recovery

**Date:** 2026-10-04
**Status:** Complete specification draft for review. Supersedes the September node 07 spec and its amendments. New engineering choices below are proposed decisions for this draft. This is specification work, not an implementation or a claim that the buying flow is ready to ship.
**Repos:** `kyaloonAI` (this spec), `kyaloon-app`. RealDose and legacy web are excluded.
**Node:** 07 · kyaloonAI tool-loop robustness fixes.
**Scope:** Server-side persistence and recovery for the node 06 wire and tool contracts: a durable tool-call ledger, atomic result closure, result receipts and ACKs, deadlines, crash recovery, model-stream handling, and outcome projection. It does not rename frames, add a second buying protocol, or recreate the removed client `tool_rpc` path.
**Governing contract:** node 06 shared contracts and schemas (Notion `3ef0f33f442e8136a9e3fd1c29afdaa0`).

**Code citations.** `kyaloonAI` at `079eca2f` (the node 06 document commit); the preceding runtime is the already inspected direct-connection/server-tool code. Deployed configuration and a real-device release were not verified by this documentation task.

---

## 1. What this work gives us
The Worker asks the phone to do something, the phone may lose its connection, and either process may restart. The conversation must still have a clear answer to three questions: what was requested, what outcome was saved, and what may happen next.
For example, if the phone might already have clicked “Add to cart,” reconnecting must not click it again. If the phone saved the result but missed the Worker's acknowledgement, it can resend that result. The Worker confirms the existing saved outcome and does not advance the task twice.
**The guarantee is one authoritative saved outcome per tool call.** We cannot promise that a merchant website performs a side effect exactly once. When we cannot establish what happened, the saved outcome says so. The model can inspect the current page before planning a new action.
This node also fixes waits that never expire, crashes that leave tool calls unanswered, stalled model streams, duplicate phone reports, and retry counters that mistake a long session for repeated failure.
### Scope and governing contract
Implementation scope is **kyaloonAI and kyaloon-app only**. RealDose and legacy web are excluded: no relay changes, web adapters, package mirrors, web tests or web rollout gates. Existing signed HTTP executors are current backend dependencies, not new work assigned to RealDose.
The wire formats and validation rules come from <mention-page url="https://app.notion.com/p/3ef0f33f442e8136a9e3fd1c29afdaa0"/>. This spec implements their server-side persistence and recovery. It does not rename frames, add a second buying protocol, or recreate the removed client `tool_rpc` path.
Normal mobile chat remains usable without buying negotiation. Buying calls are available only after node 06's capability/hash checks and the task/executor checks below. A KV route entry is merely saved configuration telling the Worker where a tool runs; it cannot make a tool available that the server did not offer and authorize.
### In plain language: the two kinds of messages
`agent_activity` tells the user what the agent is doing, such as “Checking prices.” It cannot instruct the phone to act. `tool_use` carries a named request: show a card, ask the user, or ask the designated phone to do something. The saved tool definition determines which of those it is. An old phone action shown in conversation history becomes a progress summary; it never becomes a fresh instruction to the phone.
### Ownership
<table header-row="true">
<tr><td>Node</td><td>Responsibility</td></tr>
<tr><td>06</td><td>Shared schemas, tool definitions, negotiation, wire frames, result shapes, masking and limits.</td></tr>
<tr><td>07 · this spec</td><td>Call ledger, atomic result closure, result receipts/ACKs, deadlines, crash recovery, model-stream handling, outcome projection and server-side integration tests.</td></tr>
<tr><td>10</td><td>Turn admission/queue and Stop policy. Uses this node's cancellation and fencing operations.</td></tr>
<tr><td>14</td><td>Task state, one-active-task reservation, Start grant, task caps and finalization. Uses this node's transactions and scheduler hooks.</td></tr>
<tr><td>19</td><td>Phone persistence, reconnect/rebind, result resend and ACK handling. Must use the revised node 06 contract, even where its older brief differs.</td></tr>
<tr><td>21</td><td>Native observation/action execution and cancellation. Never invoked directly by historical replay.</td></tr>
</table>
Node 07 may land its engine before those buying implementations. Buying enablement must wait for their integration tests; stubs are sufficient for developing the engine, not for declaring the buying product ready.
## 2. Verified starting point
Source review: kyaloonAI commit `079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5`, which records the node 06 document; the preceding runtime is the already inspected direct-connection/server-tool code. The runtime findings below were checked in source, not inferred from an old spec. Deployed configuration and a real-device release were not verified by this documentation task.
- The Worker is a Hono/Cloudflare Worker with SQLite-backed ChatDO and UserDO. It is not a Fastify backend.
- Catalogue tools already run in the Worker through Hyperdrive. Some other existing tools use signed HTTP executors. Server tools no longer wait for the phone to do database RPC.
- Direct sockets already enforce authentication, expiry, ownership and a resume barrier. The shared alarm already considers runnable work, stale runs, socket expiry and resume deadlines.
- `turn_runs` is durable, but there is no authoritative per-call ledger, durable phone-result receipt or `tool_result_ack`.
- The loop can emit a human-input request before the waiting state is saved. Server calls use `Promise.all`, and their outcomes are inserted together after execution. A crash can therefore lose evidence of an earlier completed call.
- Recovery currently uses claim count (`attempt_count`) as a failure limit. A continuation and a failure need different counters.
- Stream reads have no first-byte/idle watchdog. Malformed argument JSON can become `{}`. Provider call IDs can escape into saved/live content.
- User-message admission commits the run and then awaits `UserDO.addChat` before scheduling it. That gap must not strand committed work.
- Existing historical data-tool waits have a one-time failure path. They must not be restarted as mobile work.
Code map: [ChatDO](https://github.com/Ronitron007/kyaloonAI/blob/079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5/src/durable-objects/chat.ts), [direct handlers](https://github.com/Ronitron007/kyaloonAI/blob/079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5/src/durable-objects/chat-direct.ts), [store](https://github.com/Ronitron007/kyaloonAI/blob/079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5/src/database/chat-store.ts), [loop](https://github.com/Ronitron007/kyaloonAI/blob/079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5/src/llm/tool_loop.ts), [stream](https://github.com/Ronitron007/kyaloonAI/blob/079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5/src/llm/stream.ts), [arguments](https://github.com/Ronitron007/kyaloonAI/blob/079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5/src/llm/tool_args.ts), [scheduler](https://github.com/Ronitron007/kyaloonAI/blob/079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5/src/direct/scheduler.ts), [translator](https://github.com/Ronitron007/kyaloonAI/blob/079eca2f0e57f03d0dbfb52ab0d5cbc50ffa41e5/src/llm/translator.ts).
## 3. Rules that every path must preserve
1. Save a call before any executor receives it. Save a waiting state and its deadline before sending a request that needs a phone/user answer.
2. Close a call at most once. Its result, run transition, submission receipt and local task transition commit together.
3. Send a result ACK only after its durable transaction commits. Socket send success is not evidence that the other side saved anything.
4. Never repeat a possibly issued action merely because its response disappeared. Reconcile through saved evidence; otherwise record uncertainty.
5. Historical replay cannot execute a device call. Pending-call reconciliation happens separately, after the resume barrier and executor rebind.
6. Every unfinished state has a persisted deadline or a clearly eligible queue position. No important state exists only in a JavaScript field or timer.
7. Each asynchronous completion must prove it still belongs to the current run attempt. A stopped or recovered attempt cannot write, dispatch or revive work.
8. Count actual failures separately from successful continuation segments. Charge a user message once; result retries, heartbeats and recovery are not new user messages.
9. Authentication and ownership precede mutation and protected delivery. A task heartbeat does not refresh a login token.
10. Stored task/call metadata chooses the schema and authority. Client-supplied tool names, route configuration and historical frames cannot grant permission.
## 4. Durable records and identities
### 4.1 Tool-call ledger
Add a ChatDO `tool_calls` table. The durable database is authoritative; any in-memory lookup is a cache. Required logical fields:
<table header-row="true">
<tr><td>Fields</td><td>Meaning and constraint</td></tr>
<tr><td>tool_use_id, run_id, assistant_seq, tool_index</td><td>Primary call ID; originating run and assistant row. Unique `(assistant_seq, tool_index)`.</td></tr>
<tr><td>tool_name, capability_kind, continuation</td><td>Pinned server classification: server, display, human or device; continuation is same run, new run or none. Never reconstructed from mutable KV during result admission.</td></tr>
<tr><td>contracts_hash, task_id, executor_id, grant/request reference</td><td>Nullable for normal chat. Buying values are pinned when authority becomes known. Keep the original executor on closed calls for authorized late reports.</td></tr>
<tr><td>input_digest, input_valid</td><td>Digest of validated normalized input, plus a validation flag. Actual validated input stays in its assistant row; do not duplicate sensitive content in logs.</td></tr>
<tr><td>status, dispatch_state, opened_at, issued_at, closed_at</td><td>Status open/closed. Dispatch prepared/issued. Write issued before invoking/sending; a crash after that write is conservatively uncertain.</td></tr>
<tr><td>outcome_kind, result_seq, result_digest</td><td>Exactly one accepted, synthetic or ack_only closure. Result sequence is null only when no result row is required.</td></tr>
<tr><td>late_note_seq, late_digest</td><td>At most one validated late observation. It never replaces the original outcome.</td></tr>
</table>
Use indexes on open calls by run, result sequence, and task/call lookup. Enforce uniqueness in SQLite, and compare-and-close with `WHERE status='open'`; a pre-read in JavaScript is insufficient.
Mint call IDs as `tu_<assistant_seq>_<tool_index>`. The index is the stable position in that model response. Provider IDs are only transport details and never the authority for a new saved call. A streamed display placeholder uses this same minted ID and is never executable before the final call has been saved and validated.
### 4.2 Run state
Extend `turn_runs` with:
- `expires_at` and `last_heartbeat_at` for eligible waits; null outside a wait.
- `failure_count`, initially zero. Keep `attempt_count` as diagnostics only.
- `lease_generation`, incremented each time a run is claimed, and `lease_expires_at`. The generation is a number that distinguishes an old execution from its replacement.
- `failure_recorded_generation`, so one failed attempt cannot increment the counter twice.
- A persisted model-step count for the current logical run. A Worker restart must not reset its budget.
Use node 10's persisted cancellation request/deadline and node 14's persisted task state through explicit store methods. If those fields land later, node 07 provides the transaction interface and fixtures; do not keep a parallel unofficial task state in memory.
At most one run in a chat may execute model/server work at a time. Waiting and cancellation states block ordinary queued work according to node 10. Claim with a database condition that also checks this exclusivity; do not rely only on a caller's earlier read.
### 4.3 Submission receipts
Add `tool_result_receipts`, keyed by client submission UUID, storing call ID, canonical digest, terminal disposition, outcome/note sequence and creation time. Check collision with existing admitted message IDs as well. A UUID cannot mean both a user message and a different result submission.
Retain call and receipt records for the lifetime of their retained conversation history. Delete them with chat deletion; do not expire deduplication records while the corresponding call can still be retried. Local phone retention remains node 06's rule: unacknowledged records until reconciliation, acknowledged final-task records for at least seven days.
### 4.4 Storage transactions
Use synchronous SQLite transactions for local state changes. No model call, HTTP request, UserDO RPC, socket send or timer wait inside a transaction. SQLite `transactionSync` rolls back thrown errors and cannot contain asynchronous work. ACKs use the normal durability/output guarantees; do not opt into unconfirmed writes. [Cloudflare SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
Cross-object task reservation/release is not atomic with ChatDO. Node 14 owns its idempotent reservation and compensation protocol. Write any required release/reconciliation intent in the same ChatDO transaction as finalization, then perform its RPC afterward.
## 5. Saving and selecting a model response
### 5.1 Before dispatch
Reserve the assistant sequence before streaming. Text/progress may be provisional while it streams. An unfinished stream must never produce an executable tool delivery.
After a complete, valid model response, one transaction saves the assistant content and inserts a ledger row for **every** tool call, including calls that will not run. It also records deterministic selection/closure decisions. Do not silently remove calls from a mixed batch or lose their explanation to the model.
Validate the name against the offered server registry and input against node 06's schema before execution. Invalid JSON, arrays where objects are required, unknown tools, unoffered tools and invalid parameters do not become an empty argument object and do not execute. Save a bounded server-owned failure description, without retaining malformed raw argument text as a runnable input.
### 5.2 Deterministic batch policy
Set the provider's parallel-tool option to false where the current model API supports it, but handle a multi-call response anyway. Provider preference is not a correctness guarantee.
1. If there are valid server calls, run those in response order, **sequentially**. Close every non-selected human/device/display request with `dropped_parallel`; no UI request is emitted for those calls. Commit each server outcome as it returns, before starting the next call.
2. Otherwise, if there are waiting calls, select the first valid one in response order. Close the rest with `dropped_parallel`. Persist its wait and deadline before delivery.
3. Otherwise, deliver all valid display calls. Close them as `ack_only` with no phone acknowledgement and no persisted tool-result row. Their saved content is the replay source.
4. Close invalid/unknown calls with `invalid_input`; continue the model within the applicable budget so it can correct itself. Never loop forever on an invalid call.
Selection is made over valid eligible calls; invalid calls still receive their own closure. A server call that ends/stops the task prevents any remaining incompatible action from being dispatched. Close those remaining calls as not run using the applicable node 06 cause. Always complete the batch's model-visible accounting before the next provider request.
This draft keeps the existing server-first policy but removes concurrent execution and missing outcomes. It does not add parallel browser execution.
### 5.3 Model history
Each provider tool call must have a matching provider-visible outcome before a later model request. Read the ledger to build that history. For display `ack_only`, generate a provider-only acknowledgement during translation; do not invent a phone result or persist a second public message. Omit incomplete streaming placeholders from executable history.
Translate canonical IDs to any provider-specific required form within the adapter, maintaining an explicit mapping for calls and results. Historical provider IDs retain their compatibility reader. Do not rewrite all old messages merely to normalize IDs. Test repeated provider IDs in distinct historical responses so a result cannot be attached to the wrong call.
Model-only late notes and external observations use node 06's untrusted-data wrapping. The normalization/digest happens before a fresh model-envelope nonce is inserted. Notes cannot become instructions, tools or public executable history.
## 6. Dispatch and normal completion
### Server calls
Mark the selected call issued and arm recovery before its external await. Execute with a bounded timeout and cancellation signal where supported. On return, verify the run generation and call are still current, validate/sanitize the output, then commit the outcome immediately.
A missing HTTP response does not mean a write did not happen. This node never automatically repeats an issued server call after an ambiguous failure. A future mutating executor may opt into retry only with a documented durable receiver-side idempotency key and tests; an in-memory promise cache or HTTP method is not sufficient evidence.
### Human input and Start
Ordinary human input gets a fixed ten-minute wait. Start also gets a fixed ten-minute deadline established when its request is opened; retries, grants, auth renewal and heartbeats cannot extend it. Save the wait and arm its deadline before making the request visible.
Node 14 handles the user reservation and Start grant from node 06. The Worker must not instruct the phone to load the merchant before that grant. Start success is checked against the saved grant. A cancel, expiry or mismatch finalizes/releases the task through node 14; a late success cannot revive it.
A normal valid human answer closes the old waiting run and admits a new continuation run with the answer's submission UUID. Start success follows that continuation rule after its task transition. Start cancellation/expiry/mismatch uses node 14's terminal transition and does not create autonomous buying work.
### Device calls
Require a running owned task, pinned compatible contract and designated executor. A missing running task closes the call with `no_running_task`; an unavailable executor uses `executor_unavailable` before any send. `no_targets` belongs to Start when no eligible purchase target exists, not to an ordinary device call.
Save the wait, thirty-minute initial deadline and issued marker before live delivery. Use a dedicated send path to the current authenticated, resumed, bound connection. Generic owner broadcast must never carry raw executable device input to observer phones.
A valid device result closes the call and makes the **same original run** pending again. The result submission UUID identifies delivery, not a replacement run. Successful continuation clears the consecutive failure count. Reconnecting alone does not create a new call or run.
Use the same capability-aware wait predicate in queue blocking, direct turn-status projection, expiry, resume and legacy-wait cleanup. Add device waits to all of them together; `failLegacyToolWaits` must not misclassify a new device wait as an obsolete data RPC.
Emit the terminal `turn_end` only after its run/call state is committed, using node 06's status and stable cursor. Waiting status must reflect the persisted capability. No success terminal frame may precede a failed result commit; transient activity/text cannot advance the durable resume cursor past unfinished work.
If the designated phone disconnects, keep the pending call until its deadline, Stop or task finalization. Do not choose another phone automatically. After rebind, reconcile it under section 10. A reconnect with no local receipt must not replay the action.
## 7. Results, acknowledgements and conflicts
Use node 06 section 10's exact schemas. Admission order is mandatory:
1. Check socket authentication/expiry, resume completion, message byte limit, strict outer schema and chat ownership.
2. Resolve the persisted call and check binding. An open granted Start/device call requires the current bound connection/executor. A closed-call retry or late report checks the persisted original executor, even when the task is final. Pre-grant Start cancellation follows node 06's owner rule and is serialized against granting.
3. Check the submission UUID/digest for conflicts. Select the payload schema by the stored tool name; all nested IDs must agree. A phone cannot submit a server result or a display acknowledgement.
4. For a valid open call, atomically insert one result, close the call, transition the run/task and write the receipt. ACK after commit, then schedule continuation.
5. For an invalid payload on a known authorized open call, atomically close it with `ServerToolResult` cause `invalid_result` and save a rejected receipt. Emit rejected ACK and a sanitized error. Malformed outer frames, unknown calls or failed authority checks never reach this closing operation.

```typescript
type ToolResultAck = {
  type: 'tool_result_ack';
  turn_id: ClientTurnId;
  tool_use_id: ToolUseId;
  disposition: 'accepted' | 'duplicate' | 'late_recorded' | 'rejected';
  result_seq: Seq | null;
  code?: 'invalid_tool_result'; // present exactly when disposition is rejected
};
```

The ACK is a control reply to the submitting authorized socket. It does not advance the history resume cursor and is never generated by the model.
<table header-row="true">
<tr><td>Submission</td><td>Saved changes and reply</td></tr>
<tr><td>Same UUID, same normalized payload</td><td>No new result/run/charge. Duplicate ACK for a previously accepted result; retain rejected or late_recorded for those terminal dispositions.</td></tr>
<tr><td>Same UUID, different normalized payload</td><td>No mutation. turn_conflict.</td></tr>
<tr><td>New UUID, identical already accepted call result</td><td>No new result or run. Save a dedup receipt for that UUID and return duplicate.</td></tr>
<tr><td>New UUID, different already accepted call result</td><td>No mutation. result_conflict.</td></tr>
<tr><td>Valid result after a synthetic close</td><td>One late note and receipt under section 8; late_recorded ACK.</td></tr>
<tr><td>Invalid late result</td><td>No replacement outcome or note. Sanitized invalid_tool_result error; do not manufacture a second rejected closure.</td></tr>
<tr><td>Unknown/foreign call or executor</td><td>No mutation; sanitized error without echoing identifiers the sender does not own.</td></tr>
</table>
Canonical digest: JCS of the normalized logical task/call/executor IDs and payload, excluding connection IDs and server timestamps, before observation wrapping. For an invalid pending payload, digest the bounded schema-readable logical submission used to identify the rejected retry; never log its bytes. An outer-invalid frame has no receipt. Test optional-field normalization and field-order differences.
Use fixed error copy within node 06's limits. Do not send raw parser errors, SQL errors, model responses or stacks to the client.
## 8. Timeouts, uncertainty and late reports
### 8.1 One closure operation
All normal, invalid, timeout, Stop and recovery paths call the same compare-and-close store operation. It accepts an expected open state/generation, a validated outcome and an explicit continuation decision. A losing race reads the winner and follows duplicate/late policy. It cannot insert a second result first and discover the race afterward.
Use node 06's `ServerToolResult` shape and cause enum, including `no_response`, `cancel_timeout`, `orphan_recovered`, `invalid_result`, `invalid_input`, `dropped_parallel`, `no_running_task`, `no_targets` and `executor_unavailable`. Do not create a second timeout/result envelope in node 07.
For a well-formed browser step, preserve action count/order. A possibly issued action whose effect is unproved is `outcome_unknown`; a call proven never dispatched is `not_run` with `not_sent`. Invalid input with no valid action list does not manufacture actions. If `executor_unavailable` is the top-level cause for an issued call, use the existing action reason `no_response` for uncertain actions; do not invent an action-reason enum. Notes are server-owned and bounded to 500 units.
For orphan repair of a prepared, never-issued call, use `executor_unavailable` with `not_run/not_sent` and a fixed explanation that dispatch was abandoned. Reserve `orphan_recovered` with unknown action outcomes for calls that may have been issued. Do not use the same cause to claim both certainty and uncertainty about dispatch.
### 8.2 Expiry continuation
- Device wait expiry closes the call with `no_response` and queues its original run to interpret uncertainty, only while the task is still running and not cancelled or over budget. The next action must follow the observation/recovery policy, not reuse the old call ID.
- Ordinary human wait expiry closes the call and creates at most one deterministic continuation `expiry:<tool_use_id>` so the model can explain that no answer arrived. It is not a new user charge.
- Start expiry finalizes/releases the unstarted task. No automatic merchant load or buying continuation.
- Stop/final task wins over any normal continuation. Store the outcome without creating a new action-producing run.
### 8.3 Late-note policy
A late result can improve what the model knows; it cannot change which outcome won the race. Validate it against the original tool and original executor. Save at most one model-only note with the call reference, normalized payload and bounded server-authored explanation, plus its digest/sequence.
Use an internal-only message block, never a public wire addition: `{type:'note', kind:'late_tool_result', tool_use_id, text}`. Build text from a fixed explanation plus the JSON-encoded validated normalized payload; bound it by the original result limit plus 500 units. The translator treats the payload as untrusted data and applies the current node 06 wrapper. Public live/history/resume projection drops this block. Node 10 may add its separately defined task-stopped note kind; arbitrary client note blocks remain invalid.
An identical later report returns late_recorded referencing that same note; a different later report returns result_conflict and cannot overwrite it. The original synthetic result remains authoritative. A late Start or device report **never schedules a new run**, reopens a call, restores a cancelled task or obtains a new executor grant. A later legitimately admitted run may read the note.
Write a receipt for each newly seen equivalent late submission UUID as well, referencing the same note. Receipt lookup precedes note creation, so retries under either the original or a different UUID remain deterministic.
A late ordinary human answer may schedule one deterministic `late:<tool_use_id>` continuation when not explicitly cancelled. It goes through node 10's queue and cannot interrupt an active run or restart a final buying task. The late-note transaction records this decision so a retry cannot create another continuation. This is a deliberate distinction between recovering a human answer and repeating a website action.
## 9. Deadlines, the single alarm and crash recovery
### 9.1 Scheduling
A Durable Object has one alarm; setting it replaces the previous time. Alarm delivery can retry, and only one alarm handler executes at a time. An alarm retry flag does not identify a particular failed run. These platform facts require one shared scheduler rather than independent timers for auth, waits and tasks. [Cloudflare alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)
Compute the earliest eligible persisted deadline from:
- runnable queued work when no current run/wait/cancellation blocks it;
- open wait expiry, active run lease expiry, and Stop deadline;
- socket token expiry and resume deadline from hibernatable socket attachments;
- task deadlines/caps and durable cross-object repair work registered by their owners;
- pending chat-index synchronization retry.
Use one scheduling helper. Recompute from current persisted state when arming; serialize competing alarm updates so a later calculation cannot overwrite an earlier deadline. Coalescing an early wake is fine. Every wake rechecks current records before changing them. Never expire a renewed wait based on the alarm's old timestamp.
Arm immediately after committing new work and **before** an external await. Re-arm after claiming a run, after opening/renewing/closing a wait, and in every handler's finally path. Constructor recovery restores the earliest deadline if no alarm exists; it must not replace an already earlier alarm. Constructor work remains cheap, with migrations under the existing startup gate.
An alarm is a wake-up request, not an exact clock interrupt. Access checks still reject expired sockets and suppress protected sends even while a model request is outstanding. The bounded-await helper also services due socket/resume/cancel checks at no more than one-second intervals while an alarm handler is busy, without starting another model run. Its timer is only for prompt cleanup; persisted deadlines remain the recovery authority.
### 9.2 Run lease and fencing
Draft timing choices: run lease five minutes; model request total limit four minutes; server executor maximum two minutes unless its existing stricter timeout applies. Renew the lease at durable phase boundaries before external work, not on every streamed byte. Each external phase is shorter than the lease. First-byte and idle limits also apply under section 11.
Every await carries `(run_id, lease_generation)`. Before any follow-on write, tool delivery or next model call, compare it with the persisted active generation and cancellation/task state. A stale completion is discarded or recorded only through the authorized late-evidence path; it cannot close a new attempt's call or broadcast an active result.
An expired lease is recovered once. An unexpired lease is not stolen just because `alarmInfo.isRetry` is true. If a crash happened recently, waiting for the bounded lease is acceptable. Claiming, recording a failure and requeueing happen transactionally; one expired generation contributes at most one failure.
### 9.3 Recovery decisions
<table header-row="true">
<tr><td>Durable evidence</td><td>Recovery</td></tr>
<tr><td>No complete model response saved</td><td>Keep provisional output non-executable. Retry inference within failure/model budgets; no tool has been issued.</td></tr>
<tr><td>Call saved, dispatch still prepared</td><td>It is known not to have been sent. Close with a server-owned not-run outcome during orphan repair, then let a valid continuation plan afresh.</td></tr>
<tr><td>Server call issued, no outcome saved</td><td>Close once with orphan_recovered and uncertainty about any effect. Do not repeat it automatically.</td></tr>
<tr><td>Phone wait and deadline saved</td><td>Preserve the wait through Worker restart. Resume/rebind may reconcile it; expiry/Stop closes it. Restart alone is not a tool failure.</td></tr>
<tr><td>Outcome saved, continuation not yet claimed</td><td>Run the already persisted continuation once. Do not execute the closed call again.</td></tr>
<tr><td>Outcome saved, ACK lost</td><td>Return the saved disposition when the phone retries.</td></tr>
<tr><td>Task final or Stop accepted</td><td>No new device dispatch, grant or automatic late-result continuation.</td></tr>
</table>
Repair all open calls belonging to a dead run except an intentionally persisted current phone/human wait. Never let a new provider request see dangling calls from an older failed batch. Repair and continuation selection are atomic. A final failed run still closes its orphan calls; failure-budget exhaustion is not permission to leave them open.
### 9.4 Failure and work budgets
`failure_count` counts consecutive actual failed attempts: caught model/stream/executor infrastructure failures or a recovered expired lease. Increment once per generation. Reset after a durably successful segment that completes or enters a valid wait. Three consecutive failures fail the run, close its remaining calls and invoke task finalization if applicable.
Valid tool-level negative outcomes, a normal user cancellation, a duplicate report, waiting, heartbeats and successful device continuations are not infrastructure failures. A typed result must distinguish these from infrastructure exceptions; do not infer all classification from error-message regexes.
Keep ordinary chat's five-model-step limit across retries of that run. Buying uses node 14's persisted task-wide model-step, active-time and cost caps rather than resetting a five-step chat limit for every device answer. Node 06's proposed defaults are 40 steps, 15 active minutes and $0.60, subject to the existing S4 calibration gate. Waiting time does not consume active time. Successful 20–40-step sessions must not fail because `attempt_count` exceeds three. A recovery model invocation still consumes a model step/cost; recovery is not free inference.
## 10. Reconnect, heartbeat, Start and Stop integration
### Replay and reconciliation
Retain the direct barrier: `session_ready → resume → resume_begin → projected history → resume_complete`. Only afterward may a currently authorized designated executor receive a live pending-call reconciliation frame.
Keep node 06's stable resume cursor before the earliest unfinished trigger. Do not replace it with the maximum frame sequence. Multiple blocks and activity updates may share a sequence; the app must preserve them rather than discard everything at or below a single maximum.
Project saved device history as non-executable activity summaries. `replay: true` marks history for negotiated clients; it is not the only safety check. Raw executable input goes only through the live bound-executor path. Ordinary chat sockets continue their existing compatible projection.
After the barrier, look up the pending ledger call independently of the client's cursor. Redispatch only to the same authorized executor with `pending: true`, even if the cursor says the assistant row was already seen. Node 19 checks its durable receipt: cached result means resend; interrupted or missing receipt means observe and report uncertainty, never repeat the original action. A fresh executor ID after storage loss cannot silently take over.
### Heartbeat
The app sends the node 06 heartbeat every 60 seconds while foreground and eligible. Check current authentication, owner, task, executor and connection. For an eligible device wait, extend to `max(existing_expiry, now + 30 minutes)`, with at most one persisted renewal per 20 seconds. Read/update the persisted last-heartbeat timestamp, not an in-memory throttle.
Heartbeat does not extend Start's fixed ten minutes, token expiry, a final task, Stop, or an unrelated human wait. A known active task without an eligible wait is a no-op; unknown/final tasks return the contract error. A plain socket ping cannot authorize task renewal.
### Stop
Node 10 accepts an owner-authorized Stop for the current run, persists the cancellation request and fences new work immediately. Node 07 then prevents further claims/tool sends, asks the current executor to cancel using node 06's contract and arms a maximum five-second cancellation deadline. If no conclusive outcome arrives, close outstanding issued actions with `cancel_timeout` and uncertainty. Do not say an unconfirmed action was rolled back.
The result/Stop/expiry transaction race has one winner. A delayed old promise cannot resume the run. Invalid or non-current run IDs are a no-op under node 06. Node 14 releases the task reservation through its durable finalization intent. The Stop button, queue UX and native abort mechanism are implemented by their owning nodes; this node supplies and tests the server primitives.
## 11. Model streams and argument parsing
### Time limits
- First byte: 120 seconds, covering both `env.AI.run` and the first stream read.
- Idle: 60 seconds since the last non-empty transport chunk. Reasoning bytes count as activity.
- Total model request: 240 seconds, regardless of keepalive traffic. This prevents an endless stream from holding the shared alarm handler forever.
Abort/cancel the reader and upstream request where supported, release timers/readers in finally, and fence any late completion. For an API that cannot be cancelled, the generation check still blocks effects. Emit fixed typed errors, not raw upstream text. These timings are draft operational defaults with tests and metrics, not claims about a provider SLA.
### Parsing and completeness
Use a maintained SSE framing parser (`eventsource-parser`) inside the existing adapter; verify and pin a compatible release during implementation. Do not import the old spec's unverified version numbers. This is a framing dependency, not a move to the AI SDK or Agents SDK.
Handle chunk boundaries, CRLF, UTF-8 splits, comments, multiple data lines and explicit completion correctly. Recognized provider metadata may be skipped deliberately. Malformed model-event JSON or incomplete tool arguments fail the attempt; do not silently continue. EOF without the provider's valid completion condition is an interrupted response, not success. No partially assembled tool call executes.
Accept reasoning from `reasoning` with `reasoning_content` fallback; do not duplicate both when both appear. Bound buffers using the canonical node 06 limits and a documented total stream assembly cap. Draft additional server-only cap: 2 MiB of accumulated event/tool/text data per response; exceeding it fails before dispatch. This cap does not increase any wire/tool field limit.
`parseToolArguments` returns a typed success/failure; never coerce bad JSON to `{}` and pass it to an executor. Schema diagnostics may include a known field path and error category, but not supplied values or raw argument fragments.
The adapter's output is an explicit completed/model-failed/cancelled result. It must not catch an exception, emit an error, return an apparent success and leave the scheduler to guess whether the run failed.
## 12. Quota, admission and chat-index repair
Keep existing `chargeTurnOnce` semantics for a newly admitted user message. Duplicate messages, human/device replies, late notes, heartbeat, resume, Stop and internal recovery do not create a new user-message charge. Tool/model task caps are separate from message quota.
After ownership/auth and idempotency checks, commit the admitted user row and pending run, then arm runnable work immediately. A slow or failing `UserDO.addChat` must not prevent execution of the committed run.
Record a small durable chat-index synchronization intent alongside admission. Process `addChat` idempotently after arming, clear the intent only after success, and retry through the shared scheduler with 5-second, 30-second and then 5-minute delays. A duplicate wake reuses the same chat/index version. Keep only the latest required index update. Index repair errors do not consume the model failure budget or charge quota again. Chat deletion invalidates this intent so a delayed retry cannot recreate a deleted chat entry.
Do not use `ctx.waitUntil` or an instance-only queue as the sole execution/recovery path. A local promise may optimize current work; the database plus alarm must be sufficient after eviction.
## 13. Privacy and observability
Use a closed structured-log allowlist: event name, opaque chat/run/call/task IDs, tool name from the registry, attempt generation, duration, counts, outcome category, error code and scheduled deadline. Exclude message text, tool arguments/results, page content, raw model chunks, tokens, cookies, addresses, personal profile fields, HTTP bodies and error stacks that can contain input. Do not log arbitrary input-key names supplied by a caller.
The tool `get_category_context` also logs four scores: `best_score`, `cut_score`, `name_top_score` and `product_top_score`. Each score is a number from 0 to 1, never text or a list of IDs. These numbers tune the cut, the score limit that decides which collections the tool returns ([RealDose `context.operability`](https://github.com/Ronitron007/RealDose/blob/7f47e7d8ec2f318956863d8daeb69dc125d38bb5/docs/superpowers/specs/2026-10-19-category-context/01-design.md#operability-contextoperability)).
Remove the raw-argument paths in `tool_args.ts` and sanitize loop/parser/executor failure logs. Retain node 06's data policy: ordinary personal context can be model-visible where intended; passwords, OTPs, payment credentials, PAN/Aadhaar and authentication secrets are masked. This node does not introduce a slots/vault model or broad masking of all personal context.
Measure: open calls by age/kind, wait expiries, stale leases, infrastructure failures, duplicate/late/rejected submissions, result-to-ACK delay, first-byte/idle/total stream timeouts, scheduling lag and index-repair backlog. Metrics contain no raw payload. Alert on growing orphan/open-call age or repeated repair failure; a normal duplicate ACK is not an error.
## 14. Migration and existing conversations
Add an additive Drizzle/SQL migration using the **next available** migration ID. At the reviewed source, `0004_turn_charges` is already registered as migration ID 5. Do not reuse that filename/ID or rely on an older node's migration number.
Create the ledger/receipt indexes and new run fields transactionally. Initialize failure count to zero; never copy `attempt_count` into it. Migration itself performs no HTTP/model work.
For an existing waiting run, recover the matching assistant call unambiguously from stored history:
- Known ordinary human call with no saved result: adopt one ledger row and set its fixed expiry to the old run's `updated_at + 10 minutes`. If already overdue, schedule immediate expiry. Do not give every old wait another ten minutes on each deployment.
- Historical server/data wait: preserve the existing one-time failure behavior; never turn it into a phone RPC or re-execute it.
- Missing/ambiguous call, contradictory result, or unsupported legacy wait: close/fail the affected run once with a bounded recovery explanation. Do not invent a merchant success or keep a permanent blocking wait.
- A pre-migration running execution has no new issued ledger proof. Conservatively finish recovery of that old run, repair identifiable dangling calls as uncertain, and require a fresh legitimate continuation rather than silently repeating an external effect. Partially streamed unsaved calls have no executable authority.
Already settled historical conversations keep their compatibility reader. No bulk rewrite to new IDs, digests or buying envelopes. Preserve stable sequence ordering and next sequence allocation. Repeated migration/startup recovery must be idempotent. Test a fixture from each case, including duplicate provider IDs.
## 15. Implementation slices and release order
1. **Storage and atomic operations:** migration, call/receipt store, generation/failure counters, compare-and-close and invariant tests. No new buying exposure.
2. **Loop and adapter:** canonical IDs, full-batch accounting, sequential server execution, per-call result commits, strict arguments, stream watchdogs and provider-history repair.
3. **Scheduler and recovery:** shared deadlines, bounded attempts, wait expiry, heartbeat renewal, fencing, admission/index repair. Preserve current auth/resume deadlines throughout.
4. **Direct result/replay integration:** node 06 schema consumers, durable ACKs, duplicate/late handling, history projection and pending reconciliation. Update the mobile socket/ACK boundary with node 19; no legacy web work.
5. **Buying integration:** node 14 task/grant hooks, node 10 Stop and node 19/21 receipt/execution behavior. Run the failure matrix below with those real components before enabling buying tools.
Deploy additive storage/server support before enabling the mobile buying capability. Normal chat remains available when buying negotiation is absent or mismatched. New buying calls stay unoffered until all required task/executor/ACK components are present. Existing MCQ behavior must remain compatible while its direct ACK consumer rolls out.
Rollback disables admission of new buying tasks/calls first, while retaining result reconciliation, expiry and Stop for existing calls. Do not roll back to a binary that ignores new pending ledger rows. If a compatible drain cannot be maintained, explicitly finalize pending tasks as uncertain before deploying a compatible rollback build. Keep additive data until a later reviewed cleanup; no down-migration that deletes pending evidence.
### Library decisions for this draft
Keep ChatDO, its schema and direct protocol. No full Agents SDK, Workflows or AI SDK migration in this node. Use a framing parser for SSE; retain provider translation under our tests. Use the installed Cloudflare test integration where it supports required APIs, otherwise pin a verified compatible upgrade. The September OSS scan is background research, not a requirement to adopt its versions or run extra framework spikes before this work.
## 16. Acceptance tests and evidence
Use unit tests for pure selection/translation and SQLite constraints; use real Workers/DO integration tests for transactions, alarms, restarts and socket ordering. A mock function throwing before a write is not proof of recovery after a real persisted write.
Cloudflare's current test APIs distinguish graceful eviction from forced teardown. `evictDurableObject` waits for in-flight work; it is useful for rehydration but does not by itself prove hard-crash safety. Use supported `abortAllDurableObjects` or an equivalent verified harness for crash points, and `runDurableObjectAlarm` for alarm delivery. Confirm those exports in the pinned package before using them. [Cloudflare test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)
Required acceptance cases:
1. Assistant content and all ledger calls commit together; a failed transaction dispatches nothing. First live device/human delivery observes an already persisted wait/deadline.
2. Crash after issued marker but before send, after an external side effect but before outcome, after outcome but before continuation claim, and after outcome but before ACK. Assert executor invocation count, row counts and final state at each point.
3. Two concurrent equivalent submissions yield one result/transition; ACK loss and a new submission UUID for identical content do not create another run or charge.
4. UUID reuse with different content yields turn_conflict; changed content for a closed accepted call yields result_conflict. Unauthorized/outer-invalid frames mutate nothing.
5. An invalid authorized pending payload closes once with rejected ACK. Retrying it preserves rejection. Invalid late payload creates no note.
6. Result versus timeout, Stop and task finalization: exactly one authoritative outcome; at most one valid late note; no final task revival or second action.
7. A valid closed-call report from the original executor can reconcile after task finalization; another executor/account/observer cannot submit it or receive executable input.
8. Missing phone receipt on pending redispatch yields uncertainty/observation and zero repeated action invocations. Cached result resends the original UUID and bytes. Process-restart receipt is not permission to repeat the action.
9. Human/Start fixed ten-minute deadlines and device thirty-minute renewal survive object restart. Heartbeat dedup, invalid binding, Start non-renewal and result-at-deadline races use a controllable clock.
10. Existing JWT expiry and resume timeout remain scheduled alongside waits, leases, cancellation and repair. A later alarm writer cannot delay an earlier deadline. Due auth cleanup is serviced during a hung model read; protected delivery stops at expiry regardless of cleanup timing.
11. An alarm retry with an unexpired run lease does not steal it. An expired generation increments failure once. Its delayed callback cannot write or dispatch after recovery/Stop.
12. Forty successful device continuations do not exhaust the failure counter. Three consecutive real failed generations do. Success resets the counter; restarted inference still consumes model/task budget.
13. Mixed server/human/device/display/unknown batches close every call correctly. Server calls execute sequentially; a crash after the first saved result does not rerun it. Display ack_only has valid provider history and no client-result wait.
14. First-byte stall in `env.AI.run`, first-read stall, idle stall, continuous keepalive beyond total limit, split UTF-8/SSE, metadata, malformed event JSON, truncated EOF and malformed tool arguments all have bounded typed outcomes. No partial tool executes.
15. Minted IDs stay stable from placeholders to final content; provider/history mapping handles old repeated IDs and model-only notes without cross-call attachment.
16. Replay remains non-executable before/after resume_complete. Pending reconciliation occurs even when the cursor has seen the assistant row; multiple blocks/activity revisions sharing a sequence are retained.
17. Slow/failed UserDO.addChat cannot strand a committed run. Repair persists through crash, remains idempotent, never recharges and cannot recreate a deleted chat.
18. Migration fixtures: old human wait, overdue wait, legacy data wait, running old execution, corrupt/ambiguous history and settled conversation. Repeated migration/recovery changes nothing twice.
19. Normal mobile chat without buying negotiation still streams, answers MCQ, resumes and enforces auth/quota. Buying mismatch exposes no executable buying tool.
20. Start success/cancel/expiry and reservation-release failure are tested with node 14; Stop uses node 10's actual ordering; device receipt/ACK tests use node 19 and native cancellation uses node 21. Until then, mark the integration gate incomplete.
21. Captured structured logs contain none of seeded secrets, raw arguments, personal text, payloads or upstream stack fragments. Errors shown to the app are bounded fixed strings.
22. A staging phone run covers disconnect, force-kill, account switch, token refresh/expiry, Stop during a pending action and lost ACK. Record observed outcome/call count rather than claiming website effects from socket sends.
Run the repository's typecheck and relevant existing tests, including `tests/direct`, `tests/llm`, store/migration tests and public-content projection, plus the new cases. Record commit, commands and results in the implementation PR. S3 real-device evidence and S4 timing/cost calibration remain separate release gates; no web or RealDose verification is required by this spec.
## 17. Definition of done
The implementation is complete when every new call has a durable lifecycle, every pending state has recovery, all competing closure paths share one transaction, the direct mobile result/replay contract is honored, and the acceptance cases owned by node 07 pass. Buying release readiness additionally requires the real integrations explicitly listed above.
Required implementation deliverables: additive migration; store and scheduler changes; loop/stream/translator updates; direct result/ACK/projection handlers; mobile boundary changes coordinated with node 19; focused tests; a short operations note describing metrics, drain/rollback and how to inspect an uncertain call without exposing its payload.
This draft makes the runtime choices concrete. Review can change those choices, but no implementation should silently fall back to the old spec's web scope, ignored duplicate results, alarm-retry-as-death rule, claim-based failure limit, or client data RPC.
## 18. Related documents
- Governing wire and tool contracts: <mention-page url="https://app.notion.com/p/3ef0f33f442e8136a9e3fd1c29afdaa0"/>.
- Node 07 tracking page: <mention-page url="https://app.notion.com/p/3e90f33f442e813a9845e6bcc60c74a6"/>.
- Previous node 07 spec, retained as historical research: <mention-page url="https://app.notion.com/p/3ea0f33f442e81f38d3ff1025b902a76"/>. Conflicting instructions there are superseded by this draft.
- Task/grant implementation: <mention-page url="https://app.notion.com/p/3e90f33f442e8181a550d4f4d2d6dad7"/>. Phone persistence/reconnect: <mention-page url="https://app.notion.com/p/3e90f33f442e8160b36cf2386b7db979"/>. Native execution: <mention-page url="https://app.notion.com/p/3e90f33f442e8116b03cec68dc601a81"/>. Older node briefs must consume the revised node 06/07 interfaces when implemented.
