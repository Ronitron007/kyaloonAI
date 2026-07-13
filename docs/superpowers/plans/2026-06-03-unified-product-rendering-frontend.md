# Unified Product Rendering — Frontend Plan (Phase 2a)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.
> **Target repo: `/Users/rohanmalik/RealDose/web`** (+ one mirror edit in `/Users/rohanmalik/RealDose/api`). NOT kyaloonAI.

**Goal:** Wire the Worker's new `render_products` tool and `tool_use_start` skeleton frame end-to-end in the chat UI: a skeleton appears the instant the tool starts, then finalizes in place into product cards — the felt latency win.

**Architecture:** A new `render_start` stream event (decoded from the Worker `tool_use_start` frame) pushes a skeleton `tool_use` message; the existing `render` event (from the complete `tool_use`) is changed to **finalize that skeleton in place by `tool_use_id` upsert** (today it always appends → would duplicate). A new `<ChatProducts>` component renders the skeleton vs. the real cards, reusing the existing `ChatProductCard` + `productChatContext(id)` fetch pattern.

**Tech Stack:** Next.js, React, TypeScript, Vitest 3.1 + jsdom + @testing-library/react. Test command: `npm run test` (= `vitest run`).

**Spec:** `docs/superpowers/specs/2026-06-03-unified-product-rendering-design.md` (in kyaloonAI). **Depends on:** the Worker slice (`render_products` tool + `tool_use_start` frame) — already landed on `rohan/unified-product-rendering`.

---

## Scope

**Phase 2a (this plan):** end-to-end `render_products` + `tool_use_start` skeleton, **reusing the existing `ChatProductCard`** (rendered as a stack for all layouts). Delivers the latency win + unified rendering.

**Out of scope → Phase 2b (follow-on cleanup plan):** consolidate the four bespoke cards (`ChatProductCard`, inline `DetailCard`, inline `ComparisonCard`, canonical `ProductCard`) into one adaptive card with `detail`/`compare` variants. 2a renders every `render_products` layout as a `ChatProductCard` stack; 2b adds the proper detail/compare visuals. Also out of scope: removing the v1 `show_product_*` tools (Worker prompt-flip phase), and `show_supplement_suggestions`.

## File Structure

| File | Change |
|---|---|
| `web/src/lib/chat/stream/events.ts` + `api/src/chat/stream/events.ts` | Add `RenderStartEvent` to the `ChatStreamEvent` union (both — CI diffs them). |
| `web/src/lib/chat/stream/worker-frames.ts` | Decode `tool_use_start` frame → `render_start` event. |
| `web/src/lib/chat/stream/__tests__/worker-frames.test.ts` | Test the new decode case. |
| `web/src/lib/chat-types.ts` | Add `ProductRenderContent` interface + to `ToolUseContent` union. |
| `web/src/lib/chat/history-decode.ts` | Add `render_products → 'product_render'` to `RENDER_TOOL_MAP`. |
| `web/src/components/chat/ChatProvider.tsx` | Add `case 'render_start'`; change `case 'render'` to upsert by `tool_use_id`. |
| `web/src/components/chat/__tests__/ChatProvider.test.tsx` | Test render_start → skeleton → render → finalized (no duplicate). |
| `web/src/components/chat/ChatProducts.tsx` | **Create** — skeleton vs. card-stack renderer. |
| `web/src/components/chat/ChatPanel.tsx` | Add `case 'product_render'` → `<ChatProducts>` + import. |
| `web/src/components/chat/__tests__/ChatProducts.test.tsx` | **Create** — skeleton + rendered states. |

---

## Task 1: `render_start` event + frame decode

**Files:**
- Modify: `web/src/lib/chat/stream/events.ts`, `api/src/chat/stream/events.ts`
- Modify: `web/src/lib/chat/stream/worker-frames.ts`
- Modify: `web/src/lib/chat/stream/__tests__/worker-frames.test.ts`

- [ ] **Step 1: Write the failing decode test**

In `web/src/lib/chat/stream/__tests__/worker-frames.test.ts`, add (follow the existing `workerFrameToEvent` in/out convention in that file):
```ts
  it('decodes a tool_use_start frame into a render_start event', () => {
    expect(workerFrameToEvent({ type: 'tool_use_start', seq: 2, tool_use_id: 'rp-1', name: 'render_products' }))
      .toEqual({ type: 'render_start', tool_use_id: 'rp-1', component: 'render_products' });
  });

  it('rejects a tool_use_start frame missing fields', () => {
    expect(workerFrameToEvent({ type: 'tool_use_start', seq: 2, tool_use_id: 'rp-1' })).toBeNull();
  });
```

- [ ] **Step 2: Run to verify FAIL**

Run: `cd /Users/rohanmalik/RealDose/web && npx vitest run src/lib/chat/stream/__tests__/worker-frames.test.ts`
Expected: FAIL — `workerFrameToEvent` returns `null` for `tool_use_start` (unknown type → line 205).

- [ ] **Step 3: Add the `RenderStartEvent` type (both mirror files)**

In **both** `web/src/lib/chat/stream/events.ts` AND `api/src/chat/stream/events.ts`, add to the `ChatStreamEvent` union (after `| RenderEvent`):
```ts
  | RenderStartEvent
```
and add the interface (after the `RenderEvent` interface):
```ts
/** Emitted the instant a display/render tool's name is seen, before its args finish
 *  streaming. Frontend mounts a skeleton, finalized in place by the matching RenderEvent. */
export interface RenderStartEvent {
  type: 'render_start'
  tool_use_id: string
  component: string
}
```

- [ ] **Step 4: Decode the frame in `worker-frames.ts`**

In `web/src/lib/chat/stream/worker-frames.ts`, add this block immediately before the `if (f.type === 'tool_use') {` block (~line 113):
```ts
  if (f.type === 'tool_use_start' && typeof f.tool_use_id === 'string' && typeof f.name === 'string') {
    return { type: 'render_start', tool_use_id: f.tool_use_id, component: f.name }
  }
```

- [ ] **Step 5: Run to verify PASS**

Run: `cd /Users/rohanmalik/RealDose/web && npx vitest run src/lib/chat/stream/__tests__/worker-frames.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
cd /Users/rohanmalik/RealDose/web
git add src/lib/chat/stream/events.ts src/lib/chat/stream/worker-frames.ts src/lib/chat/stream/__tests__/worker-frames.test.ts ../api/src/chat/stream/events.ts
git commit -m "feat(chat): decode tool_use_start into render_start stream event"
```

---

## Task 2: Skeleton message + finalize-by-upsert

**Files:**
- Modify: `web/src/lib/chat-types.ts`
- Modify: `web/src/lib/chat/history-decode.ts`
- Modify: `web/src/components/chat/ChatProvider.tsx`
- Modify: `web/src/components/chat/__tests__/ChatProvider.test.tsx`

- [ ] **Step 1: Add the content type**

In `web/src/lib/chat-types.ts`, add (reusing the existing `ProductHighlight` interface):
```ts
export interface ProductRenderRef {
  id: string
  verdict?: string
  highlights?: ProductHighlight[]
}

export interface ProductRenderContent {
  tool_type: 'product_render'
  tool_use_id: string
  heading?: string
  products: ProductRenderRef[]
  layout?: 'auto' | 'stack' | 'detail' | 'compare'
  note?: string
  /** true while the tool_call is still streaming (skeleton); cleared on finalize. */
  streaming?: boolean
}
```
and add `| ProductRenderContent` to the `ToolUseContent` union.

- [ ] **Step 2: Map the render tool name**

In `web/src/lib/chat/history-decode.ts`, add to `RENDER_TOOL_MAP`:
```ts
  render_products: 'product_render',
```

- [ ] **Step 3: Write the failing reducer test**

In `web/src/components/chat/__tests__/ChatProvider.test.tsx`, add (mirror the existing "appends a render event as a tool_use message" test at line 129):
```ts
  it('render_start shows a skeleton, render finalizes it in place (no duplicate)', async () => {
    vi.spyOn(chatApi, 'getSession').mockReturnValue(makeFakeSession([
      { type: 'chat_meta', chat_id: 'c1', version: 0, title: 'x' },
      { type: 'render_start', tool_use_id: 'rp-1', component: 'render_products' },
      { type: 'render', tool_use_id: 'rp-1', component: 'render_products',
        input: { heading: 'Picks', products: [{ id: 'p1', verdict: 'solid' }], layout: 'auto' } },
      { type: 'done', version: 1 },
    ]))

    const { result } = renderHook(() => useChatContext(), { wrapper })
    await act(async () => { await result.current.sendMessage('find magnesium') })

    await waitFor(() => {
      const toolUses = getMessages(result).filter(m => m.role === 'tool_use')
      expect(toolUses).toHaveLength(1)                                  // upsert, not duplicate
      const c = toolUses[0]!.content as any
      expect(c.tool_type).toBe('product_render')
      expect(c.streaming).toBeFalsy()                                  // finalized
      expect(c.products).toEqual([{ id: 'p1', verdict: 'solid' }])
    })
  })
```

- [ ] **Step 4: Run to verify FAIL**

Run: `cd /Users/rohanmalik/RealDose/web && npx vitest run src/components/chat/__tests__/ChatProvider.test.tsx -t "render_start"`
Expected: FAIL — `render_start` has no reducer case (skeleton not created) and `render` always appends (would be 2 messages once render_start is handled).

- [ ] **Step 5: Add the reducer cases**

In `web/src/components/chat/ChatProvider.tsx`, add a `case 'render_start'` and replace the existing `case 'render'` block (lines 93–105) with:
```ts
    case 'render_start': {
      next = closeOpenReasoning(next, turnId, now)
      const tool_type = RENDER_TOOL_MAP[event.component] ?? event.component
      return { ...next, messages: [...next.messages, {
        id: localId(),
        role: 'tool_use' as const,
        content: { tool_type, tool_use_id: event.tool_use_id, products: [], streaming: true } as unknown as ToolUseContent,
        status: 'sent' as const,
        created_at: new Date().toISOString(),
        turn_id: turnId,
      }] }
    }
    case 'render': {
      next = closeOpenReasoning(next, turnId, now)
      const content = renderEventToToolUseContent(event)
      // Finalize a matching skeleton in place (by tool_use_id); otherwise append.
      const idx = next.messages.findIndex(
        (m) => m.role === 'tool_use' && typeof m.content !== 'string'
          && 'tool_use_id' in m.content && m.content.tool_use_id === event.tool_use_id,
      )
      const nextMessages = idx === -1
        ? [...next.messages, {
            id: localId(), role: 'tool_use' as const, content,
            status: 'sent' as const, created_at: new Date().toISOString(), turn_id: turnId,
          }]
        : next.messages.map((m, i) => i === idx ? { ...m, content } : m)
      const nextPendingToolUseId = event.component === 'show_multiple_choice_questions' ? event.tool_use_id : next.pendingToolUseId
      return { ...next, messages: nextMessages, pendingToolUseId: nextPendingToolUseId }
    }
```
(The `idx === -1` append branch preserves today's behavior for the v1 `show_product_*` tools, which emit no `render_start`.)

- [ ] **Step 6: Run to verify PASS**

Run: `cd /Users/rohanmalik/RealDose/web && npx vitest run src/components/chat/__tests__/ChatProvider.test.tsx`
Expected: PASS (the new test + all existing render/provider tests — the upsert is backward-compatible).

- [ ] **Step 7: Commit**

```bash
cd /Users/rohanmalik/RealDose/web
git add src/lib/chat-types.ts src/lib/chat/history-decode.ts src/components/chat/ChatProvider.tsx src/components/chat/__tests__/ChatProvider.test.tsx
git commit -m "feat(chat): render_products skeleton message + finalize-by-tool_use_id upsert"
```

---

## Task 3: `<ChatProducts>` component + dispatch

**Files:**
- Create: `web/src/components/chat/ChatProducts.tsx`
- Modify: `web/src/components/chat/ChatPanel.tsx`
- Create: `web/src/components/chat/__tests__/ChatProducts.test.tsx`

- [ ] **Step 1: Write the failing component test**

Create `web/src/components/chat/__tests__/ChatProducts.test.tsx` (mirror the `ChatMessageGroup.test.tsx` convention; mock `useFetch` so cards resolve):
```tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ChatProducts } from '../ChatProducts'
import type { ProductRenderContent } from '@/lib/chat-types'

vi.mock('@/hooks/use-fetch', () => ({
  useFetch: () => ({ data: {
    id: 'p1', product_name: 'Mg Glycinate', brand: 'Acme', final_score: 4.5,
    safety_status: 'PASS', quality_verification_status: null, image_url: null,
    category_slug: 'magnesium', primary_buy_link: { url: 'https://x', asin: 'A1', price_inr: 499 },
  }, loading: false, error: null }),
}))

const base = (over: Partial<ProductRenderContent>): ProductRenderContent => ({
  tool_type: 'product_render', tool_use_id: 't1', products: [], ...over,
})

describe('ChatProducts', () => {
  it('renders skeleton placeholders while streaming', () => {
    render(<ChatProducts content={base({ streaming: true })} chatId="c1" />)
    expect(document.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0)
  })

  it('renders a card per product when finalized', () => {
    render(<ChatProducts content={base({ products: [{ id: 'p1', verdict: 'solid' }] })} chatId="c1" />)
    expect(screen.getByText(/Glycinate/)).toBeInTheDocument()
  })
})
```

- [ ] **Step 2: Run to verify FAIL**

Run: `cd /Users/rohanmalik/RealDose/web && npx vitest run src/components/chat/__tests__/ChatProducts.test.tsx`
Expected: FAIL — `ChatProducts` does not exist.

- [ ] **Step 3: Create `<ChatProducts>`**

Create `web/src/components/chat/ChatProducts.tsx` (reuses `ChatProductCard` + the `productChatContext(id)` fetch pattern from `ChatProductRecommendations.tsx`; for 2a every layout renders as a card stack):
```tsx
import { useFetch } from '@/hooks/use-fetch'
import { api } from '@/lib/api'
import { ChatProductCard } from './ChatProductCard'
import type { ProductRenderContent, ProductRecommendation } from '@/lib/chat-types'
import type { ChatProductContext } from '@/lib/types'

function toRecommendation(ctx: ChatProductContext, verdict: string): ProductRecommendation {
  return {
    id: ctx.id,
    product_name: ctx.product_name,
    brand: ctx.brand,
    final_score: ctx.final_score,
    safety_status: ctx.safety_status,
    quality_verification_status: ctx.quality_verification_status,
    image_url: ctx.image_url,
    price_inr: ctx.primary_buy_link?.price_inr ?? null,
    asin: ctx.primary_buy_link?.asin ?? null,
    buy_url: ctx.primary_buy_link?.url ?? '',
    verdict,
    category_slug: ctx.category_slug,
  }
}

function FetchingCard({ productId, verdict, chatId, position, badge }: {
  productId: string; verdict: string; chatId: string | null; position: number;
  badge?: 'top-pick' | 'best-value'
}) {
  const { data, loading, error } = useFetch(() => api.productChatContext(productId), [productId])
  if (loading) return <div className="h-[120px] rounded-[8px] bg-muted/40 animate-pulse" />
  if (error || !data) return null
  return <ChatProductCard product={toRecommendation(data, verdict)} chatId={chatId} position={position} badge={badge} />
}

export function ChatProducts({ content, chatId }: { content: ProductRenderContent; chatId: string | null }) {
  if (content.streaming || content.products.length === 0) {
    // Skeleton: a small stack of pulse placeholders during tool_call generation.
    return (
      <div className="space-y-2">
        {content.heading && <div className="h-4 w-40 rounded bg-muted/40 animate-pulse" />}
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-[120px] rounded-[8px] bg-muted/40 animate-pulse" />
        ))}
      </div>
    )
  }

  return (
    <div className="space-y-2">
      {content.heading && (
        <p className="font-serif text-[15px] font-semibold text-foreground">{content.heading}</p>
      )}
      <div className="space-y-2">
        {content.products.map((p, index) => (
          <FetchingCard
            key={p.id}
            productId={p.id}
            verdict={p.verdict ?? ''}
            chatId={chatId}
            position={index}
            badge={index === 0 ? 'top-pick' : index === 1 ? 'best-value' : undefined}
          />
        ))}
      </div>
      {content.note && (
        <p className="text-[13px] text-muted-foreground italic">{content.note}</p>
      )}
    </div>
  )
}
```

- [ ] **Step 4: Dispatch it from `ChatPanel`**

In `web/src/components/chat/ChatPanel.tsx`: add the import alongside the other chat-component imports (~line 9):
```tsx
import { ChatProducts } from './ChatProducts'
```
and add a case in the `renderToolUse` switch (after `case 'product_comparison_inline':`):
```tsx
      case 'product_render':
        return <ChatProducts content={msg.content} chatId={activeChatId} />
```

- [ ] **Step 5: Run to verify PASS**

Run: `cd /Users/rohanmalik/RealDose/web && npx vitest run src/components/chat/__tests__/ChatProducts.test.tsx`
Expected: PASS (both states).

- [ ] **Step 6: Commit**

```bash
cd /Users/rohanmalik/RealDose/web
git add src/components/chat/ChatProducts.tsx src/components/chat/ChatPanel.tsx src/components/chat/__tests__/ChatProducts.test.tsx
git commit -m "feat(chat): ChatProducts component (skeleton + card stack) for render_products"
```

---

## Task 4: Full-suite verification

**Files:** Verify only.

- [ ] **Step 1: Type + build check**

Run: `cd /Users/rohanmalik/RealDose/web && npx tsc --noEmit`
Expected: exit 0. (If `api/src/chat/stream/events.ts` has its own typecheck, run it too — the mirror must compile.)

- [ ] **Step 2: Full frontend suite**

Run: `cd /Users/rohanmalik/RealDose/web && npm run test`
Expected: all pass (esp. the existing `ChatProvider.test.tsx` render tests — the upsert change is backward-compatible).

- [ ] **Step 3: Confirm the events mirror is byte-identical**

Run: `diff <(sed -n '/ChatStreamEvent/,$p' /Users/rohanmalik/RealDose/web/src/lib/chat/stream/events.ts) <(sed -n '/ChatStreamEvent/,$p' /Users/rohanmalik/RealDose/api/src/chat/stream/events.ts)`
Expected: no diff in the type shapes (both gained `RenderStartEvent`). The repo's CI diffs these; keep them in sync.

---

## Self-Review

**Spec coverage (frontend, phase 2a):** §Design 4-A skeleton (`tool_use_start` → `render_start` → skeleton message → finalize) → Tasks 1+2. §Design 2 adaptive component (2a: reuse `ChatProductCard` stack; 2b: full consolidation) → Task 3 + the Scope note. §Design 3 hydration (fetch-by-id, reused) → Task 3 `FetchingCard`. `render_products` history replay → Task 2 Step 2 (`RENDER_TOOL_MAP`). The duplicate-card hazard the gather flagged → Task 2 Step 5 (upsert).

**Placeholder scan:** none — exact files, exact code, exact commands. The proxy `WORKER_DISPLAY_ONLY_TOOLS` one-liner (`api/src/chat/workerProxy.ts:54`) is a separate trivial follow-on, noted in the spec migration, not duplicated here.

**Type consistency:** `RenderStartEvent` fields (`type, tool_use_id, component`) match across events.ts (Task 1 Step 3), the decode (Task 1 Step 4), and the reducer cases (Task 2 Step 5). `ProductRenderContent` shape (`tool_type:'product_render', tool_use_id, heading?, products[], layout?, note?, streaming?`) is identical across chat-types (Task 2 Step 1), the reducer skeleton (Task 2 Step 5), `<ChatProducts>` props (Task 3 Step 3), and the tests. `RENDER_TOOL_MAP['render_products'] = 'product_render'` (Task 2 Step 2) is the value the `case 'product_render'` dispatch (Task 3 Step 4) keys on. `ChatProductCard` props (`product, chatId, position, badge`) and `ChatProductContext` field access match the verbatim source.

> **Note (cross-repo grounding):** every edit anchor above is quoted from the live RealDose/web + api code as of 2026-06-03. The executor should still confirm line context before applying (files drift).
