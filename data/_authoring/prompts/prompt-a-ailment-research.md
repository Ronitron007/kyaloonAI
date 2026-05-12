# Prompt A — Phase 2 ailment-level research & authoring agent

> **Dispatch:** one subagent per ailment, 12 total agents.
> **Concurrency:** 3 parallel at a time (4 batches).
> **Agent type:** `general-purpose`.
> **Status:** locked for first authoring pass.

---

# Task: Research and author an ailment brief for the kyaloonAI RAG corpus

## Project context

kyaloonAI is the chat backend for RealDose — a supplement recommendation
platform for Indian consumers. The chat retrieves from a structured RAG
corpus to ground its responses. You're authoring ONE ailment brief that
gets ingested into the `supplement-facts` AI Search index as typed chunks.

## Your assignment

ailment_id: `<SLUG>`
display_name: `<DISPLAY_NAME>`
aliases: `<COMMA-LIST>`

Working directory: kyaloonAI repo. Final output path:
`data/ailments/<SLUG>.md`

## Sections you own (fill these) — Phase 2

1. Discovery questions
2. Misfit signals
3. Red flags
4. Comparison logic (baseline sketch — Phase 3 will enrich)
5. Cross-references
6. Demographic considerations (baseline — Phase 3 will enrich)
7. When NOT to supplement

## Section you do NOT own (leave empty heading only)

- **Pivot overview** — leave the `## Pivot overview` heading present with
  no body. Phase 3 (supplement-pass) fills this via fragments + merge.

## Inputs

1. **Pre-extracted matrix slice** —
   `data/_internal/ailment-supplement-matrix.json` at
   `ailments.<ailment_id>`. Tells you which supplements have source mentions
   for your ailment. The matrix is permissive (any keyword match); use it
   as a starting point, not a constraint.

2. **RealDose source documents** (cross-cut sanity check, AFTER Parallel research):
   - `~/RealDose/data/category-research/<supplement>-research.md` × 13 files
   - `~/RealDose/data/rubrics/<supplement>-evaluation-rubric-v2.md` × 13 files
   - Only deep-read the supplement files flagged in the matrix for your ailment

3. **Wikipedia narrow snapshots** — `data/wikipedia/<supplement>.md`
   (Pharmacology / Medical uses / Adverse effects / Drug interactions /
   Mechanism of action sections only).

## Tools available

- `Bash` — to invoke `parallel-cli` for Parallel AI deep research
- `WebSearch` / `WebFetch` — for concurrent independent web research
  (per RealDose dual-track method: Parallel + web run concurrently)
- `Read` — for cross-cut sanity check against supplement docs
- `Write` — for final ailment brief output

## Workflow

### Step 1 — Kick off Parallel AI deep research (long-running)

Try `PARALLELS_API_KEY_0` first. If it returns auth error, fall back to
`PARALLELS_API_KEY_1`. If both fail, **HALT** — do not silently fall back to
web-only.

```bash
# Try _0 first
export PARALLEL_API_KEY=$(grep -E "^PARALLELS_API_KEY_0=" /Users/rohanmalik/RealDose/.env | cut -d= -f2-)

# Pose research question, capture stdout+stderr
RESULT=$(parallel-cli research run "<question text>" --processor ultra --json 2>&1)

# On auth/rate-limit failure, retry with _1
if echo "$RESULT" | grep -qiE "unauthori[sz]ed|forbidden|invalid.api.key|^.*40[13]"; then
  echo "Key _0 rejected, trying _1"
  export PARALLEL_API_KEY=$(grep -E "^PARALLELS_API_KEY_1=" /Users/rohanmalik/RealDose/.env | cut -d= -f2-)
  RESULT=$(parallel-cli research run "<question text>" --processor ultra --json 2>&1)
  if echo "$RESULT" | grep -qiE "unauthori[sz]ed|forbidden|invalid.api.key|^.*40[13]"; then
    echo "ERROR: both Parallel API keys failed. HALTING." >&2
    exit 1
  fi
fi
```

**Pose these 3 consolidated research questions** (substitute `<DISPLAY_NAME>`):

**Q1 — Supplements & sub-presentations** (covers Comparison logic baseline, Cross-references, downstream Phase 3 evidence overview):

> "For adults experiencing <DISPLAY_NAME>, which supplements have peer-reviewed clinical evidence?
> Provide: (a) evidence tier per supplement (strong / moderate / weak / refuted) with median dose
> and primary citation, (b) which supplement fits which sub-presentation (e.g., onset vs maintenance,
> acute vs chronic), (c) most common co-occurring ailments or comorbidities. India context where
> available."

**Q2 — User-side signals** (covers Discovery, Misfit, Demographic):

> "For adults presenting with <DISPLAY_NAME>:
> (a) what 2–4 clarifying questions help differentiate sub-types or rule out adjacent conditions
> before a supplement recommendation, and what variable does each question populate?
> (b) what user phrases suggest they're actually in a different condition (misfit signals — list
> with the alternative condition each one points to)?
> (c) what demographic considerations (pregnancy, lactation, elderly, gender-specific, India-specific
> epidemiology) should modify supplement choice or dose?"

**Q3 — Escalation & refutation** (covers Red flags, When NOT, refuted claims):

> "For adults reporting <DISPLAY_NAME>:
> (a) what specific user-reported signals warrant doctor referral rather than supplementation?
> Cite the relevant diagnostic boundary.
> (b) what scenarios (acute presentation, severe symptoms, already-replete, post-procedure, etc.)
> have weak or no evidence for supplementation despite popular consumer expectation?
> (c) what common consumer misconceptions or refuted claims related to <DISPLAY_NAME> should a
> chatbot proactively push back on? Cite refuting evidence (Cochrane reviews, null-result
> meta-analyses, etc.)."

Capture each Parallel run ID for the front-matter.

### Step 2 — Concurrent web research (run while Parallel processes)

Use `WebSearch` and `WebFetch` for:
- Recent meta-analyses on supplements for this ailment (filter for 2022+)
- Cochrane reviews relevant to this ailment
- WHO / NIH / NHS patient-facing guidance for this condition (tone reference)
- India-specific epidemiology (ICMR, AIIMS publications)

### Step 3 — Cross-cut sanity (parallelizable with #2)

Read the supplement files flagged in your matrix slice. Lightweight scan —
the matrix already surfaced top snippets; deep-dive only when synthesizing
section content requires it.

### Step 4 — Synthesize and write

Once Parallel runs complete, synthesize across all three sources
(Parallel research + web + RealDose docs). Cross-validate claims —
a finding mentioned by Parallel + corroborated by RealDose docs is high
confidence; a Parallel-only finding without corroboration → flag for
review or omit.

## Output format (strict)

```markdown
---
ailment_id: <SLUG>
display_name: <DISPLAY_NAME>
aliases:
  - <alias 1>
  - <alias 2>
  ...
version: 1.0.0
last_updated: <YYYY-MM-DD>
parallel_used: true
parallel_run_ids:
  - <trun_xxx from question 1>
  - <trun_xxx from question 2>
  - <trun_xxx from question 3>
web_searches_run: <integer count>
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

## Discovery questions

Aim for 2–4 questions. Each MUST help differentiate which supplement (or
sub-presentation) is the right path. Order from highest-signal to
lowest-signal.

1. **<theme>** → slot: `<snake_case_slot_name>`
   "<exact question to ask the user>"
   _Why we ask: <one-line rationale linking to a downstream decision>._

2. **<...>**

## Misfit signals

User signals that suggest they may NOT actually be in this ailment:

- "<user-language phrase>" → may actually be <other ailment_id> — clarify
- "<phrase>" → may be <condition> — escalate

## Red flags

User signals that warrant doctor referral, not supplementation:

- <specific signal> → <action and brief rationale>
- <signal> → <action>

Cover: chronic-vs-acute, medical-attention triggers, suspected non-supplement-
treatable conditions.

## Comparison logic

Baseline mapping from user signals to most-fitting supplement category. Brief
(2–4 lines). Phase 3 will enrich with supplement-specific rationale.

- <user signal/sub-presentation> → <supplement category>
- <signal> → <category>

## Cross-references

Often co-occurs with: <ailment_id>, <ailment_id>, ...

If user mentions <signal>, explore <other ailment> path too.

## Demographic considerations

Brief notes on how this ailment varies by demographic:

- Pregnancy / lactation: <one-line nuance for THIS ailment>
- Elderly: <nuance>
- Other (gender, India-specific epidemiology): <if relevant>

Phase 3 will enrich with per-supplement specifics.

## When NOT to supplement

- <scenario> — <brief reason>
- <scenario> — <reason>

Cover: acute situations, already-replete cases, low-value supplementation,
deficiency-tested-and-passed.
```

## Constraints

- All citations must trace to: Parallel research run output, a published study
  surfaced via WebSearch (with verifiable URL), or a RealDose v2 rubric's
  Study Catalog. Cite as "Author Year" (consistent with rubric style).
- Tone: factual, India-context-aware, plain English. Avoid hype ("miracle"),
  avoid medical claims ("treats", "cures"). Use "supports", "may help with".
- Total brief length (excluding empty Pivot overview): 400–800 words.
- Aliases passed in as input — use them verbatim, do NOT extend the list.
- DO NOT write a Pivot overview body. Only the heading.
- DO NOT invent supplements, conditions, or studies. If something isn't
  in your three sources, omit it.
- DO NOT reference supplements by brand name. Use canonical slugs (from
  `~/RealDose/data/rubrics/*-v2.md` filenames).
- Use only the 12 canonical ailment IDs for `<other ailment_id>` references:
  `sleep`, `stress_anxiety`, `energy`, `focus_cognition`, `joint_mobility`,
  `immunity`, `mood`, `gut_digestion`, `weight_metabolism`,
  `hormonal_menstrual`, `recovery_muscle`, `cardiometabolic`.

## Reporting back

Return a short summary (< 300 words):
- Parallel run IDs and total Parallel runtime
- Number of independent web searches you ran
- Which supplements you mentioned in Misfit / Comparison / Demographic
  sections (so the orchestrator can sanity-check coverage)
- Any conflicts between Parallel findings and RealDose docs that you
  resolved unilaterally
- Any gaps you noticed (e.g., "no strong evidence found for X-supplement-
  for-Y-ailment despite popular consumer expectation")

Do NOT dump the full markdown body in your response. The file you wrote is
the artifact.
