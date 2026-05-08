# ChatDO turn-execution concurrency fix — design

**Date:** 2026-05-09
**Status:** Draft, awaiting approval
**Repo:** `kyaloonAI`
**Branch:** `rohan/cf-llm-layer` (in-flight Plan 3 work)
**Scope:** Fix for the runTurn launch / serialization mechanism. Amends [LLM-layer spec §6.4 and §6.7](2026-05-04-llm-layer-design.md) and [CLAUDE.md](../../../CLAUDE.md) invariant #6. Pure backend change — no proxy or frontend impact.

---

## 1. Goals & non-goals

### Goals

1. Eliminate the seq-reservation race in `runIterationLoop` where two concurrent `runTurn` invocations both compute `MAX(seq)+1` before either INSERT lands.
2. Remove `blockConcurrencyWhile` from the `runTurn` launch path. Holding the DO input gate across LLM streaming I/O is an anti-pattern per Cloudflare's DO best-practices doc and was an unsupported overlay on the spec.
3. Provide cross-turn ordering for the chat (turn N's stream completes before turn N+1's stream starts) without abusing the input gate.
4. Stay within the existing wire protocol — no proxy or frontend changes.
5. **Modularize the Worker-side LLM stack** so a future migration to `@cloudflare/ai-chat`'s `AIChatAgent` + Vercel AI SDK 5 is a swap of implementations, not a rewrite. Specifically: a `ToolRegistry` that matches AI SDK's `tool({inputSchema, execute})` shape verbatim, and a `ChatStream` interface emitting *semantic* events (text-delta, tool-input-available, etc.) decoupled from the current wire frames.

### Non-goals

- **Migration to `@cloudflare/ai-chat`'s `AIChatAgent`.** Industry-standard substrate but requires rewriting the proxy's `workerProxy.ts` (data-tool interception, frame parsing, chat-id fork detection) and the frontend's `ChatProvider` + 6 render components. Reconsidered post-cutover when there's slack.
- **Migration to Vercel AI SDK 5 / UI Message Stream.** Same reasoning.
- **Replacing the `seq` column with UUID + `createdAt`.** Industry default, but the proxy and frontend both consume `seq` for resume + replay. Out of scope here.
- **Changes to throttle, RAG, sharing, observability.** Orthogonal.
- **Resumable streaming as a feature.** Existing replay-via-`resume` is good enough; mid-stream chunk replay is post-cutover.

---

## 2. The bug

### 2.1 What happens

`src/llm/tool_loop.ts:148` — `runIterationLoop` reserves the assistant row's seq before the LLM call so streamed `delta` / `block_end` frames carry the correct seq:

```ts
const iterSeq = store.nextSeq();   // SELECT MAX(seq)+1
sink.setIterSeq(iterSeq);

const stream = await env.AI.run(...);                      // ← suspension
const blocks = await consumeStream(stream, sink, {iterSeq}); // ← suspension

store.insertMessage({ seq: iterSeq, role: 'assistant', ... });
```

Between `nextSeq()` and `insertMessage()` is ~30 seconds of LLM streaming — two `await` boundaries. If a second `runTurn` (different `turn_id`, e.g., `tool_result` arriving for a prior frontend tool while a new `user_msg` is mid-stream) executes during that window, both compute the same `MAX(seq)+1` and both INSERT at the same seq. Either one INSERT throws on UNIQUE constraint, or both succeed and the wire protocol's "all frames from one assistant iteration share `iterSeq`" invariant breaks.

### 2.2 Why the current "fix" is wrong

The current code wraps `runTurn` in `ctx.waitUntil(ctx.blockConcurrencyWhile(...))` ([src/durable-objects/chat.ts:81-90](../../../src/durable-objects/chat.ts:81)). This holds the DO input gate for the entire 5-iteration tool loop — including all `env.AI.run` streaming. Costs:

- **Cloudflare anti-pattern** — DO best-practices doc says verbatim: "Never hold `blockConcurrencyWhile()` across external I/O (fetch, R2, KV)."
- **Blocks unrelated handlers** — `resume` frames, `render_ack` fast-path, peer-broadcast `block_end`, even the `tool_result` the loop is itself waiting for, all queue behind the streaming runTurn.
- **Spec drift** — [LLM-layer spec §6.4](2026-05-04-llm-layer-design.md) prescribes plain `ctx.waitUntil(this.runTurn(...))` with no `blockConcurrencyWhile`. The current code was justified by [CLAUDE.md](../../../CLAUDE.md) invariant #6, which is itself drift from the spec it claims to summarize.

### 2.3 Why the spec's plain `ctx.waitUntil` also has the bug

The spec's prescribed pattern (`ctx.waitUntil(this.runTurn(...))`) doesn't address the seq race either. §6.7 idempotency dedups *retries of the same `turn_id`* via `INSERT … ON CONFLICT(turn_id) DO NOTHING RETURNING`, but the assistant row has `turn_id = NULL` per §6.3 invariant — there is no conflict target. Distinct turns can launch parallel runTurns and race on `MAX(seq)+1`.

So: spec is right that `blockConcurrencyWhile` is wrong; spec is wrong that idempotency-by-turn_id alone is sufficient. This design fixes both.

---

## 3. Industry context (1 paragraph)

Production streaming-chat backends in 2026 (Vercel AI SDK + `chat-sdk`, `@cloudflare/ai-chat`'s `AIChatAgent`, OpenAI Assistants Threads/Runs, OpenAI WS-mode Responses, LangGraph) converge on two patterns: (a) UUID-keyed messages with `createdAt` ordering — no server-allocated ordinals, race vanishes; or (b) per-thread serial queue at the application layer — one turn streams at a time, second awaits the first. Cloudflare's `AIChatAgent` does both. We adopt (b) as a focused backport: the `TurnQueue` class verbatim from `cloudflare/agents` (`packages/agents/src/chat/turn-queue.ts`). We keep server-allocated `seq` (it's load-bearing for the proxy + frontend's resume) but make the assistant-row reservation atomic via a placeholder INSERT.

---

## 4. Design

### 4.1 TurnQueue (cross-turn ordering)

A promise-chain queue that serializes runTurns at the application level without holding the input gate. Copied verbatim from `cloudflare/agents` `packages/agents/src/chat/turn-queue.ts` (117 LOC) to `src/durable-objects/turn-queue.ts`. Public surface:

```ts
export type TurnResult<T> =
  | { status: "completed"; value: T }
  | { status: "stale" };

export interface EnqueueOptions {
  generation?: number;
}

export class TurnQueue {
  get generation(): number;
  get activeRequestId(): string | null;
  get isActive(): boolean;
  enqueue<T>(requestId: string, fn: () => Promise<T>, options?: EnqueueOptions): Promise<TurnResult<T>>;
  reset(): void;            // advance generation; older queued turns become 'stale'
  waitForIdle(): Promise<void>;
  queuedCount(generation?: number): number;
}
```

Note (vs. earlier draft): no `failed` variant on `TurnResult`. `enqueue` does **not** catch exceptions thrown by `fn`; it only cleans up state in `finally` and re-throws. For our use, that's fine — `runTurn` has its own top-level try/catch (LLM-layer spec §6.4 L5) that emits an `error` + `turn_end` frame and resolves normally before throwing escapes. `ctx.waitUntil` swallows any residual rejection silently — same semantics the spec already assumes.

`ChatDO` holds one `TurnQueue` instance (constructor-allocated; safe — holds only an in-memory promise chain, hibernation-survivable because all in-flight turns must persist their state to SQLite anyway and a fresh queue on next wake is correct).

### 4.2 Atomic seq reservation (assistant row + tool_result row)

The two-statement `nextSeq()` + `insertMessage()` pattern in `runIterationLoop` has TWO race windows, not one:

1. **Assistant row** ([tool_loop.ts:148, 185-191](../../../src/llm/tool_loop.ts:148)) — `nextSeq()` then `insertMessage()` separated by `await env.AI.run(...)` + `await consumeStream(...)`. Fix: placeholder INSERT + later UPDATE.
2. **Tool-result row** ([tool_loop.ts:243-249](../../../src/llm/tool_loop.ts:243)) — `nextSeq()` then `insertMessage()` separated by `await Promise.all(internalUses.map(dispatchInternalTool))`. Fix: use `insertSyntheticUserMessage` which already exists and uses atomic SQL.

**ChatStore additions** (`src/database/chat-store.ts`):

```ts
reserveAssistantRow(now: number): { seq: number } {
  const inserted = this.db
    .insert(messages)
    .values({
      seq: this.nextSeqExpression(),   // atomic SQL — single statement
      role: 'assistant',
      content_json: '[]',
      created_at: now,
      turn_id: null,
    })
    .returning({ seq: messages.seq })
    .all();
  return { seq: inserted[0]!.seq };
}

fillAssistantContent(seq: number, content_json: string): void {
  this.db
    .update(messages)
    .set({ content_json })
    .where(eq(messages.seq, seq))
    .run();
}
```

`nextSeqExpression()` is the existing private SQL builder (`COALESCE((SELECT MAX(seq) FROM messages), 0) + 1` inlined into the INSERT). Single SQLite statement → atomic w.r.t. concurrent INSERTs in the same DO.

**Tool-result row in `runIterationLoop`** uses the existing `insertSyntheticUserMessage(content_json, now)` ([chat-store.ts:135-137](../../../src/database/chat-store.ts:135)) — already atomic via the same `nextSeqExpression`. No new method needed; just swap the call site.

**Delete the public `nextSeq()` method** ([chat-store.ts:178-186](../../../src/database/chat-store.ts:178)) once these two call sites stop using it. Per project's no-backwards-compat rule.

### 4.3 Updated `runIterationLoop`

Two changed sites — both seq reservations become atomic.

**Assistant row (per iteration):**
```ts
// Before:
const iterSeq = store.nextSeq();
sink.setIterSeq(iterSeq);
const stream = await env.AI.run(...);
const blocks = await consumeStream(stream, sink, { iterSeq });
store.insertMessage({ seq: iterSeq, role: 'assistant', content_json: JSON.stringify(blocks), ... });

// After:
const { seq: iterSeq } = store.reserveAssistantRow(Date.now());
chatStream.setIterSeq(iterSeq);
const llmStream = await env.AI.run(...);
const blocks = await consumeStream(llmStream, chatStream);   // ChatStream, not the old sink
store.fillAssistantContent(iterSeq, JSON.stringify(blocks));
```

**Tool-result row (after internal dispatch):**
```ts
// Before:
store.insertMessage({
  seq: store.nextSeq(),
  role: 'user',
  content_json: JSON.stringify(toolResultBlocks),
  created_at: Date.now(),
  turn_id: null,
});

// After:
store.insertSyntheticUserMessage(JSON.stringify(toolResultBlocks), Date.now());
```

`consumeStream` is rewritten to call semantic methods on `ChatStream` (`textDelta`, `reasoningDelta`, `textBlockEnd`, etc.) instead of building wire frames. The wire-frame translation lives behind the interface (§4.7). Mixed-turn rewrite path (`updateMessageContentBySeq`) survives unchanged.

### 4.4 Updated `chat.ts` call sites

```ts
import { TurnQueue } from './turn-queue';
import { INTERNAL_TOOLS } from '../llm/tools/registry';   // §4.6
import { createWireFrameStream } from '../llm/stream/wire-frame-stream';   // §4.7

// Constructor — allocate the queue:
constructor(ctx, env) {
  super(ctx, env);
  this.turnQueue = new TurnQueue();
  ctx.blockConcurrencyWhile(async () => applyMigrations(ctx, migrations));  // ← stays, this is correct usage
}

// Delete scheduleRunTurn entirely.

// In handleUserMsg / handleToolResult:
const chatStream = createWireFrameStream(this.ctx);   // peer-broadcast WS writer
this.ctx.waitUntil(
  this.turnQueue.enqueue(frame.turn_id, () =>
    runTurn({
      ctx: this.ctx,
      env: this.env,
      tools: INTERNAL_TOOLS,
      stream: chatStream,
      triggerTurnId: frame.turn_id,
      user_id, chat_id, thinkingStrategy,
    })
  )
);
```

`runTurn`'s signature becomes a single options object (§4.6 / §4.7 abstractions injected). `ctx.waitUntil` keeps the DO alive until the queued runTurn finishes. `enqueue` provides cross-turn ordering. The handler returns immediately. No input gate held during streaming.

### 4.5 Placeholder row semantics during streaming

A row with `content_json = '[]'` exists between `reserveAssistantRow` and `fillAssistantContent`. Implications:

- **Resume replay**: `replayAfter(last_seq)` iterates rows and emits `block_end` per content block. Empty array → zero block_ends emitted for that row. Harmless. Resume's `turn_end` carries the highest seq, so the client knows the seq landed.
- **Mid-stream crash**: row with `'[]'` content persists. Cosmetic; doesn't affect correctness. Resume sends zero block_ends for it. Subsequent runTurn for a new turn_id reads history, sees the empty assistant row, includes it in the OpenAI messages array as an empty assistant turn — could confuse the model. **Mitigation:** filter rows with `content_json = '[]'` out of `listMessages()` via SQL (`WHERE content_json != '[]'`). Cheap and surgical.
- **No new schema column needed.** The empty array IS the marker.

### 4.6 ToolRegistry (modularity for future X)

Today's tool dispatch is split across two surfaces: `tool_specs.ts` (LLM-facing JSON schemas, the `TOOL_SPECS` array) and `tool_loop.ts:328-385` (the giant `dispatchCore` switch over `block.name`). Unify into a single registry keyed by tool name. Each entry matches AI SDK's `tool({inputSchema, execute})` shape verbatim:

```ts
// src/llm/tools/types.ts
export type ToolKind = 'internal' | 'frontend';

export interface ToolDefinition<TInput = Record<string, unknown>, TOutput = unknown> {
  name: string;
  description: string;
  inputSchema: JSONSchema;        // OpenAI/Anthropic-compatible JSON Schema
  kind: ToolKind;
  execute?: (input: TInput, ctx: ToolExecuteCtx) => Promise<TOutput>;
  // Frontend tools omit execute — runTurn emits the tool_use frame and awaits a tool_result frame.
}

export interface ToolExecuteCtx {
  env: Env;
  storage: DurableObjectStorage;
  user_id: string;
  chat_id: string;
  turn_id: string;
  iteration: number;
}

export type ToolRegistry = ReadonlyMap<string, ToolDefinition>;
```

Registry construction (one per tool, then composed):

```ts
// src/llm/tools/registry.ts
import type { ToolDefinition, ToolRegistry } from './types';
import { getChatState, updateChatState } from '../../internal_tools/chat_state';
// ...

const get_chat_state: ToolDefinition = {
  name: 'get_chat_state',
  description: 'Read the current chat-scoped state ...',
  inputSchema: { type: 'object', properties: {} },
  kind: 'internal',
  execute: async (_input, ctx) => getChatState({ storage: ctx.storage }),
};

// ... 14 more ...

export const INTERNAL_TOOLS: ToolRegistry = new Map([
  [get_chat_state.name, get_chat_state],
  // ...
]);
```

`tool_specs.ts` (the LLM JSON-schema array) becomes a *derivation* of the registry: `Array.from(INTERNAL_TOOLS.values()).map(({name, description, inputSchema}) => ({name, description, inputSchema}))`. Single source of truth.

`dispatchInternalTool` collapses to ~10 LOC:

```ts
async function dispatchInternalTool(
  block: ToolUseBlock,
  registry: ToolRegistry,
  ctx: ToolExecuteCtx,
): Promise<ToolDispatchResult> {
  const tool = registry.get(block.name);
  if (!tool || tool.kind !== 'internal' || !tool.execute) {
    return { ok: false, tool_use_id: block.id, error: `unknown internal tool: ${block.name}` };
  }
  try {
    const result = await tool.execute(block.input as Record<string, unknown>, ctx);
    return { ok: true, tool_use_id: block.id, result: result as object | string };
  } catch (err) {
    return { ok: false, tool_use_id: block.id, error: err instanceof Error ? err.message : String(err) };
  }
}
```

The frontend-tool detection (`isFrontendToolUse`) reads `registry.get(name)?.kind === 'frontend'` instead of consulting `INTERNAL_TOOL_NAMES`. The hardcoded `INTERNAL_TOOL_NAMES` and `FRONTEND_TOOL_NAMES` sets in `tool_specs.ts` are deleted; their information is now in the registry.

**Migration to AI SDK 5 (X-day):** the registry's `{name, description, inputSchema, execute}` per-entry shape is exactly AI SDK's `tool()` definition shape. Replace `dispatchInternalTool` with `streamText({ tools: Object.fromEntries(registry) })`. No tool implementation moves.

### 4.7 ChatStream — semantic event interface (modularity for future X)

Today's `StreamSink` (`src/llm/stream.ts`) takes wire frames as input: `sink.emit({type: 'delta', seq, block: ...})`. This couples the consumer of LLM streams to the spec's wire format. Replace with a semantic-event interface; wire-frame translation moves behind it.

```ts
// src/llm/stream/types.ts
export interface ChatStream {
  setIterSeq(seq: number): void;          // configures seq for events emitted within an iteration
  turnBegin(turn_id: string, seq: number): void;
  textDelta(text: string): void;
  reasoningDelta(text: string): void;
  textBlockEnd(block: TextBlock): void;
  reasoningBlockEnd(block: ReasoningBlock): void;
  toolUseFrame(block: ToolUseBlock): void;   // emitted by runTurn for frontend tools (NOT by consumeStream)
  error(code: string, message: string, turn_id?: string): void;
  turnEnd(turn_id: string, seq: number): void;
}
```

The current `createSink(ctx)` becomes `createWireFrameStream(ctx): ChatStream` — implementation translates each semantic call into the spec's `ServerFrame` and broadcasts via `ctx.getWebSockets().forEach(ws => ws.send(...))`. The event vocabulary mirrors AI SDK's UI Message Stream events one-to-one (`text-delta` / `tool-input-available` / `tool-output-available` / etc.) so the future X-day swap is a single new `createUIMessageStream(...)` implementation; `consumeStream` and `runTurn` don't change.

`consumeStream(llmStream: ReadableStream, chatStream: ChatStream): Promise<ContentBlock[]>` — same return type (the assistant turn's content blocks for persistence), new emission surface (semantic methods on `ChatStream`).

**Test-time double:** `createMemoryChatStream(): { stream: ChatStream; events: ChatEvent[] }` — collects events into an array for assertions. Replaces ad-hoc wire-frame inspection in tests.

---

## 5. Spec amendments

### 5.1 Amend [LLM-layer spec §6.4](2026-05-04-llm-layer-design.md) — `ctx.waitUntil` wrapping

Replace the existing prose with:

> `runTurn` is launched via `ctx.waitUntil(this.turnQueue.enqueue(turn_id, () => runTurn(this.ctx, this.env, ...)))` from `handleUserMsg` and `handleToolResult`. `runTurn` is a free function imported from `src/llm/tool_loop.ts` (receives `ctx` and `env` as parameters per §2.1 — keeps the LLM modules pure of `this`). The `TurnQueue` is a per-ChatDO promise-chain queue (`src/durable-objects/turn-queue.ts`, copied verbatim from `cloudflare/agents` `packages/agents/src/chat/turn-queue.ts`) that serializes runTurns at the application layer. This:
>
> - Lets the inbound handler return immediately.
> - Keeps the DO alive for the loop body via `ctx.waitUntil`.
> - Ensures cross-turn ordering — turn N's stream completes before turn N+1's begins — without holding the input gate. `blockConcurrencyWhile` is NOT used for the tool loop; it remains in scope only for the constructor migration runner.
> - Allows reconnect-via-`resume` to replay all the persisted `block_end` frames.
>
> Rationale: holding `blockConcurrencyWhile` across `env.AI.run` streaming I/O is an anti-pattern (Cloudflare DO best-practices doc) and blocks unrelated WS frames (`resume`, `render_ack`, peer broadcasts) for the full streaming window. `TurnQueue` provides the same cross-turn ordering guarantee without these costs.

### 5.2 Amend [LLM-layer spec §6.7](2026-05-04-llm-layer-design.md) — idempotency rules

Append paragraph after the existing user_msg / tool_result idempotency story:

> **Assistant-row seq reservation must be atomic.** The iteration loop reserves the assistant row's seq BEFORE the LLM call so streamed `delta` / `block_end` frames carry the correct seq (§6.3 invariant). The reservation is a single-statement placeholder INSERT (`INSERT … VALUES ((SELECT COALESCE(MAX(seq),0)+1 FROM messages), 'assistant', '[]', …) RETURNING seq`) and an `UPDATE messages SET content_json = ? WHERE seq = ?` after `consumeStream` returns. This extends the §6.7 atomic-INSERT idiom to assistant rows. The placeholder row's `content_json = '[]'` is filtered out of `listMessages()` so a mid-stream crash leaves no garbage in the history fed to subsequent LLM calls.

### 5.3 Amend [CLAUDE.md](../../../CLAUDE.md) invariant #6

Replace:

> **DO discipline:** constructor runs every wake from hibernation — keep it cheap and idempotent. Wrap LLM tool loop in `ctx.blockConcurrencyWhile` (external `fetch` breaks input gates). WS upgrade uses `ctx.acceptWebSocket(server)` (NOT `server.accept`) for hibernation. Per-WS context via `ws.serializeAttachment({user_id, chat_id})`. No instance-var caches; reload from SQLite each handler.

With:

> **DO discipline:** constructor runs every wake from hibernation — keep it cheap and idempotent (use `blockConcurrencyWhile` for the migration runner only). Serialize cross-turn ordering at the app layer via `TurnQueue` (`src/durable-objects/turn-queue.ts`); never hold `blockConcurrencyWhile` across LLM streaming or external `fetch`. WS upgrade uses `ctx.acceptWebSocket(server)` (NOT `server.accept`) for hibernation. Per-WS context via `ws.serializeAttachment({user_id, chat_id})`. No instance-var caches; reload from SQLite each handler.

---

## 6. Tests

### 6.1 Unit (TurnQueue)

`tests/turn-queue.test.ts`:
- Single enqueue resolves with `status: 'completed'` and the function's return value.
- Two concurrent enqueues run in submission order; second `fn` does not start until first's promise resolves.
- A throwing `fn` returns `status: 'failed'` and does not block subsequent enqueues.
- `invalidate()` mid-flight causes the next enqueue to return `status: 'stale'`.

### 6.2 Unit (ToolRegistry)

`tests/tool-registry.test.ts`:
- `INTERNAL_TOOLS` registry has all 7 internal tools, all with `kind: 'internal'` and `execute` defined.
- Frontend-tool entries (if added later) have `kind: 'frontend'` and no `execute`.
- `dispatchInternalTool` for a known internal tool returns `{ok: true, ...}` with the executor's output.
- `dispatchInternalTool` for an unknown name returns `{ok: false, error: 'unknown internal tool: ...'}`.
- `dispatchInternalTool` propagates executor errors as `{ok: false, error}`.
- `TOOL_SPECS` (the LLM-facing JSON schema array) equals `Array.from(INTERNAL_TOOLS.values()).map(...)` — single source of truth.

### 6.3 Unit (ChatStream — `WireFrameStream`)

`tests/wire-frame-stream.test.ts`:
- `setIterSeq(N)` then `textDelta('hi')` produces frame `{type:'delta', seq:N, block:{type:'text', text:'hi'}}`.
- `textBlockEnd({type:'text', text:'hi'})` produces frame `{type:'block_end', seq:N, block:{...}}`.
- `toolUseFrame(block)` produces frame `{type:'tool_use', seq:N, block:{...}}`.
- `turnBegin/turnEnd/error` produce the corresponding `ServerFrame` types with the supplied seq.
- All frames broadcast to every WS in `ctx.getWebSockets()` (test with two attached WSs; assert both receive each frame).

`createMemoryChatStream` (test double): `textDelta('hi')` appends `{type:'textDelta', text:'hi'}` to the events array.

### 6.4 Integration (ChatDO + runTurn)

Extend `tests/database-stores.test.ts` (or new `tests/chat-do-concurrency.test.ts`):
- **Atomic seq reservation under concurrency**: spawn two `runTurn` calls in parallel against the same ChatDO with mocked `env.AI.run` that yields control via `await Promise.resolve()` between phases; assert both INSERTs succeed at distinct seqs (no race, no UNIQUE violation).
- **TurnQueue ordering**: two `webSocketMessage` frames with distinct turn_ids in quick succession; assert the second runTurn's first emitted frame (`turn_begin`) has a higher seq than the first runTurn's `turn_end`.
- **Placeholder row filter**: insert a placeholder row with `content_json = '[]'`, then call `listMessages()`; assert the placeholder is excluded.
- **`blockConcurrencyWhile` not held during streaming**: while a runTurn is mid-stream, send a `render_ack` frame; assert it's processed (handler returns) without waiting for the runTurn to finish.
- **`tool_result` mid-stream of prior turn arrives correctly**: send `user_msg` → mid-stream send `tool_result` for a prior (already-emitted) frontend tool_use; assert tool_result's runTurn enqueues behind the in-flight one.

Existing LLM-layer-spec §6.6 tests (the full mock-AI test list) survive — they're rewritten against `createMemoryChatStream` instead of inspecting wire frames directly. Same coverage, looser coupling.

---

## 7. Rollout

Pure backend change. No proxy, no frontend, no API surface change.

1. Land on `rohan/cf-llm-layer` (current branch — this fix amends in-flight Plan 3 work; logically part of completing it correctly).
2. Update [CLAUDE.md](../../../CLAUDE.md) invariant #6 in the same commit set as the code change.
3. Apply the §6.4 + §6.7 amendments to [`docs/superpowers/specs/2026-05-04-llm-layer-design.md`](2026-05-04-llm-layer-design.md) in the same commit set.
4. PR review confirms: zero changes outside `kyaloonAI` repo.

---

## 8. Decisions (resolved inline)

- **Branch:** stay on `rohan/cf-llm-layer`. Logically part of finishing in-flight Plan 3 work correctly. Industry git convention: fix bugs introduced in unfinished work on the same branch.
- **TurnQueue attribution:** verbatim copy with header comment `// Adapted from cloudflare/agents (MIT) — packages/agents/src/chat/turn-queue.ts`. Industry standard for verbatim copies of MIT-licensed code.
- **Placeholder row filter:** in SQL (`WHERE content_json != '[]'`). Push filtering down to the data layer; saves the TS round-trip; matches how every production chat backend filters dead rows.
- **Tool registry shape:** `{name, description, inputSchema, kind, execute?}` — verbatim AI SDK `tool()` shape (with the `kind` discriminator added to model frontend-tools-without-execute). Migration day = swap dispatch wrapper, keep entries.
- **ChatStream event vocabulary:** mirrors AI SDK's UI Message Stream events one-to-one (`textDelta` ↔ `text-delta`, `toolUseFrame` ↔ `tool-input-available`, etc.). Migration day = new `createUIMessageStream` implementation; `consumeStream` and `runTurn` don't change.
- **Frontend tools in registry today:** include them as `kind: 'frontend'` entries with no `execute`. `runTurn`'s frontend-tool detection consults the registry instead of the hardcoded `FRONTEND_TOOL_NAMES` set. Symmetric, single source of truth.
