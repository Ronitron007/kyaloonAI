# Pre-spec — RAG corpus authoring outcomes + implementation plan

**Date:** 2026-05-15
**Status:** Pre-spec (consolidation of authoring work). Will be promoted to a
full formal spec via the `superpowers:writing-plans` skill once Phase 7c+d
and the open decisions resolve.
**Branch:** `rohan/rag-authoring-pipeline`
**Last commit:** `93e5e97` (Phase 2 partial + Phase 3 done + safety scaffolds)

## Purpose

This document captures (1) what's already been authored / built during the
RAG-narrow corpus authoring sprint, and (2) what implementation work still
needs to ship for the corpus to come alive in the chat backend.

It is the **bridge between the authoring outcome and the formal RAG-narrow
spec** that the implementation team will execute against. Decisions locked
here should not need re-litigation in the formal spec.

---

## 1. What we built (the corpus)

### 1.1 Source corpus (RealDose-authored, pre-existing)

- `~/RealDose/data/category-research/<supplement>-research.md` × 14 — chat-tone research summaries with Mechanisms / Forms / Dose Ranges / India Context / Safety / Open Debates per supplement.
- `~/RealDose/data/rubrics/<supplement>-evaluation-rubric-v2.md` × 14 — product-evaluation rubrics with Evidence Brief / Scoring Criteria / "What We Like" / Application Examples / Study Catalog / Dose Thresholds Metadata.

These are RealDose's source-of-truth supplement knowledge. The kyaloonAI
corpus is **derived from** them — we do not duplicate, we synthesize.

### 1.2 Corpus authored in this sprint

Located in `kyaloonAI/data/`:

| Path | Count | Description |
|---|---|---|
| `data/ailments/<id>.md` | 12 | Ailment briefs with 8 H2 sections (Pivot overview / Discovery questions / Misfit signals / Red flags / Comparison logic / Cross-references / Demographic considerations / When NOT to supplement). Phase 2 authored 11 of 12 via dispatched ailment-research subagents using Parallel AI + dual-track web search; 1 (`hormonal_menstrual`) was authored by a **synthesizer agent** that consumed cached Parallel results from a prior failed agent. |
| `data/ailments/_fragments/<ailment>/<supplement>.md` | 40 | Per-(supplement, ailment) Pivot entries authored in Phase 3 by supplement-pass agents reading curated RealDose docs only. Includes 2 combo-product fragments (creatine+whey-protein, prebiotics+probiotics) that captured synergistic-only evidence. **Gitignored** — intermediate artifacts; merged into ailment briefs by Phase 4. |
| `data/safety/<supplement>.md` | 14 | Safety docs (12 standalone + 2 combo) with 18 `## Safety: <condition>` sub-headings per file. Phase 7a generated empty templates; Phase 7b filled bodies where source warranted. 72 entries total filled (~29% fill rate); the rest intentionally empty (loud markers for Phase 7c review). |

### 1.3 Authoring pipeline infrastructure

Located in `kyaloonAI/scripts/rag-authoring/` and `kyaloonAI/data/_authoring/`:

| Artifact | Purpose |
|---|---|
| `data/_authoring/canonical-ailments.json` | 12-ailment list with `display_name` + `aliases` per ailment |
| `data/_authoring/canonical-supplements.json` | 14-supplement list (12 standalone + 2 combo with `is_combo: true`) |
| `data/_authoring/ailment-vocab.ts` | Regex vocabulary mapping each canonical ailment → keyword pattern. Used by Phase 0.5 matrix + Phase 5 cross-check. |
| `data/_authoring/safety-condition-vocabulary.json` | 18-condition universal safety vocabulary. Each entry: `id`, `display_name`, `regex`, `severity_default`. Used by Phase 7a (template generation) + Phase 7b (agent guidance) + Phase 7c (cross-check). |
| `data/_authoring/safety-rail-triggers.json` | Two-tier rail vocabulary (R3 hard-rail / R2 soft-flag). Each entry: `id`, `display_name`, `regex`, `response_directive`, `exclude_supplements?`. Used by the Safety Rail runtime defense (not the Corpus). |
| `data/_authoring/missing-categories.md` | Running log of evidence-supported supplements surfaced by Phase 2 agents but NOT in our 14-supplement corpus. ~15 entries as of commit. User-curated. Feeds back to RealDose product team for prioritization. |
| `data/_authoring/prompts/prompt-a-ailment-research.md` | Phase 2 ailment-research agent spec. Includes ultra-fast processor mandate, `--no-wait` ban, SILENT-SYNTHESIS PROTECTION (emit progress text), fallback regex incl. `insufficient credit`. |
| `data/_authoring/prompts/prompt-b-supplement-fragment.md` | Phase 3 supplement-pass agent spec. Curated-docs only; required Pivot + optional Comparison + Demographic enrichments. |
| `data/_authoring/prompts/prompt-c-safety-doc.md` | Phase 7b safety-doc agent spec. Universal 18-condition vocab; conservative-fill discipline; T2 med-matrix deferral. |
| `data/_authoring/workflow.md` | End-to-end pipeline documentation. Includes the MANDATORY dispatch-logging convention. |
| `data/_authoring/dispatches/*.md` | Audit trail of every subagent dispatch in this sprint (~10 files, full prompts + metadata + completion summaries). |
| `data/_authoring/TODO.md` | Deferred items (corpus migration to RealDose, study cards future PR, med-interaction RAG T2 future PR). |
| `scripts/rag-authoring/extract-matrix.ts` | Phase 0.5 — builds `data/_internal/ailment-supplement-matrix.json` by regex-scanning the 28 RealDose source files |
| `scripts/rag-authoring/generate-templates.ts` | Phase 1 — generates 12 empty ailment-brief templates |
| `scripts/rag-authoring/generate-safety-templates.ts` | Phase 7a — generates 14 empty safety-doc templates (18 conditions each) |
| `scripts/rag-authoring/merge-fragments.ts` | Phase 4 — merges supplement fragments into ailment briefs (sorted by evidence_tier) |
| `scripts/rag-authoring/cross-check.ts` | Phase 5 — reuses matrix to compare evidenced cells vs filled fragments; emits gap report |
| `scripts/rag-authoring/scrape-wikipedia.ts` | Phase 0 — Wikipedia narrow-section snapshot scraper. **Currently unused** (Phase 0 was dropped) but preserved for future medication-interaction corpus work. |

### 1.4 Architectural decisions locked during authoring

| Decision | Choice | Rationale |
|---|---|---|
| **Wikipedia in corpus** | Dropped | RealDose's curated docs outclass Wikipedia on every chat-relevant axis. Wikipedia added complexity (title resolution, allowlist tuning, template scrub) for marginal-and-noisier value. |
| **Index topology** | 2 indexes: `supplement-facts` + `supplement-safety` | Per the broader spec direction — keeps safety separated from facts for different rerank thresholds and consumer requirements. |
| **Chunking strategy** | Markdown-structure-aware (1 chunk per `###` section, recursive sub-split if >512 tokens) + Anthropic contextual retrieval (prepended ingredient + section name). | Per research Agent 2 findings — 49–67% retrieval improvement with contextual prepending vs. fixed-size chunking. |
| **Tool surface** | 3 capabilities: `lookup_supplement_facts`, `lookup_safety`, `recommend_categories_from_goals` | Confirmed during the brainstorm — different request shapes (open query vs. evaluate vs. pipeline), different rerank semantics. **Shared internal `searchKB()` implementation** to avoid code duplication. |
| **Product catalog ownership** | **DECISION 6 LOCKED 2026-05-15: NO change for now.** Chat-side product search/comparison/recommendation tools stay proxy-executed (current Lambda pattern). `recommend_categories_from_goals` will surface categories but NOT return ranked products in V1. Worker-side migration via Hyperdrive→Supabase deferred to a follow-up PR after the RAG-narrow PR ships. | Locked. |
| **Safety architecture** | Two-layer: Corpus (this authoring) + Rail (runtime defense). Path A locked. | Conversation 2026-05-13: rail catches what corpus misses; corpus alone leaves chat exposed to interaction space. |
| **Safety condition vocabulary scope** | Universal 18-condition list applied to all 14 supplements | Empty sections are "loud" via Phase 7c cross-check; agent decides per cell. Simpler than per-supplement curation. |
| **Combo handling** | Combos get their own safety docs + can write supplement-pass fragments ONLY for synergistic-vs-additive evidence | Phase 3 combo agents wrote a total of 4 fragments (3 synbiotic, 1 creatine+whey) — confirmed combos add unique evidence when genuinely synergistic. |
| **Missing categories** | Tracked in `data/_authoring/missing-categories.md` as emergent deliverable feeding back to RealDose product team | NOT auto-recommended to users; LLM acknowledges + suggests in-catalog alternative when source warrants out-of-catalog supplement. |

### 1.5 Phase 4/5 outcomes for completed ailments

Merge + cross-check ran cleanly on 6 ailments mid-sprint:

| Ailment | Pivot entries (sorted by tier) | Cross-check gaps |
|---|---|---|
| sleep | ashwagandha (strong), melatonin (strong), magnesium (mod) | 2 (creatine/whey-protein — agent-justified tangential mentions) |
| stress_anxiety | ashwagandha (strong), vitamin-b-complex (strong) | 6 (all mechanism-only / refuted / drug-interaction mentions per Phase 3 agents) |
| energy | creatine (strong), shilajit (mod), vitamin-b-complex (mod) | 4 |
| focus_cognition | creatine (mod), vitamin-b-complex (mod), ashwagandha (weak), magnesium (weak) | 4 (omega-3 refuted by Cochrane per agent) |
| joint_mobility | collagen (strong), omega-3 (mod) | 1 |
| immunity | prebiotics+probiotics (mod), probiotics (weak) | 7 (ashwagandha preclinical, omega-3 anti-inflammation ≠ immune, yeast-protein beta-glucan mismatch) |

**Total cross-check gaps: 24, all principled skips per Phase 3 agent justifications.** No fabrication; no false positives that the agent missed.

---

## 2. What's still pending in this sprint

### 2.1 In flight (background agents)

| Task | Status |
|---|---|
| Phase 2 ailment retries | 4 still running (mood, gut_digestion, recovery_muscle, cardiometabolic) — will land momentarily |

### 2.2 Immediate next steps

| Step | Description | Cost |
|---|---|---|
| Final Phase 4 merge for all 12 ailments | After retries land — single command, ~30s | trivial |
| Final Phase 5 cross-check consolidated | Single gap report across all 12 × 14 supplements | ~10s |
| **Phase 7c — Safety cross-check** (deterministic) | For each (supplement, condition) cell: regex-scan source for condition keywords; if matched AND template body empty → record gap. Reuses the same pattern as Phase 5 cross-check. Need to write the script — `scripts/rag-authoring/cross-check-safety.ts` — modeled on the existing `cross-check.ts`. | ~1 hour dev + 10s runtime |
| **Phase 7d — Human review of safety gaps** | User reads the gap report, decides per row: ADD entry / NO ENTRY NEEDED / RENAME / CONSOLIDATE. Possibly dispatches one-off corrective agents for ADDs needing source-research. | ~30 min user-time |
| Commit Phase 2 + Phase 7b complete state | Snapshot the corpus before implementation work begins | trivial |

### 2.3 Decisions still open

- **Decision 6 — Product catalog ownership** (Hyperdrive→Supabase recommended; awaiting user confirm). Blocks the `recommend_categories_from_goals` capability implementation but does NOT block ingestion of the corpus we just authored.

---

## 3. What needs to be implemented next (the broader RAG-narrow PR)

This is the scope of the **formal spec** that follows this pre-spec. Items below
are the bridge between "corpus exists" and "chat retrieval works in production".

### 3.1 RAG ingestion pipeline

Goal: take the authored corpus + the selectively-ingestible RealDose source content, and ingest into Cloudflare AI Search indexes for runtime retrieval.

**Sources ingested into `supplement-facts` index (chat-facing supplement-level + ailment-level depth):**

| Source path | Content | Chunking |
|---|---|---|
| `data/ailments/<id>.md` × 12 (kyaloonAI, derived) | Ailment briefs with 8 sections per file | Markdown-structure-aware: 1 chunk per `##` H2 section, recursive sub-split if >512 tokens |
| `~/RealDose/data/category-research/<id>-research.md` × 14 (RealDose, primary supplement primers) | Chat-tone research summaries: Mechanisms / Forms / Dose Ranges by Use Case / India Context / Open Debates | Markdown-structure-aware: 1 chunk per `##` H2 section |
| `~/RealDose/data/rubrics/<id>-evaluation-rubric-v2.md` × 14 — **"## Evidence Landscape Brief" section ONLY** (RealDose, partial) | Mechanisms, forms/bioavailability, dose-by-use-case, fillers/additives, India-specific epidemiology | Markdown-structure-aware: 1 chunk per `###` H3 sub-section. **Skip "## Scoring Criteria", "## What We Like", "## Application Examples", "## Study Catalog" (becomes optional bibliography metadata), "## Dose Thresholds Metadata" (becomes typed config, see §3.x).** |

**Sources ingested into `supplement-safety` index:**

| Source path | Content | Chunking |
|---|---|---|
| `data/safety/<id>.md` × 14 (kyaloonAI, derived) | 18 condition-keyed sections per file, ~29% filled | 1 chunk per non-empty `## Safety: <condition>` section |

**Sources NOT ingested but used by other paths:**

| Source path | Why not ingested | Where it's used instead |
|---|---|---|
| V2 rubric "## Scoring Criteria" (MG1–MG7 etc) | Eval-side scoring framework, not chat-side knowledge | `recommend_categories_from_goals` tool's backend (deferred per Decision 6 NO) |
| V2 rubric "## Dose Thresholds Metadata" | Structured tables — typed config consumer, not RAG retrieval | `check_dose_threshold()` helper in `recommend` backend; surfaced as a typed map in `src/llm/dose-thresholds.ts` (compiled once at deploy) |
| V2 rubric "## Application Examples" | Worked product scoring examples | Eval fixtures for `recommend` ranking (when that ships) |
| V2 rubric "## What We Like" Highlight Templates | Pre-canned phrasings for product surface | Future `recommend` UI templating (not chat-side) |
| `data/ailments/_fragments/*/` (gitignored) | Intermediate Phase 3 artifacts | Phase 4 merge consumes; not retrievable |

| Component | Sketch |
|---|---|
| Ingestion script | `scripts/rag-ingest.ts` — reads from all 4 source patterns above. Applies markdown-structure-aware chunking + Anthropic contextual prepending. Uploads to R2 prefix `r2://kyaloonai-corpus/{facts,safety}/`. Triggers AI Search re-index via force-sync. |
| Chunk metadata schema | `supplement_id?`, `ailment_id?`, `content_type` (mechanism/evidence/forms/dose/refuted_claim/discovery_question/safety_warning/pivot_overview/redirect/demographic/india_context), `severity?` (safety chunks), `condition_keyword?` (safety chunks), `evidence_tier?` (fragment chunks), `region: 'india'` (always), `source: 'ailment_brief\|category_research\|v2_rubric_evidence_brief\|safety_doc'` |
| R2 layout | `r2://kyaloonai-corpus/facts/<supplement_or_ailment>-<source>.md` (deterministic naming for re-upload). `r2://kyaloonai-corpus/safety/<supplement>.md`. Re-uploadable; AI Search picks up on next sync. |
| Index topology | `supplement-facts` index for all 4 fact-side sources; `supplement-safety` index for safety docs. Same AI Search account; different rerank thresholds (facts ~0.35, safety ~0.20 — high recall for safety). |
| Force-sync trigger | One-shot script for after ingestion to bypass the 6h auto-sync; rate-limited 3min cooldown. |

### 3.2 Tool surface

Goal: wire 3 RAG tools the LLM calls during a chat turn.

| Tool | Signature | Behavior |
|---|---|---|
| `lookup_supplement_facts` | `(query: string, supplement?: string, ailment?: string) → {answer_brief, key_points[], sources[], safety_flags?}` | RAG search against `supplement-facts` with metadata filter (supplement and/or ailment). Reranker threshold ~0.35. Returns distilled answer with citations. |
| `lookup_safety` | `(supplement: string, user_context: string) → {answer_brief, safety_flags[], severity_max, sources[]}` | RAG search against `supplement-safety` with `supplement` filter + condition-keyword extraction from `user_context`. Always-on `severity_max` field for the chat to gate `recommend`. Lower rerank threshold ~0.20 (high recall). |
| `recommend_categories_from_goals` | `(goals_paragraph: string) → ranked CATEGORIES with justifications` | **Pipeline tool** — multi-stage: (1) ailment classifier from goals, (2) matrix scoring per supplement, (3) per-supplement RAG for justification text, (4) safety gate. **In V1 (per Decision 6 NO), returns CATEGORY-level recommendations only — does NOT rank specific products.** Worker-side product ranking deferred. Product display + cart-add remain proxy-side frontend tools as in the current Lambda. |

Shared internal `searchKB(index, filter, query)` implementation; only the external tool contracts differ (per the brainstorm: different request shapes, different prompt directives).

### 3.3 Safety Rail (R1–R5)

Goal: runtime defense that catches what the Corpus doesn't.

| Component | Description |
|---|---|
| **R1 — System prompt directives** | Conservative defaults baked into `src/llm/system_prompt.ts`. Examples: "if user mentions ANY medication, include doctor-referral language", "for chronic conditions, recommend physician sign-off". |
| **R2 — Pre-LLM trigger regex hook** | New `src/safety/` module loading `safety-rail-triggers.json` → compiled `trigger-vocab.ts`. ChatDO pre-LLM pass scans user message against all R2 patterns. Match → inject system note: `SAFETY FLAG: <trigger_id>. Response MUST include doctor-referral. Exclude supplements: <list>.` |
| **R3 — Critical-condition hard rail** | Same compiled module. R3 triggers (EMERGENCY / SUICIDALITY / ACTIVE_CANCER) override LLM dispatch entirely. ChatDO routes to a crisis/doctor response template instead of calling the LLM. Includes India crisis line numbers (iCall, Vandrevala, AASRA) and emergency numbers (102/108). |
| **R4 — Disclaimer footer** | System prompt directive: every response that includes a supplement recommendation has a footer disclaimer ("not medical advice; talk to your doctor"). Tested via eval fixtures. |
| **R5 — Safety telemetry events** | Extend the 12-event taxonomy with: `safety_signal_detected`, `doctor_referral_emitted`, `safety_signal_unaddressed` (heuristic post-hoc), `critical_rail_engaged`. Feeds the post-hoc miss-detection review. |

### 3.4 Product search (Decision 6 dependent)

Goal: chat-side product search/comparison/recommendation tools.

**Recommended path (awaiting confirm):** Hyperdrive → Supabase materialized views (`llm_products`, `llm_evaluations`). Worker queries the existing RealDose database directly via Hyperdrive binding; no D1 duplication; no data sync engineering. Supabase remains the source-of-truth.

| Tool | Backend |
|---|---|
| `search_products(filters)` | `SELECT FROM llm_products WHERE filters` via Hyperdrive |
| `get_product_detail(product_id)` | `SELECT FROM llm_products + llm_evaluations` via Hyperdrive |
| `compare_products(product_ids[])` | `SELECT FROM llm_products WHERE id IN (...)` via Hyperdrive |
| Inside `recommend_categories_from_goals` | Same Hyperdrive query + rubric-scored ranking in-Worker |

Alternative path (B): backend calls Fastify proxy upstream. Higher latency, more architectural symmetry. Not recommended but on the table.

### 3.5 Telemetry & eval fixtures

| Component | Description |
|---|---|
| Telemetry event vocabulary | 12 events from research Agent 3 (turn-level, session-level, funnel) + R5 safety events. Logged to Workers Logs with `correlation_id = chat_id`. |
| Eval fixtures | 5 golden-path scenarios per research Agent 3: "good first chat", "goal to category", "category to product", "safety-sensitive", "comparison". Each scenario is a JSONL of expected (user message → tool calls → response shape) sequences. Run on every change to system prompt or tool dispatch. |
| Classifier eval harness | For the future hybrid confirmation classifier (BGE k-NN + LLM fallback). N=50 labeled examples per class. CI runs harness on every change. Threshold tuning produces confusion matrix. |

### 3.6 Move corpus to RealDose

Goal: corpus belongs alongside its source material.

- `data/ailments/`, `data/safety/`, `data/_internal/` → `~/RealDose/data/ailments/`, etc.
- Scripts already use `REALDOSE_ROOT` env var — minimal config change.
- New PR upstream to RealDose for the ailment-brief + safety-doc content to live alongside `rubrics/` and `category-research/`.

This is operational, low-risk, can happen before or after the implementation PR ships.

---

## 4. Out of scope (explicit deferrals)

| Item | Why deferred | When |
|---|---|---|
| **T2 — Medication-interaction RAG corpus** | Requires drug-supplement interaction database (RxNorm + interaction tables). Significant scope. Phase 7b agents intentionally name medications only where source already warrants, never speculatively. | Future PR |
| **Study cards (research-paper depth)** | Per Agent 2 research, ingestible as 200-token structured extracts. Phase 7b agents cited "Author Year" only; full study cards would add depth for "what did the actual study say?" queries. | Next-next PR |
| **Frontend changes** | Proxy/frontend team owns wire-protocol consumption + UI affordances (e.g., `focus_changed` frame rendering). | Outside this scope |
| **Wikipedia ingestion** | Dropped. Marginal value vs. RealDose; reactivatable for the medication-interaction corpus where Wikipedia coverage is genuinely unique. | Deferred indefinitely |

---

## 5. Key learnings from the authoring sprint

### 5.1 Subagent dispatch — failure modes and mitigations

| Failure | Cause | Mitigation landed |
|---|---|---|
| `--no-wait` misuse | Agents reach for async polling patterns when Parallel runs are slow; then exit expecting external monitor. Pipeline has no re-wake. | Prompt-a explicitly forbids `--no-wait`. |
| 600s stream watchdog | Agents waiting on slow `ultra` processor pushed past 10-min window; killed silently. | Switched to `ultra-fast` (5–10 min per run). |
| Silent-synthesis stall | Agents had all data in hand, then spent >10 min silently composing the brief. Watchdog fired during synthesis. | Prompt-a SILENT-SYNTHESIS PROTECTION block instructs agents to `echo` progress between every section. |
| Fallback regex miss on "Insufficient credit" | Original regex matched `unauthorized\|forbidden\|invalid.api.key` but not credit exhaustion. Agents stayed on dead key. | Extended regex: `unauthori[sz]ed\|forbidden\|invalid.api.key\|insufficient.credit\|insufficient.balance\|40[13]`. |
| Claude API daily cap | Hit during a high-concurrency burst. 6-hour reset window. | Concurrency cap of 4-at-a-time for Parallel-AI-heavy phases. Plus quota awareness in dispatch planning. |
| Anthropic API ConnectionRefused | Transient infrastructure issue during a retry batch. | No mitigation — retry pattern absorbed the transient. |

### 5.2 Cached-synthesizer recovery pattern (novel)

When an agent succeeds on Parallel AI calls but stalls during synthesis, the
cached JSON results survive on disk under `data/_authoring/dispatches/<ailment>/`.
A lightweight synthesizer agent (no Parallel calls, just consumes cached JSONs)
can recover the work in ~2–3 min vs. ~25 min for a fresh run.

Demonstrated with `hormonal_menstrual` (q1-fetched.json 184KB / q2 348KB / q3 422KB → 1,371-word brief in 7 min wall clock).

Worth documenting in `data/_authoring/workflow.md` as a standard recovery pattern.

### 5.3 Dispatch logging discipline (now enforced)

Every subagent dispatch in this pipeline is logged to
`data/_authoring/dispatches/YYYY-MM-DD-<phase>-<target>.md` BEFORE OR
IMMEDIATELY AFTER the dispatch fires. Captures full verbatim prompt + agent ID
+ metadata + completion summary.

Why: subagent outputs are non-deterministic. Reproducing or debugging a run
requires the exact prompt that was sent. Without a log, six months later we
lose context.

This convention is captured in `data/_authoring/workflow.md` and codified as
a project memory feedback entry.

### 5.4 Conservative-fill discipline (Phase 7b validation)

Phase 7b agents authored 72 of 252 possible safety cells (29% fill rate).
The high empty rate is by design: agents were instructed to leave bodies
EMPTY when source is genuinely silent, rather than fabricating speculative
entries. Phase 7c cross-check + Phase 7d human review will catch real gaps.

Magnesium is the extreme example — agent filled 1 of 18 cells, intentionally
leaving 17 empty including kidney_disease (no v2 rubric warning despite the
universally-known clinical concern). This is the agent doing its job —
surfacing the gap to human review rather than papering over it.

### 5.5 Missing-categories log as emergent deliverable

15+ entries surfaced organically as Phase 2 ailment agents researched goals.
Categories evidence-supported but NOT in RealDose's 14-supplement corpus:
L-theanine, glycine, Boswellia, curcumin, CoQ10, Rhodiola, iron, B12 standalone,
Vitamin D, Silexan, saffron, tulsi, Bacopa, caffeine, citicoline, lion's mane,
inositols, vitex, NAC, evening primrose oil (refuted).

These feed back to RealDose product team as prioritized backlog for v2 rubric
authoring.

---

## 6. Glossary

| Term | Meaning |
|---|---|
| **Phase 0** | Wikipedia narrow-section scraping. **DROPPED 2026-05-13.** |
| **Phase 0.5** | Build supplement-to-ailment matrix via regex scan. |
| **Phase 1** | Generate empty ailment-brief templates. |
| **Phase 2** | Ailment-research agents (Prompt A) fill 7 of 8 sections per brief. Pivot left empty for Phase 4. |
| **Phase 3** | Supplement-pass agents (Prompt B) write per-(supplement, ailment) Pivot fragments. |
| **Phase 4** | Deterministic merge — sort fragments by evidence_tier, splice into ailment briefs' Pivot overview + Comparison + Demographic sections. |
| **Phase 5** | Cross-check — matrix-evidenced cells vs filled fragments; surface gaps. |
| **Phase 6** | Corrective subagent re-runs (optional — only if Phase 5 gaps are unjustified). |
| **Phase 7a** | Generate empty safety-doc templates (18 conditions per supplement). |
| **Phase 7b** | Safety-doc agents (Prompt C) fill condition bodies where source warrants. |
| **Phase 7c** | Deterministic safety cross-check — condition-vocab scan vs filled bodies. |
| **Phase 7d** | Human review of safety gaps. |
| **Ailment** | A user-side wellness goal cluster (sleep, energy, joint, etc.). 12 canonical IDs. |
| **Supplement** | A product category in the RealDose corpus. 14 total (12 standalone + 2 combo). |
| **Fragment** | A per-(supplement, ailment) Pivot entry written in Phase 3. Intermediate; merged into ailment brief by Phase 4. |
| **Safety Corpus** | Layer 1 of safety — RAG-retrievable per-supplement condition-keyed safety docs. Source for `lookup_safety` tool. |
| **Safety Rail** | Layer 2 of safety — runtime regex defense on user input. R1 (system prompt) + R2 (soft flag) + R3 (hard rail) + R4 (disclaimer) + R5 (telemetry). |
| **Matrix** | `data/_internal/ailment-supplement-matrix.json` — permissive index of which supplements have source mentions per ailment. Built once, consumed by Phase 2 / Phase 3 / Phase 5. |

---

## 7. Path to the formal spec

Once Phase 2 retries land + Phase 7c+d gap review completes:

1. **Resolve Decision 6** (product catalog ownership) — discuss with user; recommend Hyperdrive→Supabase
2. **Invoke `superpowers:writing-plans` skill** to produce the executable spec
3. The formal spec consumes this pre-spec as input + adds implementation-level detail (concrete code stubs, file paths, test recipes, deployment commands)
4. The formal spec follows the structure of `docs/superpowers/specs/2026-05-01-cloudflare-migration-design.md` (the existing migration design doc) for consistency
5. After spec approved: write the implementation plan, execute via the implementation skills

The pre-spec is short enough to read in one sitting; the formal spec will be
longer (~800–1500 lines) and prescriptive enough for an agent to execute.
