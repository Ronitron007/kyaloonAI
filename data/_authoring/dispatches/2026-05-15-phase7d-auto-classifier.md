# Dispatch — Phase 7d auto-classifier for safety cross-check gaps

**Date:** 2026-05-15
**Phase:** 7d (auto-classifier pass before human review)
**Subagent type:** `general-purpose`
**Run mode:** background
**Agent ID:** `aef40e454a0b79921`
**Expected wall clock:** ~5–10 min (41 gaps × ~10–20s each for classification)
**Halt conditions:** none (no external API)

## Inputs the agent consumes

1. `data/_internal/safety-cross-check-report.json` — 41 gaps with snippets
2. Per supplement: `~/RealDose/data/category-research/<x>-research.md` + `~/RealDose/data/rubrics/<x>-evaluation-rubric-v2.md`
3. `data/_authoring/safety-condition-vocabulary.json`
4. `data/_authoring/prompts/prompt-c-safety-doc.md`
5. `data/safety/<x>.md` × 14 (current safety docs to check for rename opportunities)

## Output

`data/_internal/safety-gaps-classified.md` — for each gap:

| Verdict | Action |
|---|---|
| **ADD** | Real gap; agent drafts the safety entry per Prompt C format |
| **FALSE_POSITIVE_REGEX** | Wrong regex context (renal-in-adrenal, etc.); no action needed |
| **PRINCIPLED_SKIP** | Source mentions condition but for efficacy/refuted/mechanism — Phase 7b agent was right to skip |
| **RENAME_OR_CONSOLIDATE** | Entry exists under a different condition heading |

For ADD verdicts, the pre-drafted entries are ready for batch-application after user review.

## Why this pass

Phase 7c surfaced 41 candidate gaps. Naive ~50–60% false-positive rate makes purely-manual review slow. Auto-classifier triages so user only sees:
- A pre-filtered list of ADDs (with draft entries ready to drop in)
- Quick FALSE_POSITIVE / PRINCIPLED_SKIP confirmations
- Any RENAME suggestions

Sharply cuts user-side review time from "read 41 gaps" to "verify ~10–20 ADDs + spot-check classifications".

## Full prompt sent to subagent

(Verbatim prompt embedded — see git commit for full text.)
