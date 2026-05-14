# RAG corpus authoring workflow

End-to-end pipeline for producing the kyaloonAI RAG corpus inputs (ailment briefs
+ supplement fragments). Safety doc generation deferred — see `_authoring/TODO.md`.

> **Status:** drafted 2026-05-09. First run will be a test subset (1 ailment +
> 2 supplements) to validate the pipeline before full 12+13 run.

## Emergent pipeline byproduct — missing-category discovery

Phase 2 agents naturally surface evidence-supported supplements that are NOT
yet in our 13-supplement corpus. These get tracked in
`data/_authoring/missing-categories.md` as a running deliverable for the
RealDose product / eval team. Each new ailment brief contributes to the list;
patterns across ailments signal high-priority categories to add.

This is a feature, not a bug — the LLM still mentions them when evidence
warrants, and the system prompt teaches graceful handling: "evidence supports
X but we don't currently carry it — here's an in-catalog alternative."

## Dispatch logging convention (MANDATORY)

**Every subagent dispatch in this pipeline MUST be logged to
`data/_authoring/dispatches/YYYY-MM-DD-phase<n>-<target>.md` BEFORE OR
IMMEDIATELY AFTER the dispatch fires.** The log captures:

- Date + phase + target
- Subagent type and run mode (background vs foreground)
- Agent ID returned by the dispatch
- Expected wall clock + halt conditions
- Full verbatim prompt sent to the subagent

Reason: subagent outputs are non-deterministic and rerunning to reproduce
behavior requires the exact prompt. Without a log, a future debugging or
re-run loses context. Treat dispatches like commits — write them down
before they fire.

This applies to every subagent dispatch in Phase 2, Phase 3, Phase 6, and
any future automated subagent invocation in this pipeline.

## Phase summary

> **2026-05-13 update:** Phase 0 (Wikipedia narrow-section scrape) **dropped**.
> RealDose's `category-research/*.md` + `rubrics/*-v2.md` outclass Wikipedia
> on every chat-relevant axis (clinical citations, modern forms, drug
> interactions, India context). Wikipedia added complexity (title resolution,
> allowlist tuning, template scrub) for marginal-and-noisier value. The
> `scrape-wikipedia.ts` script is preserved in `scripts/rag-authoring/` for
> potential future use (e.g., medication-interaction corpus where Wikipedia
> may add unique value).

| Phase | Mode | Concurrency | Wall clock | What it produces |
|---|---|---|---|---|
| ~~0~~ | ~~Wikipedia scrape~~ | ~~n/a~~ | ~~~~~~~ | **DROPPED — Wikipedia not used** |
| 0.5 | Deterministic | n/a | ~30s | `data/_internal/ailment-supplement-matrix.json` |
| 1   | Deterministic | n/a | ~10s | Empty `data/ailments/<ailment>.md` × 12 |
| 2   | Subagent (Prompt A) | 3 at a time | ~20–40 min | Filled ailment briefs (7 of 8 sections; Pivot empty) |
| 3   | Subagent (Prompt B) | 3 at a time | ~10–15 min | `data/ailments/_fragments/<ailment>/<supplement>.md` |
| 4   | Deterministic | n/a | ~30s | Merged Pivot overviews + appended enrichments |
| 5   | Deterministic | n/a | ~30s | `data/_internal/cross-check-report.json` (gaps) |
| 6   | Subagent (corrective) | 3 at a time | ~5–10 min if any gaps | Updated fragments / explicit omissions |

**Total wall clock for full run: ~40–70 min.**

---

## ~~Phase 0 — Wikipedia narrow-section snapshots~~ — DROPPED 2026-05-13

Wikipedia scraping removed from the pipeline. RealDose's curated docs are the
sole content source. Script preserved at
`scripts/rag-authoring/scrape-wikipedia.ts` for future use cases.

### (Original Phase 0 design retained below for historical reference)

**Script:** `scripts/rag-authoring/scrape-wikipedia.ts`

For each supplement in `~/RealDose/data/rubrics/*-v2.md`:
1. Resolve canonical Wikipedia title (prefer disambiguated forms — e.g., "Magnesium (medical use)")
2. Fetch article HTML via Wikipedia REST API
3. Extract sections matching the allowlist:
   - `Pharmacology`
   - `Medical uses`
   - `Adverse effects`
   - `Drug interactions`
   - `Mechanism of action`
4. Convert to markdown
5. Write to `data/wikipedia/<supplement>.md` with front-matter:

```yaml
---
supplement_id: <slug>
wikipedia_article: <title>
snapshot_date: <YYYY-MM-DD>
sections_included: [Pharmacology, Medical uses, ...]
wiki_revision_id: <id>
---
```

**Refresh cadence:** annually, or when a supplement's `category-research/<x>-research.md`
is updated. CI warns when any snapshot is >180 days old.

---

## Phase 0.5 — Supplement-to-ailment matrix

**Script:** `scripts/rag-authoring/extract-matrix.ts`

Build a permissive map of which supplements have source mentions of which
ailments, using regex vocabulary in `data/_authoring/ailment-vocab.ts`.

**Algorithm:**

```typescript
for each supplement in 13:
  sources = [
    `~/RealDose/data/category-research/${supplement}-research.md`,
    `~/RealDose/data/rubrics/${supplement}-evaluation-rubric-v2.md`,
    `data/wikipedia/${supplement}.md`,
  ]
  for each ailment in 12:
    matches = []
    for each src in sources:
      content = readFile(src)
      regex = AILMENT_KEYWORDS[ailment]
      for each match in content.matchAll(regex):
        matches.push({
          file: src,
          line: lineNumberOf(match),
          snippet: surroundingText(match, 80),
        })
    if matches.length > 0:
      record(supplement, ailment, matches)
```

**Output:** `data/_internal/ailment-supplement-matrix.json`

```json
{
  "generated_at": "2026-05-09T...",
  "ailments": {
    "sleep": {
      "evidenced_supplements": ["magnesium", "melatonin", "ashwagandha"],
      "per_supplement": {
        "magnesium": {
          "files": [
            "category-research/magnesium-research.md",
            "rubrics/magnesium-evaluation-rubric-v2.md"
          ],
          "snippet_count": 8,
          "top_snippets": [
            "Maruyama et al. (2025, n=155, bisglycinate) small effect (d=0.2)",
            "Sleep / relaxation: 250-400mg elemental ...",
            "..."
          ]
        },
        "melatonin": { /* ... */ }
      }
    },
    "stress_anxiety": { /* ... */ }
  }
}
```

---

## Phase 1 — Empty ailment templates

**Script:** `scripts/rag-authoring/generate-templates.ts`

For each ailment in the canonical list (see `data/_authoring/canonical-ailments.json`),
write `data/ailments/<id>.md` with:

```markdown
---
ailment_id: <id>
display_name: <display>
aliases: [...]
version: 1.0.0
last_updated: <YYYY-MM-DD>
parallel_used: false           # will flip to true after Phase 2
parallel_run_ids: []
web_searches_run: 0
generated_by: phase_1_template_generator
---

## Pivot overview

## Discovery questions

## Misfit signals

## Red flags

## Comparison logic

## Cross-references

## Demographic considerations

## When NOT to supplement
```

Idempotent — safe to re-run; will overwrite empty templates but skip non-empty
files (gated by `parallel_used: false` check).

---

## Phase 2 — Ailment research agents (Prompt A)

**Dispatcher:** orchestrator (this conversation, via `Agent` tool).
**Prompt:** `data/_authoring/prompts/prompt-a-ailment-research.md`
**Per-agent input:** ailment_id + display_name + aliases + matrix slice.

**Dispatch pattern:**
- Read `data/_internal/ailment-supplement-matrix.json` once.
- For each ailment, build the per-agent prompt by substituting `<SLUG>`,
  `<DISPLAY_NAME>`, `<COMMA-LIST>` into the template.
- Dispatch 3 agents with `run_in_background: true`.
- Wait for 3 notifications.
- Dispatch next batch of 3.
- Repeat until 12 done.

Each agent calls Parallel AI (3 questions, `ultra` processor), web-searches
concurrently, reads matrix-flagged supplement files, and writes the filled
ailment brief.

---

## Phase 3 — Supplement-pass fragment agents (Prompt B)

**Dispatcher:** orchestrator.
**Prompt:** `data/_authoring/prompts/prompt-b-supplement-fragment.md`
**Per-agent input:** supplement_id + display_name + matrix.

**Dispatch pattern:** same as Phase 2 — 3 at a time, 5 batches total
(3-3-3-3-1).

Each agent reads ONE supplement's curated docs + matrix, writes 0–N fragments.

---

## Phase 4 — Deterministic merge

**Script:** `scripts/rag-authoring/merge-fragments.ts`

For each ailment:

1. `glob("data/ailments/_fragments/<ailment>/*.md")`
2. Parse each fragment's front-matter + body.
3. **Pivot overview merge:**
   - Sort fragments by `evidence_tier` enum order (`strong` → `moderate` → `weak`).
   - Concatenate `## Pivot entry` bodies into the ailment brief's
     `## Pivot overview` section.
4. **Comparison logic merge:**
   - For fragments with `has_comparison_enrichment: true`, append their
     `## Comparison logic enrichment` bullets to the ailment brief's
     `## Comparison logic` section under a sub-heading "Per-supplement specifics:".
5. **Demographic merge:**
   - For fragments with `has_demographic_enrichment: true`, append to the
     ailment brief's `## Demographic considerations` section under
     "Per-supplement specifics:".

Idempotent — safe to re-run; replaces existing merged content (matched by
`<!-- BEGIN merged -->` / `<!-- END merged -->` HTML comment markers).

---

## Phase 5 — Deterministic cross-check

**Script:** `scripts/rag-authoring/cross-check.ts`

For each (supplement, ailment) cell in the Phase 0.5 matrix where
`evidenced_supplements` includes the supplement:

- Read the merged ailment brief.
- Verify the brief's Pivot overview mentions this supplement.
- If matrix says evidenced but brief doesn't mention → record gap.

Output: `data/_internal/cross-check-report.json`

```json
{
  "gaps": [
    {
      "supplement": "ashwagandha",
      "ailment": "focus_cognition",
      "matrix_snippet_count": 3,
      "matrix_top_snippet": "...",
      "reason_for_gap": "no fragment written"
    }
  ]
}
```

---

## Phase 6 — Corrective re-runs

**Dispatcher:** orchestrator.

For each gap in the cross-check report, dispatch a focused subagent (3 at a time):

> "Source document `<file>` for supplement `<supplement>` contains snippets
> matching ailment `<ailment>` regex (e.g., `<top_snippet>` at line `<N>`).
> Your Phase 3 fragment for this pair was NOT written.
>
> Either: (a) author a fragment for this (supplement, ailment) pair following
> the Prompt B format, OR (b) reply with a one-paragraph justification for why
> the source mention does NOT warrant a Pivot entry (e.g., incidental reference,
> refuted finding, low-quality study).
>
> Use the same source documents and constraints as Prompt B."

Re-run cross-check after Phase 6 completes. Any remaining gaps surface in
final report for human review.

---

## Outputs

| Path | Created by | Description |
|---|---|---|
| `data/wikipedia/*.md` | Phase 0 | Wikipedia narrow snapshots |
| `data/_internal/ailment-supplement-matrix.json` | Phase 0.5 | Matrix (used in 2, 3, 5) |
| `data/ailments/*.md` | Phase 1 (empty) + Phase 2 (filled) + Phase 4 (Pivot merged) | Final ailment briefs |
| `data/ailments/_fragments/*/*.md` | Phase 3 | Per-(supplement, ailment) fragments |
| `data/_internal/cross-check-report.json` | Phase 5 | Gap report |

---

## Test subset for first run

Before running the full 12-ailment + 13-supplement pipeline:

1. ~~Phase 0~~ — **dropped**, no Wikipedia.
2. **Phase 0.5:** build matrix (full scan is cheap — run on all 13). ✅ done
3. **Phase 1:** generate templates for `sleep` only. ✅ done
4. **Phase 2:** dispatch ONE Prompt A agent for `sleep`.
5. **Phase 3:** dispatch TWO Prompt B agents for `magnesium` + `melatonin`.
6. **Phase 4:** merge fragments into the `sleep` ailment brief.
7. **Phase 5:** cross-check on `sleep` only.
8. **Phase 6:** if gaps, run corrective.

Test run cost: 3 Parallel AI runs (Phase 2 only). ~10–15 min wall clock.

If outputs look correct, scale to full 12-ailment + 13-supplement run.
