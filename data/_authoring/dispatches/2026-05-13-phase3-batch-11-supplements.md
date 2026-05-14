# Dispatch — Phase 3 supplement-pass batch (11 supplements)

**Date:** 2026-05-13
**Phase:** 3 (supplement-pass fragments, Prompt B)
**Subagent type:** `general-purpose`
**Run mode:** background, all 11 fired in single parent message (parallel)
**Expected wall clock per agent:** 2–5 min
**Halt conditions per agent:** none (no external API calls)

This batch dispatched all remaining supplements after the magnesium standalone
run. The prompt is templated; only `supplement_id` + `display_name` vary across
agents. Stored as a batch log (not 11 individual files) because the prompts
are functionally identical post-substitution.

---

## Agent ID table — ALL COMPLETED

| supplement_id | display_name | agent_id | fragments | wall clock |
|---|---|---|---|---|
| `ashwagandha` | Ashwagandha | `ab6d905322b5cf867` | 6 | 166s |
| `collagen` | Collagen | `ac540a0cfcfa6b255` | 2 | 66s |
| `creatine` | Creatine | `a5d6aab7b0d28d924` | 3 | 89s |
| `melatonin` | Melatonin | `a9397ad5cf2b6f4c5` | 1 | 53s |
| `omega-3` | Omega-3 Fatty Acids | `ac43ff91223a33fbd` | 3 | 100s |
| `prebiotics` | Prebiotics | `a299afe1b2fd228b0` | 1 | 51s |
| `probiotics` | Probiotics | `a1c91b699d524b8fd` | 2 | 76s |
| `shilajit` | Shilajit | `a0c9794c7923d2a0a` | 4 | 91s |
| `vitamin-b-complex` | Vitamin B-Complex | `acf1c4bbe7bee6ace` | 4 | 109s |
| `whey-protein` | Whey Protein | `a572f9d368a9d808a` | 2 | 62s |
| `yeast-protein` | Yeast Protein | `afdb06528355910de` | 3 | 88s |
| **TOTAL (batch)** | | | **31** | wall clock max ~166s (parallel) |
| + magnesium (prior run) | | | 5 | |
| **GRAND TOTAL Phase 3** | | | **36** | |

---

## Template prompt sent (with `<SUPPLEMENT_SLUG>` + `<DISPLAY_NAME>` substituted per agent)

```
You are running Phase 3 of the kyaloonAI RAG corpus authoring pipeline. Your task is to write supplement-pass fragments for the `<SUPPLEMENT_SLUG>` supplement across all relevant ailments.

## Your assignment

supplement_id: `<SUPPLEMENT_SLUG>`
display_name: `<DISPLAY_NAME>`

## Working directory

/Users/rohanmalik/kyaloonAI

## Required reading (READ THIS FILE FIRST, FRONT-TO-BACK)

Read `/Users/rohanmalik/kyaloonAI/data/_authoring/prompts/prompt-b-supplement-fragment.md`. That file contains your COMPLETE task specification, including:
- The exact fragment file format (front-matter + Pivot entry + optional enrichments)
- The fragment output path pattern: `data/ailments/_fragments/<ailment_id>/<SUPPLEMENT_SLUG>.md`
- Confidence thresholds for Pivot entry inclusion (strong/moderate/weak)
- Confidence thresholds for Comparison + Demographic enrichments
- Constraints (citations, tone, length, what NOT to do)
- The 12 canonical ailment IDs
- Reporting back format

Follow it precisely. If anything in this dispatch conflicts with the prompt file, the prompt file wins.

## Matrix lookup

The supplement-to-ailment matrix is at `/Users/rohanmalik/kyaloonAI/data/_internal/ailment-supplement-matrix.json`. Look up `ailments.*.per_supplement.<SUPPLEMENT_SLUG>` across all 12 ailments. The matrix is PERMISSIVE — flagged means "source mentions present", not necessarily "evidenced enough to write a fragment". You make the final call per ailment.

## Source documents (the ONLY files you read for content)

- `~/RealDose/data/category-research/<SUPPLEMENT_SLUG>-research.md`
- `~/RealDose/data/rubrics/<SUPPLEMENT_SLUG>-evaluation-rubric-v2.md`

(No Wikipedia — dropped from the pipeline 2026-05-13.)

## Tool usage notes

- Use `Read` for the matrix and the two source files.
- Use `Bash` for `mkdir -p data/ailments/_fragments/<ailment>/` per fragment.
- Use `Write` for each fragment file.
- DO NOT use WebSearch / WebFetch / parallel-cli. Phase 3 is curated-docs-only.

## What you produce

Zero or more fragment files at `/Users/rohanmalik/kyaloonAI/data/ailments/_fragments/<ailment_id>/<SUPPLEMENT_SLUG>.md`. One file per ailment where:
- The source documents explicitly support <SUPPLEMENT_SLUG> for this ailment with at least one cited study
- AND the support is not refuted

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

## Why batch-as-one-file vs 11 individual files

The 11 prompts are functionally identical post-substitution. A single batch file with the template + substitution table preserves full reproducibility (anyone can reconstruct the exact prompt sent to any of the 11 agents) without bloating the dispatches/ directory with near-duplicate content. If future dispatches have meaningfully different per-agent prompts (e.g., per-supplement extra instructions), those will be logged as individual files.

## Completion reports (collected as agents land)

### `ac540a0cfcfa6b255` — collagen (completed)
- 2 fragments: `joint_mobility` (strong, comparison), `recovery_muscle` (moderate, comparison)
- Skipped 5 matrix-flagged ailments correctly (stress_anxiety, focus_cognition, immunity, gut_digestion, weight_metabolism) — all were keyword false-positives

### `a9397ad5cf2b6f4c5` — melatonin (completed)
- 1 fragment: `sleep` (strong, comparison + demographic)
- Skipped 9 matrix-flagged ailments correctly. Notable: skipped `cardiometabolic` because source flags diabetes-drug interaction + AHA 2025 HF-risk signal (closer to refuted than supported)
- Honest report: "evidence base is overwhelmingly sleep-specific"

### Remaining (running)
- ashwagandha, creatine, omega-3, prebiotics, probiotics, shilajit, vitamin-b-complex, whey-protein, yeast-protein
