# Internal Tool Activity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist and replay sanitized internal-tool activity so chat history shows a compact trace of what the agent did without exposing raw internal tool payloads.

**Architecture:** Add `agent_activity` as a sanitized content block and server frame. Persist activity blocks in the current assistant message row while keeping raw internal `tool_use` / internal `tool_result` blocks model-visible only through raw storage. Add a public projection layer for `/chat/get` and `resume` so proxy/frontend see activity trace and never receive raw internal tool payloads.

**Tech Stack:** TypeScript, Cloudflare Workers Durable Objects, Drizzle-backed SQLite storage, Vitest with `@cloudflare/vitest-pool-workers`.

---

## Files

- Modify: `src/wire/frames.ts` — add `AgentActivityBlock` and `agent_activity` server frame.
- Create: `src/wire/public-content.ts` — pure projection helpers for public history/replay.
- Modify: `src/durable-objects/chat.ts` — use public projection in `getHistory` and `resume`.
- Modify: `src/llm/translator.ts` — ignore `agent_activity` blocks in `toOpenAI`.
- Create: `src/llm/agent_activity.ts` — internal tool label map and activity block builder.
- Modify: `src/llm/tool_loop.ts` — append and emit activity blocks during internal dispatch.
- Modify tests:
  - `tests/wire-frames.test.ts`
  - `tests/llm/translator.test.ts`
  - `tests/routing.test.ts`
  - `tests/llm/integration_chat_do.test.ts`
  - `tests/llm/tool_loop.test.ts`

## Task 1: Wire Types And Translator Filtering

**Files:**
- Modify: `src/wire/frames.ts`
- Modify: `src/llm/translator.ts`
- Test: `tests/wire-frames.test.ts`
- Test: `tests/llm/translator.test.ts`

- [x] **Step 1: Write failing wire-frame serialization test**

Add a test to `tests/wire-frames.test.ts`:

```ts
it('serializes agent_activity frames with only the sanitized block', () => {
  const out = buildServerFrame({
    type: 'agent_activity',
    seq: 9,
    block: {
      type: 'agent_activity',
      tool_use_id: 'tu_state',
      name: 'get_chat_state',
      label: 'Checking chat context',
      status: 'running',
    },
  });

  expect(JSON.parse(out)).toEqual({
    type: 'agent_activity',
    seq: 9,
    block: {
      type: 'agent_activity',
      tool_use_id: 'tu_state',
      name: 'get_chat_state',
      label: 'Checking chat context',
      status: 'running',
    },
  });
});
```

- [x] **Step 2: Write failing translator test**

Add a `toOpenAI` test to `tests/llm/translator.test.ts`:

```ts
it('ignores agent_activity blocks when constructing model input', () => {
  const out = toOpenAI({
    history: [
      persistedUserText(1, 'q', 't1'),
      persistedAssistant(2, [
        { type: 'agent_activity', tool_use_id: 'tu_1', name: 'get_chat_state', label: 'Checking chat context', status: 'running' },
        { type: 'text', text: 'answer' },
        { type: 'agent_activity', tool_use_id: 'tu_1', name: 'get_chat_state', label: 'Checking chat context', status: 'complete' },
      ]),
    ],
    currentTurnSeqAnchor: 1,
    systemPrompt: 's',
    state: EMPTY_STATE,
    profile: EMPTY_PROFILE,
    thinkingStrategy: 'all',
  });

  const assistant = assistantMessages(out)[0]!;
  expect(assistant.content).toBe('answer');
  expect(JSON.stringify(out)).not.toContain('agent_activity');
  expect(JSON.stringify(out)).not.toContain('Checking chat context');
});
```

- [x] **Step 3: Run tests and verify red**

Run:

```bash
./node_modules/.bin/vitest run tests/wire-frames.test.ts tests/llm/translator.test.ts
```

Expected: TypeScript/test failure because `agent_activity` is not part of `ContentBlock` / `ServerFrame`.

- [x] **Step 4: Implement wire types**

In `src/wire/frames.ts`, extend the content and server-frame unions:

```ts
export type AgentActivityBlock = {
  type: 'agent_activity';
  tool_use_id: string;
  name: string;
  label: string;
  status: 'running' | 'complete' | 'error';
};

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: object }
  | { type: 'tool_result'; tool_use_id: string; content: ContentBlock[]; is_error?: boolean }
  | { type: 'thinking'; thinking: string }
  | AgentActivityBlock;
```

Add this to `ServerFrame`:

```ts
| { type: 'agent_activity'; seq: number; block: AgentActivityBlock }
```

- [x] **Step 5: Confirm translator already filters the block by type guards**

`toOpenAI` should only use text, thinking, tool_use, and tool_result guards. No extra model message should be added for `agent_activity`.

- [x] **Step 6: Run tests and verify green**

Run:

```bash
./node_modules/.bin/vitest run tests/wire-frames.test.ts tests/llm/translator.test.ts
```

Expected: PASS.

## Task 2: Public Transcript Projection

**Files:**
- Create: `src/wire/public-content.ts`
- Modify: `src/durable-objects/chat.ts`
- Test: `tests/routing.test.ts`
- Test: `tests/llm/integration_chat_do.test.ts`

- [x] **Step 1: Write failing `/chat/get` projection test**

Add to `tests/routing.test.ts`:

```ts
it('GET /chat/get returns agent activity but hides raw internal tool payloads', async () => {
  await seedChatHistory('route-history-activity', 'u-history-activity', [
    { seq: 1, role: 'user', turn_id: 'turn-activity', content: [{ type: 'text', text: 'check context' }] },
    {
      seq: 2,
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tu_internal', name: 'get_chat_state', input: { secret: 'state input' } },
        { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'running' },
        { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'complete' },
        { type: 'tool_use', id: 'tu_frontend', name: 'show_multiple_choice_questions', input: { title: 'Pick', questions: [] } },
      ],
    },
    {
      seq: 3,
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'tu_internal',
        content: [{ type: 'text', text: '{"state":"private"}' }],
      }],
    },
  ]);

  const res = await SELF.fetch('http://x/chat/get?chat_id=route-history-activity&user_id=u-history-activity');
  expect(res.status).toBe(200);
  const body = await res.json() as { messages: Array<{ seq: number; role: string; content: unknown[] }> };

  expect(JSON.stringify(body)).toContain('agent_activity');
  expect(JSON.stringify(body)).toContain('Checking chat context');
  expect(JSON.stringify(body)).toContain('show_multiple_choice_questions');
  expect(JSON.stringify(body)).not.toContain('secret');
  expect(JSON.stringify(body)).not.toContain('private');
  expect(JSON.stringify(body)).not.toContain('tu_internal","name":"get_chat_state"');
});
```

- [x] **Step 2: Write failing resume replay test**

Add to `tests/llm/integration_chat_do.test.ts`:

```ts
it('replays agent_activity frames and hides internal tool payloads on resume', async () => {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('resume-activity'));
  await runInDurableObject(stub, async (instance, ctx) => {
    const now = Date.now();
    ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, state_json, created_at, last_msg_at)
       VALUES (1, 'resume-activity', 'u', '{}', ?, ?)`,
      now,
      now,
    );
    ctx.storage.sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at)
       VALUES (1, 'assistant', ?, ?)`,
      JSON.stringify([
        { type: 'tool_use', id: 'tu_internal', name: 'get_chat_state', input: { private: true } },
        { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'running' },
        { type: 'agent_activity', tool_use_id: 'tu_internal', name: 'get_chat_state', label: 'Checking chat context', status: 'complete' },
      ]),
      now,
    );

    const { 1: server } = new WebSocketPair();
    ctx.acceptWebSocket(server);
    server.serializeAttachment({ user_id: 'u', chat_id: 'resume-activity' });
    const replayed: ServerFrame[] = [];
    captureSend(server, replayed);

    await instance.webSocketMessage(server, JSON.stringify({ type: 'resume', last_seq: 0 }));

    expect(replayed.filter((f) => f.type === 'agent_activity')).toHaveLength(2);
    expect(JSON.stringify(replayed)).toContain('Checking chat context');
    expect(JSON.stringify(replayed)).not.toContain('private');
    expect(replayed.filter((f) => f.type === 'tool_use')).toHaveLength(0);
  });
});
```

- [x] **Step 3: Run projection tests and verify red**

Run:

```bash
./node_modules/.bin/vitest run tests/routing.test.ts tests/llm/integration_chat_do.test.ts
```

Expected: FAIL because `/chat/get` returns raw internal blocks and `resume` does not emit `agent_activity` frames.

- [x] **Step 4: Create public projection helper**

Create `src/wire/public-content.ts`:

```ts
import { INTERNAL_TOOL_NAMES } from '../llm/tool_specs';
import type { ContentBlock } from './frames';

export interface RawMessageRow {
  seq: number;
  role: 'user' | 'assistant';
  content_json: string;
}

export interface PublicMessage {
  seq: number;
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

export function collectInternalToolUseIds(rows: readonly Pick<RawMessageRow, 'content_json'>[]): Set<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    const blocks = JSON.parse(row.content_json) as ContentBlock[];
    for (const block of blocks) {
      if (block.type === 'tool_use' && INTERNAL_TOOL_NAMES.has(block.name)) ids.add(block.id);
    }
  }
  return ids;
}

export function projectPublicContent(blocks: readonly ContentBlock[], internalToolUseIds: ReadonlySet<string>): ContentBlock[] {
  return blocks.filter((block) => {
    if (block.type === 'tool_use') return !INTERNAL_TOOL_NAMES.has(block.name);
    if (block.type === 'tool_result') return !internalToolUseIds.has(block.tool_use_id);
    return true;
  });
}

export function projectPublicMessages(rows: readonly RawMessageRow[]): PublicMessage[] {
  const internalToolUseIds = collectInternalToolUseIds(rows);
  const out: PublicMessage[] = [];
  for (const row of rows) {
    const content = projectPublicContent(JSON.parse(row.content_json) as ContentBlock[], internalToolUseIds);
    if (content.length === 0) continue;
    out.push({ seq: row.seq, role: row.role, content });
  }
  return out;
}
```

- [x] **Step 5: Use projection in `ChatDO.getHistory` and `resume`**

In `src/durable-objects/chat.ts`, import:

```ts
import { collectInternalToolUseIds, projectPublicContent, projectPublicMessages } from '../wire/public-content';
```

Use `projectPublicMessages(store.listMessages())` in `getHistory`.

In `handleResume`, compute `internalToolUseIds` from `store.listMessages()`, project each replay row, and emit:

```ts
if (block.type === 'agent_activity') {
  ws.send(buildServerFrame({ type: 'agent_activity', seq, block }));
} else if (block.type === 'tool_use') {
  ws.send(buildServerFrame({ type: 'tool_use', seq, block }));
} else {
  ws.send(buildServerFrame({ type: 'block_end', seq, block }));
}
```

- [x] **Step 6: Run projection tests and verify green**

Run:

```bash
./node_modules/.bin/vitest run tests/routing.test.ts tests/llm/integration_chat_do.test.ts
```

Expected: PASS.

## Task 3: Internal Tool Activity Emission And Persistence

**Files:**
- Create: `src/llm/agent_activity.ts`
- Modify: `src/llm/tool_loop.ts`
- Test: `tests/llm/tool_loop.test.ts`

- [x] **Step 1: Write failing runTurn activity test**

Extend the existing "pure internal tool" test in `tests/llm/tool_loop.test.ts` to capture frames and assert:

```ts
const frames: ServerFrame[] = [];
captureSend(server, frames);

await runTurn(ctx, env, 't-int', 'u2', 'iter-internal', 'turn');

const activityFrames = frames.filter((frame) => frame.type === 'agent_activity');
expect(activityFrames).toEqual([
  {
    type: 'agent_activity',
    seq: 2,
    block: {
      type: 'agent_activity',
      tool_use_id: 'tu1',
      name: 'get_chat_state',
      label: 'Checking chat context',
      status: 'running',
    },
  },
  {
    type: 'agent_activity',
    seq: 2,
    block: {
      type: 'agent_activity',
      tool_use_id: 'tu1',
      name: 'get_chat_state',
      label: 'Checking chat context',
      status: 'complete',
    },
  },
]);

const firstAssistantBlocks = JSON.parse(String(rows[1]!['content_json'])) as Array<Record<string, unknown>>;
expect(firstAssistantBlocks.filter((block) => block.type === 'agent_activity')).toEqual([
  { type: 'agent_activity', tool_use_id: 'tu1', name: 'get_chat_state', label: 'Checking chat context', status: 'running' },
  { type: 'agent_activity', tool_use_id: 'tu1', name: 'get_chat_state', label: 'Checking chat context', status: 'complete' },
]);
expect(JSON.stringify(activityFrames)).not.toContain('state_json');
expect(JSON.stringify(activityFrames)).not.toContain('input');
expect(JSON.stringify(activityFrames)).not.toContain('result');
```

- [x] **Step 2: Write failing error activity test**

Add a test in `tests/llm/tool_loop.test.ts` where `get_user_profile` fails by using an unknown/nonexistent user stub only if needed, or call `dispatchInternalTool` with an internal block and a broken context. Assert `running` then `error` activity and no raw error message on the activity frame.

- [x] **Step 3: Run tool-loop tests and verify red**

Run:

```bash
./node_modules/.bin/vitest run tests/llm/tool_loop.test.ts
```

Expected: FAIL because activity frames are not emitted/persisted.

- [x] **Step 4: Add activity label helper**

Create `src/llm/agent_activity.ts`:

```ts
import type { AgentActivityBlock, ToolUseBlock } from '../wire/frames';

const INTERNAL_TOOL_LABELS: Record<string, string> = {
  get_chat_state: 'Checking chat context',
  update_chat_state: 'Updating chat context',
  get_user_profile: 'Checking your profile',
  update_user_profile: 'Saving profile details',
  lookup_supplement_facts: 'Looking up supplement evidence',
  lookup_safety: 'Checking safety notes',
  recommend_categories_from_goals: 'Matching goals to supplement categories',
};

export function buildAgentActivityBlock(
  toolUse: ToolUseBlock,
  status: AgentActivityBlock['status'],
): AgentActivityBlock {
  return {
    type: 'agent_activity',
    tool_use_id: toolUse.id,
    name: toolUse.name,
    label: INTERNAL_TOOL_LABELS[toolUse.name] ?? 'Working with context',
    status,
  };
}
```

- [x] **Step 5: Thread activity recording through internal dispatch**

In `src/llm/tool_loop.ts`, add optional recording to `DispatchCtx`:

```ts
recordActivity?: (block: AgentActivityBlock) => void;
```

Inside `dispatchInternalTool`, after confirming `isInternalTool(block.name)`, call `recordActivity(buildAgentActivityBlock(block, 'running'))`, then terminal `complete` or `error`.

- [x] **Step 6: Append activity blocks to the current assistant row**

In `runIterationLoop`, maintain `persistedBlocks` for the current `iterSeq`, and provide:

```ts
const recordActivity = (block: AgentActivityBlock): void => {
  persistedBlocks.push(block);
  store.updateMessageContentBySeq(iterSeq, JSON.stringify(persistedBlocks));
  sink.emit({ type: 'agent_activity', seq: iterSeq, block });
};
```

Pass `recordActivity` to each `dispatchInternalTool` call.

- [x] **Step 7: Run tool-loop tests and verify green**

Run:

```bash
./node_modules/.bin/vitest run tests/llm/tool_loop.test.ts
```

Expected: PASS.

## Task 4: Full Verification

**Files:**
- All modified implementation and test files.

- [x] **Step 1: Run focused test set**

Run:

```bash
./node_modules/.bin/vitest run tests/wire-frames.test.ts tests/llm/translator.test.ts tests/routing.test.ts tests/llm/integration_chat_do.test.ts tests/llm/tool_loop.test.ts
```

Expected: PASS.

- [x] **Step 2: Run full unit test suite**

Run:

```bash
./node_modules/.bin/vitest run
```

Expected: PASS.

- [x] **Step 3: Run typecheck**

Run:

```bash
./node_modules/.bin/tsc --noEmit
```

Expected: PASS.

- [x] **Step 4: Review diff for privacy**

Run:

```bash
git diff -- src/wire src/llm src/durable-objects tests docs/superpowers/plans/2026-05-15-internal-tool-activity.md
```

Expected: activity frames contain only `type`, `seq`, and sanitized `block`; public projection removes raw internal `tool_use` and internal `tool_result` blocks.
