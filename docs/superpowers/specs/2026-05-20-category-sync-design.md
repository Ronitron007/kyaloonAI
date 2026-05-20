# Category sync — design

**Status:** spec
**Author:** Rohan
**Date:** 2026-05-20
**Linear:** supersedes KYA-68
**Branch:** `rohan/category-sync-codegen`

---

## 1. Problem

kyaloonAI hand-edits the supplement category list in two places:

- `src/llm/constants.ts::KYALOON_CATEGORIES` — array of slugs (drives the `search_products.category` tool enum).
- `src/llm/system_prompt.ts` line 141 — display names in a free-text prompt line.

The Supabase `categories` table is the real source of truth (rows added via DB INSERT, no code change required — see [§ Confirmed flow](#confirmed-flow)). Result: silent drift. Already true today: `src/llm/constants.ts` has `prebiotics+probiotics`; `src/llm/system_prompt.ts` does not list it. New categories show up on the website but the LLM has no idea they exist.

This spec replaces both hand-edited locations with a single generated file, sourced from Supabase at build time. CI fails any PR whose committed file is stale.

### Confirmed flow

New category lifecycle today: row inserted in Supabase `categories` table by admin/pipeline. No code change. Website picks it up; LLM doesn't. RealDose has no `/api/categories` endpoint — only `/api/category/:slug`. So kyaloonAI either reads Supabase directly (chosen) or RealDose adds an endpoint (rejected — extra work, no real separation benefit since this is build-time only).

---

## 2. Decisions (locked)

| # | Decision | Rationale |
|---|---|---|
| 1 | Build-time codegen (not runtime fetch) | New categories appear "on next deploy" is acceptable. Zero runtime cost, zero new RealDose dependency. |
| 2 | Per-category data: `slug`, `display_name`, `is_combo`, `parent_slugs` | Minimum needed for tool enum + prompt + future combo reasoning. Matches `categories` table shape. |
| 3 | Direct Supabase read from kyaloonAI build script | Smallest change. Build-time only — no runtime Supabase coupling. |
| 4 | CI drift check (B from brainstorm) | Eliminates "forgot to regenerate". Requires read-only Supabase role in CI secrets. |
| 5 | `constants.ts` remains the import surface | `categories.gen.ts` holds data; `constants.ts` re-exports. No PR-wide rename. |
| 6 | Omit generation timestamp from `.gen.ts` | File is byte-stable across regens when data unchanged. Clean `--check` equality. Git is the audit log. |
| 7 | New CI workflow file `.github/workflows/categories-sync.yml` | Standalone, not piggy-backed. |

Lambda (`supplement-chat-lambda`) is **out of scope** — Plan 5 decommissions it.

---

## 3. Architecture

```
                       Supabase
                  ┌──────────────────┐
                  │  categories      │
                  │  (slug, name,    │
                  │  is_combo,       │
                  │  parent_category │
                  │  _ids,           │
                  │  combo_display_  │
                  │  name)           │
                  └────────┬─────────┘
                           │ SELECT (read-only role)
                           ▼
        ┌───────────────────────────────────┐
        │ scripts/gen-categories.ts         │
        │   • two modes: write | --check    │
        │   • UUID → slug resolution        │
        │   • deterministic sort            │
        └────────┬──────────────────────────┘
                 │ writes
                 ▼
        ┌───────────────────────────────────┐
        │ src/llm/categories.gen.ts         │ ← committed
        │   • do-not-edit banner            │
        │   • Category[] + derived strings  │
        └────────┬──────────────────────────┘
                 │ imports
                 ▼
        ┌───────────────────────────────────┐
        │ src/llm/constants.ts              │ ← re-exports
        │   KYALOON_CATEGORIES, Category    │
        │   CATEGORIES, KyaloonCategory     │
        └────────┬──────────────────────────┘
                 │ imports
        ┌────────┴───────┐
        ▼                ▼
   tool_specs.ts    system_prompt.ts
```

Triggers:

- **dev** runs `pnpm gen:categories` whenever they suspect categories changed (or just before deploy).
- **`pnpm wrangler deploy`** runs `predeploy` → `gen:categories` automatically.
- **CI on PRs** runs `pnpm gen:categories:check` → fails if the committed `.gen.ts` doesn't match what Supabase currently says.

---

## 4. Generated file: `src/llm/categories.gen.ts`

Committed. Do-not-edit. Byte-stable for unchanged data.

```ts
// THIS FILE IS GENERATED. Do not edit by hand.
// Regenerate: pnpm gen:categories
// Source: Supabase `categories` table.

export interface Category {
  slug: string;
  display_name: string;             // categories.name (singles) | combo_display_name (combos)
  is_combo: boolean;
  parent_slugs: readonly string[];  // UUIDs resolved to slugs
}

export const CATEGORIES: readonly Category[] = [
  { slug: 'ashwagandha',           display_name: 'Ashwagandha',           is_combo: false, parent_slugs: [] },
  // … singles, alphabetized by slug …
  { slug: 'prebiotics+probiotics', display_name: 'Prebiotics + Probiotics', is_combo: true,  parent_slugs: ['prebiotics', 'probiotics'] },
  // … combos, alphabetized by slug …
] as const;

// Derived (consumed by tool spec)
export const CATEGORY_SLUGS = CATEGORIES.map(c => c.slug);
export type KyaloonCategory = (typeof CATEGORIES)[number]['slug'];

// Derived (consumed by system prompt)
export const CATEGORY_DISPLAY_LIST = CATEGORIES.filter(c => !c.is_combo).map(c => c.display_name).join(', ');
export const CATEGORY_COMBO_LIST   = CATEGORIES.filter(c =>  c.is_combo).map(c => c.display_name).join(', ');
```

Sort order: singles first (alphabetical by slug), combos second (alphabetical by slug). Deterministic.

---

## 5. Consumer wiring

### 5.1 `src/llm/constants.ts`

Strip the hand-edited `KYALOON_CATEGORIES`. Re-export from `.gen.ts` so existing imports keep working:

```ts
export { CATEGORY_SLUGS as KYALOON_CATEGORIES, CATEGORIES, type KyaloonCategory } from './categories.gen';
```

All other exports in `constants.ts` (`PRODUCT_SORT_KEYS`, `ACTIVITY_LEVELS`, `GENDERS`, `DIETARY_PREFERENCES`) remain hand-edited and unchanged.

### 5.2 `src/llm/tool_specs.ts`

`search_products.category.enum` already does `[...KYALOON_CATEGORIES]`. No code change — it now resolves to the re-exported `CATEGORY_SLUGS`. Type narrowing on the `category` parameter switches from the old union to `KyaloonCategory`.

### 5.3 `src/llm/system_prompt.ts`

Current line 141:

```ts
The current page is https://www.kyaloon.com/chat (the chat interface with custom UI tools). Categories you can search: Ashwagandha, Collagen, Creatine, Magnesium, Melatonin, Omega 3, Prebiotics, Probiotics, Shilajit, Vitamin B Complex, Whey Protein, Yeast Protein.
```

Replace with template literal interpolation of generated strings:

```ts
import { CATEGORY_DISPLAY_LIST, CATEGORY_COMBO_LIST } from './categories.gen';

export const SYSTEM_PROMPT = `… existing text …
The current page is https://www.kyaloon.com/chat (the chat interface with custom UI tools). Categories you can search: ${CATEGORY_DISPLAY_LIST}. Combos (when a user wants two together): ${CATEGORY_COMBO_LIST}.
`.trim();
```

The combo sentence is appended unconditionally. If `CATEGORY_COMBO_LIST` is empty (no combos in DB), the trailing sentence will still render but read as "Combos (when a user wants two together): ." — acceptable; combos are part of the catalog by design and the empty case is not a real production state. (If this changes, wrap the combo sentence in a conditional at module load.)

---

## 6. Codegen script: `scripts/gen-categories.ts`

```
Usage:
  pnpm gen:categories             # write src/llm/categories.gen.ts
  pnpm gen:categories --check     # exit 1 if regenerating would change the file

Env:
  SUPABASE_URL                    required
  SUPABASE_SERVICE_ROLE_KEY       required — recommend a dedicated read-only role with SELECT on `categories` only
```

Behavior:

1. SELECT `slug, name, is_combo, parent_category_ids, combo_display_name` FROM `categories`.
2. Build UUID → slug map for parent resolution.
3. Sort: singles alphabetical by slug, then combos alphabetical by slug.
4. For each row:
   - `display_name = is_combo ? (combo_display_name ?? name) : name`
   - `parent_slugs = parent_category_ids.map(uuid => uuidToSlug[uuid])` — error if any UUID doesn't resolve.
5. Render via a string template (script controls whitespace; no Prettier dependency).
6. **Write mode:** write to `src/llm/categories.gen.ts`. Print a one-line summary (`Wrote N categories (M singles, K combos)`).
7. **Check mode:** render in-memory, compare byte-for-byte to existing file, exit 1 with a diff-summary message on mismatch.

Failure modes the script handles explicitly:
- Missing env vars → exit 1 with named-variable message.
- Supabase fetch error → exit 1, propagate message.
- `parent_category_ids` UUID not in map → exit 1 (catalog inconsistency, surface loudly).
- No rows returned → exit 1 (almost certainly an auth misconfig or empty DB, fail rather than silently writing an empty list).

---

## 7. `package.json`

Current state: `"deploy": "wrangler deploy"`. Add the gen scripts + a `predeploy` lifecycle hook (npm/pnpm runs `predeploy` automatically before `deploy`):

```jsonc
{
  "scripts": {
    "deploy":               "wrangler deploy",                 // existing
    "gen:categories":       "tsx scripts/gen-categories.ts",   // new
    "gen:categories:check": "tsx scripts/gen-categories.ts --check",  // new
    "predeploy":            "pnpm gen:categories"              // new — fires before `pnpm deploy`
    // other existing scripts unchanged
  }
}
```

Env-scoped deploys (`wrangler deploy --env staging`) still need the lifecycle hook to fire. Add wrappers if/when env-scoped deploy commands are codified:

```jsonc
{
  "scripts": {
    "deploy:staging":    "wrangler deploy --env staging",
    "deploy:production": "wrangler deploy --env production"
  }
}
```

`predeploy` matches `deploy` exactly — so to make it fire for staging/production wrappers, add `predeploy:staging` / `predeploy:production` mirrors, or call `pnpm gen:categories &&` inline. Pick at implementation time based on what the ops setup actually looks like.

---

## 8. CI — `.github/workflows/categories-sync.yml`

Standalone workflow. Runs on every PR.

```yaml
name: categories-sync

on:
  pull_request:
    branches: [main]

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v3
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - name: Categories sync drift check
        env:
          SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
          SUPABASE_SERVICE_ROLE_KEY: ${{ secrets.SUPABASE_CATEGORIES_RO_KEY }}
        run: pnpm gen:categories:check
```

Prereqs (one-time, manual ops):

1. **Supabase role:** create a new Postgres role with SELECT on `categories` only (no other tables). Generate a service-role-style JWT for it.
2. **GitHub secrets** (repo settings → Secrets and variables → Actions):
   - `SUPABASE_URL` — existing or new
   - `SUPABASE_CATEGORIES_RO_KEY` — new, scoped to the read-only role above

Document both in README's setup section.

---

## 9. Testing

Three test files in `tests/llm/`. All use the committed `categories.gen.ts` as-is — no Supabase mock, no live DB.

### 9.1 `categories-gen.test.ts`

Sanity-check the generated file:

- `CATEGORIES.length > 0`
- every slug unique
- every slug matches `/^[a-z0-9+\-]+$/`
- for every `is_combo === true`: `parent_slugs.length >= 2`
- for every `is_combo === true`: every `parent_slugs[i]` matches a slug in `CATEGORIES` (no dangling parents)
- `CATEGORY_SLUGS.length === CATEGORIES.length`

### 9.2 `tool-specs-category-enum.test.ts`

Assert `search_products.category.enum` equals `CATEGORY_SLUGS` exactly (and in order). Regression guard if someone hand-edits the spec.

### 9.3 `system-prompt-categories.test.ts`

Assert `SYSTEM_PROMPT` contains every singles `display_name` and every combos `display_name` (substring check).

---

## 10. Rollout

Single PR on `rohan/category-sync-codegen`.

1. Add `scripts/gen-categories.ts`.
2. Run locally → produce initial `src/llm/categories.gen.ts`. Inspect the diff vs current hand-edited list; PR description calls out any net-new categories or display-name changes.
3. Update `src/llm/constants.ts`: delete the hand-edited `KYALOON_CATEGORIES` array literal and replace with `export { CATEGORY_SLUGS as KYALOON_CATEGORIES, CATEGORIES, type KyaloonCategory } from './categories.gen';`. All other consts in the file (`PRODUCT_SORT_KEYS`, etc.) untouched.
4. Update `src/llm/system_prompt.ts` → interpolate from `.gen.ts`.
5. Add `package.json` scripts.
6. Add `.github/workflows/categories-sync.yml`.
7. Add three tests (§9).
8. README: setup section documents `SUPABASE_URL` + `SUPABASE_CATEGORIES_RO_KEY` env vars and the deploy workflow.
9. Verification gates (run all before push):
   - `pnpm typecheck` clean
   - `pnpm test` clean
   - `pnpm gen:categories:check` exits 0
10. Ops: provision Supabase RO role + GitHub secrets (out of code review; can be done in parallel with PR).
11. PR description: links this spec, links KYA-68, summarizes net category changes.
12. After merge: mark KYA-68 done.

---

## 11. Out of scope

- Lambda (`supplement-chat-lambda/utils/constants.py` + `stages/orchestration/system_prompt.py`) — Plan 5 decommissions.
- Brand / tags / keywords search redesign — separate spec next.
- Runtime category-list refresh (fetching from Supabase at request time) — explicitly rejected, see Decision #1.
- Synonym / ailment / description metadata per category — out of scope, see Decision #2.
- `recommend_categories_from_goals` tool internals — unrelated.

---

## 12. Open questions

None blocking. One operational item to settle during implementation:

- Q1: when env-scoped deploy wrappers (`deploy:staging`, `deploy:production`) get added, decide whether to use matching `predeploy:staging` hooks or chain `pnpm gen:categories && wrangler deploy --env X` inline.
