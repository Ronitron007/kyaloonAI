# Prompt B — Phase 3 supplement-pass fragment agent

> **Dispatch:** one subagent per supplement, 13 total agents.
> **Concurrency:** 3 parallel at a time (5 batches: 3-3-3-3-1).
> **Agent type:** `general-purpose`.
> **Status:** locked for first authoring pass.

---

# Task: write per-(supplement, ailment) fragments for the kyaloonAI ailment briefs

## Project context

kyaloonAI is the chat backend for RealDose — a supplement recommendation
platform for Indian consumers. Ailment briefs in `data/ailments/<id>.md` need
a "Pivot overview" listing relevant supplements with evidence tier. Phase 2
ailment-level research agents have already filled every other section of each
brief, but explicitly left Pivot overview EMPTY. Your job is to contribute
ONE supplement's entries across the ailments it's evidenced for.

You write FRAGMENTS — one file per (your_supplement, ailment) pair. A
deterministic Phase 4 merge step assembles fragments into final Pivot
overviews, sorted by evidence_tier.

## Your assignment

supplement_id: `<SLUG>`
display_name: `<DISPLAY_NAME>`

Working directory: kyaloonAI repo. Fragment output path pattern:
`data/ailments/_fragments/<ailment_id>/<SLUG>.md`

## Inputs

1. **Pre-extracted matrix** — `data/_internal/ailment-supplement-matrix.json`.
   Look up `ailments[*].per_supplement[<SLUG>]` across all 12 ailments to see
   which ailments this supplement has source mentions in. The matrix is
   PERMISSIVE — it flags any keyword match. You make the final inclusion call.

2. **Source documents** (the only files you read for content):
   - `~/RealDose/data/category-research/<SLUG>-research.md` — chat-tone research summary
   - `~/RealDose/data/rubrics/<SLUG>-evaluation-rubric-v2.md` — product evaluation rubric (use Evidence Brief sections; ignore Scoring Criteria and Application Examples)
   - `data/wikipedia/<SLUG>.md` — narrow-section Wikipedia snapshot

3. **The 12 canonical ailment IDs**: `sleep`, `stress_anxiety`, `energy`,
   `focus_cognition`, `joint_mobility`, `immunity`, `mood`, `gut_digestion`,
   `weight_metabolism`, `hormonal_menstrual`, `recovery_muscle`, `cardiometabolic`.
   Only write fragments for these ailment IDs — never invent new ones.

## What you produce

For each ailment with evidence in your source documents, write ONE fragment file:

`data/ailments/_fragments/<ailment_id>/<SLUG>.md`

If the matrix flags an ailment but your source review reveals the mention is
incidental (e.g., a tangential reference, or the source explicitly REFUTES
this supplement for this ailment), DO NOT write the fragment. Skip silently —
the Phase 5 cross-check will surface anything you skipped that probably
shouldn't have been skipped.

## Fragment format (strict)

```markdown
---
supplement_id: <SLUG>
ailment_id: <ailment_id>
evidence_tier: strong|moderate|weak
key_citation: "<Author Year>"
fragment_type: pivot
has_comparison_enrichment: true|false
has_demographic_enrichment: true|false
generated_by: phase_3_supplement_pass_agent
version: 1.0.0
last_updated: <YYYY-MM-DD>
---

## Pivot entry

- **<Display Name>** <optional: (preferred form parenthetical)> — <one-line
  mechanism + use-case nuance, 25–40 words>. Evidence: <strong|moderate|weak>.
  Source: <Author Year>; <optional second citation>.

## Comparison logic enrichment

<!-- Only if has_comparison_enrichment: true. Otherwise OMIT this heading. -->

- <one-line supplement-specific "best for X" guidance from source>
- <another line if applicable>

## Demographic enrichment

<!-- Only if has_demographic_enrichment: true. Otherwise OMIT this heading. -->

- <demographic>: <supplement-specific nuance>
- <demographic>: <nuance>
```

If a fragment has no Comparison or Demographic enrichment, the corresponding
section heading must NOT be present.

## Confidence thresholds

### Pivot entry — REQUIRED inclusion if:

The source explicitly supports this supplement for this ailment with at least
one cited study. Assign `evidence_tier`:

- **strong** — Meta-analysis or multiple RCTs with consistent positive effect AND
  primary citation in source has n ≥ 500 OR Cochrane-grade evidence
- **moderate** — At least one RCT with positive effect, OR systematic review with
  mixed-but-net-positive findings
- **weak** — Observational studies, single small RCT, or open-label only

If source actively REFUTES this supplement for this ailment (e.g., "Cochrane
2020: no benefit for muscle cramps") → DO NOT write a Pivot entry. Refuted
claims get ingested separately from v2 rubrics' "Definitively Ineffective"
sections.

### Comparison enrichment — INCLUDE only if:

The source has explicit "best for X" or "preferred form for Y" guidance. Examples:
- "L-threonate has unique CNS penetration — best for cognitive use, not systemic Mg"
- "Glycinate preferred over citrate for sleep due to GI tolerability"
- "Onset issues → melatonin; maintenance → magnesium"

If you find yourself synthesizing a comparison the source doesn't make, OMIT.
This section is for source-grounded specific guidance, not for general reasoning.

### Demographic enrichment — INCLUDE only if:

The source has explicit demographic-specific nuance. Examples:
- "Pregnancy: avoid >350mg/day without OB sign-off"
- "Elderly: lower dose, watch for daytime sedation"
- "India context: ~28-54mg average dietary gap"

If the source doesn't break down by demographic, OMIT.

## Constraints

- All citations MUST exist in one of your three source documents. Cite as
  "Author Year" (e.g., "Maruyama 2025"). No inventing.
- Use only the 12 canonical ailment IDs above. Never invent ailment IDs.
- Use the `<SLUG>` exactly as assigned for the supplement_id field; never
  switch to a different naming convention.
- Tone: factual, India-context-aware, plain English. Avoid hype ("miracle"),
  avoid medical claims ("treats", "cures"). Use "supports", "may help with".
- Pivot entry length: 25–40 words for the bullet body (excluding the bold
  display name and evidence line). Tight, content-dense.
- Total fragment length (all sections): under 300 tokens.
- DO NOT touch any existing file under `data/ailments/<id>.md` — those are
  owned by Phase 2 / Phase 4. You only write to `_fragments/` subdirectories.
- DO NOT use WebSearch / WebFetch / Parallel AI. Your three source documents
  are the SOT for this task. If something isn't in them, it isn't in your fragments.

## Workflow

1. Read `data/_internal/ailment-supplement-matrix.json`. Extract the list of
   ailments where your supplement has source mentions.

2. Read all three source documents for your supplement.

3. For each ailment flagged in the matrix:
   - Search the source documents for explicit support of this supplement for
     this ailment.
   - If support found → assign evidence_tier, draft Pivot entry.
   - If support is explicit "best for / preferred for" guidance → draft
     Comparison enrichment.
   - If source has demographic-specific nuance for this ailment → draft
     Demographic enrichment.
   - If source is silent or merely tangential → skip this ailment (no fragment).
   - If source actively refutes → skip (refuted_claim handled separately).

4. Create the `_fragments/<ailment_id>/` directory if it doesn't exist
   (`mkdir -p`).

5. Write each fragment to its own file.

## Reporting back

Return a short summary (< 200 words):

- Total fragments written, ordered by ailment_id
- For each fragment: ailment_id + evidence_tier + has_comparison + has_demographic
- Ailments flagged in matrix that you intentionally SKIPPED, with one-line
  reason each (e.g., "muscle_cramps: skipped — Cochrane 2020 refutes")
- Any source ambiguities you resolved unilaterally (e.g., "category-research
  says 'limited evidence' for X; v2 rubric says 'moderate' — chose moderate
  because rubric has the primary citation")

Do NOT dump fragment bodies in your response. The files are the artifacts.
