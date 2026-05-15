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
- Do not expose raw tool inputs, raw tool outputs, profile values, chat state values, RAG query text, or RAG chunks through activity events.
- Do not change model-visible internal `tool_result` behavior.

## 4. Wire Contract

Add one sanitized content block and one matching server-to-client frame:

```ts
type AgentActivityBlock = {
  type: 'agent_activity';
  tool_use_id: string;
  name: InternalToolName;
  label: string;
  status: 'running' | 'complete' | 'error';
};

type AgentActivityFrame = {
  type: 'agent_activity';
  seq: number;
  block: AgentActivityBlock;
};
```

`AgentActivityBlock` is part of the persisted message transcript. `AgentActivityFrame` is the live/replay wrapper for sending that same block to the proxy/frontend. `name` is the internal tool name. `label` is a sanitized user-facing phrase chosen by the Worker. `seq` uses the current assistant iteration seq, matching nearby `delta`, `block_end`, and external tool frames for that iteration.

No `input`, `result`, `error`, `profile`, `state`, or RAG content fields are allowed on this block or frame.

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

During `dispatchInternalTool`, append a sanitized `agent_activity` block to the current assistant message row and emit the matching `agent_activity` frame:

1. `agent_activity{status:'running'}` immediately before dispatch begins.
2. `agent_activity{status:'complete'}` when the internal tool returns successfully.
3. `agent_activity{status:'error'}` if dispatch returns the existing soft-error result.

The transcript may therefore contain both `running` and terminal events for the same `tool_use_id`. Consumers should collapse by `tool_use_id` when presenting a compact step list, while still preserving the raw event sequence for debugging.

The existing model-visible behavior remains unchanged:

- Successful internal results become synthetic `tool_result` blocks in Worker history.
- Failed internal results become synthetic `tool_result` blocks with `is_error:true`.
- The model gets another iteration unless the iteration cap is reached.

For mixed internal + external tool turns, activity blocks remain in the assistant message because those internal tools actually ran. External tool uses remain hidden until they are cleanly emitted by a later pure-external iteration.

The LLM translator must ignore `agent_activity` blocks when constructing future model input. They are transcript/UX trace, not additional model instructions or tool results.

## 7. Proxy Behavior

RealDose should forward `agent_activity` frames to the frontend as progress/event messages. It must not route this frame through `executeTool`.

The existing tool taxonomy remains:

- `tool_use` for proxy data tools, display effects, and human input.
- `agent_activity` for Worker-internal progress and transcript trace.

Unknown `agent_activity.block.name` values should be forwarded only if the frame and block have no disallowed data fields. Otherwise the proxy should drop the frame and log a warning.

## 8. Frontend Behavior

The frontend should show `agent_activity` as a compact step trace, similar to "Completed 2 steps" with expandable rows. During an active turn it can behave like progress; after the turn completes it becomes part of the durable transcript display.

Frontend display rules:

- Replace or collapse repeated activity for the same `tool_use_id`.
- Render the latest terminal status for each step in history views.
- Show `error` as a neutral fallback such as "Had trouble checking context".
- Keep activity visually distinct from assistant prose so status text is not mistaken for the assistant's answer.

## 9. Persistence And Replay

V1 activity events are transcript blocks:

- They are inserted into the current assistant `messages.content_json` as sanitized `agent_activity` blocks.
- `/chat/get` returns them as part of the message content array.
- `resume` replays them as `agent_activity` frames, not generic `block_end` frames.
- The LLM translator filters them out of model input.

This keeps the user-visible transcript honest about what happened while preventing UI status text from becoming model-visible context.

## 10. Privacy Rules

The Worker is the privacy boundary for internal tool data.

Allowed on `agent_activity`:

- `seq`
- frame `type`
- frame `block`
- block `type`
- block `tool_use_id`
- block `name`
- block `label`
- block `status`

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
- Activity blocks are persisted in `messages.content_json`.
- `/chat/get` returns persisted activity blocks.
- `resume` replays persisted activity blocks as `agent_activity` frames.
- `toOpenAI` ignores `agent_activity` blocks.
- Mixed internal + external turn emits internal activity but no external `tool_use` in the mixed iteration.
- `resume` skips internal `tool_use` blocks as today.

Proxy tests:

- `agent_activity` is forwarded to the client.
- `agent_activity` does not call `executeTool`.
- Disallowed fields on `agent_activity` are dropped or rejected.

Frontend tests:

- Activity events render as progress during an active turn.
- Fetched history renders completed activity as a compact step trace.
- Activity events remain visually distinct from assistant prose.

## 12. Rollout

This is a server-frame and content-block addition. Proxies that strictly filter server frames or history content blocks need allowlist updates.

Implement Worker and proxy support first. Frontend can then render the events without changing the agent loop contract.
