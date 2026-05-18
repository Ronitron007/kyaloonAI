# RAG V1 AI Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the V1 Cloudflare-native RAG baseline for facts and safety lookup without manual chunking.

**Architecture:** The local ingestion script prepares approved Markdown artifacts and never uploads whole V2 rubric files. The Worker binds directly to one shared AI Search instance (`supplement-rag`) used by `lookup_supplement_facts`, `lookup_safety`, and lightweight `/rag/*` debugging endpoints. `facts` and `safety` remain logical retrieval modes only. Retrieval tuning stays eval-driven; V1 relies on AI Search native chunking, hybrid retrieval, query rewrite, context expansion, and reranking.

**Tech Stack:** TypeScript, Cloudflare Workers, AI Search Worker bindings, Hono, Vitest, pnpm.

---

### Task 1: Corpus Upload Artifact Builder

**Files:**
- Create: `src/rag/ingest_artifacts.ts`
- Create: `tests/rag/ingest_artifacts.test.ts`
- Create: `scripts/rag-ingest.ts`

- [ ] **Step 1: Write failing tests**

Add tests that prove `extractMarkdownSection()` extracts only `## Evidence Landscape Brief`, `buildRagUploadArtifacts()` includes whole ailment/category/safety docs, and whole V2 rubric files are never emitted.

- [ ] **Step 2: Run tests to verify RED**

Run: `pnpm test -- tests/rag/ingest_artifacts.test.ts`
Expected: FAIL because `src/rag/ingest_artifacts.ts` does not exist.

- [ ] **Step 3: Implement artifact builder**

Create pure helpers:
- `extractMarkdownSection(markdown, heading)`
- `buildRagUploadArtifacts(inputs)`
- deterministic keys: `facts/ailments/<id>.md`, `facts/category-research/<file>.md`, `facts/rubric-evidence-brief/<id>.md`, `safety/<id>.md`

- [ ] **Step 4: Add CLI script**

Create `scripts/rag-ingest.ts` that reads repo + `REALDOSE_ROOT`, builds artifacts, supports `--dry-run`, and optionally POSTs artifacts to `RAG_UPLOAD_URL`.

- [ ] **Step 5: Run tests to verify GREEN**

Run: `pnpm test -- tests/rag/ingest_artifacts.test.ts`
Expected: PASS.

### Task 2: AI Search Wrapper

**Files:**
- Create: `src/rag/search.ts`
- Create: `tests/rag/search.test.ts`

- [ ] **Step 1: Write failing tests**

Test that `searchKB()` calls an AI Search instance with hybrid retrieval, query rewrite, reranking, context expansion, and normalizes chunk sources. Test that safety lookup query text includes supplement + condition hints.

- [ ] **Step 2: Run tests to verify RED**

Run: `pnpm test -- tests/rag/search.test.ts`
Expected: FAIL because `src/rag/search.ts` does not exist.

- [ ] **Step 3: Implement wrapper**

Create a binding-agnostic wrapper that accepts an `AiSearchInstance`-shaped object and returns normalized chunks/sources without depending on rich metadata.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `pnpm test -- tests/rag/search.test.ts`
Expected: PASS.

### Task 3: Worker Bindings And RAG Tools

**Files:**
- Modify: `wrangler.jsonc`
- Regenerate: `worker-configuration.d.ts`
- Modify: `src/internal_tools/rag.ts`
- Modify: `src/llm/tool_loop.ts`
- Modify: `tests/llm/tool_loop.test.ts`

- [ ] **Step 1: Write failing tests**

Update tool-loop tests so `lookup_supplement_facts` and `lookup_safety` call fake AI Search bindings and return normalized RAG payloads instead of Plan 4 stubs.

- [ ] **Step 2: Run tests to verify RED**

Run: `pnpm test -- tests/llm/tool_loop.test.ts`
Expected: FAIL because RAG tools still return Plan 4 stub text.

- [ ] **Step 3: Add bindings**

Add `AI_SEARCH_BINDING` to top-level, staging, and production `ai_search` arrays in `wrangler.jsonc`; run `pnpm types`.

- [ ] **Step 4: Implement tools**

Change `lookupSupplementFacts()` / `lookupSafety()` to accept `env`, call `searchFacts()` / `searchSafety()`, and return `{ answer_brief, key_points, sources, safety_flags?, severity_max? }`.

- [ ] **Step 5: Run tests to verify GREEN**

Run: `pnpm test -- tests/llm/tool_loop.test.ts`
Expected: PASS.

### Task 4: RAG Debug Endpoints

**Files:**
- Create: `src/rag/http.ts`
- Modify: `src/index.ts`
- Create: `tests/rag/http.test.ts`
- Modify: `tests/routing.test.ts`

- [ ] **Step 1: Write failing tests**

Test pure handlers for JSON upload/query behavior with fake bindings. Test route validation for `/rag/query` missing `q`.

- [ ] **Step 2: Run tests to verify RED**

Run: `pnpm test -- tests/rag/http.test.ts tests/routing.test.ts`
Expected: FAIL because routes/handlers do not exist.

- [ ] **Step 3: Implement handlers**

Add `handleRagQuery()` and `handleRagUpload()` helpers. `/rag/query` calls search wrapper. `/rag/upload` accepts JSON `{ index, key, content }` and calls `items.upload()` so the request returns quickly while AI Search indexes asynchronously.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `pnpm test -- tests/rag/http.test.ts tests/routing.test.ts`
Expected: PASS.

### Task 5: Scope Cleanup And Verification

**Files:**
- Modify: `src/llm/system_prompt.ts`
- Modify: `src/llm/tool_specs.ts`
- Modify: `tests/llm/tool_specs.test.ts`
- Modify: `tests/llm/system_prompt.test.ts`

- [ ] **Step 1: Write failing tests**

Assert `recommend_categories_from_goals` is not model-visible in V1 and the system prompt does not instruct the model to use it.

- [ ] **Step 2: Run tests to verify RED**

Run: `pnpm test -- tests/llm/tool_specs.test.ts tests/llm/system_prompt.test.ts`
Expected: FAIL because the tool/prompt still expose the deferred pipeline.

- [ ] **Step 3: Remove deferred tool from V1 visible surface**

Remove `recommend_categories_from_goals` from `KNOWLEDGE_SPECS` and from the prompt overview. Leave implementation files in place for the future PR.

- [ ] **Step 4: Run targeted verification**

Run: `pnpm test -- tests/rag/ingest_artifacts.test.ts tests/rag/search.test.ts tests/rag/http.test.ts tests/llm/tool_loop.test.ts tests/llm/tool_specs.test.ts tests/llm/system_prompt.test.ts tests/routing.test.ts`
Expected: PASS.

- [ ] **Step 5: Run full verification**

Run: `pnpm test`
Run: `pnpm typecheck`
Expected: PASS.
