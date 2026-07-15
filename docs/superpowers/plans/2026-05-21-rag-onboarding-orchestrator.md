# RAG Onboarding Orchestrator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `pnpm onboard:supplement <slug>` — a resumable orchestrator that walks a new supplement category from "rubric file + Supabase row exist" to "RAG corpus has its docs and AI Search is ingested", halting at human-review checkpoints for safety doc + fragment authoring.

**Architecture:** One CLI entry point at `scripts/onboard-supplement.ts` that composes 7 small modules (each <100 lines, separately testable) under `scripts/onboard-supplement/`. State persists in `RealDose/data/_internal/onboarding-state.json` keyed by slug. Glue subprocesses delegate to existing rag-authoring scripts (`scrape-wikipedia`, `generate-safety-templates`, `merge-fragments`, `extract-matrix`, `cross-check`, `cross-check-safety`, `rag-ingest`). One LLM dispatch via `@anthropic-ai/sdk` proposes ailment subsets from the rubric.

**Tech Stack:** TypeScript, pnpm, tsx, `@anthropic-ai/sdk`, vitest, Node child_process. No new infrastructure.

**Spec:** `docs/superpowers/specs/2026-05-21-rag-onboarding-automation-design.md`

**Branch:** `rohan/rag-onboarding-orchestrator` (already checked out).

**Prerequisite (NOT in this plan):** The sibling change `gen-canonical-supplements.ts` (spec §10) must land first — it generates `RealDose/data/_authoring/canonical-supplements.gen.json` from Supabase. Until that ships, this orchestrator's preflight will halt with "canonical-supplements.gen.json not found". That's intentional. Plan for that separately.

---

## File Structure

```
kyaloonAI/
├── scripts/
│   ├── onboard-supplement.ts                                NEW   CLI entry; ~100 lines
│   ├── onboard-supplement/
│   │   ├── state.ts                                         NEW   load/save/advance state file; ~80 lines (pure)
│   │   ├── phases.ts                                        NEW   Phase enum + nextPhase; ~40 lines (pure)
│   │   ├── preflight.ts                                     NEW   5 preflight checks; ~80 lines (I/O)
│   │   ├── halt-checks.ts                                   NEW   3 halt-condition checks; ~60 lines (I/O)
│   │   ├── fragment-stub.ts                                 NEW   render empty fragment file content; ~30 lines (pure)
│   │   ├── llm-propose-ailments.ts                          NEW   Anthropic SDK call; ~60 lines (I/O)
│   │   └── shell.ts                                         NEW   wrap execSync for sub-script invocation; ~30 lines
│   └── rag-authoring/
│       └── extract-matrix.ts                                MODIFY  add merge-mode for SUPPLEMENTS env (§7.4 of spec)
├── tests/
│   └── codegen/
│       ├── onboard-state.test.ts                            NEW   tests for state.ts
│       ├── onboard-phases.test.ts                           NEW   tests for phases.ts
│       ├── onboard-halt-checks.test.ts                      NEW   tests for halt-checks.ts (uses temp dirs)
│       ├── onboard-fragment-stub.test.ts                    NEW   tests for fragment-stub.ts
│       └── extract-matrix-merge.test.ts                     NEW   tests for the merge-mode fix
├── package.json                                             MODIFY  add deps + scripts
```

**Responsibility of each module:**

- `state.ts`: pure JSON read/write/merge. No filesystem semantics beyond the path. Single state-file path constant.
- `phases.ts`: enum of phases + `nextPhase(current)` returning the next phase. No I/O. Single source-of-truth for phase ordering.
- `preflight.ts`: 5 validators returning `{ ok: boolean, reason?: string }`. Used once per invocation before any state mutation.
- `halt-checks.ts`: for each halt phase, a "is the halt condition now satisfied?" function returning the same `{ ok, reason }`. Tested against fixture filesystems.
- `fragment-stub.ts`: `renderEmptyFragment(slug, ailment_id, evidence_tier_hint)` returning the markdown string. Pure.
- `llm-propose-ailments.ts`: calls Anthropic Messages API with rubric + canonical-ailments + system prompt; parses + validates JSON output. The only file in the orchestrator that imports `@anthropic-ai/sdk`.
- `shell.ts`: thin wrapper over `execSync` that throws with a clear message on non-zero exit.
- `onboard-supplement.ts`: CLI entry. Parses argv, runs preflight, advances phases in a loop until halt-or-done, prints next-action message on halt.

---

## Task 1: Install Anthropic SDK

**Files:**
- Modify: `package.json`

- [ ] **Step 1: Install dep**

Run:
```bash
pnpm add -D @anthropic-ai/sdk
```

Expected: `package.json` gets one new entry under `devDependencies` (likely `^0.x.y` or similar — accept whatever pnpm resolves).

- [ ] **Step 2: Verify import works**

Run:
```bash
pnpm exec tsx -e "import('@anthropic-ai/sdk').then(m => console.log(typeof m.default))"
```

Expected: prints `function` (the default-exported `Anthropic` class).

- [ ] **Step 3: Commit**

```bash
git add package.json pnpm-lock.yaml
git commit -m "chore: add @anthropic-ai/sdk for rag onboarding orchestrator"
```

---

## Task 2: TDD — fix extract-matrix.ts merge mode

**Files:**
- Modify: `scripts/rag-authoring/extract-matrix.ts`
- Create: `tests/codegen/extract-matrix-merge.test.ts`

**Context:** Today, `SUPPLEMENTS=zinc pnpm tsx extract-matrix.ts` rebuilds the matrix with ONLY zinc's rows, losing all other supplements. The fix: when `SUPPLEMENTS=` is set, load the existing matrix and overwrite only the filtered slugs' entries per ailment.

- [ ] **Step 1: Write failing tests**

Create `tests/codegen/extract-matrix-merge.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { mergeMatrix, type MatrixOutput, type AilmentEntry } from '../../scripts/rag-authoring/extract-matrix';

describe('mergeMatrix', () => {
    const existing: MatrixOutput = {
        generated_at: '2026-01-01T00:00:00Z',
        ailments: {
            sleep: {
                evidenced_supplements: ['magnesium', 'melatonin'],
                per_supplement: {
                    magnesium: { files: ['data/rubrics/magnesium-v2.md'], snippet_count: 3, top_snippets: ['mg/L1'] },
                    melatonin: { files: ['data/rubrics/melatonin-v2.md'], snippet_count: 5, top_snippets: ['mel/L1'] },
                },
            },
            mood: {
                evidenced_supplements: ['ashwagandha'],
                per_supplement: {
                    ashwagandha: { files: ['data/rubrics/ashwagandha-v2.md'], snippet_count: 2, top_snippets: ['ash/L1'] },
                },
            },
        },
    };

    const scanned: Record<string, AilmentEntry> = {
        sleep: {
            evidenced_supplements: ['zinc'],
            per_supplement: {
                zinc: { files: ['data/rubrics/zinc-v2.md'], snippet_count: 1, top_snippets: ['zinc/L1'] },
            },
        },
        mood: {
            evidenced_supplements: [],
            per_supplement: {},
        },
    };

    it('preserves existing supplements rows in each ailment', () => {
        const out = mergeMatrix(existing, scanned, ['zinc']);
        expect(out.ailments.sleep!.per_supplement.magnesium).toEqual(existing.ailments.sleep!.per_supplement.magnesium);
        expect(out.ailments.sleep!.per_supplement.melatonin).toEqual(existing.ailments.sleep!.per_supplement.melatonin);
        expect(out.ailments.mood!.per_supplement.ashwagandha).toEqual(existing.ailments.mood!.per_supplement.ashwagandha);
    });

    it('adds the filtered slug under ailments where it matched', () => {
        const out = mergeMatrix(existing, scanned, ['zinc']);
        expect(out.ailments.sleep!.per_supplement.zinc).toEqual(scanned.sleep!.per_supplement.zinc);
        expect(out.ailments.sleep!.evidenced_supplements).toContain('zinc');
    });

    it('removes the filtered slug from ailments where it had no matches in the new scan', () => {
        const existingWithZinc: MatrixOutput = {
            ...existing,
            ailments: {
                ...existing.ailments,
                sleep: {
                    evidenced_supplements: [...existing.ailments.sleep!.evidenced_supplements, 'zinc'],
                    per_supplement: {
                        ...existing.ailments.sleep!.per_supplement,
                        zinc: { files: ['old/path.md'], snippet_count: 99, top_snippets: ['stale/L99'] },
                    },
                },
            },
        };
        const emptyScan: Record<string, AilmentEntry> = {
            sleep: { evidenced_supplements: [], per_supplement: {} },
        };
        const out = mergeMatrix(existingWithZinc, emptyScan, ['zinc']);
        expect(out.ailments.sleep!.per_supplement.zinc).toBeUndefined();
        expect(out.ailments.sleep!.evidenced_supplements).not.toContain('zinc');
    });

    it('does not touch ailments that were not in the scan input', () => {
        const out = mergeMatrix(existing, { sleep: scanned.sleep! }, ['zinc']);
        expect(out.ailments.mood).toEqual(existing.ailments.mood);
    });

    it('bumps generated_at on the merged output', () => {
        const out = mergeMatrix(existing, scanned, ['zinc']);
        expect(out.generated_at).not.toBe(existing.generated_at);
        expect(new Date(out.generated_at).toString()).not.toBe('Invalid Date');
    });
});
```

- [ ] **Step 2: Run — expect FAIL**

Run:
```bash
pnpm vitest run tests/codegen/extract-matrix-merge.test.ts
```

Expected: 5 failing tests with `mergeMatrix is not exported` or similar.

- [ ] **Step 3: Read the current script + export the existing types and function shape**

First, read `scripts/rag-authoring/extract-matrix.ts` and identify the current shape. You need to ADD a new exported function `mergeMatrix` and EXPORT the existing `MatrixOutput` and `AilmentEntry` interfaces. Do not change anything else yet.

Edit `scripts/rag-authoring/extract-matrix.ts` to add `export` to FOUR existing interfaces (`Snippet`, `PerSupplement`, `AilmentEntry`, `MatrixOutput`). Currently they're file-private. Make them exported:

```ts
export interface Snippet {
    file: string;
    line: number;
    text: string;
}

export interface PerSupplement {
    files: string[];
    snippet_count: number;
    top_snippets: string[];
}

export interface AilmentEntry {
    evidenced_supplements: string[];
    per_supplement: Record<string, PerSupplement>;
}

export interface MatrixOutput {
    generated_at: string;
    ailments: Record<string, AilmentEntry>;
}
```

Then ADD a new function at module scope (above `main()`):

```ts
export function mergeMatrix(
    existing: MatrixOutput,
    scanned: Record<string, AilmentEntry>,
    filteredSlugs: readonly string[],
): MatrixOutput {
    const filterSet = new Set(filteredSlugs);
    const out: MatrixOutput = {
        generated_at: new Date().toISOString(),
        ailments: {},
    };

    // Start from existing ailments to preserve untouched entries
    for (const [ailment, entry] of Object.entries(existing.ailments)) {
        out.ailments[ailment] = {
            evidenced_supplements: [...entry.evidenced_supplements],
            per_supplement: { ...entry.per_supplement },
        };
    }

    // Apply scanned ailments
    for (const [ailment, scannedEntry] of Object.entries(scanned)) {
        const target = out.ailments[ailment] ?? {
            evidenced_supplements: [],
            per_supplement: {},
        };
        // For each filtered slug, replace or remove
        for (const slug of filterSet) {
            const scannedSupp = scannedEntry.per_supplement[slug];
            if (scannedSupp) {
                target.per_supplement[slug] = scannedSupp;
                if (!target.evidenced_supplements.includes(slug)) {
                    target.evidenced_supplements.push(slug);
                }
            } else {
                delete target.per_supplement[slug];
                target.evidenced_supplements = target.evidenced_supplements.filter(s => s !== slug);
            }
        }
        out.ailments[ailment] = target;
    }

    return out;
}
```

- [ ] **Step 4: Run tests — expect PASS**

Run:
```bash
pnpm vitest run tests/codegen/extract-matrix-merge.test.ts
```

Expected: 5 tests passing.

- [ ] **Step 5: Wire merge mode into main()**

In `scripts/rag-authoring/extract-matrix.ts`, the existing `main()` always writes a fresh output. Change it so when `SUPPLEMENTS` env var is set, it loads + merges:

Find the `main()` function. At the top, after parsing `supplements`:

```ts
function main(): void {
    const requested = process.env.SUPPLEMENTS;
    const supplements = requested
        ? requested.split(",").map((s) => s.trim()).filter(Boolean)
        : discoverSupplementIds();

    console.log(
        `Scanning ${supplements.length} supplements × ${AILMENT_IDS.length} ailments`,
    );

    // (existing scan loop produces `out`)
    // ...

    // NEW: if filtered, merge into existing matrix
    let final: MatrixOutput;
    if (requested && existsSync(PATHS.matrixFile)) {
        const existing = JSON.parse(readFileSync(PATHS.matrixFile, 'utf8')) as MatrixOutput;
        final = mergeMatrix(existing, out.ailments, supplements);
    } else {
        final = out;
    }

    if (!existsSync(PATHS.internalDir)) {
        mkdirSync(PATHS.internalDir, { recursive: true });
    }
    writeFileSync(PATHS.matrixFile, JSON.stringify(final, null, 2));
    // ... rest of logging
}
```

Note: the existing `main()` builds `out` differently. You may need to refactor slightly. The KEY invariant: when `SUPPLEMENTS` is set, the final write must call `mergeMatrix` against the existing file.

Also add the `readFileSync` import at the top if not already present (it likely is — same module already uses `existsSync`).

- [ ] **Step 6: Typecheck**

Run:
```bash
pnpm typecheck
```

Expected: clean.

- [ ] **Step 7: Run all extract-matrix tests + smoke-run the script**

Run:
```bash
pnpm vitest run tests/codegen/extract-matrix-merge.test.ts
```

Expected: 5 passing.

The full script smoke-test (against real data) requires Supabase + RealDose setup; skip it. The unit tests cover the merge logic.

- [ ] **Step 8: Commit**

```bash
git add scripts/rag-authoring/extract-matrix.ts tests/codegen/extract-matrix-merge.test.ts
git commit -m "fix(rag-authoring): merge matrix when SUPPLEMENTS env is set

Previously, SUPPLEMENTS= rebuilt the matrix with only the filtered
slugs' rows, silently losing every other supplement's evidence.
Now: load existing matrix, overwrite only the filtered slugs'
entries per ailment, write the merged result."
```

---

## Task 3: TDD — `state.ts` (pure)

**Files:**
- Create: `scripts/onboard-supplement/state.ts`
- Create: `tests/codegen/onboard-state.test.ts`

**Context:** State file lives at `RealDose/data/_internal/onboarding-state.json`. JSON object keyed by slug; values track the current phase + history.

- [ ] **Step 1: Write failing tests**

Create `tests/codegen/onboard-state.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { emptyState, getSlugState, setSlugPhase, type OnboardingState } from '../../scripts/onboard-supplement/state';

describe('emptyState', () => {
    it('returns an empty top-level object', () => {
        expect(emptyState()).toEqual({});
    });
});

describe('getSlugState', () => {
    it('returns undefined when the slug has no entry', () => {
        expect(getSlugState(emptyState(), 'zinc')).toBeUndefined();
    });

    it('returns the entry when present', () => {
        const state: OnboardingState = {
            zinc: {
                phase: 'wiki',
                started_at: '2026-01-01T00:00:00Z',
                last_advanced_at: '2026-01-01T00:00:00Z',
                ailments_proposed: [],
                ailments_approved: [],
                history: [],
            },
        };
        expect(getSlugState(state, 'zinc')!.phase).toBe('wiki');
    });
});

describe('setSlugPhase', () => {
    it('initializes a new slug entry on first call', () => {
        const out = setSlugPhase(emptyState(), 'zinc', 'wiki');
        expect(out.zinc!.phase).toBe('wiki');
        expect(out.zinc!.started_at).toBeTruthy();
        expect(out.zinc!.last_advanced_at).toBe(out.zinc!.started_at);
        expect(out.zinc!.history).toEqual([]);
        expect(out.zinc!.ailments_proposed).toEqual([]);
        expect(out.zinc!.ailments_approved).toEqual([]);
    });

    it('advances an existing slug and appends to history', () => {
        let state = setSlugPhase(emptyState(), 'zinc', 'wiki');
        const startedAt = state.zinc!.started_at;
        // pause one ms so timestamps differ
        const after = new Date(Date.now() + 1).toISOString();
        state = setSlugPhase(state, 'zinc', 'safety_stub', { now: after });
        expect(state.zinc!.phase).toBe('safety_stub');
        expect(state.zinc!.started_at).toBe(startedAt);
        expect(state.zinc!.last_advanced_at).toBe(after);
        expect(state.zinc!.history).toHaveLength(1);
        expect(state.zinc!.history[0]!.phase).toBe('wiki');
    });

    it('preserves ailments_proposed and ailments_approved across advance', () => {
        let state = setSlugPhase(emptyState(), 'zinc', 'ailments_propose');
        state.zinc!.ailments_proposed = [{ ailment_id: 'sleep', justification: 'x', evidence_tier_hint: 'moderate' }];
        state.zinc!.ailments_approved = ['sleep'];
        state = setSlugPhase(state, 'zinc', 'ailments_review');
        expect(state.zinc!.ailments_proposed).toHaveLength(1);
        expect(state.zinc!.ailments_approved).toEqual(['sleep']);
    });

    it('is immutable: does not mutate input', () => {
        const before = emptyState();
        setSlugPhase(before, 'zinc', 'wiki');
        expect(before).toEqual({});
    });
});
```

- [ ] **Step 2: Run — expect FAIL**

Run:
```bash
pnpm vitest run tests/codegen/onboard-state.test.ts
```

Expected: all tests fail with import errors.

- [ ] **Step 3: Implement `state.ts`**

Create `scripts/onboard-supplement/state.ts`:

```ts
// Pure helpers for the onboarding state file.
// I/O (read/write) lives in the orchestrator entry; this module is in-memory only.

export type Phase =
    | 'wiki'
    | 'safety_stub'
    | 'safety_review'
    | 'ailments_propose'
    | 'ailments_review'
    | 'fragments_stub'
    | 'fragments_review'
    | 'merge'
    | 'cross_check'
    | 'ingest'
    | 'done';

export interface ProposedAilment {
    ailment_id: string;
    justification: string;
    evidence_tier_hint: 'strong' | 'moderate' | 'weak';
}

export interface HistoryEntry {
    phase: Phase;
    completed_at: string;
}

export interface SlugState {
    phase: Phase;
    started_at: string;
    last_advanced_at: string;
    ailments_proposed: ProposedAilment[];
    ailments_approved: string[];
    history: HistoryEntry[];
}

export type OnboardingState = Record<string, SlugState>;

export function emptyState(): OnboardingState {
    return {};
}

export function getSlugState(state: OnboardingState, slug: string): SlugState | undefined {
    return state[slug];
}

interface AdvanceOpts {
    now?: string;
}

export function setSlugPhase(
    state: OnboardingState,
    slug: string,
    phase: Phase,
    opts: AdvanceOpts = {},
): OnboardingState {
    const now = opts.now ?? new Date().toISOString();
    const prev = state[slug];

    if (prev === undefined) {
        const next: SlugState = {
            phase,
            started_at: now,
            last_advanced_at: now,
            ailments_proposed: [],
            ailments_approved: [],
            history: [],
        };
        return { ...state, [slug]: next };
    }

    const next: SlugState = {
        ...prev,
        phase,
        last_advanced_at: now,
        history: [...prev.history, { phase: prev.phase, completed_at: now }],
    };
    return { ...state, [slug]: next };
}
```

- [ ] **Step 4: Run — expect PASS**

Run:
```bash
pnpm vitest run tests/codegen/onboard-state.test.ts
```

Expected: 6 tests passing.

- [ ] **Step 5: Commit**

```bash
git add scripts/onboard-supplement/state.ts tests/codegen/onboard-state.test.ts
git commit -m "feat(onboard): add pure state helpers for orchestrator"
```

---

## Task 4: TDD — `phases.ts` (pure)

**Files:**
- Create: `scripts/onboard-supplement/phases.ts`
- Create: `tests/codegen/onboard-phases.test.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/codegen/onboard-phases.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { PHASES, nextPhase, isTerminal, isHalt } from '../../scripts/onboard-supplement/phases';
import type { Phase } from '../../scripts/onboard-supplement/state';

describe('PHASES', () => {
    it('lists all phases in execution order, ending at done', () => {
        expect(PHASES).toEqual([
            'wiki',
            'safety_stub',
            'safety_review',
            'ailments_propose',
            'ailments_review',
            'fragments_stub',
            'fragments_review',
            'merge',
            'cross_check',
            'ingest',
            'done',
        ]);
    });
});

describe('nextPhase', () => {
    it('returns the next phase in order', () => {
        expect(nextPhase('wiki')).toBe('safety_stub');
        expect(nextPhase('merge')).toBe('cross_check');
        expect(nextPhase('ingest')).toBe('done');
    });

    it('returns undefined for the terminal phase', () => {
        expect(nextPhase('done')).toBeUndefined();
    });
});

describe('isTerminal', () => {
    it('returns true only for done', () => {
        expect(isTerminal('done')).toBe(true);
        for (const p of PHASES) {
            if (p === 'done') continue;
            expect(isTerminal(p)).toBe(false);
        }
    });
});

describe('isHalt', () => {
    it('returns true for the three review phases', () => {
        expect(isHalt('safety_review')).toBe(true);
        expect(isHalt('ailments_review')).toBe(true);
        expect(isHalt('fragments_review')).toBe(true);
    });

    it('returns false for non-halt phases', () => {
        const nonHalt: Phase[] = ['wiki', 'safety_stub', 'ailments_propose', 'fragments_stub', 'merge', 'cross_check', 'ingest', 'done'];
        for (const p of nonHalt) expect(isHalt(p)).toBe(false);
    });
});
```

- [ ] **Step 2: Run — expect FAIL**

Run:
```bash
pnpm vitest run tests/codegen/onboard-phases.test.ts
```

Expected: all tests fail.

- [ ] **Step 3: Implement `phases.ts`**

Create `scripts/onboard-supplement/phases.ts`:

```ts
import type { Phase } from './state';

export const PHASES: readonly Phase[] = [
    'wiki',
    'safety_stub',
    'safety_review',
    'ailments_propose',
    'ailments_review',
    'fragments_stub',
    'fragments_review',
    'merge',
    'cross_check',
    'ingest',
    'done',
] as const;

const HALT_PHASES = new Set<Phase>(['safety_review', 'ailments_review', 'fragments_review']);

export function nextPhase(current: Phase): Phase | undefined {
    const idx = PHASES.indexOf(current);
    if (idx === -1) throw new Error(`unknown phase: ${current}`);
    return PHASES[idx + 1];
}

export function isTerminal(phase: Phase): boolean {
    return phase === 'done';
}

export function isHalt(phase: Phase): boolean {
    return HALT_PHASES.has(phase);
}
```

- [ ] **Step 4: Run — expect PASS**

Run:
```bash
pnpm vitest run tests/codegen/onboard-phases.test.ts
```

Expected: 8 tests passing.

- [ ] **Step 5: Commit**

```bash
git add scripts/onboard-supplement/phases.ts tests/codegen/onboard-phases.test.ts
git commit -m "feat(onboard): add pure phase ordering helpers"
```

---

## Task 5: TDD — `fragment-stub.ts` (pure)

**Files:**
- Create: `scripts/onboard-supplement/fragment-stub.ts`
- Create: `tests/codegen/onboard-fragment-stub.test.ts`

**Context:** When the orchestrator hits phase `fragments_stub`, it needs to write empty fragment files at `data/ailments/_fragments/<ailment>/<slug>.md`. Each fragment has YAML front-matter expected by `merge-fragments.ts` (`supplement_id`, `ailment_id`, `evidence_tier`, `key_citation`, `has_comparison_enrichment`, `has_demographic_enrichment`) plus an empty body the human fills in.

- [ ] **Step 1: Write failing tests**

Create `tests/codegen/onboard-fragment-stub.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { renderEmptyFragment } from '../../scripts/onboard-supplement/fragment-stub';

describe('renderEmptyFragment', () => {
    it('includes the slug and ailment in front-matter', () => {
        const out = renderEmptyFragment({ slug: 'zinc', ailment_id: 'sleep', evidence_tier_hint: 'moderate' });
        expect(out).toContain('supplement_id: zinc');
        expect(out).toContain('ailment_id: sleep');
        expect(out).toContain('evidence_tier: moderate');
    });

    it('sets the two enrichment booleans to false by default', () => {
        const out = renderEmptyFragment({ slug: 'zinc', ailment_id: 'sleep', evidence_tier_hint: 'strong' });
        expect(out).toContain('has_comparison_enrichment: false');
        expect(out).toContain('has_demographic_enrichment: false');
    });

    it('leaves key_citation empty for the human to fill', () => {
        const out = renderEmptyFragment({ slug: 'zinc', ailment_id: 'sleep', evidence_tier_hint: 'weak' });
        expect(out).toMatch(/key_citation:\s*""/);
    });

    it('has a TODO body marker (so cross-check can flag unfilled stubs)', () => {
        const out = renderEmptyFragment({ slug: 'zinc', ailment_id: 'sleep', evidence_tier_hint: 'moderate' });
        expect(out).toContain('TODO: author this fragment');
    });

    it('starts and ends with the expected delimiters (valid markdown + YAML)', () => {
        const out = renderEmptyFragment({ slug: 'zinc', ailment_id: 'sleep', evidence_tier_hint: 'moderate' });
        expect(out.startsWith('---\n')).toBe(true);
        expect(out.includes('\n---\n')).toBe(true);
        expect(out.endsWith('\n')).toBe(true);
    });
});
```

- [ ] **Step 2: Run — expect FAIL**

Run:
```bash
pnpm vitest run tests/codegen/onboard-fragment-stub.test.ts
```

Expected: failing tests.

- [ ] **Step 3: Implement `fragment-stub.ts`**

Create `scripts/onboard-supplement/fragment-stub.ts`:

```ts
export interface FragmentStubInput {
    slug: string;
    ailment_id: string;
    evidence_tier_hint: 'strong' | 'moderate' | 'weak';
}

export function renderEmptyFragment(input: FragmentStubInput): string {
    return `---
supplement_id: ${input.slug}
ailment_id: ${input.ailment_id}
evidence_tier: ${input.evidence_tier_hint}
key_citation: ""
has_comparison_enrichment: false
has_demographic_enrichment: false
---

## Pivot entry

TODO: author this fragment. Briefly explain how ${input.slug} addresses ${input.ailment_id}, with the strongest single citation.

## Comparison enrichment

(Set has_comparison_enrichment: true above if this section gets filled.)

## Demographic considerations

(Set has_demographic_enrichment: true above if this section gets filled.)
`;
}
```

- [ ] **Step 4: Run — expect PASS**

Run:
```bash
pnpm vitest run tests/codegen/onboard-fragment-stub.test.ts
```

Expected: 5 tests passing.

- [ ] **Step 5: Commit**

```bash
git add scripts/onboard-supplement/fragment-stub.ts tests/codegen/onboard-fragment-stub.test.ts
git commit -m "feat(onboard): add fragment-stub renderer"
```

---

## Task 6: TDD — `halt-checks.ts` (I/O against temp dirs)

**Files:**
- Create: `scripts/onboard-supplement/halt-checks.ts`
- Create: `tests/codegen/onboard-halt-checks.test.ts`

**Context:** Three halt phases need a "is the halt satisfied?" check before the orchestrator advances:
- `safety_review` — `data/safety/<slug>.md` exists AND has body content beyond the template.
- `ailments_review` — state file's `ailments_approved` is non-empty (or explicitly `[]` if no ailments apply).
- `fragments_review` — every fragment file under `_fragments/<ailment>/<slug>.md` (for ailments in `ailments_approved`) has body content beyond its front-matter.

Each check returns `{ ok: boolean, reason?: string }`. Tests use `mkdtempSync` + write fixture files.

- [ ] **Step 1: Write failing tests**

Create `tests/codegen/onboard-halt-checks.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    isSafetyReviewSatisfied,
    isAilmentsReviewSatisfied,
    areFragmentsReviewSatisfied,
} from '../../scripts/onboard-supplement/halt-checks';
import type { SlugState } from '../../scripts/onboard-supplement/state';

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'onboard-halt-'));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

const baseState = (overrides: Partial<SlugState> = {}): SlugState => ({
    phase: 'safety_review',
    started_at: '2026-01-01T00:00:00Z',
    last_advanced_at: '2026-01-01T00:00:00Z',
    ailments_proposed: [],
    ailments_approved: [],
    history: [],
    ...overrides,
});

describe('isSafetyReviewSatisfied', () => {
    it('false when the safety file does not exist', () => {
        const result = isSafetyReviewSatisfied(root, 'zinc');
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/not found/i);
    });

    it('false when the safety file is just the empty template (<30 non-blank lines of body content)', () => {
        const safetyDir = join(root, 'data', 'safety');
        mkdirSync(safetyDir, { recursive: true });
        writeFileSync(join(safetyDir, 'zinc.md'), `---
supplement_id: zinc
version: 1.0.0
last_updated: 2026-01-01
parallel_used: false
---

## Safety: pregnancy

## Safety: lactation
`);
        const result = isSafetyReviewSatisfied(root, 'zinc');
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/template/i);
    });

    it('true when the safety file has substantial body content', () => {
        const safetyDir = join(root, 'data', 'safety');
        mkdirSync(safetyDir, { recursive: true });
        const body = Array.from({ length: 40 }, (_, i) => `Body line ${i} with some real content.`).join('\n');
        writeFileSync(join(safetyDir, 'zinc.md'), `---
supplement_id: zinc
---

## Safety: pregnancy

${body}
`);
        const result = isSafetyReviewSatisfied(root, 'zinc');
        expect(result.ok).toBe(true);
    });
});

describe('isAilmentsReviewSatisfied', () => {
    it('false when ailments_proposed is set but ailments_approved is empty', () => {
        const state = baseState({
            ailments_proposed: [{ ailment_id: 'sleep', justification: 'x', evidence_tier_hint: 'moderate' }],
            ailments_approved: [],
        });
        const result = isAilmentsReviewSatisfied(state);
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/copy approved/i);
    });

    it('true when ailments_approved has at least one slug', () => {
        const state = baseState({
            ailments_proposed: [{ ailment_id: 'sleep', justification: 'x', evidence_tier_hint: 'moderate' }],
            ailments_approved: ['sleep'],
        });
        expect(isAilmentsReviewSatisfied(state).ok).toBe(true);
    });

    it('true when ailments_approved is explicitly empty AND ailments_proposed is also empty (no applicable ailments — valid signal)', () => {
        const state = baseState({ ailments_proposed: [], ailments_approved: [] });
        // Explicit signal: human reviewed the proposal of [] and approved [] as the answer.
        // The orchestrator surfaces a different message in this case, but the halt itself is satisfied.
        expect(isAilmentsReviewSatisfied(state).ok).toBe(true);
    });
});

describe('areFragmentsReviewSatisfied', () => {
    it('true when ailments_approved is empty (nothing to fill)', () => {
        const state = baseState({ ailments_approved: [] });
        expect(areFragmentsReviewSatisfied(root, 'zinc', state).ok).toBe(true);
    });

    it('false when any approved ailment has a fragment file that still has TODO marker', () => {
        const state = baseState({ ailments_approved: ['sleep', 'mood'] });
        const fragDirSleep = join(root, 'data', 'ailments', '_fragments', 'sleep');
        const fragDirMood = join(root, 'data', 'ailments', '_fragments', 'mood');
        mkdirSync(fragDirSleep, { recursive: true });
        mkdirSync(fragDirMood, { recursive: true });
        writeFileSync(join(fragDirSleep, 'zinc.md'), `---\nsupplement_id: zinc\nailment_id: sleep\n---\n\n## Pivot entry\n\nTODO: author this fragment.\n`);
        writeFileSync(join(fragDirMood, 'zinc.md'), `---\nsupplement_id: zinc\nailment_id: mood\n---\n\n## Pivot entry\n\nReal authored content here that explains the mechanism.\n`);
        const result = areFragmentsReviewSatisfied(root, 'zinc', state);
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/sleep/);
    });

    it('true when all approved ailment fragments have body content with no TODO', () => {
        const state = baseState({ ailments_approved: ['sleep'] });
        const fragDir = join(root, 'data', 'ailments', '_fragments', 'sleep');
        mkdirSync(fragDir, { recursive: true });
        writeFileSync(join(fragDir, 'zinc.md'), `---\nsupplement_id: zinc\nailment_id: sleep\n---\n\n## Pivot entry\n\nZinc lozenges shown in 3 RCTs to reduce sleep latency by ~12 minutes in adults with mild deficiency.\n`);
        expect(areFragmentsReviewSatisfied(root, 'zinc', state).ok).toBe(true);
    });
});
```

- [ ] **Step 2: Run — expect FAIL**

Run:
```bash
pnpm vitest run tests/codegen/onboard-halt-checks.test.ts
```

Expected: all tests fail.

- [ ] **Step 3: Implement `halt-checks.ts`**

Create `scripts/onboard-supplement/halt-checks.ts`:

```ts
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SlugState } from './state';

export interface HaltResult {
    ok: boolean;
    reason?: string;
}

const SAFETY_TEMPLATE_BODY_THRESHOLD = 30; // lines

export function isSafetyReviewSatisfied(realdoseRoot: string, slug: string): HaltResult {
    const path = join(realdoseRoot, 'data', 'safety', `${slug}.md`);
    if (!existsSync(path)) {
        return { ok: false, reason: `safety doc not found at ${path}` };
    }
    const content = readFileSync(path, 'utf8');
    // Strip front-matter
    const body = content.replace(/^---\n[\s\S]*?\n---\n/, '');
    const nonBlankLines = body.split('\n').filter(l => l.trim().length > 0 && !l.startsWith('## ')).length;
    if (nonBlankLines < SAFETY_TEMPLATE_BODY_THRESHOLD) {
        return {
            ok: false,
            reason: `safety doc at ${path} still looks like an empty template (only ${nonBlankLines} body lines); fill it and re-invoke`,
        };
    }
    return { ok: true };
}

export function isAilmentsReviewSatisfied(state: SlugState): HaltResult {
    // The human is expected to either:
    //   (a) move some/all proposed ailments into ailments_approved, OR
    //   (b) explicitly leave both empty (no applicable ailments).
    // Either way: a non-empty `ailments_approved` OR an empty `ailments_proposed` is the signal.
    if (state.ailments_approved.length > 0) return { ok: true };
    if (state.ailments_proposed.length === 0) return { ok: true };
    return {
        ok: false,
        reason: 'ailments_proposed is set but ailments_approved is empty; copy approved entries into ailments_approved in the state file, then re-invoke',
    };
}

export function areFragmentsReviewSatisfied(realdoseRoot: string, slug: string, state: SlugState): HaltResult {
    if (state.ailments_approved.length === 0) return { ok: true };
    const unfilled: string[] = [];
    for (const ailment of state.ailments_approved) {
        const path = join(realdoseRoot, 'data', 'ailments', '_fragments', ailment, `${slug}.md`);
        if (!existsSync(path)) {
            unfilled.push(`${ailment} (missing)`);
            continue;
        }
        const content = readFileSync(path, 'utf8');
        if (content.includes('TODO: author this fragment')) {
            unfilled.push(ailment);
        }
    }
    if (unfilled.length > 0) {
        return {
            ok: false,
            reason: `fragments still unfilled: ${unfilled.join(', ')}`,
        };
    }
    return { ok: true };
}
```

- [ ] **Step 4: Run — expect PASS**

Run:
```bash
pnpm vitest run tests/codegen/onboard-halt-checks.test.ts
```

Expected: 8 tests passing.

- [ ] **Step 5: Commit**

```bash
git add scripts/onboard-supplement/halt-checks.ts tests/codegen/onboard-halt-checks.test.ts
git commit -m "feat(onboard): add halt-condition checks for review phases"
```

---

## Task 7: `shell.ts` — execSync wrapper

**Files:**
- Create: `scripts/onboard-supplement/shell.ts`

**Context:** Trivial wrapper. No unit test — would just be testing the standard library.

- [ ] **Step 1: Implement**

Create `scripts/onboard-supplement/shell.ts`:

```ts
import { execSync, type ExecSyncOptions } from 'node:child_process';

export interface RunOpts {
    env?: Record<string, string>;
    cwd?: string;
}

export function run(command: string, opts: RunOpts = {}): void {
    const execOpts: ExecSyncOptions = {
        stdio: 'inherit',
        env: { ...process.env, ...(opts.env ?? {}) },
        cwd: opts.cwd,
    };
    try {
        execSync(command, execOpts);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`command failed: ${command}\n${message}`);
    }
}
```

- [ ] **Step 2: Typecheck**

Run:
```bash
pnpm typecheck
```

Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add scripts/onboard-supplement/shell.ts
git commit -m "feat(onboard): add execSync wrapper for sub-script invocation"
```

---

## Task 8: `llm-propose-ailments.ts` — Anthropic dispatch

**Files:**
- Create: `scripts/onboard-supplement/llm-propose-ailments.ts`

**Context:** No unit tests (real API call would cost / be flaky to mock). The function is small and isolatable. Validate behavior at integration time.

- [ ] **Step 1: Implement**

Create `scripts/onboard-supplement/llm-propose-ailments.ts`:

```ts
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProposedAilment } from './state';

const MODEL = 'claude-opus-4-7';
const MAX_TOKENS = 2048;

const SYSTEM_PROMPT = `You are an evidence-based supplement researcher.

You are given:
- A v2 evaluation rubric for a single supplement, describing its mechanism, dosing, and primary clinical claims.
- A canonical list of ailment ids that the Kyaloon corpus tracks.

Your job: return the subset of ailments that this supplement therapeutically addresses with at least moderate evidence. Be conservative — only include an ailment if the rubric explicitly cites human clinical evidence for that endpoint.

Output STRICTLY this JSON shape (no preamble, no explanation, no markdown fence):

[
  {
    "ailment_id": "<one of the canonical ids>",
    "justification": "<one sentence with the key citation or mechanism>",
    "evidence_tier_hint": "strong" | "moderate" | "weak"
  }
]

If no ailment qualifies, return an empty array: []`;

interface CanonicalAilments {
    ailments: { ailment_id: string }[];
}

export async function proposeAilments(args: {
    slug: string;
    realdoseRoot: string;
    apiKey: string;
}): Promise<ProposedAilment[]> {
    const rubricPath = join(args.realdoseRoot, 'data', 'rubrics', `${args.slug}-evaluation-rubric-v2.md`);
    const ailmentsPath = join(args.realdoseRoot, 'data', '_authoring', 'canonical-ailments.json');

    const rubric = readFileSync(rubricPath, 'utf8');
    const canonical = JSON.parse(readFileSync(ailmentsPath, 'utf8')) as CanonicalAilments;
    const ailmentIds = canonical.ailments.map(a => a.ailment_id);

    const client = new Anthropic({ apiKey: args.apiKey });
    const userPrompt = `Supplement slug: ${args.slug}

Canonical ailment ids (use these verbatim):
${ailmentIds.join(', ')}

Rubric (full text):
${rubric}`;

    const resp = await client.messages.create({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userPrompt }],
    });

    const textBlock = resp.content.find(b => b.type === 'text');
    if (textBlock === undefined || textBlock.type !== 'text') {
        throw new Error('LLM returned no text content');
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(textBlock.text);
    } catch {
        throw new Error(`LLM output was not valid JSON. Raw output:\n${textBlock.text}`);
    }

    if (!Array.isArray(parsed)) {
        throw new Error(`LLM output was not a JSON array. Got: ${typeof parsed}`);
    }

    const validTiers = new Set(['strong', 'moderate', 'weak']);
    const validAilments = new Set(ailmentIds);
    const out: ProposedAilment[] = [];
    for (const item of parsed) {
        if (typeof item !== 'object' || item === null) {
            throw new Error(`LLM output contained non-object item: ${JSON.stringify(item)}`);
        }
        const obj = item as Record<string, unknown>;
        const ailment_id = obj.ailment_id;
        const justification = obj.justification;
        const evidence_tier_hint = obj.evidence_tier_hint;
        if (typeof ailment_id !== 'string' || !validAilments.has(ailment_id)) {
            throw new Error(`LLM proposed unknown ailment_id: ${String(ailment_id)}`);
        }
        if (typeof justification !== 'string' || justification.length === 0) {
            throw new Error(`LLM proposal missing justification for ${ailment_id}`);
        }
        if (typeof evidence_tier_hint !== 'string' || !validTiers.has(evidence_tier_hint)) {
            throw new Error(`LLM proposed invalid evidence_tier_hint for ${ailment_id}: ${String(evidence_tier_hint)}`);
        }
        out.push({
            ailment_id,
            justification,
            evidence_tier_hint: evidence_tier_hint as ProposedAilment['evidence_tier_hint'],
        });
    }
    return out;
}
```

- [ ] **Step 2: Typecheck**

Run:
```bash
pnpm typecheck
```

Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add scripts/onboard-supplement/llm-propose-ailments.ts
git commit -m "feat(onboard): add Anthropic-backed ailment proposal dispatch"
```

---

## Task 9: `preflight.ts` — 5 validators

**Files:**
- Create: `scripts/onboard-supplement/preflight.ts`

**Context:** Five gates. Read-only. Returns first failure or `{ ok: true }`. No unit tests — integration code; behavior verified in the dogfood task at the end.

- [ ] **Step 1: Implement**

Create `scripts/onboard-supplement/preflight.ts`:

```ts
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const SLUG_REGEX = /^[a-z0-9+\-]+$/;

export interface PreflightResult {
    ok: boolean;
    reason?: string;
}

export async function preflight(args: {
    slug: string;
    realdoseRoot: string;
    supabaseUrl: string;
    supabaseApiKey: string;
}): Promise<PreflightResult> {
    // 1. slug shape
    if (!SLUG_REGEX.test(args.slug)) {
        return { ok: false, reason: `slug ${args.slug} doesn't match ${SLUG_REGEX}` };
    }

    // 2. rubric exists on disk
    const rubricPath = join(args.realdoseRoot, 'data', 'rubrics', `${args.slug}-evaluation-rubric-v2.md`);
    if (!existsSync(rubricPath)) {
        return {
            ok: false,
            reason: `rubric not found at ${rubricPath}. The RealDose pipeline must complete rubric approval before onboarding can start.`,
        };
    }

    // 3. canonical-supplements.gen.json includes the slug
    const canonicalGenPath = join(args.realdoseRoot, 'data', '_authoring', 'canonical-supplements.gen.json');
    if (!existsSync(canonicalGenPath)) {
        return {
            ok: false,
            reason: `${canonicalGenPath} not found. Run 'pnpm gen:canonical-supplements' first (sibling change documented in the spec).`,
        };
    }
    const canonical = JSON.parse(readFileSync(canonicalGenPath, 'utf8')) as { supplements: { supplement_id: string }[] };
    if (!canonical.supplements.some(s => s.supplement_id === args.slug)) {
        return {
            ok: false,
            reason: `slug ${args.slug} not in canonical-supplements.gen.json. Regenerate after the eval pipeline has upserted the Supabase row.`,
        };
    }

    // 4. Supabase has the row (final source of truth)
    const supabase = createClient(args.supabaseUrl, args.supabaseApiKey, { auth: { persistSession: false } });
    const { data, error } = await supabase
        .from('categories')
        .select('slug')
        .eq('slug', args.slug)
        .maybeSingle();
    if (error !== null) {
        return { ok: false, reason: `Supabase fetch failed: ${error.message}` };
    }
    if (data === null) {
        return {
            ok: false,
            reason: `Supabase categories table has no row for slug ${args.slug}. RealDose's approve-combo-rubric step did not complete.`,
        };
    }

    return { ok: true };
}
```

- [ ] **Step 2: Typecheck**

Run:
```bash
pnpm typecheck
```

Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add scripts/onboard-supplement/preflight.ts
git commit -m "feat(onboard): add preflight validators"
```

---

## Task 10: `onboard-supplement.ts` — CLI entry

**Files:**
- Create: `scripts/onboard-supplement.ts`

**Context:** Main loop. Parses CLI, loads state, runs preflight once, then in a loop: dispatches the current phase, halts/advances/terminates accordingly. No unit tests for the loop itself — behavior is the composition of the tested modules.

- [ ] **Step 1: Implement**

Create `scripts/onboard-supplement.ts`:

```ts
// Usage:
//   pnpm onboard:supplement <slug>            # advance from current phase
//   pnpm onboard:supplement <slug> --status   # report state without doing work
//   pnpm onboard:supplement <slug> --reset    # clear state for this slug
//   pnpm onboard:supplement <slug> --from=<phase>  # force-start at a phase

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    emptyState,
    getSlugState,
    setSlugPhase,
    type OnboardingState,
    type Phase,
    type SlugState,
} from './onboard-supplement/state';
import { PHASES, nextPhase, isTerminal, isHalt } from './onboard-supplement/phases';
import { preflight } from './onboard-supplement/preflight';
import {
    isSafetyReviewSatisfied,
    isAilmentsReviewSatisfied,
    areFragmentsReviewSatisfied,
} from './onboard-supplement/halt-checks';
import { renderEmptyFragment } from './onboard-supplement/fragment-stub';
import { proposeAilments } from './onboard-supplement/llm-propose-ailments';
import { run } from './onboard-supplement/shell';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const REALDOSE_ROOT = process.env.REALDOSE_ROOT ?? resolve(REPO_ROOT, '..', 'RealDose');
const STATE_PATH = join(REALDOSE_ROOT, 'data', '_internal', 'onboarding-state.json');

function loadState(): OnboardingState {
    if (!existsSync(STATE_PATH)) return emptyState();
    return JSON.parse(readFileSync(STATE_PATH, 'utf8')) as OnboardingState;
}

function saveState(state: OnboardingState): void {
    const dir = join(REALDOSE_ROOT, 'data', '_internal');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
}

async function runPhase(phase: Phase, slug: string, slugState: SlugState): Promise<void> {
    switch (phase) {
        case 'wiki': {
            const wikiDir = join(REALDOSE_ROOT, 'data', 'wikipedia');
            if (!existsSync(wikiDir)) {
                console.log(`[wiki] skipped (${wikiDir} doesn't exist — phase 0 optional)`);
                return;
            }
            run(`pnpm tsx scripts/rag-authoring/scrape-wikipedia.ts --supplements=${slug}`);
            return;
        }
        case 'safety_stub': {
            run(`pnpm tsx scripts/rag-authoring/generate-safety-templates.ts --supplements=${slug}`);
            return;
        }
        case 'safety_review': {
            console.log(`[safety_review] PAUSE — fill body of ${REALDOSE_ROOT}/data/safety/${slug}.md, then re-invoke`);
            return;
        }
        case 'ailments_propose': {
            const apiKey = process.env.ANTHROPIC_API_KEY;
            if (apiKey === undefined || apiKey.length === 0) {
                throw new Error('ANTHROPIC_API_KEY required for phase ailments_propose');
            }
            const proposals = await proposeAilments({ slug, realdoseRoot: REALDOSE_ROOT, apiKey });
            slugState.ailments_proposed = proposals;
            console.log(`[ailments_propose] LLM proposed ${proposals.length} ailment(s):`);
            for (const p of proposals) {
                console.log(`  - ${p.ailment_id} (${p.evidence_tier_hint}): ${p.justification}`);
            }
            return;
        }
        case 'ailments_review': {
            console.log(`[ailments_review] PAUSE — review ailments_proposed in ${STATE_PATH} and copy approved ones into ailments_approved, then re-invoke`);
            return;
        }
        case 'fragments_stub': {
            const fragRoot = join(REALDOSE_ROOT, 'data', 'ailments', '_fragments');
            for (const ailment of slugState.ailments_approved) {
                const dir = join(fragRoot, ailment);
                if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
                const path = join(dir, `${slug}.md`);
                if (existsSync(path)) {
                    console.log(`[fragments_stub] ${path} already exists, leaving as-is`);
                    continue;
                }
                const proposal = slugState.ailments_proposed.find(p => p.ailment_id === ailment);
                const tier = proposal?.evidence_tier_hint ?? 'moderate';
                writeFileSync(path, renderEmptyFragment({ slug, ailment_id: ailment, evidence_tier_hint: tier }));
                console.log(`[fragments_stub] wrote ${path}`);
            }
            return;
        }
        case 'fragments_review': {
            console.log(`[fragments_review] PAUSE — fill body of each stub fragment, then re-invoke`);
            return;
        }
        case 'merge': {
            const ailmentsCsv = slugState.ailments_approved.join(',');
            if (ailmentsCsv.length === 0) {
                console.log(`[merge] no approved ailments — nothing to merge`);
                return;
            }
            run(`pnpm tsx scripts/rag-authoring/merge-fragments.ts --ailments=${ailmentsCsv}`);
            return;
        }
        case 'cross_check': {
            run(`pnpm tsx scripts/rag-authoring/extract-matrix.ts`, { env: { SUPPLEMENTS: slug } });
            run(`pnpm tsx scripts/rag-authoring/cross-check.ts`);
            run(`pnpm tsx scripts/rag-authoring/cross-check-safety.ts`);
            return;
        }
        case 'ingest': {
            run(`pnpm tsx scripts/rag-ingest.ts --upload`);
            return;
        }
        case 'done': {
            console.log(`[done] onboarding complete for ${slug}. Verify with /rag/query against the deployed Worker.`);
            return;
        }
    }
}

function haltCheck(phase: Phase, slug: string, slugState: SlugState): { ok: boolean; reason?: string } {
    switch (phase) {
        case 'safety_review':
            return isSafetyReviewSatisfied(REALDOSE_ROOT, slug);
        case 'ailments_review':
            return isAilmentsReviewSatisfied(slugState);
        case 'fragments_review':
            return areFragmentsReviewSatisfied(REALDOSE_ROOT, slug, slugState);
        default:
            return { ok: true };
    }
}

async function main(): Promise<number> {
    const args = process.argv.slice(2);
    if (args.length < 1) {
        console.error('usage: pnpm onboard:supplement <slug> [--status | --reset | --from=<phase>]');
        return 1;
    }
    const slug = args[0]!;
    const isStatus = args.includes('--status');
    const isReset = args.includes('--reset');
    const fromArg = args.find(a => a.startsWith('--from='));
    const forcePhase = fromArg ? (fromArg.slice('--from='.length) as Phase) : null;

    let state = loadState();

    if (isReset) {
        delete state[slug];
        saveState(state);
        console.log(`[reset] cleared state for ${slug}`);
        return 0;
    }

    if (isStatus) {
        const s = getSlugState(state, slug);
        if (s === undefined) {
            console.log(`[status] ${slug}: no state`);
        } else {
            console.log(JSON.stringify(s, null, 2));
        }
        return 0;
    }

    // Preflight (skipped if forcePhase set — assume the operator knows what they're doing)
    if (forcePhase === null) {
        const supabaseUrl = process.env.SUPABASE_URL;
        const supabaseApiKey = process.env.SUPABASE_API_KEY;
        if (supabaseUrl === undefined || supabaseApiKey === undefined) {
            console.error('SUPABASE_URL + SUPABASE_API_KEY required for preflight (or pass --from=<phase> to skip)');
            return 1;
        }
        const pf = await preflight({ slug, realdoseRoot: REALDOSE_ROOT, supabaseUrl, supabaseApiKey });
        if (!pf.ok) {
            console.error(`[preflight] ${pf.reason}`);
            return 1;
        }
    }

    // Initialize or override current phase
    if (forcePhase !== null) {
        if (!PHASES.includes(forcePhase)) {
            console.error(`unknown phase: ${forcePhase}. Valid: ${PHASES.join(', ')}`);
            return 1;
        }
        state = setSlugPhase(state, slug, forcePhase);
    } else if (getSlugState(state, slug) === undefined) {
        state = setSlugPhase(state, slug, 'wiki');
    }

    let slugState = getSlugState(state, slug)!;
    while (true) {
        const phase = slugState.phase;

        if (isHalt(phase)) {
            const check = haltCheck(phase, slug, slugState);
            if (!check.ok) {
                console.log(`[${phase}] halted: ${check.reason}`);
                saveState(state);
                return 0;
            }
            // Halt satisfied: advance past it
            const np = nextPhase(phase);
            if (np === undefined) break;
            state = setSlugPhase(state, slug, np);
            slugState = getSlugState(state, slug)!;
            continue;
        }

        // Run the phase
        await runPhase(phase, slug, slugState);
        // Persist any in-phase mutations (e.g., ailments_propose populated ailments_proposed)
        state[slug] = slugState;

        if (isTerminal(phase)) break;

        // Advance
        const np = nextPhase(phase);
        if (np === undefined) break;
        state = setSlugPhase(state, slug, np);
        slugState = getSlugState(state, slug)!;

        // If the NEXT phase is a halt that's NOT satisfied, halt now.
        if (isHalt(slugState.phase)) {
            const check = haltCheck(slugState.phase, slug, slugState);
            if (!check.ok) {
                console.log(`[${slugState.phase}] reached: ${check.reason}`);
                saveState(state);
                return 0;
            }
        }
    }

    saveState(state);
    return 0;
}

main()
    .then(code => process.exit(code))
    .catch(err => {
        console.error(err?.message ?? err);
        process.exit(1);
    });
```

- [ ] **Step 2: Typecheck**

Run:
```bash
pnpm typecheck
```

Expected: clean.

- [ ] **Step 3: Smoke test the `--status` path (doesn't need env vars)**

Run:
```bash
pnpm exec tsx scripts/onboard-supplement.ts nonexistent-slug --status
```

Expected: prints `[status] nonexistent-slug: no state`. Exits 0.

- [ ] **Step 4: Commit**

```bash
git add scripts/onboard-supplement.ts
git commit -m "feat(onboard): add CLI entry composing all phases"
```

---

## Task 11: `package.json` scripts

**Files:**
- Modify: `package.json`

- [ ] **Step 1: Add the script**

In the `"scripts"` block, add:

```jsonc
{
    "scripts": {
        "onboard:supplement": "tsx scripts/onboard-supplement.ts"
        // existing scripts unchanged
    }
}
```

- [ ] **Step 2: Verify**

Run:
```bash
pnpm run | grep onboard:supplement
```

Expected: `onboard:supplement` listed.

- [ ] **Step 3: Commit**

```bash
git add package.json
git commit -m "chore: add onboard:supplement script"
```

---

## Task 12: Documentation

**Files:**
- Modify: `CLAUDE.md` (add routing entry)
- Create: `scripts/onboard-supplement/README.md`

- [ ] **Step 1: Update CLAUDE.md routing table**

Add a row to the "Task → required reading" table in `CLAUDE.md`:

```markdown
| RAG corpus onboarding for a new category | `docs/superpowers/specs/2026-05-21-rag-onboarding-automation-design.md` + `scripts/onboard-supplement/README.md` |
```

- [ ] **Step 2: Create the README**

Create `scripts/onboard-supplement/README.md`:

```markdown
# `pnpm onboard:supplement <slug>`

Resumable orchestrator that walks a new supplement category through the RAG corpus authoring pipeline.

**Full design:** [`docs/superpowers/specs/2026-05-21-rag-onboarding-automation-design.md`](../../docs/superpowers/specs/2026-05-21-rag-onboarding-automation-design.md).

## Quick start

```bash
# Prerequisites
export SUPABASE_URL=https://<ref>.supabase.co
export SUPABASE_API_KEY=sb_publishable_...      # used by preflight
export ANTHROPIC_API_KEY=sk-ant-...             # used by ailments_propose
export REALDOSE_ROOT=../RealDose                # optional; defaults to ../RealDose

# Onboard a new supplement
pnpm onboard:supplement zinc

# Check current phase
pnpm onboard:supplement zinc --status

# Reset and start over
pnpm onboard:supplement zinc --reset

# Skip preflight (operator override)
pnpm onboard:supplement zinc --from=cross_check
```

## Phases (11 total)

| Phase | Type | What it does |
|---|---|---|
| `wiki` | auto | scrape Wikipedia snapshot (optional; skipped if dir doesn't exist) |
| `safety_stub` | auto | write empty `data/safety/<slug>.md` |
| `safety_review` | **halt** | fill safety doc body, then re-invoke |
| `ailments_propose` | auto + LLM | Claude proposes which ailments this supplement treats |
| `ailments_review` | **halt** | review `ailments_proposed` in state file → set `ailments_approved` |
| `fragments_stub` | auto | write empty fragment files for approved ailments |
| `fragments_review` | **halt** | fill each fragment body, then re-invoke |
| `merge` | auto | run `merge-fragments.ts --ailments=<approved>` |
| `cross_check` | auto | run extract-matrix (scoped), cross-check, cross-check-safety |
| `ingest` | auto | upload to Cloudflare R2 → AI Search via `rag-ingest --upload` |
| `done` | terminal | report success |

## State

Persisted at `<REALDOSE_ROOT>/data/_internal/onboarding-state.json`, keyed by slug. Inspect with `--status` or read directly. Halt conditions are checked against the filesystem + state, not just a "phase advanced past" flag, so you can re-invoke any time without losing position.

## Failure modes & recovery

See spec §6.
```

- [ ] **Step 3: Commit**

```bash
git add CLAUDE.md scripts/onboard-supplement/README.md
git commit -m "docs: route onboard:supplement + README"
```

---

## Task 13: Final verification + PR

**Files:** none (verification + push)

- [ ] **Step 1: Full typecheck**

Run:
```bash
pnpm typecheck
```

Expected: clean.

- [ ] **Step 2: Full test suite**

Run:
```bash
pnpm test
```

Expected: all pass. Tests added in this plan:
- `tests/codegen/extract-matrix-merge.test.ts` (5)
- `tests/codegen/onboard-state.test.ts` (6)
- `tests/codegen/onboard-phases.test.ts` (8)
- `tests/codegen/onboard-fragment-stub.test.ts` (5)
- `tests/codegen/onboard-halt-checks.test.ts` (8)

Total new: 32 tests. Combined with existing should pass cleanly.

- [ ] **Step 3: Smoke test the CLI binary**

```bash
pnpm onboard:supplement no-such-slug --status
```

Expected: `[status] no-such-slug: no state`, exit 0.

```bash
pnpm onboard:supplement no-such-slug
```

Expected: preflight error (either missing SUPABASE_URL or "rubric not found"), exit 1.

- [ ] **Step 4: Push branch + open PR**

```bash
git push -u origin rohan/rag-onboarding-orchestrator
gh pr create --title "RAG onboarding orchestrator (pnpm onboard:supplement)" --body "$(cat <<'EOF'
## Summary
- Resumable orchestrator `pnpm onboard:supplement <slug>` walks a new supplement through the RAG corpus authoring pipeline.
- 11 phases (3 halt for human review of safety doc / ailment list / fragment bodies).
- LLM dispatch (Claude Opus via @anthropic-ai/sdk) for ailment-subset proposal only; all doc authoring stays human.
- Composes existing rag-authoring scripts via execSync; minimal new logic.
- Fixes a pre-existing bug: `extract-matrix.ts` with SUPPLEMENTS env was overwriting the matrix instead of merging.

## Spec
docs/superpowers/specs/2026-05-21-rag-onboarding-automation-design.md

## Prerequisite (not in this PR)
canonical-supplements.gen.json codegen (sibling change). Preflight check #3 will fail until that lands. Plan for the sibling separately.

## Test plan
- [x] pnpm typecheck clean
- [x] pnpm test green (32 new tests, no regressions)
- [x] CLI smoke test (--status path) works without env vars
- [ ] End-to-end dogfood: pending the sibling change

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"

gh pr list --state open
```

Per global CLAUDE.md, report the open PR count to the user.

---

## Out of scope

- **Spec §7.1 (rag-ingest `--supplements` filter)** — not implemented. The orchestrator's `ingest` phase runs `pnpm tsx scripts/rag-ingest.ts --upload` (full corpus upload). AI Search dedupes by key, so re-uploading unchanged docs is a no-op. Adds an extra ~200 small HTTP requests per onboarding but avoids the filter logic. Revisit if upload latency becomes a problem.
- `gen-canonical-supplements.ts` (sibling codegen) — separate plan.
- End-to-end dogfood against a real supplement — requires the sibling + a real new category in Supabase. Run after both land.
- Wikipedia phase revival — `data/wikipedia/` is empty today; orchestrator treats `wiki` as optional + skipped.
- Combos-specific code paths — confirmed in spec §4: combos use the same one-flow shape as singles (selectively get fragments).
- Auto-PR-open from the orchestrator — orchestrator finishes at `done`; dev runs separate git workflow.

## Notes for the implementer

1. **Sibling dependency.** The orchestrator's preflight requires `canonical-supplements.gen.json`. Until the sibling codegen lands, `pnpm onboard:supplement <real-slug>` will always halt at preflight #3. That's the correct behavior. Don't loosen the check to work around it — write the sibling.

2. **`@types/node` already in tsconfig.** From the category-sync work. The new code uses node:fs / node:path / node:child_process freely.

3. **Anthropic model id.** Set to `claude-opus-4-7` per project memory + CLAUDE.md env note. If that model is unavailable in your region/account, expect API error in `ailments_propose`; either set ANTHROPIC_API_KEY to one that works or skip via `--from=ailments_review`.

4. **State file commits.** Per spec §13 Q1, the state file IS committed (not gitignored). After running the orchestrator on a real supplement, the resulting state-file diff is part of the audit trail in the PR.

5. **`extract-matrix.ts` refactor in Task 2 Step 5.** The current `main()` mixes scan + write. Be careful not to break the no-filter (full-rebuild) path — it must still work. The test suite for `mergeMatrix` doesn't cover `main()`; manually verify a full-rebuild run against fixture data if possible.

6. **No tests for `llm-propose-ailments.ts` or `preflight.ts`.** Both are I/O-heavy integration code. Acceptable trade-off given the modules are small + behavior is verified at integration time (Task 13 smoke + future dogfood).

7. **Test count.** Plan adds 32 unit tests across 5 files. If the count drifts during implementation (e.g., you split or merge a test), update Task 13 Step 2.
