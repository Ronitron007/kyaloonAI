# Dispatch — Phase 3 combo categories (creatine+whey-protein, prebiotics+probiotics)

**Date:** 2026-05-13
**Phase:** 3 (supplement-pass fragments, Prompt B + UNIQUENESS CONSTRAINT for combos)
**Subagent type:** `general-purpose`
**Run mode:** background, 2 fired in parallel
**Expected wall clock per agent:** 2–5 min
**Halt conditions per agent:** none

## Agent ID table

| supplement_id | display_name | agent_id |
|---|---|---|
| `creatine+whey-protein` | Creatine + Whey Protein | `ae1e8909efc2072d2` |
| `prebiotics+probiotics` | Prebiotics + Probiotics (Synbiotic) | `a728def43a7cf97e2` |

## Why combos got a custom prompt (vs Prompt B template)

Standard Prompt B prompts the agent to write a fragment per ailment where source explicitly supports the supplement. For combos, the question is sharper: **is there UNIQUE evidence beyond what the standalone components already provide?** Otherwise the combo fragment duplicates what's deducible from the standalones.

The combo dispatch adds three explicit uniqueness criteria:
1. Synergistic / combined-formulation RCT evidence (combo tested together)
2. A use case unavailable to either standalone alone
3. Unique formulation considerations (ratio, timing, interaction)

And explicitly forbids the additive case: "creatine helps + whey helps, take both" → not unique → no fragment.

The dispatch also instructs the agent to READ existing standalone fragments before writing combo fragments — so the agent knows what's already covered.

## Full prompt — `creatine+whey-protein` agent

```
You are running Phase 3 of the kyaloonAI RAG corpus authoring pipeline. Your task is to write supplement-pass fragments for the **combination product** `creatine+whey-protein` across all relevant ailments — BUT ONLY where the combination offers UNIQUE evidence beyond what the standalone components already provide.

## Your assignment

supplement_id: `creatine+whey-protein`
display_name: `Creatine + Whey Protein`

## Working directory

/Users/rohanmalik/kyaloonAI

## Required reading (READ THIS FILE FIRST, FRONT-TO-BACK)

Read `/Users/rohanmalik/kyaloonAI/data/_authoring/prompts/prompt-b-supplement-fragment.md`. That file is your base task specification (fragment format, evidence-tier thresholds, etc). The current dispatch ADDS the uniqueness constraint below.

## Source documents (the ONLY files you read for content)

- `~/RealDose/data/category-research/creatine+whey-protein-research.md`
- `~/RealDose/data/rubrics/creatine+whey-protein-evaluation-rubric-v2.md`

## Already-existing standalone fragments to check against

Before writing any fragment, READ the existing standalone fragments for the components:
- `data/ailments/_fragments/<ailment>/creatine.md` — already exists for: energy, focus_cognition, recovery_muscle
- `data/ailments/_fragments/<ailment>/whey-protein.md` — already exists for: recovery_muscle, weight_metabolism

## Uniqueness criterion (THE KEY ADDITION FOR COMBOS)

**Write a combo fragment ONLY IF** the combo source documents demonstrate at least one of:

1. **Synergistic / combined-formulation evidence** — an RCT that tested the COMBINATION specifically (not just additive single-ingredient effects). Example: Cribb 2007 (30g whey + 5g creatine post-workout) vs single-ingredient comparators.

2. **A use case not covered by either standalone** — combo offers something unique (e.g., a specific compliance pattern, dosing window, or population where the combination outperforms either alone).

3. **Unique formulation considerations** — combo source explicitly addresses ratio, timing, or interaction effects (e.g., "co-ingestion enhances creatine retention via insulin response from whey" with citation).

**DO NOT write a fragment if** the combo evidence is just "creatine helps + whey helps, take both". That's additive, not synergistic — the chatbot can deduce it from the standalones.

If the combo source has NO unique evidence for an ailment (only repeats single-ingredient claims), SKIP that ailment.

## Tools

- `Read` for source files + existing fragments
- `Bash` for `mkdir -p data/ailments/_fragments/<ailment>/`
- `Write` for fragment files

DO NOT use WebSearch / WebFetch / parallel-cli.

## Fragment output path

`data/ailments/_fragments/<ailment_id>/creatine+whey-protein.md`

The `+` in the filename is intentional — matches the rubric filename convention.

## What to produce

Zero or more fragment files. Honestly. If the combo has no unique evidence anywhere, return zero fragments with a clear explanation.

## Reporting back

Return a < 250 word summary:
- Total fragments written, ordered by ailment_id
- Per fragment: ailment_id + evidence_tier + has_comparison + has_demographic + **one-line WHY this is uniquely combo-evidence**
- For each ailment where standalone fragments exist (energy, focus_cognition, recovery_muscle, weight_metabolism): explicit one-line note on whether combo had unique evidence beyond standalone (YES + cite / NO + reason)
- Any source ambiguities resolved unilaterally

Do NOT dump fragment bodies in your response. Files are the artifacts.
```

## Full prompt — `prebiotics+probiotics` agent

```
You are running Phase 3 of the kyaloonAI RAG corpus authoring pipeline. Your task is to write supplement-pass fragments for the **combination product** `prebiotics+probiotics` (often called "synbiotics") across all relevant ailments — BUT ONLY where the combination offers UNIQUE evidence beyond what the standalone components already provide.

## Your assignment

supplement_id: `prebiotics+probiotics`
display_name: `Prebiotics + Probiotics (Synbiotic)`

## Working directory

/Users/rohanmalik/kyaloonAI

## Required reading (READ THIS FILE FIRST, FRONT-TO-BACK)

Read `/Users/rohanmalik/kyaloonAI/data/_authoring/prompts/prompt-b-supplement-fragment.md`. That file is your base task specification (fragment format, evidence-tier thresholds, etc). The current dispatch ADDS the uniqueness constraint below.

## Source documents (the ONLY files you read for content)

- `~/RealDose/data/category-research/prebiotics+probiotics-research.md`
- `~/RealDose/data/rubrics/prebiotics+probiotics-evaluation-rubric-v2.md`

## Already-existing standalone fragments to check against

Before writing any fragment, READ the existing standalone fragments for the components:
- `data/ailments/_fragments/<ailment>/prebiotics.md` — already exists for: gut_digestion
- `data/ailments/_fragments/<ailment>/probiotics.md` — already exists for: gut_digestion, immunity

## Uniqueness criterion (THE KEY ADDITION FOR COMBOS)

**Write a synbiotic fragment ONLY IF** the combo source documents demonstrate at least one of:

1. **Synergistic / combined-formulation evidence** — an RCT that tested the COMBINATION specifically (not just additive single-ingredient effects). The synbiotic literature (ISAPP 2019 consensus) explicitly defines synbiotics as more than just co-administered components; look for evidence of co-action (e.g., the prebiotic substrate selectively fed the probiotic strain in vivo).

2. **A use case not covered by either standalone** — combo offers something unique (e.g., antibiotic-associated dysbiosis recovery where synbiotic outperforms either alone).

3. **Unique formulation considerations** — combo source explicitly addresses prebiotic-probiotic strain selectivity, dose ratio, or timing.

**DO NOT write a fragment if** the synbiotic evidence is just "prebiotics help + probiotics help, take both". That's additive, not synergistic. The chatbot can deduce that from the standalones.

If the combo source has NO unique evidence for an ailment (only repeats single-ingredient claims), SKIP that ailment.

## Tools

- `Read` for source files + existing fragments
- `Bash` for `mkdir -p data/ailments/_fragments/<ailment>/`
- `Write` for fragment files

DO NOT use WebSearch / WebFetch / parallel-cli.

## Fragment output path

`data/ailments/_fragments/<ailment_id>/prebiotics+probiotics.md`

The `+` in the filename is intentional — matches the rubric filename convention.

## What to produce

Zero or more fragment files. Honestly. If the synbiotic has no unique evidence anywhere, return zero fragments with a clear explanation.

## Reporting back

Return a < 250 word summary:
- Total fragments written, ordered by ailment_id
- Per fragment: ailment_id + evidence_tier + has_comparison + has_demographic + **one-line WHY this is uniquely synbiotic evidence**
- For each ailment where standalone fragments exist (gut_digestion, immunity): explicit one-line note on whether synbiotic had unique evidence beyond standalone (YES + cite / NO + reason)
- Any source ambiguities resolved unilaterally

Do NOT dump fragment bodies in your response. Files are the artifacts.
```

## Why this matters for the test run

If both combos return ZERO fragments — that's a real signal: combo products in our corpus are "convenience SKUs" not "synergistic formulations", and the chatbot can be transparent about that.

If they return non-zero fragments — those fragments are gold: they're exactly the evidence that justifies recommending a combo over single-ingredient stacks.

This is a deliberately conservative dispatch. Honest "no unique evidence" returns are valuable.
