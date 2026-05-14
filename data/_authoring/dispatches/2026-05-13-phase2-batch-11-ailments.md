# Dispatch — Phase 2 batch (11 remaining ailments, 4-at-a-time queue)

**Date:** 2026-05-13
**Phase:** 2 (ailment research, Prompt A)
**Subagent type:** `general-purpose`
**Run mode:** background, **4-at-a-time queue with dynamic refill**
**Expected wall clock per agent:** 15–30 min (3 sequential Parallel AI `ultra` runs + concurrent web research + synthesis)
**Halt conditions per agent:** both `PARALLELS_API_KEY_0` and `PARALLELS_API_KEY_1` fail → halt, do not fall back to web-only

This dispatch covers the 11 ailments remaining after `sleep` (which was the initial Phase 2 test). Concurrency cap of 4 (vs the standalone Phase 3 batch's full parallel) because each Phase 2 agent makes 3 Parallel AI `ultra` API calls — keeping 4 in flight at a time avoids contention on the Parallel account and keeps console output manageable.

## FAILURE WAVE (2026-05-13 ~01:30 local)

5 agents failed simultaneously due to:
- Claude API daily usage cap (hormonal_menstrual hit "out of extra usage")
- 600s stream watchdog vs slow `ultra` runs (mood, gut_digestion, weight_metabolism, recovery_muscle stalled)
- Fallback regex missed `Insufficient credit` (weight_metabolism + recovery_muscle agents could not pivot to key _1)

| ailment_id | agent_id | failure mode |
|---|---|---|
| `mood` | `a1782f2d18abe2fc5` | 600s watchdog stall |
| `gut_digestion` | `ac78e85fcf757a540` | 600s watchdog stall |
| `weight_metabolism` (1st retry) | `a5e2d726e6a6af3c3` | 600s watchdog stall + regex miss |
| `weight_metabolism` (original) | `af23f5d54c2509c78` | premature exit after 8.5 min (--no-wait misuse) |
| `hormonal_menstrual` | `a87f849d2dd5d71d1` | Claude API daily cap (76s) |
| `recovery_muscle` | `abee7fd859d1148be` | 600s watchdog stall + regex miss |

## Mitigations landed in prompt-a (2026-05-13)

1. Changed processor recommendation from `ultra` → `ultra-fast` (5-10 min per run, comfortably inside 600s watchdog)
2. Fallback regex now matches `unauthori[sz]ed|forbidden|invalid.api.key|insufficient.credit|insufficient.balance|^.*40[13]` (was missing the insufficient-credit cases)
3. Added explicit warning forbidding `--no-wait`
4. Added 600s watchdog rationale in prompt body

## Retry dispatch (2026-05-13 after Claude quota reset)

| ailment_id | display_name | agent_id (retry) | notes |
|---|---|---|---|
| `mood` | Mood | `a3601ffea685fd6e4` | uses ultra-fast per prompt-a fix |
| `gut_digestion` | Gut & Digestion | `a677099f47f2b41fb` | uses ultra-fast |
| `weight_metabolism` | Weight & Metabolism | `afca13f6dbd9513d8` | 3rd attempt — uses ultra-fast + fixed regex |
| `hormonal_menstrual` | Hormonal & Menstrual | `aa0987e34b20d3e66` | 2nd attempt — uses ultra-fast |

## Still in queue (waiting for slots after the retry batch finishes)

1. `recovery_muscle` — Recovery & Muscle
2. `cardiometabolic` — Cardiometabolic Health

## Completed

### `a60a9ef062f551fba` — joint_mobility ✅ (~24 min wall clock)
- 8 sections filled, 794 words
- Parallel runs: 3 (all via `_1` after `_0` insufficient-credit fallback)
- Web searches: 28
- Supplements referenced: collagen (hydro + UC-II), omega-3, vitamin D, calcium, creatine, whey-protein, **Boswellia + curcumin/turmeric** (NOT in our 13-supplement corpus — surfaced for missing-categories log)
- Refuted / de-emphasized: glucosamine, chondroitin, MSM, oral hyaluronic acid, SAMe (placed in "When NOT to supplement")
- Notable: Lugo 2016 UC-II trial (n=191, 13-centre south India) corroborated by both Parallel and RealDose collagen rubric — high-confidence India-specific evidence

### `a38f968f452d8e8e6` — stress_anxiety ✅ (~31 min wall clock)
- 8 sections filled, 847 words (slightly over target; Pivot empty per spec)
- Parallel runs: 3 (all via `_1`)
- Web searches: 21
- Canonical supplements referenced: ashwagandha, magnesium, vitamin-b-complex, shilajit, creatine
- Surfaced as evidence-supported but OUTSIDE corpus: Silexan/lavender (strong evidence per Parallel — explicitly omitted from brief because not in 13-supplement portfolio), saffron, holy basil/tulsi, L-theanine, omega-3
- Refuted / placed in "When NOT": kava, valerian, CBD, 5-HTP, oral GABA
- Conflicts: Magnesium meta (Boyle 2017) downgraded from "strong" to "moderate, low-baseline cohorts"
- Notable: agent omitted Silexan correctly despite strong evidence — discipline win

### `a89467f24d4d4f1b1` — energy ✅ (~30 min wall clock)
- 8 sections filled, 799 words
- Parallel runs: 3 (all via `_1` after `_0` insufficient-credit fallback)
- Web searches: 17
- Supplements in canonical corpus referenced: ashwagandha, vitamin-b-complex, whey-protein, creatine, shilajit
- Surfaced as relevant but OUTSIDE corpus: iron (NHM IFA program, 51% B12 deficiency in India), B12 (vegetarian-specific), vitamin D (sarcopenia), CoQ10 (statin patients), rhodiola — categorized as clinical-condition workups (physician-managed) vs OTC categories. Worth flagging to product team.
- Refuted: multivitamins for fatigue in healthy adults (Markun 2021; USPSTF 2022)
- Conflicts: none material; Parallel + RealDose agree on ashwagandha 4-8wk onset (not "instant energy"); thyrotoxicosis case reports; 51%/65-70% Indian B12 deficiency

## Queue management protocol

- On each completion notification: dispatch the next queued ailment + append to this log
- Maintain 4 in flight until queue exhausted
- Final wave will have 3 agents (3 + 4 + 4 = 11 total)
- All 11 dispatch agent IDs + completion summaries get appended to this file

## Per-agent prompt template (substituted with each ailment's slug + display + aliases)

```
You are running Phase 2 of the kyaloonAI RAG corpus authoring pipeline. Your task is to research and author the ailment brief for the `<SLUG>` ailment.

## Your assignment

ailment_id: `<SLUG>`
display_name: `<DISPLAY_NAME>`
aliases:
  - <alias 1>
  - <alias 2>
  ...

## Working directory

/Users/rohanmalik/kyaloonAI

## Required reading (READ THIS FILE FIRST, FRONT-TO-BACK)

Read `/Users/rohanmalik/kyaloonAI/data/_authoring/prompts/prompt-a-ailment-research.md`. That file contains your COMPLETE task specification. Follow it precisely.

## Matrix slice

Read `/Users/rohanmalik/kyaloonAI/data/_internal/ailment-supplement-matrix.json` at `ailments.<SLUG>` — the matrix lists which supplements have source mentions. Permissive list; deep-read only the supplements relevant to your synthesis.

## Reporting back

Per the prompt's "Reporting back" section. Under 300 words. File at `/Users/rohanmalik/kyaloonAI/data/ailments/<SLUG>.md` is the artifact.

## Halt conditions

If both `PARALLELS_API_KEY_0` and `PARALLELS_API_KEY_1` fail, HALT. Do not fall back to web-only.
```

## Why a lighter prompt than the sleep dispatch

The sleep Phase 2 dispatch included narrative context about the matrix's specific supplement-snippet counts. With 11 more ailments to dispatch, that became prompt-template overhead. Agents look up the matrix themselves via `Read` (instructed in the prompt-a file). The dispatch is now slug + display + aliases + path pointers — minimal, since the prompt file carries the full spec.

## Completion reports (appended as agents land)

(populated as notifications fire)
