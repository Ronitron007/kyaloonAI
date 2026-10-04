# Node 07 Tool Loop: Operations Note

## What holds the state

| Table | One row for | Key columns |
|---|---|---|
| `tool_calls` | Each tool call of each saved model response | `status`, `dispatch_state`, `outcome_kind`, `outcome_cause`, `result_seq`, `late_note_seq` |
| `tool_result_receipts` | Each client submission ID that the Worker admitted | `disposition`, `digest`, `result_seq` |
| `turn_runs` | Each run | `status`, `lease_generation`, `lease_expires_at`, `expires_at`, `failure_count`, `model_steps` |
| `chat_index_sync` | The latest chat-index update that has to land | `version`, `attempts`, `next_attempt_at` |

## Log events (no payload in any of them)

| Event | Meaning | Alert |
|---|---|---|
| `llm_call` with `outcome: model_failed` | A model step failed. `code` is the watchdog or parse reason. | A rate over 5 % in 15 minutes |
| `turn_attempt_failed` | An attempt ended with an unexpected error. | Any growth |
| `lease_recovered` | The alarm took back a run whose lease expired. | More than 3 in an hour for one chat |
| `wait_expired` | A question or a device wait passed its deadline. | None |
| `tool_call_invalid` | The model sent a call that failed its checks. `reason` says why. | A rate over 10 % of calls |
| `tool_result_admitted` | A client result was decided. `disposition` is the ACK or the error. | None. A duplicate is normal. |
| `chat_index_sync` with `outcome: retry` | The UserDO index update failed. | An `attempt` over 5 |
| `legacy_wait_failed` | Recovery closed a wait from before migration 6. | None after the first day |

## Inspect an uncertain call without its payload

Run this in the ChatDO of the chat:

    SELECT tool_use_id, tool_name, capability_kind, dispatch_state, status, outcome_kind, outcome_cause,
           opened_at, issued_at, closed_at, result_seq, late_note_seq
    FROM tool_calls
    WHERE status = 'open' OR outcome_cause IN ('orphan_recovered', 'no_response', 'cancel_timeout')
    ORDER BY opened_at DESC LIMIT 50;

`dispatch_state = 'issued'` with `outcome_cause = 'orphan_recovered'` means the call may have run. Never run it again by hand. Read the outcome row through `result_seq` only when the user consents.

## Drain and rollback

1. Keep `BUYING_AGENT_ENABLED` at `"false"`. No buying tool is offered and no device call starts.
2. To roll back, deploy a build that still reads `tool_calls` and `tool_result_receipts`. Migration 6 is additive. Never ship a down-migration that deletes ledger rows.
3. Before a rollback to a build without the ledger, close every open call: run the alarm until `SELECT COUNT(*) FROM tool_calls WHERE status = 'open'` gives 0 in each active chat.
