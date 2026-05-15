# Internal Tool Activity Design

**Date:** 2026-05-15
**Status:** Approved for implementation planning
**Repo:** `kyaloonAI`

## 1. Goal

Surface lightweight progress for Worker-internal tool calls so users can tell the agent is doing useful work during quiet parts of a turn.

The Worker must keep internal tool execution private. The proxy and frontend receive sanitized activity events only, not raw tool inputs, tool results, chat state JSON, profile payloads, or RAG snippets.

## 2. Context

The current runtime has three externally visible tool categories:

- Proxy data tools: `search_products`, `get_product_detail`, `compare_products`.
- Display effects: `show_product_recommendations`, `show_product_detail`, `show_product_comparison`, `show_supplement_suggestions`.
- Human input: `show_multiple_choice_questions`.

Internal tools are executed entirely inside the Worker:

- `get_chat_state`
- `update_chat_state`
- `get_user_profile`
- `update_user_profile`
- `lookup_supplement_facts`
- `lookup_safety`
- `recommend_categories_from_goals`

Today these internal calls are invisible to the proxy/frontend. That preserves privacy but creates a UX gap: the user sees no cue while the agent checks context, writes memory, performs RAG, or computes recommendations.

## 3. Non-goals

- Do not make RealDose execute internal Worker tools.
- Do not expose raw internal `tool_use` blocks for internal tools.
- Do not persist activity events as chat history content in V1.
- Do not replay past activity events from `/chat/get` or `resume` in V1.
- Do not change model-visible internal `tool_result` behavior.

## 4. Wire Contract

Add one server-to-client frame:

```ts
type AgentActivityFrame = {
  type: 'agent_activity';
  seq: number;
  tool_use_id: string;
  name: InternalToolName;
  label: string;
  status: 'running' | 'complete' | 'error';
};
```

`name` is the internal tool name. `label` is a sanitized user-facing phrase chosen by the Worker. `seq` uses the current assistant iteration seq, matching nearby `delta`, `block_end`, and external tool frames for that iteration.

No `input`, `result`, `error`, `profile`, `state`, or RAG content fields are allowed on this frame.

## 5. Labels

Initial labels:

| Tool | Label |
|---|---|
| `get_chat_state` | Checking chat context |
| `update_chat_state` | Updating chat context |
| `get_user_profile` | Checking your profile |
| `update_user_profile` | Saving profile details |
| `lookup_supplement_facts` | Looking up supplement evidence |
| `lookup_safety` | Checking safety notes |
| `recommend_categories_from_goals` | Matching goals to supplement categories |

Labels are intentionally broad. They should explain activity without revealing private inputs or internal state.

## 6. Worker Behavior

During `dispatchInternalTool`, emit:

1. `agent_activity{status:'running'}` immediately before dispatch begins.
2. `agent_activity{status:'complete'}` when the internal tool returns successfully.
3. `agent_activity{status:'error'}` if dispatch returns the existing soft-error result.

The existing model-visible behavior remains unchanged:

- Successful internal results become synthetic `tool_result` blocks in Worker history.
- Failed internal results become synthetic `tool_result` blocks with `is_error:true`.
- The model gets another iteration unless the iteration cap is reached.

For mixed internal + external tool turns, activity frames may still be emitted for internal tools because those tools actually ran. External tool uses remain hidden until they are cleanly emitted by a later pure-external iteration.

## 7. Proxy Behavior

RealDose should forward `agent_activity` to the frontend as a progress/event message. It must not route this frame through `executeTool`.

The existing tool taxonomy remains:

- `tool_use` for proxy data tools, display effects, and human input.
- `agent_activity` for Worker-internal progress.

Unknown `agent_activity.name` values should be forwarded only if the frame has no disallowed data fields. Otherwise the proxy should drop the frame and log a warning.

## 8. Frontend Behavior

The frontend may show `agent_activity` as ephemeral turn progress, such as a small status row or spinner text.

Frontend display rules:

- Replace or collapse repeated activity for the same `tool_use_id`.
- Hide `complete` events after a short delay.
- Show `error` as a neutral fallback such as "Had trouble checking context" only if the turn remains active long enough for the message to matter.
- Do not add these events to durable chat message history.

## 9. Persistence And Replay

V1 activity events are live-only:

- They are not inserted into `messages`.
- `/chat/get` does not return them.
- `resume` does not replay them.

This keeps history clean and avoids stale progress appearing as conversation content. If product later wants activity history, add a separate `activity_events` table or explicit history projection rather than overloading message content blocks.

## 10. Privacy Rules

The Worker is the privacy boundary for internal tool data.

Allowed on `agent_activity`:

- `type`
- `seq`
- `tool_use_id`
- `name`
- `label`
- `status`

Forbidden on `agent_activity`:

- raw tool input
- raw tool output
- error message text
- chat state values
- profile values
- RAG query text
- RAG chunks/citations
- model reasoning

Tests should fail if an activity frame contains fields outside the allowlist.

## 11. Testing

Worker unit tests:

- Pure internal tool emits `running` then `complete`.
- Internal dispatch error emits `running` then `error` and still synthesizes model-visible `tool_result`.
- Activity frames contain only allowlisted fields.
- Mixed internal + external turn emits internal activity but no external `tool_use` in the mixed iteration.
- `resume` skips internal `tool_use` blocks as today and does not replay activity.

Proxy tests:

- `agent_activity` is forwarded to the client.
- `agent_activity` does not call `executeTool`.
- Disallowed fields on `agent_activity` are dropped or rejected.

Frontend tests:

- Activity events render as ephemeral progress.
- Complete events collapse/clear.
- Activity events are not written into durable chat history.

## 12. Rollout

This is a backward-compatible server-frame addition. Older proxies that forward unknown frames will expose the event to clients without special handling. Proxies that strictly filter server frames need one allowlist update.

Implement Worker and proxy support first. Frontend can then render the events without changing the agent loop contract.
