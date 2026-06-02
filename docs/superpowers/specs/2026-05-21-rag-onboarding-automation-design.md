# RAG onboarding automation — design

**Status:** spec
**Author:** Rohan
**Date:** 2026-05-21
**Branch:** `rohan/rag-onboarding-spec`
**Related:** `docs/superpowers/specs/2026-05-20-category-sync-design.md` (this spec extends the same source-of-truth pattern from kyaloonAI's tool surface to the RealDose RAG corpus)

---

## 0. Read this first (for readers new to this codebase)

This spec assumes a working mental model of three things. If any of these are unfamiliar, read the linked files before continuing.

**(1) The "new category" lifecycle.** When Kyaloon evaluates a product in a category we've never scored before (e.g. `zinc`), the RealDose pipeline goes through a multi-step approval process: viability check → human review → rubric authoring → row inserted into Supabase `categories` table → product gets evaluated against the new rubric → product gets scored. After that, the **website** automatically reflects the new category (it reads Supabase live). But two other systems do not:

- The **chat LLM** in kyaloonAI doesn't know the new category exists because its tool enum + system prompt are baked at build time. This was the gap closed by the **category sync codegen** (spec `2026-05-20-category-sync-design.md`).
- The **RAG knowledge corpus** doesn't have any documents about the new supplement. Tools like `lookup_supplement_facts` and `lookup_safety` return nothing for the new category until docs are authored and ingested into AI Search.

This spec closes the second gap.

**(2) What "the RAG corpus" actually is.** Three families of markdown files in `RealDose/data/`:

- `data/ailments/<ailment_id>.md` — per-ailment briefs. One doc per ailment in the canonical vocabulary (`sleep`, `mood`, `gut_digestion`, etc.). These describe each ailment + which supplements help with it + comparison logic. **Re-authored when ailments change, not when supplements change.**
- `data/ailments/_fragments/<ailment_id>/<supplement_id>.md` — per-(ailment, supplement) fragments. Exists only when a supplement is therapeutically relevant for that ailment. A deterministic merge step (`merge-fragments.ts`) splices these into the ailment briefs.
- `data/safety/<supplement_id>.md` — per-supplement safety docs. One doc per supplement (including combos), with H2 sections for each safety condition.

So adding a new supplement `zinc` means: ONE new safety doc + zero-to-many new fragments (only for ailments zinc treats). The ailment briefs themselves don't get re-authored — they just get re-merged.

**(3) The RAG ingestion path.** Markdown files in `RealDose/data/` are not directly queried by the LLM. They get bundled and uploaded to a Cloudflare Worker endpoint (`/rag/upload`), which writes to R2, which Cloudflare AI Search auto-indexes (~6 hours latency to first index; force-sync option available for development). The LLM calls `env.AI.autorag().search(...)` to query the index. The full ingest pipeline is in `kyaloonAI/scripts/rag-ingest.ts` and `kyaloonAI/src/rag/`.

---

## 1. Problem

When a new supplement category gets added to Kyaloon, the RAG knowledge corpus needs new files. Today this is a multi-step, multi-script, hand-coordinated process:

| Step | Today | Failure mode |
|---|---|---|
| Knowing the supplement exists for RAG purposes | Hand-edit `data/_authoring/canonical-supplements.json` | Forgotten → downstream scripts silently skip the supplement |
| Generate empty safety doc | `pnpm tsx scripts/rag-authoring/generate-safety-templates.ts --supplements=<slug>` | Run-order dependency on step above |
| Fill safety doc body | Manual / LLM-driven | No tracking of "is this done" |
| Decide which ailments this supplement treats | Hand-decision from rubric | Inconsistent across new categories |
| Write empty ailment fragment stubs | Hand-create `data/ailments/_fragments/<ailment>/<slug>.md` | Easy to miss |
| Fill fragment bodies | Manual / LLM-driven | No tracking |
| Merge fragments into briefs | `pnpm tsx scripts/rag-authoring/merge-fragments.ts` | Forgotten → fragments authored but not visible to LLM |
| Cross-checks | `cross-check.ts` + `cross-check-safety.ts` | Forgotten → silent data corruption |
| Ingest | `pnpm tsx scripts/rag-ingest.ts --upload` | Forgotten → LLM still doesn't see the new supplement |

Each step has been forgotten in production at some point. We have observable drift right now: `l-theanine+vitamin-b-complex` has a rubric file but zero ailment fragments + missing from `canonical-supplements.json`. We don't know if that's intentional or just incomplete.

**This spec replaces the multi-step ritual with one resumable command that tracks state, halts at the points humans must intervene, and runs the deterministic glue automatically.**

---

## 2. Decisions (locked)

| # | Decision | Why |
|---|---|---|
| 1 | Source of truth = Supabase `categories` table | Same as category sync (decision symmetry). Eliminates `canonical-supplements.json` as a third independent hand-edited list. |
| 2 | LLM authoring is **human-reviewed**, not auto-applied | User: "manual check of docs created." Orchestrator pauses; human authors + reviews; orchestrator resumes. |
| 3 | LLM dispatch is OK for **proposing** ailment subsets (not for authoring docs) | User picked this in clarifying questions. Proposing is a list with rationale; review is cheap. Authoring is prose; review is expensive. |
| 4 | Single resumable orchestrator with state file, not subcommand soup | Matches the existing RealDose `run.ts` pattern (`--from-step`, scoped state files). Less to remember. |
| 5 | One unified flow for singles AND combos | Combos have the same structural shape (1 safety doc + N fragments) — they just typically have fewer fragments. No code branch needed. |
| 6 | Orchestrator lives in `kyaloonAI/scripts/` (not RealDose) | All authoring scripts already live there; existing `REALDOSE_ROOT` env lets them cross-write into `RealDose/data/`. Consistent. |
| 7 | `canonical-supplements.json` → `canonical-supplements.gen.json`, generated from Supabase | Mirror of `categories.gen.ts`. Separate PR. Drift becomes impossible. |

---

## 3. Glossary (terms used below)

- **Slug**: kebab-case identifier of a supplement (`whey-protein`, `prebiotics+probiotics`). Combo slugs join parent slugs with `+`.
- **Rubric** (v2): the evaluation criteria for a category, at `RealDose/data/rubrics/<slug>-evaluation-rubric-v2.md`. Authored during RealDose's eval pipeline; gate condition for this orchestrator.
- **Ailment**: a health condition the LLM can recommend supplements for (sleep, mood, gut_digestion, …). Canonical list in `RealDose/data/_authoring/canonical-ailments.json`. Out of scope for this spec — not modified per supplement.
- **Fragment**: a markdown snippet describing how supplement X helps ailment Y. Lives at `data/ailments/_fragments/<ailment>/<slug>.md`. Has front-matter (evidence_tier, key_citation, etc.) + body. Spliced into the ailment brief by `merge-fragments.ts`.
- **Ailment brief**: the human-readable doc at `data/ailments/<ailment>.md`. Mostly static; certain sections (Pivot overview, Comparison logic, Demographic considerations) get re-spliced when fragments change.
- **Safety doc**: per-supplement, at `data/safety/<slug>.md`. Has 18 H2 sections, one per safety condition (pregnancy, kidney disease, etc.). Mostly empty bodies (only filled where there's a real concern).
- **AI Search**: Cloudflare's hosted RAG service. Reads docs from R2, embeds them, exposes a `search()` binding the Worker calls. Index latency: ~6h auto, instant with `force_sync`. Spec §8 of `2026-05-01-cloudflare-migration-design.md` for full details.
- **Orchestrator**: this spec's new script (`scripts/onboard-supplement.ts`).
- **State file**: where the orchestrator persists "which phase is this slug in" between invocations. Path: `RealDose/data/_internal/onboarding-state.json`.

---

## 4. What changes for ONE new supplement (the actual delta)

This is the load-bearing answer that drives the rest of the design. For a new slug `<S>`:

**Files created:**
- `RealDose/data/safety/<S>.md` (one doc)
- `RealDose/data/ailments/_fragments/<ailment>/<S>.md` (N files, where N is whatever ailments the LLM/human determines `<S>` therapeutically addresses — typically 0–5)

**Files updated (deterministic re-runs of existing scripts):**
- `RealDose/data/ailments/<ailment>.md` — only the briefs whose `_fragments/<ailment>/` dir gained a new file. Updates are scoped to the `<!-- BEGIN merged --> … <!-- END merged -->` HTML-comment fences inside the brief; the human-written prose around the fences is untouched.
- `RealDose/data/_internal/cross-check-report.json` and `_internal/cross-check-safety-report.json` — full re-run, output JSON reports. (Cheap; reads the matrix + briefs, writes a report. No corpus mutation.)
- `RealDose/data/_internal/ailment-supplement-matrix.json` — **selective merge for `<slug>` only.** Other supplements' rows in the matrix are preserved verbatim — they didn't change because their source files didn't change. Requires the small fix to `extract-matrix.ts` documented in §7.
- Cloudflare R2 → AI Search index — partial upload (only new/changed docs).

**Files presupposed (must exist before the orchestrator can run):**
- `RealDose/data/rubrics/<S>-evaluation-rubric-v2.md` — written by RealDose's eval pipeline rubric-approval step.
- `RealDose/data/category-research/<S>-research.md` — written during the viability step. Optional (orchestrator does not require but uses if present).
- Supabase `categories` row for `<S>` — written by `approve-combo-rubric` tool during RealDose's rubric approval.
- `RealDose/data/_authoring/canonical-supplements.gen.json` — generated from Supabase by the sibling `gen-canonical-supplements.ts` script (see §10).

**Files NOT touched:**
- Other supplements' safety docs / fragments — those are independent.
- Ailment briefs that didn't gain a new fragment — merge-fragments is idempotent and scoped to changed ailments only.
- `canonical-ailments.json` — only changes when the ailment vocab itself changes (not when a supplement is added). Different workflow entirely.

---

## 5. The orchestrator: `kyaloonAI/scripts/onboard-supplement.ts`

### 5.1 Invocation

```bash
pnpm onboard:supplement <slug>            # advance from current phase
pnpm onboard:supplement <slug> --status   # report state without doing work
pnpm onboard:supplement <slug> --reset    # clear state for this slug (caution)
pnpm onboard:supplement <slug> --from=<phase>  # force-start at a phase (caution)
```

Env vars required:
- `REALDOSE_ROOT` — defaults to `../RealDose` relative to repo root.
- `SUPABASE_URL` + `SUPABASE_API_KEY` — needed only by phase `preflight` (validating the slug has a Supabase row) and by the sibling codegen.
- `RAG_UPLOAD_URL` + `RAG_UPLOAD_TOKEN` — needed only by phase `ingest`. Same envvars used by `scripts/rag-ingest.ts` today.

### 5.2 Preflight gate

Runs at the start of every invocation. If any check fails, halts with a descriptive error before touching state:

1. `<slug>` matches `/^[a-z0-9+\-]+$/` (kebab-case + optional `+` for combos).
2. `data/rubrics/<slug>-evaluation-rubric-v2.md` exists. (If not: "the RealDose pipeline must complete rubric approval before onboarding can start".)
3. Supabase `categories` table has a row for `<slug>`. (If not: "approve-combo-rubric hasn't run.")
4. `canonical-supplements.gen.json` includes `<slug>`. (If not: "run `pnpm gen:canonical-supplements` first.")
5. State file is readable and well-formed (or doesn't exist yet — both fine).

Preflight is read-only. It never writes state.

### 5.3 State file

Path: `RealDose/data/_internal/onboarding-state.json`. JSON object keyed by slug. Each slug's state:

```json
{
  "<slug>": {
    "phase": "wiki | safety_stub | safety_review | ailments_propose | ailments_review | fragments_stub | fragments_review | merge | cross_check | ingest | done",
    "started_at": "2026-05-21T...Z",
    "last_advanced_at": "2026-05-21T...Z",
    "ailments_proposed": ["sleep", "stress_anxiety"],
    "ailments_approved": ["sleep"],
    "history": [
      { "phase": "wiki", "completed_at": "...", "outputs": ["data/wikipedia/<slug>.md"] },
      ...
    ]
  }
}
```

Two-step "propose then approve" exists because phase `ailments_propose` writes the LLM's proposal into `ailments_proposed`, then halts. The human reviews, edits the `ailments_approved` array manually in the state file (or accepts as-is), then re-invokes — phase `fragments_stub` reads `ailments_approved`.

### 5.4 Phases

Each phase has: a "what runs" body, idempotency guarantees, and a halt condition.

| Phase | Type | What runs | Outputs | Halts? |
|---|---|---|---|---|
| `wiki` | automated | `pnpm tsx scripts/rag-authoring/scrape-wikipedia.ts --supplements=<slug>` | `data/wikipedia/<slug>.md` (or skipped if dir doesn't exist — Wikipedia phase is currently optional) | no |
| `safety_stub` | automated | `pnpm tsx scripts/rag-authoring/generate-safety-templates.ts --supplements=<slug>` | empty `data/safety/<slug>.md` with 18 H2 sections | no |
| `safety_review` | **pause** | print: "fill body of `data/safety/<slug>.md`, then re-invoke" | (none — waits for human) | **yes** |
| `ailments_propose` | LLM dispatch | run a Claude subagent: input = rubric + canonical-ailments; output = list of `{ailment_id, justification, evidence_tier_hint}`. Write into state file's `ailments_proposed`. | state file populated | no |
| `ailments_review` | **pause** | print: "review `ailments_proposed` in state file; copy approved ones into `ailments_approved`; re-invoke" | (none) | **yes** |
| `fragments_stub` | automated | for each ailment in `ailments_approved`: write empty `data/ailments/_fragments/<ailment>/<slug>.md` with front-matter scaffold + empty body | N stub files | no |
| `fragments_review` | **pause** | print: "fill bodies of each stub fragment; re-invoke" | (none) | **yes** |
| `merge` | automated | `pnpm tsx scripts/rag-authoring/merge-fragments.ts --ailments=<approved-ailments>` | updated ailment briefs (between `<!-- BEGIN merged -->` markers) | no |
| `cross_check` | automated | `SUPPLEMENTS=<slug> pnpm tsx scripts/rag-authoring/extract-matrix.ts` (selective merge — see §7.4), then `pnpm tsx scripts/rag-authoring/cross-check.ts` + `cross-check-safety.ts` | updated `_internal/ailment-supplement-matrix.json` (only `<slug>`'s rows changed) + `cross-check-report.json` + `cross-check-safety-report.json` | no |
| `ingest` | automated | `pnpm tsx scripts/rag-ingest.ts --upload --supplements=<slug>` (extends existing script to support per-supplement upload — see §7) | uploaded to Cloudflare R2 / AI Search | no |
| `done` | terminal | print: "onboarding complete for `<slug>`. Verify with `lookup_supplement_facts` against the chat backend." | (none) | yes |

### 5.5 Resume semantics

Calling `pnpm onboard:supplement <slug>`:
- If state file has no entry for `<slug>`: start at `wiki`.
- If state file has phase `X` recorded: advance through `X+1`, `X+2`, … until either (a) a halt phase, or (b) `done`.
- If invoked while phase is a halt phase (e.g. `safety_review`): re-check whether the halt condition is now satisfied (file has non-empty body / `ailments_approved` non-empty / fragment stubs are non-empty). If yes, advance. If no, print what's still missing.

Halt-condition checks must be cheap and conservative. Examples:
- `safety_review`: check `wc -l data/safety/<slug>.md` > some threshold (e.g. 30 lines — empty template is ~20). If not satisfied: "safety doc still looks like a template; fill it and re-invoke."
- `ailments_review`: state file `ailments_approved` array is non-empty (or explicitly set to `[]` to signal "no applicable ailments — proceed anyway").
- `fragments_review`: every fragment in `ailments_approved` has body content (file has content beyond front-matter).

### 5.6 What automation does NOT cover

The orchestrator does not author prose. Filling safety doc bodies and fragment bodies is the human's job. The orchestrator just creates the scaffolding, halts, and validates the human's output looks non-empty before proceeding. The "manual check" is intrinsic — the dev's authoring is the check.

The orchestrator does not push commits, open PRs, or coordinate with kyaloonAI's category sync. Those are separate workflows that the dev runs after corpus onboarding completes.

The orchestrator does not call AI Search / wait for indexing. After `ingest` completes (R2 upload succeeded), the dev separately verifies via `GET /rag/query?...` against the deployed Worker — AI Search picks up the new docs on its own cadence.

---

## 6. Failure modes & recovery

| Symptom | Likely cause | Recovery |
|---|---|---|
| Preflight: "no rubric file" | RealDose eval pipeline hasn't reached rubric approval | Finish RealDose's rubric approval first |
| Preflight: "no Supabase row" | `approve-combo-rubric` hasn't run, or env vars wrong | Run `approve-combo-rubric` or check env |
| Preflight: "slug not in canonical-supplements.gen.json" | Codegen out of sync | `pnpm gen:canonical-supplements` then commit it |
| Phase `wiki` errored | Wikipedia 404 / network | Phase is optional; orchestrator continues. Don't gate on this. |
| Phase `ailments_propose` errored | LLM API key missing / model error | Re-invoke; LLM dispatch is idempotent (overwrites `ailments_proposed`) |
| `merge-fragments` complains about malformed front-matter | Stub fragment has bad YAML | Fix front-matter manually; re-run from `merge` via `--from=merge` |
| `ingest` upload failed | RAG_UPLOAD_URL wrong / Worker down | Re-invoke; ingest is idempotent (it diffs against current R2 state) |
| Orchestrator crashed mid-phase | Programming bug / signal | Re-invoke; phase boundaries are atomic (state is only advanced after a phase completes) |
| Need to redo a phase | Already advanced past it | `pnpm onboard:supplement <slug> --from=<phase>` overrides state |

State file is git-trackable. If the dev wants a record of past onboardings, commit it. If not, gitignore it.

---

## 7. Touch-ups to existing scripts (small, separate commits)

### 7.1 `scripts/rag-ingest.ts` — add `--supplements=<slug>` filter

Currently uploads the whole corpus. The orchestrator needs per-supplement upload. Behaviour:

- Without flag: upload everything (today's behaviour, unchanged).
- With flag: upload only docs that are scoped to those supplements:
  - `data/wikipedia/<slug>.md`
  - `data/safety/<slug>.md`
  - `data/ailments/_fragments/<ailment>/<slug>.md` (across all ailments)
  - `data/ailments/<ailment>.md` (any ailment whose fragments dir contains a file for that slug — to pick up the new merge)
  - `data/rubrics/<slug>-evaluation-rubric-v2.md` (if it's included in the corpus today)

Other scripts in `scripts/rag-authoring/` already support `--supplements=`, so this is a small surface.

### 7.2 `scripts/rag-authoring/lib.ts` — add fragment-stub helper

A small helper to write an empty fragment file with the expected front-matter (matching what `merge-fragments.ts` parses). Used by phase `fragments_stub`.

### 7.3 No changes to merge-fragments, cross-check, cross-check-safety, generate-safety-templates

All already accept `--supplements=` or `--ailments=` filters. The orchestrator just passes through.

### 7.4 `scripts/rag-authoring/extract-matrix.ts` — fix `SUPPLEMENTS=` to MERGE, not overwrite

**Current bug:** when `SUPPLEMENTS=zinc` is set, the script iterates only `zinc` but initializes the output JSON empty — so the written matrix contains ONLY zinc's rows, losing every other supplement's entries. Last writer wins; previously-scanned supplements vanish.

**Fix:** when `SUPPLEMENTS=` is set, load the existing matrix file (if present) and merge:

```
for each ailment:
    existing_entry = existing_matrix.ailments[ailment] ?? { evidenced_supplements: [], per_supplement: {} }

    # scan ONLY the filtered slugs
    for each filtered slug:
        scan that slug's source docs for this ailment's keyword
        if matches found:
            existing_entry.per_supplement[slug] = { files, snippet_count, top_snippets }
            if slug not in existing_entry.evidenced_supplements: push it
        else:
            # slug previously had evidence but now doesn't (e.g. rubric edit removed claim).
            # remove the slug's entry to keep the matrix faithful.
            delete existing_entry.per_supplement[slug]
            existing_entry.evidenced_supplements = existing_entry.evidenced_supplements.filter(s => s !== slug)

    out.ailments[ailment] = existing_entry

# update generated_at timestamp
out.generated_at = new Date().toISOString()
write
```

Behaviour without `SUPPLEMENTS=` is **unchanged** (full scan, full rewrite — same as today).

Tests:
- With `SUPPLEMENTS=<unknown-slug>`: matrix is unchanged except `generated_at` (no rows added, no rows removed).
- With `SUPPLEMENTS=<existing-slug>`: only that slug's per-ailment entries get replaced; other slugs untouched (snapshot diff).
- With `SUPPLEMENTS=<new-slug>`: that slug appears in any ailment where its source docs have keyword matches; other slugs untouched.
- Without `SUPPLEMENTS=`: full overwrite (today's behaviour).

---

## 8. LLM dispatch (phase `ailments_propose`)

This is the only built-in LLM call. Design:

- **Model:** Claude Opus (per project convention — see memory `subagent-model-opus`).
- **Input prompt:** rubric markdown + canonical-ailments JSON + a system prompt explaining "given this supplement's mechanism and dosing, list which ailments from this canonical list it therapeutically addresses, with a one-line justification per ailment and an evidence tier hint."
- **Output:** strict JSON: `[{ ailment_id, justification, evidence_tier_hint: "strong"|"moderate"|"weak" }]`. Validate schema; halt with error on parse failure.
- **No retries with different prompts:** if it fails twice (e.g. invalid JSON output), abort the phase and let the human author the list manually in the state file.
- **No tool use:** the LLM has only the static input + system prompt. No web search, no MCP.

The output goes into state file's `ailments_proposed`. The human reviews + curates into `ailments_approved`. The justifications + evidence-tier hints stay in `ailments_proposed` as reference material for the human authoring the fragment bodies.

---

## 9. Testing

The orchestrator is glue code over existing scripts. Tests focus on the glue.

**Unit tests (`tests/codegen/onboard-supplement.test.ts`):**
- State file read/write/merge — pure functions.
- Phase advancement logic — given (current phase, halt-condition results), compute next phase.
- Halt-condition checks — given file contents on a temp dir, return satisfied/not.
- Preflight checks against mocked filesystem + mocked Supabase fetch.

**Integration test (manual, documented in spec, not in CI):**
- Pick a known supplement that's already fully onboarded (e.g. `magnesium`).
- Run `pnpm onboard:supplement magnesium --from=cross_check` — should run cross-checks + ingest + finish without changing the corpus. Confirms the no-op path.
- Then `pnpm onboard:supplement magnesium --reset && pnpm onboard:supplement magnesium` from clean state — should idempotently re-create everything. (Skip in CI because it touches the network.)

**No test for LLM dispatch** — would be expensive and non-deterministic. Document the prompt + expected output shape in the script; trust visual review.

---

## 10. Sibling change: `gen-canonical-supplements.ts` (separate PR)

This spec depends on a regenerated `canonical-supplements.gen.json`. The sibling script:

- Lives at `kyaloonAI/scripts/gen-canonical-supplements.ts` (next to `gen-categories.ts`).
- Reads Supabase `categories` table (same shape SELECT as `gen-categories.ts`).
- Writes `RealDose/data/_authoring/canonical-supplements.gen.json` with the same JSON shape the existing `canonical-supplements.json` had: `{ version, generated_at, description, supplements: [{ supplement_id, display_name, is_combo? }] }`.
- Add `pnpm gen:canonical-supplements` + `pnpm gen:canonical-supplements:check` scripts.
- Add `.github/workflows/canonical-supplements-sync.yml` mirroring the categories-sync workflow.
- Update every consumer in `scripts/rag-authoring/` to read from `canonical-supplements.gen.json` instead of `canonical-supplements.json`.
- Delete the old hand-edited `canonical-supplements.json` in the same commit. No redirect / no compat shim — the consumers update + the file deletes atomically.

**Status:** out of scope for THIS spec's implementation plan. Documented here so the dependency is explicit. Should be done before the orchestrator is exercised in anger — otherwise the orchestrator's preflight check (#4 in §5.2) will keep failing.

---

## 11. Rollout

1. Land the sibling `gen-canonical-supplements.ts` PR first (a separate plan; see §10). Required for the orchestrator's preflight to succeed.
2. Branch off main as `rohan/rag-onboarding-orchestrator`. Implement the orchestrator + unit tests + small touch-ups to ingest script.
3. Dogfood: pick `l-theanine+vitamin-b-complex` (the combo with zero fragments today). Run the orchestrator against it. Validate the dogfood produces the missing safety doc body + fragment(s). Commit the resulting authored content as the proof-of-concept artifact in the PR description.
4. Document the operational flow in `kyaloonAI/CLAUDE.md` (which is currently a routing index — add the link to this spec under "Task → required reading").
5. Merge.

---

## 12. Out of scope

- Automating LLM authoring of doc bodies. User decision (locked in §2): manual review.
- Touching kyaloonAI's `categories.gen.ts` — that's the category sync workflow, fully shipped in `2026-05-20-category-sync-design.md`.
- Wikipedia phase resurrection. The `data/wikipedia/` dir is currently empty; this spec treats Phase 0 as optional. If we want to re-enable Wikipedia ingestion, it's a separate decision.
- Ailment vocabulary changes (adding/removing/renaming ailments). Different lifecycle — would re-author all ailment briefs from scratch. Not triggered by adding a single supplement.
- AI Search indexing latency. Out of our control. Dev separately verifies via `/rag/query` after `ingest` completes.

---

## 13. Open questions

None blocking. One operational item to settle during implementation:

- **Q1:** Should the state file be committed (git-trackable history of onboarding decisions per supplement) or gitignored (treat as ephemeral build artifact)? Default: commit it. Rationale: lets reviewers see "the dev approved sleep + stress_anxiety as the ailments zinc treats" as part of the PR. If it gets noisy, switch to gitignore later.
