# Dispatch — Phase 3 magnesium supplement-pass

**Date:** 2026-05-13
**Phase:** 3 (supplement-pass fragments, Prompt B)
**Target:** `data/ailments/_fragments/<ailment_id>/magnesium.md` × N (zero or more)
**Subagent type:** `general-purpose`
**Run mode:** background
**Agent ID:** `abad3a9d7f39ab62c`
**Expected wall clock:** 2–5 min (no external API; reads 2 RealDose files + matrix; writes N fragments)
**Halt conditions:** none (no external API calls)

---

## Full prompt sent to subagent

```
You are running Phase 3 of the kyaloonAI RAG corpus authoring pipeline. Your task is to write supplement-pass fragments for the `magnesium` supplement across all relevant ailments.

## Your assignment

supplement_id: `magnesium`
display_name: `Magnesium`

## Working directory

/Users/rohanmalik/kyaloonAI

## Required reading (READ THIS FILE FIRST, FRONT-TO-BACK)

Read `/Users/rohanmalik/kyaloonAI/data/_authoring/prompts/prompt-b-supplement-fragment.md`. That file contains your COMPLETE task specification, including:
- The exact fragment file format (front-matter + Pivot entry + optional enrichments)
- The fragment output path pattern: `data/ailments/_fragments/<ailment_id>/magnesium.md`
- Confidence thresholds for Pivot entry inclusion (strong/moderate/weak)
- Confidence thresholds for Comparison + Demographic enrichments
- Constraints (citations, tone, length, what NOT to do)
- The 12 canonical ailment IDs
- Reporting back format

Follow it precisely. If anything in this dispatch conflicts with the prompt file, the prompt file wins.

## Matrix lookup

The supplement-to-ailment matrix is at `/Users/rohanmalik/kyaloonAI/data/_internal/ailment-supplement-matrix.json`. Look up `ailments.*.per_supplement.magnesium` across all 12 ailments. The matrix is PERMISSIVE — flagged means "source mentions present", not necessarily "evidenced enough to write a fragment". You make the final call per ailment.

## Source documents (the ONLY files you read for content)

- `~/RealDose/data/category-research/magnesium-research.md`
- `~/RealDose/data/rubrics/magnesium-evaluation-rubric-v2.md`

(No Wikipedia — dropped from the pipeline 2026-05-13.)

## Tool usage notes

- Use `Read` for the matrix and the two source files.
- Use `Bash` for `mkdir -p data/ailments/_fragments/<ailment>/` per fragment.
- Use `Write` for each fragment file.
- DO NOT use WebSearch / WebFetch / parallel-cli. Phase 3 is curated-docs-only.

## What you produce

Zero or more fragment files at `/Users/rohanmalik/kyaloonAI/data/ailments/_fragments/<ailment_id>/magnesium.md`. One file per ailment where:
- The source documents explicitly support magnesium for this ailment with at least one cited study
- AND the support is not refuted (e.g., skip muscle cramps — Cochrane 2020 refutes)

Per the prompt file: required Pivot entry; optional Comparison + Demographic enrichments only if source explicitly supports them.

## Reporting back

Per the prompt's "Reporting back" section, return a < 200 word summary:
- Total fragments written, ordered by ailment_id
- Per fragment: ailment_id + evidence_tier + has_comparison + has_demographic
- Ailments flagged in matrix that you intentionally SKIPPED with one-line reason
- Any source ambiguities resolved unilaterally

Do NOT dump fragment bodies in your response. Files are the artifacts.
```

---

## Key observations

- No Parallel AI / WebSearch used — Phase 3 is curated-docs-only by design (RealDose `category-research` + `v2 rubric` are the SOT).
- Subagent decides per-ailment whether to write a fragment. Matrix is permissive; agent applies confidence thresholds from Prompt B.
- Expected outputs: `_fragments/sleep/magnesium.md`, `_fragments/cardiometabolic/magnesium.md`, possibly `_fragments/stress_anxiety/magnesium.md`, possibly `_fragments/focus_cognition/magnesium.md` (L-threonate for cognitive use). Refuted claims (muscle cramps → no fragment in any `recovery_muscle` or similar ailment) should be skipped.

## Concurrent dispatches at time of fire

- Phase 2 sleep agent (`a8c92bfb2cc4d2549`) still running in background. Independent file targets (Phase 2 writes `data/ailments/sleep.md`; Phase 3 writes `data/ailments/_fragments/*/magnesium.md`) — no conflict.
