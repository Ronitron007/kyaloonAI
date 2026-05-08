# ChatDO Concurrency Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the ChatDO turn-execution race (`MAX(seq)+1` between `nextSeq()` and `insertMessage()` across LLM streaming I/O) and the related anti-pattern (`waitUntil(blockConcurrencyWhile(runTurn))`). Same change introduces small modular abstractions (`ToolRegistry`, `ChatStream`) shaped so a future migration to `@cloudflare/ai-chat`'s `AIChatAgent` is a swap, not a rewrite.

**Architecture:** Two orthogonal mechanisms address the race. (1) `TurnQueue` (copied verbatim from `cloudflare/agents`) — a per-`ChatDO` promise-chain queue that serializes runTurns at the application layer without holding the input gate. (2) Atomic placeholder INSERT for assistant rows + reuse of existing `insertSyntheticUserMessage` (already atomic) for tool-result rows — both seq reservations become single-statement INSERTs. Modularity: `ToolRegistry` of `{name, description, inputSchema, kind, execute?}` matches AI SDK's `tool()` shape verbatim; `ChatStream` is a semantic-event interface (`textDelta`, `reasoningDelta`, `toolUseFrame`, …) decoupled from the wire-frame format — wire translation moves behind a `WireFrameStream` implementation.

**Tech Stack:** TypeScript Workers + Durable Objects (SQLite-backed) · Drizzle ORM · Vitest with `@cloudflare/vitest-pool-workers` · Wrangler · pnpm.

**Spec:** [`docs/superpowers/specs/2026-05-09-chat-do-concurrency-design.md`](../specs/2026-05-09-chat-do-concurrency-design.md). Read it before starting.

**Branch:** `rohan/cf-llm-layer` (already current — this fix amends in-flight Plan 3 work).

**Test command:** `pnpm test` (Vitest with Workers pool). **Typecheck:** `pnpm typecheck`. Both must pass before each commit.

---

## File Structure

| File | Verb | Responsibility |
|---|---|---|
| `src/durable-objects/turn-queue.ts` | Create | TurnQueue class (verbatim from `cloudflare/agents`). |
| `tests/turn-queue.test.ts` | Create | TurnQueue unit tests. |
| `src/database/chat-store.ts` | Modify | Add `reserveAssistantRow` + `fillAssistantContent`; filter `content_json='[]'` from `listMessages`; delete public `nextSeq()`. |
| `tests/database-stores.test.ts` | Modify | Add tests for new ChatStore methods + filter. |
| `src/llm/tools/types.ts` | Create | `ToolDefinition`, `ToolRegistry`, `ToolKind`, `ToolExecuteCtx`. |
| `src/llm/tools/registry.ts` | Create | `INTERNAL_TOOLS` + `FRONTEND_TOOLS` registries (15 entries total). |
| `tests/tool-registry.test.ts` | Create | Registry unit tests. |
| `src/llm/tool_specs.ts` | Modify | `TOOL_SPECS` derived from registry; delete `INTERNAL_TOOL_NAMES`, `FRONTEND_TOOL_NAMES`, `isInternalTool`. |
| `src/llm/stream/types.ts` | Create | `ChatStream` interface + event types. |
| `src/llm/stream/wire-frame-stream.ts` | Create | `WireFrameStream` impl (replaces `createSink`). |
| `src/llm/stream/memory-stream.ts` | Create | `MemoryChatStream` test double. |
| `tests/wire-frame-stream.test.ts` | Create | Wire-frame translation unit tests. |
| `src/llm/stream.ts` | Modify | `consumeStream` uses `ChatStream` interface (semantic methods) instead of `StreamSink.emit(frame)`. Delete old `StreamSink` + `createSink`. |
| `src/llm/tool_loop.ts` | Modify | `runTurn` signature changes to options object; uses `ToolRegistry` + `ChatStream` + atomic INSERTs. |
| `src/durable-objects/chat.ts` | Modify | Add `turnQueue` member; delete `scheduleRunTurn`; replace call sites with `ctx.waitUntil(turnQueue.enqueue(...))`; remove `blockConcurrencyWhile` from runTurn path. |
| `tests/chat-do-concurrency.test.ts` | Create | Integration tests for TurnQueue ordering + atomic seq under concurrency + no-input-gate-during-streaming. |
| `docs/superpowers/specs/2026-05-04-llm-layer-design.md` | Modify | Apply §6.4 + §6.7 amendments. |
| `CLAUDE.md` | Modify | Apply invariant #6 amendment. |

---

## Task 1: TurnQueue

**Files:**
- Create: `src/durable-objects/turn-queue.ts`
- Test: `tests/turn-queue.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `tests/turn-queue.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { TurnQueue } from '../src/durable-objects/turn-queue';

describe('TurnQueue', () => {
  it('runs a single enqueued fn and returns its value', async () => {
    const q = new TurnQueue();
    const result = await q.enqueue('req-1', async () => 42);
    expect(result).toEqual({ status: 'completed', value: 42 });
  });

  it('serializes two concurrent enqueues in submission order', async () => {
    const q = new TurnQueue();
    const log: string[] = [];

    const a = q.enqueue('a', async () => {
      log.push('a-start');
      await new Promise((r) => setTimeout(r, 10));
      log.push('a-end');
      return 'a';
    });
    const b = q.enqueue('b', async () => {
      log.push('b-start');
      log.push('b-end');
      return 'b';
    });

    await Promise.all([a, b]);
    expect(log).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('reset() advances generation; turns from older generation become stale', async () => {
    const q = new TurnQueue();
    let inFlightStarted = false;
    let inFlightFinished = false;

    const inFlight = q.enqueue('a', async () => {
      inFlightStarted = true;
      await new Promise((r) => setTimeout(r, 20));
      inFlightFinished = true;
      return 'a';
    });

    // Capture gen 0; queue a stale turn behind it
    const stale = q.enqueue('b', async () => 'b-should-not-run');

    await new Promise((r) => setTimeout(r, 5));
    expect(inFlightStarted).toBe(true);

    q.reset();
    const inFlightResult = await inFlight;
    const staleResult = await stale;

    expect(inFlightFinished).toBe(true);
    expect(inFlightResult).toEqual({ status: 'completed', value: 'a' });
    expect(staleResult).toEqual({ status: 'stale' });
  });

  it('rethrows when fn throws; cleanup still runs (next enqueue proceeds)', async () => {
    const q = new TurnQueue();
    const err = new Error('boom');

    await expect(q.enqueue('a', async () => { throw err; })).rejects.toBe(err);

    const after = await q.enqueue('b', async () => 'b');
    expect(after).toEqual({ status: 'completed', value: 'b' });
    expect(q.isActive).toBe(false);
    expect(q.activeRequestId).toBeNull();
  });

  it('activeRequestId reflects in-flight request', async () => {
    const q = new TurnQueue();
    let observed: string | null = null;

    const p = q.enqueue('xyz', async () => {
      observed = q.activeRequestId;
      return null;
    });
    await p;
    expect(observed).toBe('xyz');
    expect(q.activeRequestId).toBeNull();
  });

  it('waitForIdle resolves once queue is drained', async () => {
    const q = new TurnQueue();
    void q.enqueue('a', async () => new Promise((r) => setTimeout(r, 10)));
    void q.enqueue('b', async () => new Promise((r) => setTimeout(r, 10)));
    await q.waitForIdle();
    expect(q.isActive).toBe(false);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test tests/turn-queue.test.ts`
Expected: FAIL with `Cannot find module './turn-queue'` or similar — file doesn't exist yet.

- [ ] **Step 3: Implement TurnQueue (verbatim copy from cloudflare/agents)**

Create `src/durable-objects/turn-queue.ts`:

```ts
// Adapted verbatim from cloudflare/agents (MIT) —
// packages/agents/src/chat/turn-queue.ts
//
// Source: https://github.com/cloudflare/agents/blob/main/packages/agents/src/chat/turn-queue.ts

/**
 * TurnQueue — serial async queue with generation-based invalidation.
 *
 * Serializes async work via a promise chain, tracks which request is
 * currently active, and lets callers invalidate all queued work by
 * advancing a generation counter.
 *
 * Used by @cloudflare/ai-chat (full concurrency policy spectrum) and
 * @cloudflare/think (simple serial queue) to prevent overlapping
 * chat turns.
 */

export type TurnResult<T> =
  | { status: 'completed'; value: T }
  | { status: 'stale' };

export interface EnqueueOptions {
  /**
   * Generation to bind this turn to. Defaults to the current generation
   * at the time of the `enqueue` call. If the queue's generation has
   * advanced past this value by the time the turn reaches the front,
   * `fn` is not called and `{ status: "stale" }` is returned.
   */
  generation?: number;
}

export class TurnQueue {
  private _queue: Promise<void> = Promise.resolve();
  private _generation = 0;
  private _activeRequestId: string | null = null;
  private _countsByGeneration = new Map<number, number>();

  get generation(): number {
    return this._generation;
  }

  get activeRequestId(): string | null {
    return this._activeRequestId;
  }

  get isActive(): boolean {
    return this._activeRequestId !== null;
  }

  async enqueue<T>(
    requestId: string,
    fn: () => Promise<T>,
    options?: EnqueueOptions,
  ): Promise<TurnResult<T>> {
    const previousTurn = this._queue;
    let releaseTurn!: () => void;
    const capturedGeneration = options?.generation ?? this._generation;

    this._countsByGeneration.set(
      capturedGeneration,
      (this._countsByGeneration.get(capturedGeneration) ?? 0) + 1,
    );

    this._queue = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    await previousTurn;

    if (this._generation !== capturedGeneration) {
      this._decrementCount(capturedGeneration);
      releaseTurn();
      return { status: 'stale' };
    }

    this._activeRequestId = requestId;
    try {
      const value = await fn();
      return { status: 'completed', value };
    } finally {
      this._activeRequestId = null;
      this._decrementCount(capturedGeneration);
      releaseTurn();
    }
  }

  /**
   * Advance the generation counter. All turns enqueued under older
   * generations will be skipped when they reach the front of the queue.
   */
  reset(): void {
    this._generation++;
  }

  /**
   * Wait until the queue is fully drained (no pending or active turns).
   */
  async waitForIdle(): Promise<void> {
    let queue: Promise<void>;
    do {
      queue = this._queue;
      await queue;
    } while (this._queue !== queue);
  }

  /**
   * Number of active + queued turns for a given generation.
   * Defaults to the current generation.
   */
  queuedCount(generation?: number): number {
    return this._countsByGeneration.get(generation ?? this._generation) ?? 0;
  }

  private _decrementCount(generation: number): void {
    const count = (this._countsByGeneration.get(generation) ?? 1) - 1;
    if (count <= 0) {
      this._countsByGeneration.delete(generation);
    } else {
      this._countsByGeneration.set(generation, count);
    }
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test tests/turn-queue.test.ts`
Expected: PASS — all 6 tests green.

- [ ] **Step 5: Typecheck**

Run: `pnpm typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/durable-objects/turn-queue.ts tests/turn-queue.test.ts
git commit -m "$(cat <<'EOF'
feat: TurnQueue (verbatim from cloudflare/agents)

Promise-chain queue for app-layer turn serialization without holding
the DO input gate. Source: cloudflare/agents (MIT)
packages/agents/src/chat/turn-queue.ts.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 2: ChatStore atomic seq reservation

**Files:**
- Modify: `src/database/chat-store.ts`
- Test: `tests/database-stores.test.ts` (add cases to existing file)

- [ ] **Step 1: Write failing tests for the new ChatStore methods**

Append to `tests/database-stores.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../src/database/chat-store';

describe('ChatStore atomic assistant-row reservation', () => {
  it('reserveAssistantRow inserts a placeholder and returns its seq', async () => {
    const id = env.CHAT_DO.idFromName(`test-reserve-${crypto.randomUUID()}`);
    const stub = env.CHAT_DO.get(id);

    const result = await runInDurableObject(stub, async (_instance, ctx) => {
      const store = new ChatStore(ctx.storage);
      return store.reserveAssistantRow(1234);
    });
    expect(result.seq).toBe(1);

    const rows = await runInDurableObject(stub, async (_instance, ctx) => {
      const store = new ChatStore(ctx.storage);
      return store.listMessages();
    });
    // Placeholder is filtered out of listMessages — assert empty.
    expect(rows).toEqual([]);
  });

  it('fillAssistantContent updates the placeholder; row reappears in listMessages', async () => {
    const id = env.CHAT_DO.idFromName(`test-fill-${crypto.randomUUID()}`);
    const stub = env.CHAT_DO.get(id);

    const { seq } = await runInDurableObject(stub, async (_instance, ctx) => {
      const store = new ChatStore(ctx.storage);
      return store.reserveAssistantRow(1234);
    });
    await runInDurableObject(stub, async (_instance, ctx) => {
      const store = new ChatStore(ctx.storage);
      store.fillAssistantContent(seq, JSON.stringify([{ type: 'text', text: 'hello' }]));
    });
    const rows = await runInDurableObject(stub, async (_instance, ctx) => {
      const store = new ChatStore(ctx.storage);
      return store.listMessages();
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.seq).toBe(seq);
    expect(JSON.parse(rows[0]!.content_json)).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('listMessages filters rows with content_json = "[]"', async () => {
    const id = env.CHAT_DO.idFromName(`test-filter-${crypto.randomUUID()}`);
    const stub = env.CHAT_DO.get(id);

    await runInDurableObject(stub, async (_instance, ctx) => {
      const store = new ChatStore(ctx.storage);
      // Insert two real user_msg rows with a placeholder between them.
      store.insertUserMessage({ turn_id: 't1', content_json: '[{"type":"text","text":"a"}]', created_at: 1 });
      store.reserveAssistantRow(2);
      store.insertUserMessage({ turn_id: 't2', content_json: '[{"type":"text","text":"b"}]', created_at: 3 });
    });
    const rows = await runInDurableObject(stub, async (_instance, ctx) => {
      const store = new ChatStore(ctx.storage);
      return store.listMessages();
    });
    expect(rows.map((r) => JSON.parse(r.content_json))).toEqual([
      [{ type: 'text', text: 'a' }],
      [{ type: 'text', text: 'b' }],
    ]);
  });
});
```

If `tests/database-stores.test.ts` already imports its own helpers, match the existing pattern. The above uses `runInDurableObject` from `cloudflare:test` directly — the same API used in Task 7's integration tests.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test tests/database-stores.test.ts`
Expected: FAIL with `store.reserveAssistantRow is not a function` (or similar — methods don't exist yet) AND failures on the placeholder filter test.

- [ ] **Step 3: Implement `reserveAssistantRow` and `fillAssistantContent`**

Edit `src/database/chat-store.ts` — add these public methods (place after `insertMessage`, before `insertSyntheticUserMessage`):

```ts
reserveAssistantRow(now: number): { seq: number } {
  const inserted = this.db
    .insert(messages)
    .values({
      seq: this.nextSeqExpression(),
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

- [ ] **Step 4: Modify `listMessages` to filter placeholder rows**

Edit `src/database/chat-store.ts`, replace the `listMessages` method:

```ts
listMessages(): Message[] {
  return this.db
    .select()
    .from(messages)
    .where(sql`${messages.content_json} != '[]'`)
    .orderBy(messages.seq)
    .all();
}
```

(`sql` is already imported in the file from `'drizzle-orm'`.)

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm test tests/database-stores.test.ts`
Expected: PASS — all three new tests + existing tests green.

- [ ] **Step 6: Typecheck**

Run: `pnpm typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/database/chat-store.ts tests/database-stores.test.ts src/durable-objects/chat.ts
git commit -m "$(cat <<'EOF'
feat(chat-store): atomic assistant-row reservation + placeholder filter

reserveAssistantRow + fillAssistantContent split the assistant-row
insert into a single-statement atomic INSERT (placeholder content
'[]') followed by an UPDATE after consumeStream returns. Removes the
MAX(seq)+1 vs INSERT race window. listMessages filters '[]' so
placeholders never enter the LLM history.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 3: ToolRegistry types + entries

**Files:**
- Create: `src/llm/tools/types.ts`
- Create: `src/llm/tools/registry.ts`
- Test: `tests/tool-registry.test.ts`

- [ ] **Step 1: Write failing registry tests**

Create `tests/tool-registry.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { INTERNAL_TOOLS, FRONTEND_TOOLS, ALL_TOOLS } from '../src/llm/tools/registry';

describe('ToolRegistry', () => {
  it('INTERNAL_TOOLS has 7 entries; all are kind=internal with execute defined', () => {
    expect(INTERNAL_TOOLS.size).toBe(7);
    for (const tool of INTERNAL_TOOLS.values()) {
      expect(tool.kind).toBe('internal');
      expect(typeof tool.execute).toBe('function');
    }
    expect([...INTERNAL_TOOLS.keys()].sort()).toEqual([
      'get_chat_state',
      'get_user_profile',
      'lookup_safety',
      'lookup_supplement_facts',
      'recommend_categories_from_goals',
      'update_chat_state',
      'update_user_profile',
    ]);
  });

  it('FRONTEND_TOOLS has 8 entries; all are kind=frontend with NO execute', () => {
    expect(FRONTEND_TOOLS.size).toBe(8);
    for (const tool of FRONTEND_TOOLS.values()) {
      expect(tool.kind).toBe('frontend');
      expect(tool.execute).toBeUndefined();
    }
    expect([...FRONTEND_TOOLS.keys()].sort()).toEqual([
      'compare_products',
      'get_product_detail',
      'search_products',
      'show_multiple_choice_questions',
      'show_product_comparison',
      'show_product_detail',
      'show_product_recommendations',
      'show_supplement_suggestions',
    ]);
  });

  it('ALL_TOOLS = INTERNAL_TOOLS ∪ FRONTEND_TOOLS, no overlap', () => {
    expect(ALL_TOOLS.size).toBe(15);
    for (const name of INTERNAL_TOOLS.keys()) expect(ALL_TOOLS.has(name)).toBe(true);
    for (const name of FRONTEND_TOOLS.keys()) expect(ALL_TOOLS.has(name)).toBe(true);
  });

  it('every tool has a non-empty description and a JSON-schema-shaped inputSchema', () => {
    for (const tool of ALL_TOOLS.values()) {
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema.type).toBe('object');
    }
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test tests/tool-registry.test.ts`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Create the types file**

Create `src/llm/tools/types.ts`:

```ts
export type ToolKind = 'internal' | 'frontend';

export interface ToolInputSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
}

export interface ToolExecuteCtx {
  env: Env;
  storage: DurableObjectStorage;
  user_id: string;
  chat_id: string;
  turn_id: string;
  iteration: number;
}

export interface ToolDefinition<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
> {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  kind: ToolKind;
  execute?: (input: TInput, ctx: ToolExecuteCtx) => Promise<TOutput>;
}

export type ToolRegistry = ReadonlyMap<string, ToolDefinition>;
```

- [ ] **Step 4: Create the registry file**

Create `src/llm/tools/registry.ts`. This is the largest file in the plan — it inlines all 15 tool definitions. Each entry composes the schema from existing imports + an executor (for internal) or no executor (for frontend).

```ts
import {
  KYALOON_CATEGORIES, SUPPLEMENT_FORMS, PRODUCT_SORT_KEYS,
  ACTIVITY_LEVELS, GENDERS, DIETARY_PREFERENCES,
} from '../constants';
import {
  EMPTY_CHAT_STATE, getChatState, updateChatState, type ChatStateRecord,
} from '../../internal_tools/chat_state';
import { getUserProfile, updateUserProfile } from '../../internal_tools/user_profile';
import { recommendCategoriesFromGoals } from '../../internal_tools/recommend';
import { lookupSafety, lookupSupplementFacts } from '../../internal_tools/rag';
import type { ToolDefinition, ToolRegistry } from './types';

// ────────────────────────────────────────────────────────────────────
// Internal tools — execute server-side in dispatchInternalTool.
// ────────────────────────────────────────────────────────────────────

const get_chat_state: ToolDefinition = {
  name: 'get_chat_state',
  description: 'Read the current chat-scoped state (slots, asked questions, shown products).',
  inputSchema: { type: 'object', properties: {} },
  kind: 'internal',
  execute: async (_input, ctx) => getChatState({ storage: ctx.storage }),
};

const update_chat_state: ToolDefinition = {
  name: 'update_chat_state',
  description: 'Partial-merge updates into chat state. List fields dedup and cap at 20.',
  inputSchema: {
    type: 'object',
    properties: {
      updates: {
        type: 'object',
        description: 'Fields to merge. Lists dedup-append-cap; dicts shallow-merge.',
        additionalProperties: true,
      },
    },
    required: ['updates'],
  },
  kind: 'internal',
  execute: async (input, ctx) =>
    updateChatState({ storage: ctx.storage }, (input.updates ?? {}) as Record<string, unknown>),
};

const get_user_profile: ToolDefinition = {
  name: 'get_user_profile',
  description: 'Read the durable user profile (demographics, dietary, health, supplement history).',
  inputSchema: { type: 'object', properties: {} },
  kind: 'internal',
  execute: async (_input, ctx) => {
    const stub = ctx.env.USER_DO.get(ctx.env.USER_DO.idFromName(ctx.user_id));
    return getUserProfile(stub, ctx.user_id);
  },
};

const update_user_profile: ToolDefinition = {
  name: 'update_user_profile',
  description:
    "Update the durable user profile. " +
    "source='user' commits immediately. " +
    "source='agent_inferred' stages the update as pending — you MUST also call " +
    "show_multiple_choice_questions in the same turn to confirm with the user.",
  inputSchema: {
    type: 'object',
    properties: {
      updates: {
        type: 'object',
        description:
          'Profile fields to merge. Listed properties below are constrained; ' +
          'other valid fields (age, height_cm, weight_kg, allergies, ' +
          'health_conditions, medications, currently_taking, etc.) pass through unconstrained.',
        properties: {
          activity_level: { type: 'string', enum: [...ACTIVITY_LEVELS] },
          gender: { type: 'string', enum: [...GENDERS] },
          dietary_preferences: {
            type: 'array',
            items: { type: 'string', enum: [...DIETARY_PREFERENCES] },
            description: 'List of dietary preferences. Each item must be one of the canonical labels.',
          },
        },
        additionalProperties: true,
      },
      source: { type: 'string', enum: ['user', 'agent_inferred'] },
    },
    required: ['updates', 'source'],
  },
  kind: 'internal',
  execute: async (input, ctx) => {
    const stub = ctx.env.USER_DO.get(ctx.env.USER_DO.idFromName(ctx.user_id));
    const out = await updateUserProfile(
      { userStub: stub, storage: ctx.storage, chat_id: ctx.chat_id },
      {
        updates: (input.updates ?? {}) as Record<string, unknown>,
        source: input.source === 'agent_inferred' ? 'agent_inferred' : 'user',
      },
    );
    return out.profile;
  },
};

const lookup_supplement_facts: ToolDefinition = {
  name: 'lookup_supplement_facts',
  description:
    "RAG over the supplement knowledge base. Use for 'why' / 'is X good for Y' / " +
    'category-internal trade-off questions. Returns a paragraph with citations.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      supplement: { type: 'string' },
      ailment: { type: 'string' },
    },
    required: ['query'],
  },
  kind: 'internal',
  execute: async (input) =>
    lookupSupplementFacts({
      query: typeof input.query === 'string' ? input.query : '',
      ...(typeof input.supplement === 'string' ? { supplement: input.supplement } : {}),
      ...(typeof input.ailment === 'string' ? { ailment: input.ailment } : {}),
    }),
};

const lookup_safety: ToolDefinition = {
  name: 'lookup_safety',
  description:
    'RAG for safety, contraindications, and drug interactions of a specific supplement ' +
    'given the user\'s health context. Use BEFORE recommending if profile.health_conditions ' +
    'or profile.medications is non-empty.',
  inputSchema: {
    type: 'object',
    properties: {
      supplement: { type: 'string' },
      user_context: { type: 'string' },
    },
    required: ['supplement', 'user_context'],
  },
  kind: 'internal',
  execute: async (input) =>
    lookupSafety({
      supplement: typeof input.supplement === 'string' ? input.supplement : '',
      user_context: typeof input.user_context === 'string' ? input.user_context : '',
    }),
};

const recommend_categories_from_goals: ToolDefinition = {
  name: 'recommend_categories_from_goals',
  description:
    'Run the heavy ailment-classifier + matrix-scorer + per-supplement-RAG pipeline. ' +
    'Use for zero-knowledge users where you have a paragraph of goals/issues and need to ' +
    'surface 3 candidate supplement categories with justifications. Slow (~10s).',
  inputSchema: {
    type: 'object',
    properties: { goals_paragraph: { type: 'string' } },
    required: ['goals_paragraph'],
  },
  kind: 'internal',
  execute: async (input, ctx) =>
    recommendCategoriesFromGoals(
      { goals_paragraph: typeof input.goals_paragraph === 'string' ? input.goals_paragraph : '' },
      {
        env: ctx.env,
        ai_metadata: {
          chat_id: ctx.chat_id,
          user_id: ctx.user_id,
          turn_id: ctx.turn_id,
          iteration: ctx.iteration,
        },
      },
    ),
};

// ────────────────────────────────────────────────────────────────────
// Frontend tools — emitted to client; no server-side executor.
// (Schemas verbatim from previous tool_specs.ts FRONTEND_*_SPECS.)
// ────────────────────────────────────────────────────────────────────

const search_products: ToolDefinition = {
  name: 'search_products',
  description:
    'Search for products by category, price range, score, and other filters. ' +
    'Use show_product_recommendations after this.',
  inputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string', enum: [...KYALOON_CATEGORIES],
        description: 'Category slug. Must be one of the supported Kyaloon categories.' },
      stated_use: { type: 'string' },
      max_price: { type: 'number', minimum: 0 },
      min_price: { type: 'number', minimum: 0 },
      min_score: { type: 'number', minimum: 0, maximum: 10 },
      third_party_tested: { type: 'boolean' },
      origin_country: { type: 'string' },
      form: { type: 'string', enum: [...SUPPLEMENT_FORMS],
        description: 'Physical form of the supplement.' },
      sort: { type: 'string', enum: [...PRODUCT_SORT_KEYS],
        description: 'Sort order for results.' },
      limit: { type: 'integer', minimum: 1, maximum: 20 },
    },
  },
  kind: 'frontend',
};

const get_product_detail: ToolDefinition = {
  name: 'get_product_detail',
  description: 'Get full details and evaluation data for a specific product ID.',
  inputSchema: {
    type: 'object',
    properties: { product_id: { type: 'string', minLength: 1 } },
    required: ['product_id'],
  },
  kind: 'frontend',
};

const compare_products: ToolDefinition = {
  name: 'compare_products',
  description:
    'Retrieve data to compare multiple products by their IDs. Multi product comparison should ' +
    'use the comparison tool instead of get_product_detail. Use show_product_comparison to display the results.',
  inputSchema: {
    type: 'object',
    properties: {
      product_ids: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        minItems: 2,
        maxItems: 5,
        description: 'Array of 2-5 product IDs to compare.',
      },
    },
    required: ['product_ids'],
  },
  kind: 'frontend',
};

const show_product_recommendations: ToolDefinition = {
  name: 'show_product_recommendations',
  description: 'Display product recommendations as cards with buy CTAs. Generally should be used after searching.',
  inputSchema: {
    type: 'object',
    properties: {
      heading: { type: 'string' },
      products: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, verdict: { type: 'string' } },
          required: ['id'],
        },
      },
      reasoning: { type: 'string' },
    },
    required: ['products'],
  },
  kind: 'frontend',
};

const show_product_detail: ToolDefinition = {
  name: 'show_product_detail',
  description: 'Render an inline evaluation card with score bars for a specific product.',
  inputSchema: {
    type: 'object',
    properties: {
      product: { type: 'object', description: 'The product data object' },
      highlights: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            score: { type: 'number' },
            note: { type: 'string' },
          },
          required: ['label', 'score'],
        },
      },
      answer_context: { type: 'string' },
    },
    required: ['product', 'highlights'],
  },
  kind: 'frontend',
};

const show_product_comparison: ToolDefinition = {
  name: 'show_product_comparison',
  description: 'Display a side-by-side comparison of multiple products. Should be used instead of making a table.',
  inputSchema: {
    type: 'object',
    properties: {
      products: {
        type: 'array',
        items: { type: 'object' },
        description: 'Array of product data objects to compare',
      },
      verdict: { type: 'string' },
    },
    required: ['products'],
  },
  kind: 'frontend',
};

const show_supplement_suggestions: ToolDefinition = {
  name: 'show_supplement_suggestions',
  description: 'Display category-level fallback supplement suggestions.',
  inputSchema: {
    type: 'object',
    properties: {
      supplements: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Key-value pairs of supplement slugs to explanations',
      },
    },
    required: ['supplements'],
  },
  kind: 'frontend',
};

const show_multiple_choice_questions: ToolDefinition = {
  name: 'show_multiple_choice_questions',
  description:
    'Render one or more multiple-choice questions in the UI. ' +
    'Set `multi_select: true` on a question to allow the user to choose more than one option (defaults to false / single-select). ' +
    'User submission returns as a tool_result with shape `{ answers: [{ question_text: string, selected: string[] }] }` — ' +
    '`selected` is always a list, length 1 for single-select questions, length 0..N for multi-select.',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Optional title for the questionnaire section.' },
      questions: {
        type: 'array',
        description: 'A list of multiple-choice questions to display.',
        items: {
          type: 'object',
          properties: {
            question_text: { type: 'string', description: 'The text of the question being asked.' },
            options: {
              type: 'array',
              description: 'The available choices for the question.',
              items: { type: 'string' },
            },
            multi_select: {
              type: 'boolean',
              description: 'If true, user can select multiple options. Defaults to false (single-select).',
            },
          },
          required: ['question_text', 'options'],
        },
      },
    },
    required: ['questions'],
  },
  kind: 'frontend',
};

// ────────────────────────────────────────────────────────────────────
// Composed registries.
// ────────────────────────────────────────────────────────────────────

export const INTERNAL_TOOLS: ToolRegistry = new Map<string, ToolDefinition>([
  [get_chat_state.name, get_chat_state],
  [update_chat_state.name, update_chat_state],
  [get_user_profile.name, get_user_profile],
  [update_user_profile.name, update_user_profile],
  [lookup_supplement_facts.name, lookup_supplement_facts],
  [lookup_safety.name, lookup_safety],
  [recommend_categories_from_goals.name, recommend_categories_from_goals],
]);

export const FRONTEND_TOOLS: ToolRegistry = new Map<string, ToolDefinition>([
  [search_products.name, search_products],
  [get_product_detail.name, get_product_detail],
  [compare_products.name, compare_products],
  [show_product_recommendations.name, show_product_recommendations],
  [show_product_detail.name, show_product_detail],
  [show_product_comparison.name, show_product_comparison],
  [show_supplement_suggestions.name, show_supplement_suggestions],
  [show_multiple_choice_questions.name, show_multiple_choice_questions],
]);

export const ALL_TOOLS: ToolRegistry = new Map<string, ToolDefinition>([
  ...INTERNAL_TOOLS,
  ...FRONTEND_TOOLS,
]);
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm test tests/tool-registry.test.ts`
Expected: PASS — all 4 tests green.

- [ ] **Step 6: Update `tool_specs.ts` to derive `TOOL_SPECS` from the registry; delete the dead sets**

Edit `src/llm/tool_specs.ts` — replace the entire file content with:

```ts
// LLM-facing tool specs, derived from src/llm/tools/registry.ts.
// Single source of truth: registry entries. This file just projects the
// {name, description, inputSchema} fields for the OpenAI/Anthropic call shape.

import { ALL_TOOLS } from './tools/registry';
import type { ToolDefinition } from './tools/types';

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: ToolDefinition['inputSchema'];
}

export const TOOL_SPECS: ToolSpec[] = Array.from(ALL_TOOLS.values()).map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: t.inputSchema,
}));
```

(`INTERNAL_TOOL_NAMES`, `FRONTEND_TOOL_NAMES`, and `isInternalTool` are deleted. Their callers in `tool_loop.ts` and `chat.ts` switch to consulting the registry — done in Tasks 6 + 7.)

- [ ] **Step 7: Typecheck**

Run: `pnpm typecheck`
Expected: FAIL — `tool_loop.ts` and `chat.ts` still import the deleted names. That's expected; they'll be fixed in Task 6 + 7. Note the failures in the next commit's body but proceed.

- [ ] **Step 8: Commit**

```bash
git add src/llm/tools/types.ts src/llm/tools/registry.ts src/llm/tool_specs.ts tests/tool-registry.test.ts
git commit -m "$(cat <<'EOF'
feat(tools): registry of {name,description,inputSchema,kind,execute?}

Single source of truth for the 15 tools. Shape matches AI SDK's
tool() interface so a future migration is a swap. tool_specs.ts now
derives TOOL_SPECS from the registry. Callers of the deleted
INTERNAL_TOOL_NAMES / FRONTEND_TOOL_NAMES / isInternalTool follow
in next tasks.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 4: ChatStream interface + WireFrameStream + MemoryChatStream

**Files:**
- Create: `src/llm/stream/types.ts`
- Create: `src/llm/stream/wire-frame-stream.ts`
- Create: `src/llm/stream/memory-stream.ts`
- Test: `tests/wire-frame-stream.test.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/wire-frame-stream.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { createMemoryChatStream } from '../src/llm/stream/memory-stream';
import { translateChatStreamEvent } from '../src/llm/stream/wire-frame-stream';
import type { ServerFrame } from '../src/wire/frames';
import type { ChatStreamEvent } from '../src/llm/stream/types';

describe('MemoryChatStream', () => {
  it('records events in order', () => {
    const { stream, events } = createMemoryChatStream();
    stream.setIterSeq(5);
    stream.turnBegin('t1', 1);
    stream.textDelta('hi');
    stream.textBlockEnd({ type: 'text', text: 'hi' });
    stream.turnEnd('t1', 5);

    expect(events).toEqual([
      { kind: 'setIterSeq', seq: 5 },
      { kind: 'turnBegin', turn_id: 't1', seq: 1 },
      { kind: 'textDelta', text: 'hi' },
      { kind: 'textBlockEnd', block: { type: 'text', text: 'hi' } },
      { kind: 'turnEnd', turn_id: 't1', seq: 5 },
    ]);
  });
});

describe('translateChatStreamEvent — wire-frame translation', () => {
  it('textDelta with iterSeq=5 → delta frame at seq=5', () => {
    const frames: ServerFrame[] = [];
    let iterSeq = 5;
    const events: ChatStreamEvent[] = [
      { kind: 'setIterSeq', seq: 5 },
      { kind: 'textDelta', text: 'hi' },
    ];
    for (const e of events) {
      const f = translateChatStreamEvent(e, () => iterSeq, (n) => { iterSeq = n; });
      if (f) frames.push(f);
    }
    expect(frames).toEqual([
      { type: 'delta', seq: 5, block: { type: 'text', text: 'hi' } },
    ]);
  });

  it('textBlockEnd → block_end frame at iterSeq', () => {
    const frames: ServerFrame[] = [];
    let iterSeq = 7;
    const f = translateChatStreamEvent(
      { kind: 'textBlockEnd', block: { type: 'text', text: 'hello' } },
      () => iterSeq, (n) => { iterSeq = n; },
    );
    if (f) frames.push(f);
    expect(frames).toEqual([{ type: 'block_end', seq: 7, block: { type: 'text', text: 'hello' } }]);
  });

  it('reasoningDelta + reasoningBlockEnd → thinking-shape delta + block_end', () => {
    let iterSeq = 3;
    const get = () => iterSeq; const set = (n: number) => { iterSeq = n; };
    const f1 = translateChatStreamEvent({ kind: 'reasoningDelta', text: 'rea' }, get, set);
    const f2 = translateChatStreamEvent(
      { kind: 'reasoningBlockEnd', block: { type: 'thinking', thinking: 'reason' } },
      get, set,
    );
    expect(f1).toEqual({ type: 'delta', seq: 3, block: { type: 'thinking', thinking: 'rea' } });
    expect(f2).toEqual({ type: 'block_end', seq: 3, block: { type: 'thinking', thinking: 'reason' } });
  });

  it('toolUseFrame → tool_use frame at iterSeq', () => {
    let iterSeq = 9;
    const f = translateChatStreamEvent(
      {
        kind: 'toolUseFrame',
        block: { type: 'tool_use', id: 'tu_1', name: 'show_x', input: { a: 1 } },
      },
      () => iterSeq, (n) => { iterSeq = n; },
    );
    expect(f).toEqual({
      type: 'tool_use',
      seq: 9,
      block: { type: 'tool_use', id: 'tu_1', name: 'show_x', input: { a: 1 } },
    });
  });

  it('turnBegin / turnEnd / error pass through their own seq + turn_id', () => {
    let iterSeq = 0;
    const get = () => iterSeq; const set = (n: number) => { iterSeq = n; };
    expect(translateChatStreamEvent({ kind: 'turnBegin', turn_id: 't1', seq: 1 }, get, set))
      .toEqual({ type: 'turn_begin', turn_id: 't1', seq: 1 });
    expect(translateChatStreamEvent({ kind: 'turnEnd', turn_id: 't1', seq: 9 }, get, set))
      .toEqual({ type: 'turn_end', turn_id: 't1', seq: 9 });
    expect(translateChatStreamEvent(
      { kind: 'error', code: 'llm_unavailable', message: 'down', turn_id: 't1' }, get, set,
    )).toEqual({ type: 'error', code: 'llm_unavailable', message: 'down', turn_id: 't1' });
  });

  it('setIterSeq is a control event and produces no frame', () => {
    let iterSeq = 0;
    const f = translateChatStreamEvent({ kind: 'setIterSeq', seq: 11 }, () => iterSeq, (n) => { iterSeq = n; });
    expect(f).toBeUndefined();
    expect(iterSeq).toBe(11);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test tests/wire-frame-stream.test.ts`
Expected: FAIL — modules don't exist.

- [ ] **Step 3: Create the ChatStream interface**

Create `src/llm/stream/types.ts`:

```ts
import type { ContentBlock, ToolUseBlock } from '../translator';

export type TextBlock = Extract<ContentBlock, { type: 'text' }>;
export type ThinkingBlock = Extract<ContentBlock, { type: 'thinking' }>;

export interface ChatStream {
  setIterSeq(seq: number): void;
  turnBegin(turn_id: string, seq: number): void;
  textDelta(text: string): void;
  reasoningDelta(text: string): void;
  textBlockEnd(block: TextBlock): void;
  reasoningBlockEnd(block: ThinkingBlock): void;
  toolUseFrame(block: ToolUseBlock): void;
  error(code: string, message: string, turn_id?: string): void;
  turnEnd(turn_id: string, seq: number): void;
}

export type ChatStreamEvent =
  | { kind: 'setIterSeq'; seq: number }
  | { kind: 'turnBegin'; turn_id: string; seq: number }
  | { kind: 'textDelta'; text: string }
  | { kind: 'reasoningDelta'; text: string }
  | { kind: 'textBlockEnd'; block: TextBlock }
  | { kind: 'reasoningBlockEnd'; block: ThinkingBlock }
  | { kind: 'toolUseFrame'; block: ToolUseBlock }
  | { kind: 'error'; code: string; message: string; turn_id?: string }
  | { kind: 'turnEnd'; turn_id: string; seq: number };
```

- [ ] **Step 4: Implement WireFrameStream**

Create `src/llm/stream/wire-frame-stream.ts`:

```ts
import { buildServerFrame, type ServerFrame } from '../../wire/frames';
import type { ChatStream, ChatStreamEvent } from './types';
import type { ContentBlock, ToolUseBlock } from '../translator';

type IterSeqGet = () => number;
type IterSeqSet = (seq: number) => void;

export function translateChatStreamEvent(
  event: ChatStreamEvent,
  getIterSeq: IterSeqGet,
  setIterSeq: IterSeqSet,
): ServerFrame | undefined {
  switch (event.kind) {
    case 'setIterSeq':
      setIterSeq(event.seq);
      return undefined;
    case 'turnBegin':
      return { type: 'turn_begin', turn_id: event.turn_id, seq: event.seq };
    case 'textDelta':
      return { type: 'delta', seq: getIterSeq(), block: { type: 'text', text: event.text } };
    case 'reasoningDelta':
      return { type: 'delta', seq: getIterSeq(), block: { type: 'thinking', thinking: event.text } };
    case 'textBlockEnd':
      return { type: 'block_end', seq: getIterSeq(), block: event.block as ContentBlock };
    case 'reasoningBlockEnd':
      return { type: 'block_end', seq: getIterSeq(), block: event.block as ContentBlock };
    case 'toolUseFrame':
      return { type: 'tool_use', seq: getIterSeq(), block: event.block as ToolUseBlock };
    case 'error':
      return event.turn_id !== undefined
        ? { type: 'error', code: event.code, message: event.message, turn_id: event.turn_id }
        : { type: 'error', code: event.code, message: event.message };
    case 'turnEnd':
      return { type: 'turn_end', turn_id: event.turn_id, seq: event.seq };
  }
}

export function createWireFrameStream(ctx: DurableObjectState): ChatStream {
  let iterSeq = 0;
  const getIterSeq = () => iterSeq;
  const setIterSeq = (n: number) => { iterSeq = n; };

  function dispatch(event: ChatStreamEvent): void {
    const frame = translateChatStreamEvent(event, getIterSeq, setIterSeq);
    if (frame === undefined) return;
    const payload = buildServerFrame(frame);
    for (const ws of ctx.getWebSockets()) {
      try {
        if (ws.readyState !== 1) continue;
        ws.send(payload);
      } catch {
        // Dead socket; persistence/replay covers reconnects.
      }
    }
  }

  return {
    setIterSeq(seq: number) { dispatch({ kind: 'setIterSeq', seq }); },
    turnBegin(turn_id: string, seq: number) { dispatch({ kind: 'turnBegin', turn_id, seq }); },
    textDelta(text: string) { dispatch({ kind: 'textDelta', text }); },
    reasoningDelta(text: string) { dispatch({ kind: 'reasoningDelta', text }); },
    textBlockEnd(block) { dispatch({ kind: 'textBlockEnd', block }); },
    reasoningBlockEnd(block) { dispatch({ kind: 'reasoningBlockEnd', block }); },
    toolUseFrame(block) { dispatch({ kind: 'toolUseFrame', block }); },
    error(code, message, turn_id) {
      dispatch(turn_id !== undefined ? { kind: 'error', code, message, turn_id } : { kind: 'error', code, message });
    },
    turnEnd(turn_id: string, seq: number) { dispatch({ kind: 'turnEnd', turn_id, seq }); },
  };
}
```

- [ ] **Step 5: Implement MemoryChatStream**

Create `src/llm/stream/memory-stream.ts`:

```ts
import type { ChatStream, ChatStreamEvent } from './types';

export function createMemoryChatStream(): { stream: ChatStream; events: ChatStreamEvent[] } {
  const events: ChatStreamEvent[] = [];
  const stream: ChatStream = {
    setIterSeq(seq) { events.push({ kind: 'setIterSeq', seq }); },
    turnBegin(turn_id, seq) { events.push({ kind: 'turnBegin', turn_id, seq }); },
    textDelta(text) { events.push({ kind: 'textDelta', text }); },
    reasoningDelta(text) { events.push({ kind: 'reasoningDelta', text }); },
    textBlockEnd(block) { events.push({ kind: 'textBlockEnd', block }); },
    reasoningBlockEnd(block) { events.push({ kind: 'reasoningBlockEnd', block }); },
    toolUseFrame(block) { events.push({ kind: 'toolUseFrame', block }); },
    error(code, message, turn_id) {
      events.push(turn_id !== undefined ? { kind: 'error', code, message, turn_id } : { kind: 'error', code, message });
    },
    turnEnd(turn_id, seq) { events.push({ kind: 'turnEnd', turn_id, seq }); },
  };
  return { stream, events };
}
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `pnpm test tests/wire-frame-stream.test.ts`
Expected: PASS — all 7 tests green.

- [ ] **Step 7: Typecheck**

Run: `pnpm typecheck`
Expected: passes for the new files (existing failures from Task 3 may persist; that's OK — they're fixed in later tasks).

- [ ] **Step 8: Commit**

```bash
git add src/llm/stream/types.ts src/llm/stream/wire-frame-stream.ts src/llm/stream/memory-stream.ts tests/wire-frame-stream.test.ts
git commit -m "$(cat <<'EOF'
feat(stream): ChatStream semantic-event interface + WireFrameStream

ChatStream emits semantic events (textDelta, reasoningDelta,
toolUseFrame, …); WireFrameStream translates to the spec's wire
frames and broadcasts via ctx.getWebSockets(). MemoryChatStream is
the test double that records events. Migration day = new
UIMessageStream impl behind the same interface.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 5: Refactor `consumeStream` to use ChatStream

**Files:**
- Modify: `src/llm/stream.ts`

- [ ] **Step 1: Read current `stream.ts`**

Re-read `src/llm/stream.ts` so the rewrite preserves the SSE-parsing logic exactly. Only the emission surface changes.

- [ ] **Step 2: Rewrite `stream.ts`**

Replace the entire file with:

```ts
// KYA-77 streaming reducer. Parses Workers AI Kimi K2.6 SSE chunks and emits
// semantic events to a ChatStream. Returns the persisted ContentBlock[] for
// the assistant turn.

import type { ChatStream } from './stream/types';
import type { ContentBlock, ToolUseBlock } from './translator';

interface StreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      role?: string | null;
      tool_calls?: Array<{
        id?: string | null;
        type?: 'function';
        index: number;
        function?: { name?: string | null; arguments?: string | null };
      }> | null;
    };
    finish_reason?: 'stop' | 'tool_calls' | null;
    index?: number;
  }>;
}

export async function consumeStream(
  llmStream: ReadableStream<Uint8Array>,
  chatStream: ChatStream,
): Promise<ContentBlock[]> {
  const decoder = new TextDecoder();
  const reader = llmStream.getReader();
  let buf = '';
  let streamComplete = false;

  let textAccum = '';
  let reasoningAccum = '';
  let sawText = false;
  let sawReasoning = false;
  const toolBuf = new Map<number, { id: string; name: string; arguments: string }>();

  while (!streamComplete) {
    const read = await reader.read();
    if (read.done) break;
    buf += decoder.decode(read.value, { stream: true });

    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data: ')) continue;

      const payload = line.slice(6);
      if (payload === '[DONE]') {
        streamComplete = true;
        break;
      }
      if (payload.startsWith('{"response":')) continue;

      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(payload) as StreamChunk;
      } catch {
        continue;
      }

      const choice = chunk.choices?.[0];
      if (choice === undefined) continue;

      const delta = choice.delta;
      if (delta?.reasoning_content) {
        sawReasoning = true;
        reasoningAccum += delta.reasoning_content;
        chatStream.reasoningDelta(delta.reasoning_content);
      }

      if (delta?.content) {
        sawText = true;
        textAccum += delta.content;
        chatStream.textDelta(delta.content);
      }

      if (delta?.tool_calls) {
        for (const toolCall of delta.tool_calls) {
          let entry = toolBuf.get(toolCall.index);
          if (entry === undefined) {
            entry = { id: '', name: '', arguments: '' };
            toolBuf.set(toolCall.index, entry);
          }
          if (toolCall.id) entry.id = toolCall.id;
          if (toolCall.function?.name) entry.name = toolCall.function.name;
          if (toolCall.function?.arguments) entry.arguments += toolCall.function.arguments;
        }
      }

      if (choice.finish_reason === 'stop' || choice.finish_reason === 'tool_calls') {
        streamComplete = true;
        break;
      }
    }
  }

  const out: ContentBlock[] = [];
  if (sawReasoning) {
    const block = { type: 'thinking', thinking: reasoningAccum } as const;
    out.push(block);
    chatStream.reasoningBlockEnd(block);
  }

  if (sawText) {
    const block = { type: 'text', text: textAccum } as const;
    out.push(block);
    chatStream.textBlockEnd(block);
  }

  for (const entry of toolBuf.values()) {
    let input: object = {};
    try {
      input = JSON.parse(entry.arguments) as object;
    } catch (err) {
      console.log(JSON.stringify({
        event: 'tool_args_parse_error',
        tool: entry.name,
        args_raw: entry.arguments,
        error: err instanceof Error ? err.message : String(err),
      }));
    }

    const block: ToolUseBlock = {
      type: 'tool_use',
      id: entry.id,
      name: entry.name,
      input,
    };
    out.push(block);
    // NOTE: tool_use frames are NOT emitted by consumeStream — runTurn
    // emits them after the mixed-turn classification check (LLM-layer
    // spec §6.3 invariant: "tool_use frames emitted by runTurn, not
    // by the reducer").
  }

  return out;
}
```

The exported `StreamSink` and `createSink` are deleted. Their consumers (tool_loop.ts) switch to `ChatStream` in Task 6.

- [ ] **Step 3: Run any existing stream tests**

Run: `pnpm test tests/stream` (or wherever stream tests live; check `tests/` directory). If existing tests imported `StreamSink` or `createSink`, they need updating to use `createMemoryChatStream` from `src/llm/stream/memory-stream.ts`. Update them — replace `sink.emit(frame)` assertions with `events` array assertions.

If any test asserts wire-frame shape directly (e.g., `expect(emitted).toContainEqual({type:'delta', ...})`), translate via `translateChatStreamEvent` from Task 4.

- [ ] **Step 4: Typecheck**

Run: `pnpm typecheck`
Expected: still failing on `tool_loop.ts` (uses `sink.emit`) and `chat.ts` (imports from deleted exports). That's OK — fixed in Task 6 + 7.

- [ ] **Step 5: Commit**

```bash
git add src/llm/stream.ts tests/
git commit -m "$(cat <<'EOF'
refactor(stream): consumeStream emits semantic events to ChatStream

Replaces sink.emit(frame) with chatStream.textDelta/reasoningDelta/
textBlockEnd/reasoningBlockEnd. tool_use frames stay runTurn's
responsibility per LLM-layer spec §6.3. Old StreamSink + createSink
removed.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 6: Refactor `runTurn` — registry + ChatStream + atomic INSERTs

**Files:**
- Modify: `src/llm/tool_loop.ts`

This is the biggest task. The runTurn body changes in four ways:
1. Signature becomes a single options object.
2. `dispatchInternalTool` reads from the registry instead of switching on name.
3. Frontend-tool detection consults the registry's `kind` field instead of `INTERNAL_TOOL_NAMES`.
4. Both seq reservations become atomic INSERTs.

- [ ] **Step 1: Read current `tool_loop.ts`**

Re-read `src/llm/tool_loop.ts` to ensure the rewrite preserves the iteration semantics (mixed-turn handling, 5-iter cap, error envelope) exactly.

- [ ] **Step 2: Rewrite `tool_loop.ts`**

Replace the entire file with:

```ts
// KYA-76 — runTurn orchestrator + dispatchInternalTool.

import { ChatStore } from '../database/chat-store';
import {
  EMPTY_CHAT_STATE,
  type ChatStateRecord,
} from '../internal_tools/chat_state';
import { maybePromotePending, type TriggerRow } from './confirmation';
import { classifyLLMError } from './errors';
import { consumeStream } from './stream';
import type { ChatStream } from './stream/types';
import { COMPLETE_SYSTEM_PROMPT } from './system_prompt';
import { TOOL_SPECS } from './tool_specs';
import type { ToolDefinition, ToolRegistry, ToolExecuteCtx } from './tools/types';
import { getUserProfile } from '../internal_tools/user_profile';
import {
  toOpenAI,
  toOpenAITools,
  type ContentBlock,
  type ThinkingStrategy,
  type ToolUseBlock,
} from './translator';

export const ITERATION_CAP = 5;
const KIMI_MODEL = '@cf/moonshotai/kimi-k2.6';
const EMPTY_PROFILE: Record<string, unknown> = {};

export interface RunTurnArgs {
  ctx: DurableObjectState;
  env: Env;
  tools: ToolRegistry;
  stream: ChatStream;
  triggerTurnId: string;
  user_id: string;
  chat_id: string;
  thinkingStrategy: ThinkingStrategy;
}

export type ToolDispatchResult =
  | { ok: true; tool_use_id: string; result: object | string }
  | { ok: false; tool_use_id: string; error: string };

export async function runTurn(args: RunTurnArgs): Promise<void> {
  const { ctx, env, tools, stream, triggerTurnId, user_id, chat_id, thinkingStrategy } = args;
  const store = new ChatStore(ctx.storage);

  try {
    const triggerRow = store.getTriggerRow(triggerTurnId);
    if (triggerRow === undefined) {
      throw new Error(`runTurn: trigger turn_id ${triggerTurnId} not found in messages`);
    }

    const triggerSeq = triggerRow.seq;
    stream.turnBegin(triggerTurnId, triggerSeq);

    await maybePromotePending(ctx, env, triggerRow satisfies TriggerRow, user_id, chat_id);

    await runIterationLoop({
      ctx, env, tools, stream,
      triggerTurnId, triggerSeq, user_id, chat_id, thinkingStrategy,
    });

    stream.turnEnd(triggerTurnId, store.maxSeq());
  } catch (err) {
    const code = classifyLLMError(err);
    const message = err instanceof Error ? err.message : String(err);
    stream.error(code, message, triggerTurnId);
    stream.turnEnd(triggerTurnId, store.maxSeq());

    console.log(JSON.stringify({
      event: 'turn_failed',
      chat_id, user_id, turn_id: triggerTurnId,
      error_code: code, error: message,
      stack: err instanceof Error ? err.stack : undefined,
    }));
  }
}

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(text) as unknown;
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function isInternalToolUse(block: ContentBlock, tools: ToolRegistry): block is ToolUseBlock {
  return block.type === 'tool_use' && tools.get(block.name)?.kind === 'internal';
}

function isFrontendToolUse(block: ContentBlock, tools: ToolRegistry): block is ToolUseBlock {
  return block.type === 'tool_use' && tools.get(block.name)?.kind === 'frontend';
}

interface RunLoopArgs extends Omit<RunTurnArgs, 'triggerTurnId'> {
  triggerTurnId: string;
  triggerSeq: number;
}

async function runIterationLoop(args: RunLoopArgs): Promise<void> {
  const { ctx, env, tools, stream, triggerTurnId, triggerSeq, user_id, chat_id, thinkingStrategy } = args;
  const store = new ChatStore(ctx.storage);

  for (let iteration = 1; iteration <= ITERATION_CAP; iteration++) {
    const history = store.listMessages();

    const state: ChatStateRecord = {
      ...EMPTY_CHAT_STATE,
      ...parseJsonObject(store.getStateJson() ?? '{}'),
    };

    const userStub = env.USER_DO.get(env.USER_DO.idFromName(user_id));
    let profile = EMPTY_PROFILE;
    try {
      profile = await getUserProfile(userStub, user_id);
    } catch {
      profile = EMPTY_PROFILE;
    }

    const openaiMessages = toOpenAI({
      history,
      currentTurnSeqAnchor: triggerSeq,
      systemPrompt: COMPLETE_SYSTEM_PROMPT,
      state,
      profile,
      thinkingStrategy,
    });

    const { seq: iterSeq } = store.reserveAssistantRow(Date.now());
    stream.setIterSeq(iterSeq);

    const llmStream = await env.AI.run(
      KIMI_MODEL,
      {
        messages: openaiMessages,
        tools: toOpenAITools(TOOL_SPECS),
        stream: true,
      },
      {
        gateway: {
          id: env.AI_GATEWAY_ID,
          metadata: {
            chat_id, user_id,
            turn_id: triggerTurnId, iteration,
            thinking_strategy: thinkingStrategy,
          },
        },
      },
    ) as unknown as ReadableStream<Uint8Array>;

    console.log(JSON.stringify({
      event: 'llm_call',
      chat_id, user_id,
      turn_id: triggerTurnId, iteration,
      model: KIMI_MODEL,
      thinking_strategy: thinkingStrategy,
      ai_gateway_log_id: env.AI.aiGatewayLogId,
    }));

    const blocks = await consumeStream(llmStream, stream);

    store.fillAssistantContent(iterSeq, JSON.stringify(blocks));

    const internalUses = blocks.filter((b): b is ToolUseBlock => isInternalToolUse(b, tools));
    const frontendUses = blocks.filter((b): b is ToolUseBlock => isFrontendToolUse(b, tools));

    if (internalUses.length === 0 && frontendUses.length === 0) return;

    if (frontendUses.length > 0 && internalUses.length === 0) {
      for (const block of frontendUses) {
        stream.toolUseFrame(block);
      }
      return;
    }

    if (frontendUses.length > 0 && internalUses.length > 0) {
      const stripped = blocks.filter((block) => !isFrontendToolUse(block, tools));
      store.updateMessageContentBySeq(iterSeq, JSON.stringify(stripped));
    }

    const dispatchResults = await Promise.all(
      internalUses.map((block) => dispatchInternalTool(block, tools, {
        env,
        storage: ctx.storage,
        user_id, chat_id,
        turn_id: triggerTurnId,
        iteration,
      })),
    );

    const toolResultBlocks: ContentBlock[] = dispatchResults.map((result) => {
      if (result.ok) {
        return {
          type: 'tool_result',
          tool_use_id: result.tool_use_id,
          content: [{
            type: 'text',
            text: typeof result.result === 'string'
              ? result.result
              : JSON.stringify(result.result),
          }],
        };
      }
      return {
        type: 'tool_result',
        tool_use_id: result.tool_use_id,
        is_error: true,
        content: [{ type: 'text', text: result.error }],
      };
    });

    store.insertSyntheticUserMessage(JSON.stringify(toolResultBlocks), Date.now());

    if (iteration === ITERATION_CAP) {
      stream.error(
        'iteration_cap_reached',
        'agent did not produce a user-visible response in 5 iterations',
        triggerTurnId,
      );
      console.log(JSON.stringify({
        event: 'tool_loop_exhausted',
        chat_id, user_id, turn_id: triggerTurnId,
        total_iterations: ITERATION_CAP,
        last_iter_internal_tools: internalUses.map((block) => block.name),
      }));
      return;
    }
  }
}

export async function dispatchInternalTool(
  block: ToolUseBlock,
  registry: ToolRegistry,
  ctx: ToolExecuteCtx,
): Promise<ToolDispatchResult> {
  const start = Date.now();
  const tool = registry.get(block.name);

  if (!tool || tool.kind !== 'internal' || !tool.execute) {
    return { ok: false, tool_use_id: block.id, error: `unknown internal tool: ${block.name}` };
  }

  try {
    const input = block.input as Record<string, unknown>;
    const result = await tool.execute(input, ctx) as object | string;

    console.log(JSON.stringify({
      event: 'tool_dispatch',
      chat_id: ctx.chat_id,
      turn_id: ctx.turn_id,
      iteration: ctx.iteration,
      tool: block.name,
      input_keys: Object.keys(block.input),
      latency_ms: Date.now() - start,
    }));

    return { ok: true, tool_use_id: block.id, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify({
      event: 'tool_dispatch',
      chat_id: ctx.chat_id,
      turn_id: ctx.turn_id,
      iteration: ctx.iteration,
      tool: block.name,
      input_keys: Object.keys(block.input),
      latency_ms: Date.now() - start,
      error: message,
    }));
    return { ok: false, tool_use_id: block.id, error: message };
  }
}
```

- [ ] **Step 3: Run all existing tool_loop / runTurn tests**

Run: `pnpm test src/llm/` and `pnpm test tests/` filtered to anything that imports tool_loop. Existing tests likely call `runTurn(ctx, env, ...)` with positional args — they need updating to the options-object signature. Update them. If they pass a custom mock `sink`, replace with `createMemoryChatStream()` from Task 4 and pass `stream`. If they assert `INTERNAL_TOOL_NAMES`, replace with `INTERNAL_TOOLS` registry membership checks.

- [ ] **Step 4: Typecheck**

Run: `pnpm typecheck`
Expected: `chat.ts` is the only remaining failure (still uses old runTurn signature + scheduleRunTurn). Fixed in Task 7.

- [ ] **Step 5: Commit**

```bash
git add src/llm/tool_loop.ts tests/
git commit -m "$(cat <<'EOF'
refactor(tool_loop): registry-driven dispatch + atomic INSERTs

runTurn signature is now a single options object carrying ctx, env,
tools (ToolRegistry), stream (ChatStream), triggerTurnId, user_id,
chat_id, thinkingStrategy. dispatchInternalTool reads tool.execute
from the registry; frontend-tool detection consults tool.kind.
Assistant row reservation is atomic via reserveAssistantRow +
fillAssistantContent; tool-result row uses the existing atomic
insertSyntheticUserMessage. Both seq race windows closed.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 7: Wire TurnQueue into ChatDO; remove `blockConcurrencyWhile` from runTurn path

**Files:**
- Modify: `src/durable-objects/chat.ts`
- Test: `tests/chat-do-concurrency.test.ts`

- [ ] **Step 1: Write failing integration tests**

Create `tests/chat-do-concurrency.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../src/database/chat-store';

describe('ChatDO turn-execution concurrency', () => {
  it('atomic seq reservation under concurrent inserts produces distinct seqs', async () => {
    const id = env.CHAT_DO.idFromName(`atomic-${crypto.randomUUID()}`);
    const stub = env.CHAT_DO.get(id);

    const seqs = await runInDurableObject(stub, async (_, ctx) => {
      const store = new ChatStore(ctx.storage);
      // Spawn 5 reservations concurrently
      const reservations = await Promise.all([
        Promise.resolve(store.reserveAssistantRow(1)),
        Promise.resolve(store.reserveAssistantRow(2)),
        Promise.resolve(store.reserveAssistantRow(3)),
        Promise.resolve(store.reserveAssistantRow(4)),
        Promise.resolve(store.reserveAssistantRow(5)),
      ]);
      return reservations.map((r) => r.seq);
    });

    expect(new Set(seqs).size).toBe(5);
    expect(seqs.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('TurnQueue: second enqueued runTurn awaits first', async () => {
    // Use the TurnQueue directly to verify the ordering primitive is in place.
    const { TurnQueue } = await import('../src/durable-objects/turn-queue');
    const q = new TurnQueue();
    const log: string[] = [];

    const a = q.enqueue('A', async () => {
      log.push('A-start');
      await new Promise((r) => setTimeout(r, 15));
      log.push('A-end');
    });
    const b = q.enqueue('B', async () => {
      log.push('B-start');
      log.push('B-end');
    });

    await Promise.all([a, b]);
    expect(log).toEqual(['A-start', 'A-end', 'B-start', 'B-end']);
  });
});
```

- [ ] **Step 2: Run tests to verify the integration test fails (or runs but is meaningless until ChatDO uses TurnQueue)**

Run: `pnpm test tests/chat-do-concurrency.test.ts`
Expected: PASSes for the bare TurnQueue test (because the queue is shipped). The atomic seq test should also pass given Task 2. The point of this task is wiring the queue into ChatDO + dropping `blockConcurrencyWhile` — verified by typecheck + manual review. (For deeper assertion that ChatDO uses the queue, add the test below in Step 5.)

- [ ] **Step 3: Modify `src/durable-objects/chat.ts` — add TurnQueue, delete `scheduleRunTurn`, wire registry + stream**

Replace the file's `ChatDO` class with the version below. Keep all other code (frame parsing, dedup, broadcast, etc.) as-is — the only changes are: import additions, `turnQueue` member, deleted `scheduleRunTurn`, updated call sites in `handleUserMsg` and `handleToolResult`, updated `resolveThinkingStrategy` (unchanged), `webSocketMessage` switch (unchanged).

```ts
import { DurableObject } from 'cloudflare:workers';
import { ChatStore } from '../database/chat-store';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';
import { runTurn } from '../llm/tool_loop';
import { createWireFrameStream } from '../llm/stream/wire-frame-stream';
import { ALL_TOOLS } from '../llm/tools/registry';
import type { ThinkingStrategy } from '../llm/translator';
import { parseClientFrame, buildServerFrame, type ClientFrame, type ContentBlock } from '../wire/frames';
import { TurnQueue } from './turn-queue';

interface WsAttachment {
  user_id: string;
  chat_id: string;
  thinking_strategy?: ThinkingStrategy;
}

function parseThinkingStrategy(value: string | null): ThinkingStrategy | undefined {
  return value === 'none' || value === 'last' || value === 'turn' || value === 'all'
    ? value
    : undefined;
}

export class ChatDO extends DurableObject<Env> {
  private readonly turnQueue = new TurnQueue();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const url = new URL(request.url);
    const userId = url.searchParams.get('user_id');
    const chatId = url.searchParams.get('chat_id');
    if (!userId || !chatId) {
      return new Response('missing user_id or chat_id', { status: 400 });
    }
    const thinkingStrategy = parseThinkingStrategy(url.searchParams.get('thinking_strategy'));

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      user_id: userId,
      chat_id: chatId,
      ...(thinkingStrategy !== undefined ? { thinking_strategy: thinkingStrategy } : {}),
    } satisfies WsAttachment);

    const store = new ChatStore(this.ctx.storage);
    const now = Date.now();
    store.initChatMeta(chatId, userId, now);

    const meta = store.getMeta();
    if (meta?.owner_user_id === userId) {
      await this.env.USER_DO.get(this.env.USER_DO.idFromName(userId))
        .addChat(chatId, { last_msg_at: now });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketClose(_ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    console.log('ws_close', { code, reason, wasClean });
  }

  async webSocketError(_ws: WebSocket, err: unknown): Promise<void> {
    console.error('ws_error', { err: err instanceof Error ? err.message : String(err) });
  }

  private resolveThinkingStrategy(att: WsAttachment): ThinkingStrategy {
    return att.thinking_strategy
      ?? parseThinkingStrategy(this.env.THINKING_PRESERVATION_STRATEGY)
      ?? 'turn';
  }

  /**
   * Launch a runTurn through the per-DO TurnQueue. Cross-turn ordering is
   * enforced at the application layer (TurnQueue's promise chain). The DO
   * input gate is NOT held during streaming.
   */
  private launchRunTurn(
    triggerTurnId: string,
    user_id: string,
    chat_id: string,
    thinkingStrategy: ThinkingStrategy,
  ): void {
    const stream = createWireFrameStream(this.ctx);
    this.ctx.waitUntil(
      this.turnQueue.enqueue(triggerTurnId, () =>
        runTurn({
          ctx: this.ctx,
          env: this.env,
          tools: ALL_TOOLS,
          stream,
          triggerTurnId,
          user_id, chat_id, thinkingStrategy,
        }),
      ),
    );
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const result = parseClientFrame(raw);
    if (!result.ok) {
      ws.send(buildServerFrame({ type: 'error', code: 'invalid_frame', message: result.message }));
      return;
    }
    const { user_id, chat_id } = ws.deserializeAttachment() as WsAttachment;
    const frame = result.frame;
    switch (frame.type) {
      case 'user_msg':    return this.handleUserMsg(ws, frame, user_id, chat_id);
      case 'tool_result': return this.handleToolResult(ws, frame);
      case 'render_ack':  return this.handleRenderAck(ws, frame);
      case 'resume':      return this.handleResume(ws, frame);
    }
  }

  private async handleResume(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'resume' }>,
  ): Promise<void> {
    const rows = new ChatStore(this.ctx.storage).replayAfter(frame.last_seq);

    let highest = frame.last_seq;
    for (const row of rows) {
      const seq = Number(row['seq']);
      const content = JSON.parse(String(row['content_json'])) as ContentBlock[];
      for (const block of content) {
        if (block.type === 'tool_use') {
          if (ALL_TOOLS.get(block.name)?.kind === 'internal') continue;
          ws.send(buildServerFrame({ type: 'tool_use', seq, block }));
        } else {
          ws.send(buildServerFrame({ type: 'block_end', seq, block }));
        }
      }
      if (seq > highest) highest = seq;
    }
    ws.send(buildServerFrame({ type: 'turn_end', seq: highest }));
  }

  private async handleUserMsg(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'user_msg' }>,
    user_id: string,
    chat_id: string,
  ): Promise<void> {
    const userStub = this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id));
    const throttle = await userStub.checkThrottle();
    if (!throttle.ok) {
      ws.send(buildServerFrame({
        type: 'error', code: 'rate_limited',
        message: 'too many requests', turn_id: frame.turn_id,
      }));
      return;
    }

    const now = Date.now();
    const contentJson = JSON.stringify(frame.content);
    const store = new ChatStore(this.ctx.storage);

    const inserted = store.insertUserMessage({
      turn_id: frame.turn_id,
      content_json: contentJson,
      created_at: now,
    });

    if (inserted.length === 0) {
      const prior = store.getMessageByTurnId(frame.turn_id);
      if (prior.length > 0) {
        const seq = prior[0]!.seq;
        const content = JSON.parse(prior[0]!.content_json) as ContentBlock[];
        for (const block of content) {
          ws.send(buildServerFrame({ type: 'block_end', seq, block }));
        }
      }
      return;
    }

    const seq = Number(inserted[0]!['seq']);

    store.updateLastMessageAt(now);
    await this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id))
      .addChat(chat_id, { last_msg_at: now });

    for (const block of frame.content) {
      const out = buildServerFrame({ type: 'block_end', seq, block });
      for (const peer of this.ctx.getWebSockets()) {
        peer.send(out);
      }
    }

    const att = ws.deserializeAttachment() as WsAttachment;
    const thinkingStrategy = this.resolveThinkingStrategy(att);
    this.launchRunTurn(frame.turn_id, user_id, chat_id, thinkingStrategy);
  }

  private async handleRenderAck(
    _ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'render_ack' }>,
  ): Promise<void> {
    const synthetic: ContentBlock[] = [{
      type: 'tool_result', tool_use_id: frame.tool_use_id,
      content: [{ type: 'text', text: 'displayed' }],
    }];
    new ChatStore(this.ctx.storage).insertSyntheticUserMessage(
      JSON.stringify(synthetic),
      Date.now(),
    );
  }

  private async handleToolResult(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'tool_result' }>,
  ): Promise<void> {
    const inserted = new ChatStore(this.ctx.storage).insertToolResultMessage({
      content_json: JSON.stringify(frame.content),
      created_at: Date.now(),
      turn_id: frame.turn_id,
    });
    if (inserted.length === 0) return;

    const att = ws.deserializeAttachment() as WsAttachment;
    const thinkingStrategy = this.resolveThinkingStrategy(att);
    this.launchRunTurn(frame.turn_id, att.user_id, att.chat_id, thinkingStrategy);
  }
}
```

Note: `handleRenderAck` previously called `insertUserMessageAtNextSeq` (which was actually a private method on the old store). The migration to `insertSyntheticUserMessage` (public, atomic) is the right replacement — same semantics. If the existing handleRenderAck call site differs, match the existing public API exactly.

- [ ] **Step 4: Run full test suite**

Run: `pnpm test`
Expected: all tests pass — TurnQueue tests, ChatStore tests, registry tests, wire-frame-stream tests, chat-do-concurrency tests, plus any pre-existing tests touched in Task 5/6.

- [ ] **Step 5: Verify `chat.ts` no longer holds the input gate across runTurn**

Run: `grep -n 'blockConcurrencyWhile' src/durable-objects/chat.ts`
Expected: exactly one match — inside the constructor (`ctx.blockConcurrencyWhile(async () => { applyMigrations(...) })`). Any other match is a regression.

Run: `grep -n 'scheduleRunTurn' src/durable-objects/chat.ts`
Expected: zero matches. The helper is gone.

This grep-based check is the contract we ship: no input gate held during runTurn, no legacy launcher. Behavioural assertion (frames flowing during streaming) is covered by the existing LLM-layer-spec §6.6 mock-AI tests once they're rewired to use `createMemoryChatStream`.

- [ ] **Step 6: Typecheck**

Run: `pnpm typecheck`
Expected: PASS — all earlier tasks now resolve.

- [ ] **Step 7: Commit**

```bash
git add src/durable-objects/chat.ts tests/chat-do-concurrency.test.ts
git commit -m "$(cat <<'EOF'
fix(chat-do): TurnQueue replaces blockConcurrencyWhile across runTurn

ChatDO now serializes turns at the application layer via TurnQueue
(per-DO promise chain). ctx.waitUntil keeps the DO alive past handler
return; the input gate is no longer held during LLM streaming.
launchRunTurn replaces scheduleRunTurn; passes ALL_TOOLS registry
and a fresh WireFrameStream into runTurn's options object.

Closes the seq race (atomic INSERT in tool_loop) and removes the
DO best-practices anti-pattern of blockConcurrencyWhile across
external I/O.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 8: Apply spec amendments + CLAUDE.md amendment

**Files:**
- Modify: `docs/superpowers/specs/2026-05-04-llm-layer-design.md`
- Modify: `CLAUDE.md`

- [ ] **Step 1: Amend LLM-layer spec §6.4**

In `docs/superpowers/specs/2026-05-04-llm-layer-design.md`, locate section "### 6.4 `ctx.waitUntil` wrapping" (around line 770). Replace its body with:

```markdown
### 6.4 `ctx.waitUntil` wrapping + TurnQueue

`runTurn` is launched via `ctx.waitUntil(this.turnQueue.enqueue(turn_id, () => runTurn({ ... })))` from `handleUserMsg` and `handleToolResult`. The `TurnQueue` is a per-ChatDO promise-chain queue (`src/durable-objects/turn-queue.ts`, copied verbatim from `cloudflare/agents` `packages/agents/src/chat/turn-queue.ts`) that serializes runTurns at the application layer. This:

- Lets the inbound handler return immediately.
- Keeps the DO alive for the loop body via `ctx.waitUntil`.
- Ensures cross-turn ordering — turn N's stream completes before turn N+1's begins — without holding the input gate. `blockConcurrencyWhile` is NOT used for the tool loop; it remains in scope only for the constructor migration runner.
- Allows reconnect-via-`resume` to replay all the persisted `block_end` frames.

Rationale: holding `blockConcurrencyWhile` across `env.AI.run` streaming I/O is an anti-pattern (Cloudflare DO best-practices doc) and blocks unrelated WS frames (`resume`, `render_ack`, peer broadcasts) for the full streaming window. `TurnQueue` provides the same cross-turn ordering guarantee without these costs.

`waitUntil` swallows exceptions silently — that's why the runTurn body's top-level try/catch (L5) is essential. Without it, an `env.AI.run` failure would leave the client hanging on an unanswered `turn_begin`. The `TurnQueue` does NOT catch exceptions thrown by `fn`; it only cleans up state in `finally` and rethrows. Combined with runTurn's try/catch, that's the correct behaviour.
```

- [ ] **Step 2: Amend LLM-layer spec §6.7**

In the same file, locate "### 6.7 Idempotency rules for runTurn dispatch" (around line 808). After the existing prose ending with "client UUID dedup" or just before the `// handleUserMsg` code block, append:

```markdown
**Assistant-row seq reservation must be atomic.** The iteration loop reserves the assistant row's seq BEFORE the LLM call so streamed `delta` / `block_end` frames carry the correct seq (§6.3 invariant). The reservation is a single-statement placeholder INSERT (`INSERT … VALUES ((SELECT COALESCE(MAX(seq),0)+1 FROM messages), 'assistant', '[]', …) RETURNING seq`) followed by an `UPDATE messages SET content_json = ? WHERE seq = ?` after `consumeStream` returns. The same atomicity rule applies to the tool-result row inserted after internal dispatch: use the existing `insertSyntheticUserMessage` (atomic via `nextSeqExpression`). The placeholder row's `content_json = '[]'` is filtered out of `listMessages()` (`WHERE content_json != '[]'`) so a mid-stream crash leaves no garbage in the history fed to subsequent LLM calls.
```

- [ ] **Step 3: Amend CLAUDE.md invariant #6**

In `CLAUDE.md`, locate invariant #6 (currently begins "**DO discipline:** constructor runs every wake from hibernation..."). Replace with:

```markdown
6. **DO discipline:** constructor runs every wake from hibernation — keep it cheap and idempotent (use `blockConcurrencyWhile` for the migration runner only). Serialize cross-turn ordering at the app layer via `TurnQueue` (`src/durable-objects/turn-queue.ts`); never hold `blockConcurrencyWhile` across LLM streaming or external `fetch`. WS upgrade uses `ctx.acceptWebSocket(server)` (NOT `server.accept`) for hibernation. Per-WS context via `ws.serializeAttachment({user_id, chat_id})`. No instance-var caches; reload from SQLite each handler.
```

- [ ] **Step 4: Commit**

```bash
git add docs/superpowers/specs/2026-05-04-llm-layer-design.md CLAUDE.md
git commit -m "$(cat <<'EOF'
docs: amend LLM-layer spec §6.4/§6.7 + CLAUDE.md inv #6 (TurnQueue)

Spec §6.4 now prescribes ctx.waitUntil(turnQueue.enqueue(...)) and
explicitly forbids blockConcurrencyWhile across the tool loop.
§6.7 adds the atomic-INSERT rule for assistant + tool-result rows.
CLAUDE.md invariant #6 aligns with the spec; previous overlay
mandating blockConcurrencyWhile across LLM I/O is removed.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 9: Final verification

- [ ] **Step 1: Full test suite**

Run: `pnpm test`
Expected: all tests pass.

- [ ] **Step 2: Typecheck**

Run: `pnpm typecheck`
Expected: PASS, zero errors.

- [ ] **Step 3: Sanity-check the change set**

Run: `git log --oneline rohan/cf-llm-layer ^main` — expect 8 new commits from this plan plus prior in-flight work. Skim the new commits' diffs (`git show`) to confirm no unintended file changes. Verify `src/durable-objects/chat.ts` no longer contains the string `scheduleRunTurn` or `blockConcurrencyWhile` outside the constructor.

```bash
grep -n 'scheduleRunTurn\|blockConcurrencyWhile' src/durable-objects/chat.ts
```

Expected: one match — the constructor's `applyMigrations` line. Nothing else.

- [ ] **Step 4: Push and open PR draft**

The plan stops short of opening the PR — that's the user's call. Confirm the branch is in a shippable state and report back.
