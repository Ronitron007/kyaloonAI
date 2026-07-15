# Unified Product Rendering — Design

**Date:** 2026-06-03
**Status:** Design — approved direction in brainstorming, pending spec review
**Builds on / refines:** `docs/superpowers/specs/2026-05-28-tool-v2-token-efficiency-design.md` (the `render_products` sketch)

## Goal

Collapse the four inconsistent product-display tools into **one tool (`render_products`) backed by one adaptive component**, shaped so the model uses it reliably for any product talk — and so a product card appears **fast** instead of after a silent generation gap. Consolidation and latency are the same problem: a smaller, uniform tool both reduces model confusion and shrinks the blocking payload.

## Background — the two problems (both confirmed by audit)

### Problem 1: four overlapping tools, four hand-rolled cards
- Worker tools: `show_product_recommendations`, `show_product_detail`, `show_product_comparison`, `show_supplement_suggestions` (`src/llm/tool_specs.ts`).
- Frontend (`/Users/rohanmalik/RealDose/web`): `ChatProductRecommendations` (→ `ChatProductCard`), `ChatProductDetail` (inline `DetailCard`+`CalibratedMeter`), `ChatProductComparison` (inline `ComparisonCard`), `SupplementSuggestions` (→ canonical `ProductCard`). **Four product-card treatments, ~zero shared code**, each re-deriving the same score/price/buy/FAIL/badge logic from the same helpers (`scoreColor`, `formatPrice`, `buildChatBuyAction`, `EarnedBadge`, `optimizeAmazonImage`).
- **Inconsistent contracts:** recommendations/detail pass **IDs** (frontend hydrates via `api.productChatContext(id)`); comparison **inlines full product objects**. The model must remember which convention each tool uses AND pick among four near-duplicates → mis-use.

### Problem 2: the silent render gap
`consumeStream` (`src/llm/stream.ts`) streams **text** live as `delta` frames (109–117) but **accumulates tool_calls silently** (119–130); the complete `tool_use` block is emitted only at `finish_reason` (152–172 → `tool_loop` emit). Timeline:

```
text deltas (visible) → [model types the entire tool_call JSON: SILENT] → tool_use frame → mount → fetch-by-id (spinner) → card
                        └──────────────── blank screen ────────────────┘                  └── 2nd gap ──┘
```

The frontend cannot even show a skeleton during the blank window — it has no signal a card is coming until the whole tool_use is generated. The gap length = the tool_use payload size, and `highlights` (structured, generative per-product breakdowns) is the heaviest, slowest contributor.

## Design

### 1. One tool: `render_products`

Replaces `show_product_recommendations` / `_detail` / `_comparison`. (`show_supplement_suggestions` stays separate — it's the *no-products category fallback*, keyed by category slug, a different data model.)

```ts
render_products({
  heading?: string,                 // short — see latency model
  products: Array<{                 // 1–5
    id: string,                     // ALWAYS an id — frontend hydrates (kills the comparison "inline objects" inconsistency)
    verdict?: string,               // one-line advisor note (recommend/compare)
    highlights?: Array<{            // detail emphasis ONLY (see latency model); the gap-inflator
      label: string, note: string,
      score?: number, max?: number, value?: string,
    }>,
  }>,
  layout?: 'auto' | 'stack' | 'detail' | 'compare',   // default 'auto'
  note?: string,                    // optional closing line
})
```

- **Always ids.** The card's substance (name, price, scores, image) comes from the existing `productChatContext(id)` fetch, not the model — so the model never re-types product data, and comparison stops inlining objects.
- **`layout:'auto'`** (default): the component infers — 1 product → detail hero; 2–3 → side-by-side; verdicts present → ranked stack. The model sets `layout` only to force a view. Minimal decision for the model.
- **`verdict`** is the cheap per-product copy. **`highlights`** is reserved for single-product `detail` (see §5) because it is the expensive, gap-inflating field.

### 2. One adaptive component

- Consolidate the four chat cards onto the **canonical `ProductCard`** (`/Users/rohanmalik/RealDose/web/src/components/ProductCard.tsx`) — it already has variants and uses the `ui/*` design-system primitives. Add `comparison` and `detail` variants (the score-meter). **Retire** `ChatProductCard`, the inline `DetailCard`, the inline `ComparisonCard`.
- A `<ChatProducts layout products>` container picks the layout (stack / single hero / side-by-side) and renders N `ProductCard`s, reusing the shared leaves (`EarnedBadge`, `scoreColor`, `formatPrice`, `buildChatBuyAction`, `optimizeAmazonImage`).

### 3. Uniform hydration
- Every layout fetches by id via `api.productChatContext(id)` (comparison stops inlining). Add **request dedup/caching** to `useFetch` (or a batch `productChatContext(ids[])`) so N cards ≠ N identical calls.

### 4. Latency model — A+C (one LLM turn, no extra call)

**A — skeleton-on-start.** `src/llm/stream.ts` emits a new live-only `tool_use_start {tool_use_id, name}` frame the instant a **display** tool name is seen in the first tool_call delta, gated by `isDisplayEffectTool(name)` (internal tools must never stream their args — known leak class). The frontend mounts `<ChatProducts>` with **skeleton cards immediately**, filling the blank window. The complete `tool_use` frame still closes it; deltas are live-only (persistence/replay unchanged, exactly like text `delta` vs `block_end`).

**C — keep the blocking payload tiny.** Blocking model output = **ids + one-line `verdict`** per product; `highlights` reserved for `detail`. The card's data comes from the fetch (id), so the model's serial generation is small → short gap, then the fetch + verdict land.

**Why not E (reorder) or B (progressive parse) now:** within one assistant turn the model generates **reasoning → text → tool_calls**, then ends — you cannot emit a tool_call then more text in the same turn (`stream.ts` shape; `tool_loop` ends on display). So **E ("cards first, then narrate") is physically a second LLM call**, and **B (stream partial tool_use, incremental client parse)** needs new frames on every hop + a tolerant JSON parser + the proxy-topology dependency below. A+C delivers ~85% of the felt improvement in one call with no new parser. **B and E are named phase-2 upgrades**, not throwaways — same architecture extended.

### 5. Prompt
- Replace the per-shape tool wiring (anatomies 02/03/07 referencing `show_product_*`) with one rule: *"To show any product(s), call `render_products` with their ids + a one-line `verdict` each; set `layout` only to force compare/detail."*
- **Short headline** before `render_products` (not a long pre-amble) — the reasoning lives in the per-card `verdict`s. `highlights` only on single-product `detail` turns.

### 6. Display-tool terminal policy (terminal-by-default, relaxable)

Today every display-effect tool ends the turn (`tool_loop.ts:241–246`). Unlike proxy-data/human-input (which pause for a *required* result), display tools are fire-and-forget — terminating is a **choice**, made for latency (no wasted post-render iteration) and a clean "gather → render → done" shape. It blocks only post-render content (Option E narration; card-then-follow-up MCQ), which costs a second LLM turn anyway.

**Decision:** keep **terminal-by-default**; **refactor the terminal branch so "continue after a display tool" is a single-policy flip.** This makes E / follow-up MCQs a localized, deliberate change rather than an architectural assumption. Also fix the brittle edge where a message mixing a display tool with another external/internal tool **silently drops the display** (`tool_loop.ts:220–246`): the consolidated handling should render the display even when paired, or explicitly reject the mix.

## Pipeline surfaces — resolved topology (audited 2026-06-03)

**3-hop proxied:** browser → `wss://<proxy>/api/chat/ws` → `wss://<worker>/chat` → ChatDO. Every frame transits the RealDose/api Fastify proxy (`src/routes/chat-worker-ws.ts`). But the surface split is favorable — Worker + frontend heavy, proxy nearly free:

- **kyaloonAI (Worker) — bulk #1.** `render_products` tool spec + dispatch; the `tool_use_start` start-frame in `stream.ts`; prompt; the display-terminal loop policy.
- **RealDose/web (frontend) — bulk #2.** The `tool_use → {type:'render', component, input}` transform lives **here**, not the proxy (`src/lib/chat/stream/worker-frames.ts:113–125`). Work: handle `tool_use_start` in `workerFrameToEvent` (today it returns `null` for unknown frames → would silently drop the skeleton signal); add `render_products` dispatch (`RENDER_TOOL_MAP` in `history-decode.ts` + `ChatProvider`/`ChatPanel`); build `<ChatProducts>` + skeleton + consolidate onto canonical `ProductCard`.
- **RealDose/api (proxy) — nearly free.** `handleWorkerFrame` is **default-passthrough** (`src/chat/workerProxy.ts:309–312`): any non-`tool_use` frame is forwarded verbatim, so **`tool_use_start` relays with ZERO proxy changes**. The one proxy edit is adding `'render_products'` to `WORKER_DISPLAY_ONLY_TOOLS` (`workerProxy.ts:54–61`) so it classifies as `ui_effect` (gets the render-ack, silences a warning) — and even that is optional (the `unknown` lane still forwards). Render frames are **not** hydrated in the proxy (it forwards ids; frontend fetches `productChatContext`), so ids-first needs no proxy hydration. (The data executors `search_products`/`get_product_detail`/`compare_products` DO run in the proxy — `src/tools/executors.ts` — but that's the data-retrieval lane, not the render path.)

## Migration (phased)

1. **Worker** — add `render_products` spec + dispatch + the `tool_use_start` frame + prompt; alias the old four display tools during migration (keep them working).
2. **Frontend** — `<ChatProducts>` + canonical-`ProductCard` consolidation + skeleton on `tool_use_start` + `RENDER_TOOL_MAP` entry; retire the three bespoke cards.
3. **Proxy** — add `'render_products'` to `WORKER_DISPLAY_ONLY_TOOLS` (one line; `tool_use_start` already relays via default-passthrough; no hydration change).
4. Flip the prompt to prefer `render_products`; **remove the v1 display tools** once deployed clients support v2.

## Non-goals / future phases
- **Option B** (progressive token-by-token card population) — phase 2; needs partial-JSON streaming on every hop.
- **Option E** (rich post-card narration) — phase 2; enabled by the display-terminal policy flip, costs a second LLM turn.
- `show_supplement_suggestions` stays separate (category fallback).
- Server-side hydration of the render frame (kills the 2nd fetch gap) — possible later optimization (Option D).

## Testing
- Worker: `render_products` spec shape (ids-first, layout enum, caps); `stream.ts` emits `tool_use_start` for display tools and **not** for internal tools; the complete `tool_use` still closes; replay unchanged.
- Prompt: assert the single product-render rule replaces the per-shape `show_product_*` wiring.
- Frontend: `tool_use_start` mounts a skeleton; complete frame hydrates; one component renders all three layouts; comparison no longer inlines objects.

## Open questions (concise)
- ~~Proxy in the streaming path or auth-only?~~ **Resolved (2026-06-03):** 3-hop proxied, default-passthrough — `tool_use_start` is a free relay; transform is frontend-side; proxy work ≈ 1 line.
- `highlights` on `compare` too, or strictly `detail`? (audit shows comparison already renders a dimension map — could reuse `highlights[]`).
- Fold `show_supplement_suggestions` into a `render_products` `mode:'category'` later, or keep permanently separate?
- Batch `productChatContext(ids[])` endpoint, or per-id fetch + client dedup?
