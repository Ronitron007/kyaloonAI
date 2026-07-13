# Unified Product Rendering — Worker Slice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the consolidated `render_products` display tool and a `tool_use_start` skeleton frame to the kyaloonAI Worker — the foundation of the unified product-rendering design.

**Architecture:** `render_products` is a single `display_effect` capability (ids-first contract); registering it auto-classifies it (`DISPLAY_EFFECT_TOOL_NAMES`) so the existing `displayUses` loop path renders it with no new dispatch code. `tool_use_start` is a new live-only server frame emitted from `consumeStream` the instant a display tool's name is seen (gated by `isDisplayEffectTool`, so internal tools never leak), letting the UI show a skeleton during the otherwise-silent tool_call generation.

**Tech Stack:** TypeScript, Cloudflare Workers + Durable Objects, Vitest (`@cloudflare/vitest-pool-workers`), pnpm.

**Spec:** `docs/superpowers/specs/2026-06-03-unified-product-rendering-design.md`

---

## Scope

**This plan = the kyaloonAI Worker slice only.** It is independently testable here. Explicitly **out of scope** (separate plans, separate repos):
- **Frontend** (`RealDose/web`): `<ChatProducts>` component, `tool_use_start` handling in `worker-frames.ts`, `render_products` dispatch, skeleton, consolidation onto canonical `ProductCard`. (The bulk of the UI work — its own plan.)
- **Proxy** (`RealDose/api`): one-line add of `'render_products'` to `WORKER_DISPLAY_ONLY_TOOLS`. (`tool_use_start` already relays via default-passthrough.)
- **Prompt flip** to prefer `render_products`, and **removal of the v1 display tools** — deferred until the frontend handles `render_products` (do NOT flip the prompt in this slice; the model stays steered to the existing tools).
- **Phase-2** (Option B progressive parse, Option E post-card narration, the display-terminal refactor) — not built here; the loop stays terminal-by-default.

**Migration safety:** registering `render_products` puts it in the live tool list, but with the prompt unchanged the model is steered to the v1 tools and will rarely call it. The go-live switch is the (later) prompt flip, gated on the frontend landing.

## File Structure

| File | Change |
|---|---|
| `src/llm/tool_specs.ts` | Add the `render_products` `CapabilityDefinition` to `FRONTEND_DISPLAY_SPECS` (auto-classified, auto-dispatched). |
| `tests/llm/tool_specs.test.ts` | Update 4 registry-count/set assertions; add a `render_products` shape test. |
| `src/wire/frames.ts` | Add `tool_use_start` to the `ServerFrame` union. |
| `src/llm/stream.ts` | Emit `tool_use_start` once per display tool when its name is first seen. |
| `tests/llm/stream.test.ts` | **Create** — unit tests for `tool_use_start` emission (display yes, internal no, once). |

**Invariants:** strict TS (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, no `any` in source); `pnpm typecheck` + `pnpm test` green before each commit; branch is `rohan/unified-product-rendering`.

---

## Task 1: Add the `render_products` tool spec

**Files:**
- Modify: `tests/llm/tool_specs.test.ts`
- Modify: `src/llm/tool_specs.ts`

- [ ] **Step 1: Update the registry assertions + add the shape test (write the failing tests)**

In `tests/llm/tool_specs.test.ts`:

(a) In `it('FRONTEND_TOOL_NAMES has 8 entries (3 search + 5 display)', ...)` change the title and set to include `render_products`:
```ts
  it('FRONTEND_TOOL_NAMES has 9 entries (3 search + 6 display)', () => {
    expect(FRONTEND_TOOL_NAMES).toEqual(new Set([
      'search_products', 'get_product_detail', 'compare_products',
      'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
      'show_supplement_suggestions', 'render_products', 'show_multiple_choice_questions',
    ]));
  });
```

(b) In `it('INTERNAL + FRONTEND partition the full set', ...)` change `expect(all.size).toBe(12);` → `expect(all.size).toBe(13);`

(c) In `it('generates the model-visible tool specs from capability definitions', ...)` change `expect(CAPABILITY_DEFINITIONS).toHaveLength(14);` → `expect(CAPABILITY_DEFINITIONS).toHaveLength(15);`

(d) In `it('classifies proxy data, display, and human-input tools separately', ...)` add `render_products` to the `DISPLAY_EFFECT_TOOL_NAMES` set:
```ts
    expect(DISPLAY_EFFECT_TOOL_NAMES).toEqual(new Set([
      'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
      'show_supplement_suggestions', 'render_products',
    ]));
```

(e) Add a new shape test (place it right after the `show_multiple_choice_questions caps questions at 4 per turn` test):
```ts
  it('render_products is an ids-first display tool capped at 5 products', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'render_products')!;
    expect(spec).toBeDefined();
    expect(DISPLAY_EFFECT_TOOL_NAMES.has('render_products')).toBe(true);
    expect(spec.inputSchema.required).toEqual(['products']);

    const products = (spec.inputSchema.properties as any).products;
    expect(products.minItems).toBe(1);
    expect(products.maxItems).toBe(5);
    expect(products.items.required).toEqual(['id']);

    const layout = (spec.inputSchema.properties as any).layout;
    expect(layout.enum).toEqual(['auto', 'stack', 'detail', 'compare']);
  });
```

- [ ] **Step 2: Run the tests to verify they FAIL**

Run: `pnpm vitest run tests/llm/tool_specs.test.ts`
Expected: FAIL — `render_products` is not in the registry (the count/set assertions mismatch; `TOOL_SPECS.find(...)` is undefined).

- [ ] **Step 3: Add the `render_products` capability**

In `src/llm/tool_specs.ts`, insert as the **first element** of `FRONTEND_DISPLAY_SPECS` (immediately after `const FRONTEND_DISPLAY_SPECS: CapabilityDefinition[] = [`):

```ts
  {
    name: 'render_products',
    kind: 'display_effect',
    executor: 'frontend',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description:
      'Show one or more products as cards. Emit product IDs (from a prior search_products ' +
      'or get_product_detail result) plus a one-line `verdict` each; the frontend fetches the ' +
      'card data — never inline product objects. Use `layout` only to force a view (default ' +
      'auto: 1 product = detail, 2-3 = side-by-side). Use `highlights` only for a single-product ' +
      'detail card. The tool call IS the product UI — never list products in prose.',
    inputSchema: {
      type: 'object',
      properties: {
        heading: { type: 'string', description: 'Short headline shown above the cards.' },
        products: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1, description: 'Product UUID from a prior search/detail result.' },
              verdict: { type: 'string', description: 'One-line advisor note for this product.' },
              highlights: {
                type: 'array',
                minItems: 1,
                maxItems: 4,
                description: 'Detail-card emphasis (single-product detail only).',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    note: { type: 'string' },
                    score: { type: 'number' },
                    max: { type: 'number' },
                    value: { type: 'string' },
                  },
                  required: ['label', 'note'],
                },
              },
            },
            required: ['id'],
          },
        },
        layout: {
          type: 'string',
          enum: ['auto', 'stack', 'detail', 'compare'],
          description: 'Layout hint; default auto.',
        },
        note: { type: 'string', description: 'Optional closing line.' },
      },
      required: ['products'],
    },
  },
```

- [ ] **Step 4: Run the tests to verify they PASS**

Run: `pnpm vitest run tests/llm/tool_specs.test.ts`
Expected: PASS (all registry assertions + the new shape test). If `system_prompt.test.ts`'s registry-drift guard runs, it stays green — the prompt is unchanged and only references existing tools.

- [ ] **Step 5: Typecheck + commit**

Run: `pnpm typecheck` → exit 0.
```bash
git add src/llm/tool_specs.ts tests/llm/tool_specs.test.ts
git commit -m "feat(llm): add render_products display tool (ids-first, capped at 5)

Single consolidated product-display capability replacing show_product_*
in the unified-rendering design. Auto-classified as display_effect so the
existing loop renders it; prompt flip + frontend deferred.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 2: Emit `tool_use_start` skeleton frame

**Files:**
- Modify: `src/wire/frames.ts`
- Create: `tests/llm/stream.test.ts`
- Modify: `src/llm/stream.ts`

- [ ] **Step 1: Add the frame type**

In `src/wire/frames.ts`, add to the `ServerFrame` union (after the `tool_use` line at `:34`):
```ts
    | { type: 'tool_use_start'; seq: number; tool_use_id: string; name: string }
```
(`buildServerFrame` is a generic `JSON.stringify` — no change needed.)

- [ ] **Step 2: Write the failing emission tests**

Create `tests/llm/stream.test.ts`:
```ts
import { describe, it, expect } from 'vitest';
import { consumeStream, type StreamSink } from '../../src/llm/stream';
import type { ServerFrame } from '../../src/wire/frames';

function captureSink(frames: ServerFrame[]): StreamSink {
  let iterSeq = 2;
  return {
    emit(frame) { frames.push(frame); },
    get iterSeq() { return iterSeq; },
    setIterSeq(seq) { iterSeq = seq; },
  };
}

function sseStream(chunks: object[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

describe('consumeStream tool_use_start', () => {
  it('emits tool_use_start once when a display tool name is seen, then the full block', async () => {
    const frames: ServerFrame[] = [];
    const blocks = await consumeStream(sseStream([
      { choices: [{ delta: { tool_calls: [{ id: 'rp-1', type: 'function', index: 0,
        function: { name: 'render_products', arguments: '{"products":' } }] }, index: 0 }] },
      { choices: [{ delta: { tool_calls: [{ index: 0,
        function: { arguments: '[{"id":"p1"}]}' } }] }, finish_reason: 'tool_calls', index: 0 }] },
    ]), captureSink(frames), { iterSeq: 2 });

    const starts = frames.filter((f) => f.type === 'tool_use_start');
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: 'tool_use_start', tool_use_id: 'rp-1', name: 'render_products', seq: 2 });
    expect(blocks.some((b) => b.type === 'tool_use' && b.name === 'render_products')).toBe(true);
  });

  it('does NOT emit tool_use_start for internal tools', async () => {
    const frames: ServerFrame[] = [];
    await consumeStream(sseStream([
      { choices: [{ delta: { tool_calls: [{ id: 'gc-1', type: 'function', index: 0,
        function: { name: 'get_chat_state', arguments: '{}' } }] }, finish_reason: 'tool_calls', index: 0 }] },
    ]), captureSink(frames), { iterSeq: 2 });

    expect(frames.some((f) => f.type === 'tool_use_start')).toBe(false);
  });
});
```

- [ ] **Step 3: Run to verify FAIL**

Run: `pnpm vitest run tests/llm/stream.test.ts`
Expected: FAIL — the first test gets zero `tool_use_start` frames (not emitted yet).

- [ ] **Step 4: Emit the frame from `consumeStream`**

In `src/llm/stream.ts`:

(a) Add the import (alongside the other imports at the top):
```ts
import { isDisplayEffectTool } from './tool_specs';
```

(b) Add an accumulator next to `toolBuf` (after the `const toolBuf = new Map(...)` line, ~`:68`):
```ts
  const startedDisplayToolIds = new Set<string>();
```

(c) Replace the `if (delta?.tool_calls) { ... }` block (`:119–130`) with:
```ts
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

          // Skeleton signal: the instant a DISPLAY tool is identifiable, tell the client a
          // card is coming so it can render a skeleton during the (otherwise silent) args
          // generation. Gated to display tools — internal tool args must never leak.
          if (entry.id !== '' && isDisplayEffectTool(entry.name) && !startedDisplayToolIds.has(entry.id)) {
            startedDisplayToolIds.add(entry.id);
            sink.emit({ type: 'tool_use_start', seq: sink.iterSeq, tool_use_id: entry.id, name: entry.name });
          }
        }
      }
```

- [ ] **Step 5: Run to verify PASS**

Run: `pnpm vitest run tests/llm/stream.test.ts`
Expected: PASS (both tests).

- [ ] **Step 6: Typecheck + commit**

Run: `pnpm typecheck` → exit 0.
```bash
git add src/wire/frames.ts src/llm/stream.ts tests/llm/stream.test.ts
git commit -m "feat(llm): emit tool_use_start skeleton frame for display tools

Live-only frame emitted the instant a display tool's name is seen, so the
UI can show a skeleton during the silent tool_call generation. Gated by
isDisplayEffectTool (internal tools never leak). Replay/persistence
unchanged (the complete tool_use still closes the block).

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 3: Full-suite verification

**Files:** Verify only.

- [ ] **Step 1: Typecheck**

Run: `pnpm typecheck`
Expected: exit 0.

- [ ] **Step 2: Full suite**

Run: `pnpm test`
Expected: all test files pass. The `WebSocket peer disconnected` / `Binding AI needs to be run remotely` log lines are expected local noise — only the pass/fail tally matters.

- [ ] **Step 3: Confirm the model would render it via the existing loop (no new dispatch)**

Run: `grep -n "displayUses" src/llm/tool_loop.ts`
Expected: the existing `displayUses` branch (`if (internalUses.length === 0 && displayUses.length > 0)`) already emits any `display_effect` tool, including `render_products`. No dispatch code was added — confirm none was needed.

---

## Self-Review

**Spec coverage (Worker slice):** §Design 1 (`render_products` contract, ids-first, layout enum, highlights detail-only, cap 5) → Task 1. §Design 4-A (`tool_use_start` skeleton, gated to display tools, complete block still closes, replay unchanged) → Task 2. §Design 6 (display-terminal) → intentionally unchanged this slice (terminal-by-default already holds); refactor deferred to the E phase, noted in Scope. Frontend/proxy/prompt-flip → out of scope, named as follow-on plans. No Worker-slice requirement left unimplemented.

**Placeholder scan:** none — every step has exact code, exact commands, exact expected results.

**Type consistency:** `tool_use_start` fields (`seq, tool_use_id, name`) are identical in the frame type (Task 2 Step 1), the emission (Task 2 Step 4c), and the test assertions (Task 2 Step 2). `render_products` schema property names (`products/id/verdict/highlights/layout/heading/note`) are consistent between the spec (Task 1 Step 3) and the shape test (Task 1 Step 1e). `isDisplayEffectTool`/`DISPLAY_EFFECT_TOOL_NAMES` match the registry helpers in `tool_specs.ts:455,489`. Registry counts (13 TOOL_SPECS, 15 CAPABILITY_DEFINITIONS, 9 FRONTEND_TOOL_NAMES) are internally consistent (one new model-visible capability added).
