# TODO — RAG corpus authoring

## Deferred — corpus migration to RealDose

When test run validates the pipeline, **move corpus data from kyaloonAI to RealDose**:
- `data/ailments/` → `~/RealDose/data/ailments/`
- `data/wikipedia/` → `~/RealDose/data/wikipedia/`
- `data/safety/` (when created) → `~/RealDose/data/safety/`

Pipeline scripts in kyaloonAI already use REALDOSE_ROOT env var — moving the
corpus is a one-line config change. Keeps kyaloonAI focused on chat backend +
ingestion; RealDose remains the single authoritative supplement KB.

## Deferred to a later pass

- **Safety doc generator (Prompt C)** — workflow choice still open
  (Simple / Same-as-ailments / Hybrid). Once the ailment+fragment
  pipeline ships and we've reviewed outputs, return here.

- **Study cards / research papers (Phase X future)** — once the chat-side
  corpus stabilizes, ingest individual study cards (per cited paper) tagged
  with `content_type: study_card` into `supplement-facts`. Out of scope for
  this PR.

- **Medication interaction RAG (T2)** — out of scope this PR. Needs a
  drug-supplement interaction corpus (RxNorm + interaction tables). Filed
  as a Linear ticket separately.

- **Linear ticket for new-category onboarding** — "When a new product
  category is added: run scripts/rag-authoring/onboard-new-category.ts
  which: (1) provisions v2 rubric stub (RealDose), (2) updates
  canonical-supplements list, (3) scrapes Wikipedia narrow-sections,
  (4) regenerates matrix, (5) optionally updates ailment briefs via
  Phase 3+4+5+6 partial re-run."

## Open decisions

- **Safety doc workflow** — Simple / Same-as-ailments / Hybrid?

## Open implementation details

- `scripts/rag-authoring/scrape-wikipedia.ts` — Wikipedia REST API client
- `scripts/rag-authoring/extract-matrix.ts` — matrix builder
- `scripts/rag-authoring/generate-templates.ts` — Phase 1 templates
- `scripts/rag-authoring/merge-fragments.ts` — Phase 4 merge
- `scripts/rag-authoring/cross-check.ts` — Phase 5 deterministic check
- `data/_authoring/ailment-vocab.ts` — regex vocabulary
- `data/_authoring/canonical-ailments.json` — 12 ailments metadata
