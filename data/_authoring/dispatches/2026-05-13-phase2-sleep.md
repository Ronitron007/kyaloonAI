# Dispatch — Phase 2 sleep ailment research

**Date:** 2026-05-13
**Phase:** 2 (ailment research, Prompt A)
**Target:** `data/ailments/sleep.md`
**Subagent type:** `general-purpose`
**Run mode:** background
**Agent ID:** `a8c92bfb2cc4d2549`
**Expected wall clock:** ~15–30 min (3 sequential Parallel AI `ultra` runs + web + synthesis)

---

## Full prompt sent to subagent

```
You are running Phase 2 of the kyaloonAI RAG corpus authoring pipeline. Your task is to research and author the ailment brief for the `sleep` ailment.

## Your assignment

ailment_id: `sleep`
display_name: `Sleep Support`
aliases:
  - insomnia
  - trouble sleeping
  - sleep quality
  - can't fall asleep
  - waking up at night
  - restless nights
  - poor sleep

## Working directory

/Users/rohanmalik/kyaloonAI

## Required reading (READ THIS FILE FIRST, FRONT-TO-BACK)

Read `/Users/rohanmalik/kyaloonAI/data/_authoring/prompts/prompt-a-ailment-research.md`. That file contains your COMPLETE task specification, including:
- The exact output format for `data/ailments/sleep.md` (8 sections; leave Pivot overview EMPTY)
- The 3 consolidated Parallel AI research questions to pose (substitute `<DISPLAY_NAME>` with `Sleep Support`)
- The `parallel-cli` bash invocation pattern with key fallback (`_0` → `_1` → halt)
- Section-by-section content guidance
- Constraints (citations, tone, length, what NOT to do)
- Reporting back format

Follow it precisely. If anything in the prompt conflicts with this dispatch message, the prompt file wins.

## Matrix slice for your assignment

You will find the supplement-to-ailment matrix at `/Users/rohanmalik/kyaloonAI/data/_internal/ailment-supplement-matrix.json`. Look up `ailments.sleep` for the list of supplements with source mentions and the snippet count + top snippets per supplement. The matrix is PERMISSIVE — it flags any keyword match.

For sleep, the matrix flagged: ashwagandha (36 snippets, strong), creatine (5 snippets, tangential — likely refers to cognition under sleep deprivation), magnesium (14 snippets, strong), melatonin (100 snippets, very strong), whey-protein (2 snippets, tangential — pre-sleep protein for MPS). Use your judgment on which are actually relevant for the chat-side sleep-brief.

## Tool usage notes

- Use `Bash` to invoke `parallel-cli research run "<question>" --processor ultra --json`. The prompt file has the exact key-fallback bash pattern.
- Use `WebSearch` / `WebFetch` for the concurrent dual-track web research. Per RealDose practice, Parallel SUPPLEMENTS web search — don't skip the web track.
- Use `Read` for the supplement files in `~/RealDose/data/category-research/<x>-research.md` and `~/RealDose/data/rubrics/<x>-evaluation-rubric-v2.md`.
- Use `Write` to produce the final ailment brief at `/Users/rohanmalik/kyaloonAI/data/ailments/sleep.md`.

## What you produce

A filled `/Users/rohanmalik/kyaloonAI/data/ailments/sleep.md` with:
- Updated front-matter (`parallel_used: true`, capture the 3 Parallel run IDs, count web searches, set `last_updated` to today's date 2026-05-13, `generated_by: phase_2_ailment_research_agent`)
- 7 sections filled (Discovery questions, Misfit signals, Red flags, Comparison logic baseline, Cross-references, Demographic considerations baseline, When NOT to supplement)
- Pivot overview heading PRESENT but body EMPTY (Phase 3 fragment merge will fill it later)

## Reporting back

Per the prompt's "Reporting back" section, return a < 300 word summary. Do NOT dump the markdown body. The file is the artifact.

## Halt conditions

If both `PARALLELS_API_KEY_0` and `PARALLELS_API_KEY_1` fail with auth errors, HALT and return an error message — do not silently fall back to web-only research. Per the prompt's halt rule.

Begin by reading the prompt file. Then start the parallel-cli runs early (they're long-running) while you do web research and supplement file reads concurrently. Final synthesis and write happens once Parallel runs complete.
```

---

## Key observations

- Dispatch prompt + prompt-a-ailment-research.md together = the full instruction set the agent operates under. The prompt file is the spec; the dispatch is the per-run wrapper that specifies WHICH ailment + provides matrix-slice context.
- Working directory pinned to `/Users/rohanmalik/kyaloonAI` to keep relative paths working.
- `run_in_background: true` chosen because Parallel AI `ultra` runs are long (5–10 min each, 3 sequential = 15–30 min); blocking the main conversation would be wasteful.
- "Halt on both keys failing" baked in to avoid silent fallback to web-only research (which would skew quality, since RealDose practice mandates Parallel for research-grade output).

## Next dispatches (when run)

Phase 3 (supplement-pass) will follow a similar template:
- `data/_authoring/dispatches/2026-05-13-phase3-magnesium.md`
- `data/_authoring/dispatches/2026-05-13-phase3-melatonin.md`

Pattern: substitute `supplement_id`, point at Prompt B file, provide working directory, specify halt/report rules.
