# Features Contract Alignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align the Worker-facing tool and frame contract with the live RealDose proxy/frontend rewrite before Plan 4 feature work adds RAG, sharing, observability, and debugger behavior.

**Architecture:** Keep the Cloudflare Worker responsible for chat state, LLM turns, internal tools, RAG, and Durable Object scheduling. Keep product data tools (`search_products`, `get_product_detail`, `compare_products`) as Worker-emitted frontend tool calls so the RealDose Fastify proxy can execute them against Supabase. Keep render tools on the existing `show_*` names and add the `chat_meta` server frame needed for fork-on-mutate sharing.

**Tech Stack:** TypeScript, Cloudflare Workers + Durable Objects, Vitest, RealDose Fastify proxy/WebSocket bridge.

---

## Source Of Truth

- RealDose live chat contract: `/Users/rohanmalik/RealDose/docs/practices/chat.md`
- RealDose Worker proxy implementation: `/Users/rohanmalik/RealDose/api/src/chat/workerProxy.ts`
- RealDose tool definitions: `/Users/rohanmalik/RealDose/api/src/tools/definitions.ts`
- RealDose fork-on-mutate handoff: `/Users/rohanmalik/RealDose/docs/superpowers/specs/2026-05-07-fork-on-mutate-contract.md`

The user also named `/Users/rohanmalik/RealDose/docs/superpowers/specs/2026-05-09-agent-realignment-and-features-design.md` as the rewrite source of truth. That file is not present in the current RealDose checkout, existing `.worktrees/chat-ws-impl`, or local git refs as of this plan. Treat that as a flagged follow-up before broad Plan 4 implementation.

## Files

- Modify: `src/llm/constants.ts` — RealDose product category and search sort constants.
- Modify: `src/llm/tool_specs.ts` — RealDose-compatible product/search/render tool schemas and descriptions.
- Modify: `src/wire/frames.ts` — add `chat_meta` to server frame union for fork-on-mutate.
- Modify: `tests/llm/tool_specs.test.ts` — contract tests for RealDose tool names and schema details.
- Modify: `tests/wire-frames.test.ts` — serialization test for `chat_meta`.
- Later Plan 4 work: `src/sharing.ts`, `src/durable-objects/chat.ts`, and integration tests will implement fork-on-mutate behavior that emits `chat_meta` before deltas.

---

### Task 1: RealDose Tool Contract Tests

**Files:**
- Modify: `tests/llm/tool_specs.test.ts`

- [x] **Step 1: Write failing tests**

Add tests asserting:

```ts
it('category and sort enums match the RealDose proxy tool contract', async () => {
  const { KYALOON_CATEGORIES, PRODUCT_SORT_KEYS } = await import('../../src/llm/constants');
  expect([...KYALOON_CATEGORIES]).toEqual([
    'ashwagandha',
    'collagen',
    'creatine',
    'magnesium',
    'melatonin',
    'omega-3',
    'prebiotics',
    'prebiotics+probiotics',
    'shilajit',
    'vitamin-b-complex',
    'whey-protein',
    'yeast-protein',
  ]);
  expect([...PRODUCT_SORT_KEYS]).toEqual(['score', 'value', 'price_asc', 'price_desc']);
});

it('show_product_detail emits an id-based payload for the RealDose renderer', () => {
  const spec = TOOL_SPECS.find(s => s.name === 'show_product_detail')!;
  expect((spec.inputSchema.properties as any).id).toMatchObject({ type: 'string' });
  expect(spec.inputSchema.required).toEqual(['id', 'highlights']);
  expect((spec.inputSchema.properties as any).highlights.items.required).toEqual(['label', 'note']);
  expect((spec.inputSchema.properties as any).product).toBeUndefined();
});

it('search_products uses RealDose fuzzy form matching and 1-5 score scale', () => {
  const spec = TOOL_SPECS.find(s => s.name === 'search_products')!;
  const properties = spec.inputSchema.properties as any;
  expect(properties.form).toMatchObject({ type: 'string' });
  expect(properties.form.enum).toBeUndefined();
  expect(properties.min_score).toMatchObject({ type: 'number', minimum: 1, maximum: 5 });
});

it('show_product_recommendations requires id and verdict refs plus heading and reasoning', () => {
  const spec = TOOL_SPECS.find(s => s.name === 'show_product_recommendations')!;
  const products = (spec.inputSchema.properties as any).products;
  expect(products.minItems).toBe(1);
  expect(products.maxItems).toBe(3);
  expect(products.items.required).toEqual(['id', 'verdict']);
  expect(spec.inputSchema.required).toEqual(['heading', 'products', 'reasoning']);
});

it('show_multiple_choice_questions requires title and questions for the RealDose human-input tool', () => {
  const spec = TOOL_SPECS.find(s => s.name === 'show_multiple_choice_questions')!;
  expect(spec.inputSchema.required).toEqual(['title', 'questions']);
});

it('show_product_comparison requires products and verdict for the RealDose renderer', () => {
  const spec = TOOL_SPECS.find(s => s.name === 'show_product_comparison')!;
  expect(spec.inputSchema.required).toEqual(['products', 'verdict']);
});
```

- [x] **Step 2: Run test to verify failure**

Run: `pnpm test tests/llm/tool_specs.test.ts`

Expected: FAIL before implementation because constants still include `probiotics`, sort keys still use old names, `show_product_detail` requires `product`, search form/score filters are stale, and render tool required fields are too loose.

- [x] **Step 3: Implement minimal contract changes**

Update `src/llm/constants.ts` and `src/llm/tool_specs.ts` so the tests pass while preserving the existing 15-tool inventory.

- [x] **Step 4: Run focused test**

Run: `pnpm test tests/llm/tool_specs.test.ts`

Expected: PASS.

---

### Task 2: `chat_meta` Frame Contract

**Files:**
- Modify: `src/wire/frames.ts`
- Modify: `tests/wire-frames.test.ts`

- [x] **Step 1: Write failing test**

Add:

```ts
it('serializes chat_meta for RealDose fork-on-mutate handoff', () => {
  const out = buildServerFrame({
    type: 'chat_meta',
    chat_id: '33333333-3333-4333-8333-333333333333',
  });
  expect(JSON.parse(out)).toEqual({
    type: 'chat_meta',
    chat_id: '33333333-3333-4333-8333-333333333333',
  });
});
```

- [x] **Step 2: Run test to verify failure**

Run: `pnpm test tests/wire-frames.test.ts`

Expected: TypeScript/test failure because `ServerFrame` does not include `chat_meta`.

- [x] **Step 3: Add frame type**

Add `{ type: 'chat_meta'; chat_id: string; version?: number; title?: string | null }` to the `ServerFrame` union in `src/wire/frames.ts`.

- [x] **Step 4: Run focused test**

Run: `pnpm test tests/wire-frames.test.ts`

Expected: PASS.

---

### Task 3: Verification

**Files:**
- No new files.

- [x] **Step 1: Run focused suite**

Run: `pnpm test tests/llm/tool_specs.test.ts tests/wire-frames.test.ts`

Expected: PASS.

- [x] **Step 2: Run typecheck**

Run: `pnpm typecheck`

Expected: PASS.

- [x] **Step 3: Flag remaining spec changes**

Report these to the user:

- The RealDose 2026-05-09 rewrite spec path is missing locally.
- The draft backend agent-realignment spec should remove Worker-owned D1/KV product catalog scope for V1 unless a separate catalog-sync plan exists.
- The draft backend spec should use RealDose `show_*` render tools, not `display_products` or `edit_goals_ui`.
- The draft backend spec should add `chat_meta` pre-stream fork behavior for `temp-` shared chats.
- Any `state_diff` frame should be debugger/log-only unless privacy review approves sending full chat state to browsers.
