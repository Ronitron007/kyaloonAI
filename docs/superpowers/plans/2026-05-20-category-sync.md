# Category Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace hand-edited `KYALOON_CATEGORIES` (in `src/llm/constants.ts`) and the static category line in `src/llm/system_prompt.ts` with a build-time generated artifact sourced from the Supabase `categories` table, plus a CI drift check.

**Architecture:** A new `scripts/gen-categories.ts` SELECTs from Supabase, transforms rows into a `Category[]`, and renders `src/llm/categories.gen.ts` (committed). `constants.ts` re-exports from `.gen.ts`. `system_prompt.ts` interpolates display lists at module load. A `predeploy` lifecycle script + a GitHub Actions workflow (`categories-sync.yml`) keep the committed file in sync with Supabase.

**Tech Stack:** TypeScript, pnpm, tsx, `@supabase/supabase-js`, vitest, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-05-20-category-sync-design.md`

**Branch:** `rohan/category-sync-codegen` (already checked out).

---

## File Structure

```
kyaloonAI/
├── scripts/
│   └── gen-categories.ts                      NEW   single file, exports pure transform+render + main()
├── src/llm/
│   ├── categories.gen.ts                      NEW   generated, committed
│   ├── constants.ts                           MOD   replace literal KYALOON_CATEGORIES with re-export from .gen.ts
│   └── system_prompt.ts                       MOD   interpolate CATEGORY_DISPLAY_LIST + CATEGORY_COMBO_LIST
├── tests/
│   ├── codegen/
│   │   └── gen-categories.test.ts             NEW   unit tests for the pure transform + render functions
│   └── llm/
│       ├── categories-gen.test.ts             NEW   sanity tests on the committed .gen.ts
│       ├── system-prompt-categories.test.ts   NEW   prompt content tests
│       ├── constants.test.ts                  MOD   drop hardcoded list (now redundant with .gen.ts)
│       └── tool_specs.test.ts                 MOD   drop redundant hardcoded list at lines 117-133
├── .github/workflows/
│   └── categories-sync.yml                    NEW   CI drift check
├── .env.example                               NEW   document SUPABASE_URL + SUPABASE_CATEGORIES_RO_KEY
├── package.json                               MOD   add gen scripts + predeploy hook + deps
```

**Responsibilities:**
- `scripts/gen-categories.ts` — three pure functions (`transformCategories`, `renderCategoriesFile`, `validateRaw`) and one `main()` that handles I/O (Supabase fetch + file write/check). Pure functions are TDD-tested; `main()` is integration code, not unit-tested.
- `src/llm/categories.gen.ts` — data-only. Consumed by `constants.ts` (which re-exports the public API) and indirectly by `tool_specs.ts` and `system_prompt.ts`.
- `tests/codegen/` — tests for the codegen pure functions.
- `tests/llm/categories-gen.test.ts` — invariant guard on the committed file (slug shape, uniqueness, parent resolution).
- `tests/llm/system-prompt-categories.test.ts` — assert the prompt actually includes every display name.

---

## Task 1: Install dependencies

**Files:**
- Modify: `package.json` (devDependencies only — adds `@supabase/supabase-js`, `tsx`, `dotenv`)

- [ ] **Step 1: Install deps**

Run:
```bash
pnpm add -D @supabase/supabase-js tsx dotenv
```

Expected: `package.json` gets three new entries under `devDependencies`. `pnpm-lock.yaml` updates.

Why each:
- `@supabase/supabase-js` — Postgres client for the SELECT.
- `tsx` — already used by `capture-fixtures` script via PATH; promoting to explicit devDep makes it reproducible (capture-fixtures uses it implicitly today).
- `dotenv` — load `.env` in local script runs (CI uses GH-Actions-supplied env vars directly).

- [ ] **Step 2: Verify install**

Run:
```bash
pnpm exec tsx --version
```

Expected: `tsx v4.x.x` (or whatever was installed).

- [ ] **Step 3: Commit**

```bash
git add package.json pnpm-lock.yaml
git commit -m "chore: add @supabase/supabase-js, tsx, dotenv for category codegen"
```

---

## Task 2: TDD the `transformCategories` pure function

**Files:**
- Create: `scripts/gen-categories.ts` (partial — types + transformCategories only)
- Create: `tests/codegen/gen-categories.test.ts`

**Context:** Supabase `categories` table has columns `id (uuid), slug (text), name (text), is_combo (boolean), parent_category_ids (uuid[]), combo_display_name (text|null)` (per migration `20260416000001_combo_categories.sql` in RealDose). The transform takes raw rows + builds parent UUID → slug map + emits sorted `Category[]`.

- [ ] **Step 1: Write the failing test file**

Create `tests/codegen/gen-categories.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { transformCategories, type RawCategory } from '../../scripts/gen-categories';

describe('transformCategories', () => {
    it('returns empty array for empty input', () => {
        expect(transformCategories([])).toEqual([]);
    });

    it('emits singles before combos, each alphabetized by slug', () => {
        const raw: RawCategory[] = [
            { id: 'u-b', slug: 'b', name: 'B', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-ab', slug: 'a+b', name: 'A+B raw', is_combo: true, parent_category_ids: ['u-a', 'u-b'], combo_display_name: 'A + B' },
            { id: 'u-a', slug: 'a', name: 'A', is_combo: false, parent_category_ids: [], combo_display_name: null },
        ];
        const out = transformCategories(raw);
        expect(out.map(c => c.slug)).toEqual(['a', 'b', 'a+b']);
    });

    it('uses combo_display_name for combos, name for singles', () => {
        const raw: RawCategory[] = [
            { id: 'u-a', slug: 'a', name: 'Alpha', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-ab', slug: 'a+b', name: 'raw name ignored', is_combo: true, parent_category_ids: ['u-a', 'u-b'], combo_display_name: 'Alpha + Beta' },
            { id: 'u-b', slug: 'b', name: 'Beta', is_combo: false, parent_category_ids: [], combo_display_name: null },
        ];
        const out = transformCategories(raw);
        expect(out.find(c => c.slug === 'a')!.display_name).toBe('Alpha');
        expect(out.find(c => c.slug === 'a+b')!.display_name).toBe('Alpha + Beta');
    });

    it('falls back to name when combo_display_name is null', () => {
        const raw: RawCategory[] = [
            { id: 'u-a', slug: 'a', name: 'Alpha', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-b', slug: 'b', name: 'Beta', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-ab', slug: 'a+b', name: 'Fallback Name', is_combo: true, parent_category_ids: ['u-a', 'u-b'], combo_display_name: null },
        ];
        const out = transformCategories(raw);
        expect(out.find(c => c.slug === 'a+b')!.display_name).toBe('Fallback Name');
    });

    it('resolves parent_category_ids UUIDs to slugs', () => {
        const raw: RawCategory[] = [
            { id: 'u-a', slug: 'a', name: 'A', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-b', slug: 'b', name: 'B', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-ab', slug: 'a+b', name: 'A+B', is_combo: true, parent_category_ids: ['u-a', 'u-b'], combo_display_name: 'A + B' },
        ];
        const out = transformCategories(raw);
        expect(out.find(c => c.slug === 'a+b')!.parent_slugs).toEqual(['a', 'b']);
    });

    it('singles have empty parent_slugs even if Supabase row has parents', () => {
        const raw: RawCategory[] = [
            { id: 'u-a', slug: 'a', name: 'A', is_combo: false, parent_category_ids: ['u-x'], combo_display_name: null },
        ];
        const out = transformCategories(raw);
        expect(out[0]!.parent_slugs).toEqual([]);
    });

    it('throws if a combo parent UUID does not resolve', () => {
        const raw: RawCategory[] = [
            { id: 'u-ab', slug: 'a+b', name: 'A+B', is_combo: true, parent_category_ids: ['u-missing'], combo_display_name: 'A + B' },
        ];
        expect(() => transformCategories(raw)).toThrow(/unresolved parent uuid.*u-missing.*a\+b/i);
    });
});
```

- [ ] **Step 2: Create script skeleton with only types exported**

Create `scripts/gen-categories.ts`:

```ts
// Supabase → src/llm/categories.gen.ts codegen.
//
// Usage:
//   pnpm gen:categories             # write src/llm/categories.gen.ts
//   pnpm gen:categories --check     # exit 1 if regenerating would change the file
//
// Env (write/check modes): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

export interface RawCategory {
    id: string;
    slug: string;
    name: string;
    is_combo: boolean;
    parent_category_ids: readonly string[];
    combo_display_name: string | null;
}

export interface Category {
    slug: string;
    display_name: string;
    is_combo: boolean;
    parent_slugs: readonly string[];
}

export function transformCategories(_raw: readonly RawCategory[]): Category[] {
    throw new Error('not implemented');
}
```

- [ ] **Step 3: Run the test — expect FAIL**

Run:
```bash
pnpm vitest run tests/codegen/gen-categories.test.ts
```

Expected: 7 failing tests with "not implemented" or similar.

- [ ] **Step 4: Implement `transformCategories`**

Replace the stub in `scripts/gen-categories.ts`:

```ts
export function transformCategories(raw: readonly RawCategory[]): Category[] {
    const uuidToSlug = new Map<string, string>();
    for (const r of raw) uuidToSlug.set(r.id, r.slug);

    const out: Category[] = raw.map((r) => {
        const display_name = r.is_combo ? (r.combo_display_name ?? r.name) : r.name;
        const parent_slugs = r.is_combo
            ? r.parent_category_ids.map((uuid) => {
                  const slug = uuidToSlug.get(uuid);
                  if (!slug) {
                      throw new Error(
                          `unresolved parent uuid ${uuid} for combo ${r.slug}`,
                      );
                  }
                  return slug;
              })
            : [];
        return { slug: r.slug, display_name, is_combo: r.is_combo, parent_slugs };
    });

    // Sort: singles first (alphabetical by slug), combos second (alphabetical by slug).
    out.sort((a, b) => {
        if (a.is_combo !== b.is_combo) return a.is_combo ? 1 : -1;
        return a.slug.localeCompare(b.slug);
    });

    return out;
}
```

- [ ] **Step 5: Run the test — expect PASS**

Run:
```bash
pnpm vitest run tests/codegen/gen-categories.test.ts
```

Expected: 7 tests passing.

- [ ] **Step 6: Commit**

```bash
git add scripts/gen-categories.ts tests/codegen/gen-categories.test.ts
git commit -m "feat(codegen): add transformCategories pure function with tests"
```

---

## Task 3: TDD the `renderCategoriesFile` pure function

**Files:**
- Modify: `scripts/gen-categories.ts` (add `renderCategoriesFile` export)
- Modify: `tests/codegen/gen-categories.test.ts` (add render tests)

- [ ] **Step 1: Append failing render tests to the existing test file**

Append to `tests/codegen/gen-categories.test.ts`:

```ts
import { renderCategoriesFile } from '../../scripts/gen-categories';

describe('renderCategoriesFile', () => {
    it('renders an empty list with derived exports', () => {
        const out = renderCategoriesFile([]);
        expect(out).toBe(
`// THIS FILE IS GENERATED. Do not edit by hand.
// Regenerate: pnpm gen:categories
// Source: Supabase \`categories\` table.

export interface Category {
    slug: string;
    display_name: string;
    is_combo: boolean;
    parent_slugs: readonly string[];
}

export const CATEGORIES: readonly Category[] = [] as const;

export const CATEGORY_SLUGS = CATEGORIES.map((c) => c.slug);
export type KyaloonCategory = (typeof CATEGORIES)[number]['slug'];

export const CATEGORY_DISPLAY_LIST = CATEGORIES.filter((c) => !c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
export const CATEGORY_COMBO_LIST = CATEGORIES.filter((c) => c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
`,
        );
    });

    it('renders one single and one combo on their own lines', () => {
        const cats: Category[] = [
            { slug: 'a', display_name: 'Alpha', is_combo: false, parent_slugs: [] },
            { slug: 'b', display_name: 'Beta', is_combo: false, parent_slugs: [] },
            { slug: 'a+b', display_name: 'Alpha + Beta', is_combo: true, parent_slugs: ['a', 'b'] },
        ];
        const out = renderCategoriesFile(cats);
        expect(out).toContain(
            `    { slug: 'a', display_name: 'Alpha', is_combo: false, parent_slugs: [] },`,
        );
        expect(out).toContain(
            `    { slug: 'b', display_name: 'Beta', is_combo: false, parent_slugs: [] },`,
        );
        expect(out).toContain(
            `    { slug: 'a+b', display_name: 'Alpha + Beta', is_combo: true, parent_slugs: ['a', 'b'] },`,
        );
    });

    it('escapes single quotes in display_name', () => {
        const cats: Category[] = [
            { slug: 'x', display_name: "St. John's Wort", is_combo: false, parent_slugs: [] },
        ];
        const out = renderCategoriesFile(cats);
        expect(out).toContain(`display_name: 'St. John\\'s Wort'`);
    });

    it('output ends with exactly one trailing newline', () => {
        const out = renderCategoriesFile([]);
        expect(out.endsWith('\n')).toBe(true);
        expect(out.endsWith('\n\n')).toBe(false);
    });
});
```

- [ ] **Step 2: Run — expect FAIL**

Run:
```bash
pnpm vitest run tests/codegen/gen-categories.test.ts
```

Expected: 4 new failing tests (`renderCategoriesFile not exported`).

- [ ] **Step 3: Implement `renderCategoriesFile`**

Append to `scripts/gen-categories.ts`:

```ts
function tsString(s: string): string {
    return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function tsStringArray(arr: readonly string[]): string {
    return `[${arr.map(tsString).join(', ')}]`;
}

function renderCategoryEntry(c: Category): string {
    return `    { slug: ${tsString(c.slug)}, display_name: ${tsString(c.display_name)}, is_combo: ${c.is_combo}, parent_slugs: ${tsStringArray(c.parent_slugs)} },`;
}

export function renderCategoriesFile(categories: readonly Category[]): string {
    const header =
`// THIS FILE IS GENERATED. Do not edit by hand.
// Regenerate: pnpm gen:categories
// Source: Supabase \`categories\` table.

export interface Category {
    slug: string;
    display_name: string;
    is_combo: boolean;
    parent_slugs: readonly string[];
}

`;

    const arrayBlock = categories.length === 0
        ? `export const CATEGORIES: readonly Category[] = [] as const;\n`
        : `export const CATEGORIES: readonly Category[] = [\n${categories.map(renderCategoryEntry).join('\n')}\n] as const;\n`;

    const derived =
`
export const CATEGORY_SLUGS = CATEGORIES.map((c) => c.slug);
export type KyaloonCategory = (typeof CATEGORIES)[number]['slug'];

export const CATEGORY_DISPLAY_LIST = CATEGORIES.filter((c) => !c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
export const CATEGORY_COMBO_LIST = CATEGORIES.filter((c) => c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
`;

    return header + arrayBlock + derived;
}
```

- [ ] **Step 4: Run — expect PASS**

Run:
```bash
pnpm vitest run tests/codegen/gen-categories.test.ts
```

Expected: all 11 tests pass (7 from transform + 4 from render).

- [ ] **Step 5: Commit**

```bash
git add scripts/gen-categories.ts tests/codegen/gen-categories.test.ts
git commit -m "feat(codegen): add renderCategoriesFile pure function with tests"
```

---

## Task 4: Implement `main()` — Supabase fetch + write/check modes

**Files:**
- Modify: `scripts/gen-categories.ts` (add Supabase fetch + main entrypoint)

**Context:** No unit tests for this; it's integration code calling Supabase + filesystem. Behavior is exercised by the first-run + drift-check workflows.

- [ ] **Step 1: Append fetcher + main + invocation to `scripts/gen-categories.ts`**

```ts
import { createClient } from '@supabase/supabase-js';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUTPUT_PATH = resolve(fileURLToPath(import.meta.url), '../../src/llm/categories.gen.ts');

async function fetchCategoriesFromSupabase(): Promise<RawCategory[]> {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url) throw new Error('SUPABASE_URL is required');
    if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required');

    const supabase = createClient(url, key, { auth: { persistSession: false } });
    const { data, error } = await supabase
        .from('categories')
        .select('id, slug, name, is_combo, parent_category_ids, combo_display_name');

    if (error) throw new Error(`Supabase fetch failed: ${error.message}`);
    if (!data || data.length === 0) {
        throw new Error('Supabase returned 0 categories — refusing to write an empty list');
    }
    return data as RawCategory[];
}

export async function main(argv: readonly string[]): Promise<number> {
    const checkMode = argv.includes('--check');

    const raw = await fetchCategoriesFromSupabase();
    const transformed = transformCategories(raw);
    const rendered = renderCategoriesFile(transformed);

    if (checkMode) {
        if (!existsSync(OUTPUT_PATH)) {
            console.error(`drift: ${OUTPUT_PATH} does not exist`);
            return 1;
        }
        const current = readFileSync(OUTPUT_PATH, 'utf8');
        if (current !== rendered) {
            console.error(
                `drift: ${OUTPUT_PATH} is stale. Run \`pnpm gen:categories\` and commit.`,
            );
            return 1;
        }
        console.log(`ok: ${transformed.length} categories match committed file`);
        return 0;
    }

    writeFileSync(OUTPUT_PATH, rendered);
    const singles = transformed.filter((c) => !c.is_combo).length;
    const combos = transformed.length - singles;
    console.log(`wrote ${transformed.length} categories (${singles} singles, ${combos} combos)`);
    return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    // dotenv import is deferred so unit tests don't load .env
    const { config } = await import('dotenv');
    config();
    main(process.argv.slice(2))
        .then((code) => process.exit(code))
        .catch((err) => {
            console.error(err.message ?? err);
            process.exit(1);
        });
}
```

- [ ] **Step 2: Typecheck**

Run:
```bash
pnpm typecheck
```

Expected: no errors. (If a `tsx` ESM issue: confirm `tsconfig.json` has `"module": "ESNext"` or similar — it does, per existing scripts using ESM.)

- [ ] **Step 3: Unit tests still pass**

Run:
```bash
pnpm vitest run tests/codegen/gen-categories.test.ts
```

Expected: 11 passing (the new I/O additions don't affect pure tests).

- [ ] **Step 4: Commit**

```bash
git add scripts/gen-categories.ts
git commit -m "feat(codegen): add Supabase fetcher and main() with --check mode"
```

---

## Task 5: Write the initial `categories.gen.ts` artifact

**Files:**
- Create: `src/llm/categories.gen.ts`

**Context:** The implementing agent does NOT have Supabase credentials. We hand-write the initial generated file based on the current `KYALOON_CATEGORIES` in `src/llm/constants.ts` (last hand-edited list) plus display names derived from the Lambda's `CATEGORY_DISPLAY` map (`supplement-chat-lambda/utils/constants.py`). When the user (or CI) later runs `pnpm gen:categories` against real Supabase, any drift is surfaced as a commit on this same branch.

The byte-exact format MUST match what `renderCategoriesFile` produces — otherwise `--check` will fail on first CI run. Use exactly the formatting shown below.

- [ ] **Step 1: Create `src/llm/categories.gen.ts`**

Write the file with content matching the renderer's output for the current canonical list:

```ts
// THIS FILE IS GENERATED. Do not edit by hand.
// Regenerate: pnpm gen:categories
// Source: Supabase `categories` table.

export interface Category {
    slug: string;
    display_name: string;
    is_combo: boolean;
    parent_slugs: readonly string[];
}

export const CATEGORIES: readonly Category[] = [
    { slug: 'ashwagandha', display_name: 'Ashwagandha', is_combo: false, parent_slugs: [] },
    { slug: 'collagen', display_name: 'Collagen', is_combo: false, parent_slugs: [] },
    { slug: 'creatine', display_name: 'Creatine', is_combo: false, parent_slugs: [] },
    { slug: 'magnesium', display_name: 'Magnesium', is_combo: false, parent_slugs: [] },
    { slug: 'melatonin', display_name: 'Melatonin', is_combo: false, parent_slugs: [] },
    { slug: 'omega-3', display_name: 'Omega 3', is_combo: false, parent_slugs: [] },
    { slug: 'prebiotics', display_name: 'Prebiotics', is_combo: false, parent_slugs: [] },
    { slug: 'probiotics', display_name: 'Probiotics', is_combo: false, parent_slugs: [] },
    { slug: 'shilajit', display_name: 'Shilajit', is_combo: false, parent_slugs: [] },
    { slug: 'vitamin-b-complex', display_name: 'Vitamin B Complex', is_combo: false, parent_slugs: [] },
    { slug: 'whey-protein', display_name: 'Whey Protein', is_combo: false, parent_slugs: [] },
    { slug: 'yeast-protein', display_name: 'Yeast Protein', is_combo: false, parent_slugs: [] },
    { slug: 'prebiotics+probiotics', display_name: 'Prebiotics + Probiotics', is_combo: true, parent_slugs: ['prebiotics', 'probiotics'] },
] as const;

export const CATEGORY_SLUGS = CATEGORIES.map((c) => c.slug);
export type KyaloonCategory = (typeof CATEGORIES)[number]['slug'];

export const CATEGORY_DISPLAY_LIST = CATEGORIES.filter((c) => !c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
export const CATEGORY_COMBO_LIST = CATEGORIES.filter((c) => c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
```

Note: the original Python `KYALOON_CATEGORIES` did NOT have `prebiotics+probiotics`. The combo was added to the TS port (`src/llm/constants.ts`) but never reflected in the system prompt. Including it here corrects that drift. The user will reconcile against actual Supabase truth in a follow-up regen.

- [ ] **Step 2: Typecheck**

Run:
```bash
pnpm typecheck
```

Expected: no errors. (The file is self-contained.)

- [ ] **Step 3: Commit**

```bash
git add src/llm/categories.gen.ts
git commit -m "feat(llm): add categories.gen.ts initial artifact"
```

---

## Task 6: Wire `constants.ts` to re-export from `.gen.ts`

**Files:**
- Modify: `src/llm/constants.ts` (replace lines 1-8 with re-export)
- Modify: `tests/llm/constants.test.ts` (drop hardcoded assertion)

- [ ] **Step 1: Edit `src/llm/constants.ts`**

Replace the file's top section. Read the current file first to see the exact contents you're replacing.

Current `src/llm/constants.ts` lines 1-8:

```ts
// Verbatim port of utils/constants.py (Lambda).
// Source-of-truth for tool-spec enums. Keep alphabetically + insertion-ordered to match Python.

export const KYALOON_CATEGORIES = [
  'ashwagandha', 'collagen', 'creatine', 'magnesium', 'melatonin', 'omega-3',
  'prebiotics', 'prebiotics+probiotics', 'shilajit', 'vitamin-b-complex', 'whey-protein', 'yeast-protein',
] as const;
export type KyaloonCategory = typeof KYALOON_CATEGORIES[number];
```

Replace with:

```ts
// Source-of-truth for tool-spec enums.
// Category slugs come from src/llm/categories.gen.ts (generated from Supabase).
// All other consts here are hand-edited; keep alphabetically + insertion-ordered to match the original Python port.

export {
    CATEGORY_SLUGS as KYALOON_CATEGORIES,
    CATEGORIES,
    type Category,
    type KyaloonCategory,
} from './categories.gen';
```

Leave the rest of the file (`PRODUCT_SORT_KEYS`, `ACTIVITY_LEVELS`, `GENDERS`, `DIETARY_PREFERENCES`) untouched.

- [ ] **Step 2: Update `tests/llm/constants.test.ts`**

Read current file. The hardcoded `KYALOON_CATEGORIES` assertion (lines 8-13) is now circular — it tests the re-export against a hand-written list that *was* the re-export. Replace with a structural sanity check.

Current lines 8-13:

```ts
it('KYALOON_CATEGORIES matches the RealDose proxy category slugs', () => {
    expect(KYALOON_CATEGORIES).toEqual([
        'ashwagandha','collagen','creatine','magnesium','melatonin','omega-3',
        'prebiotics','prebiotics+probiotics','shilajit','vitamin-b-complex','whey-protein','yeast-protein',
    ]);
});
```

Replace with:

```ts
it('KYALOON_CATEGORIES is re-exported from categories.gen.ts and non-empty', async () => {
    const gen = await import('../../src/llm/categories.gen');
    expect(KYALOON_CATEGORIES).toBe(gen.CATEGORY_SLUGS);
    expect(KYALOON_CATEGORIES.length).toBeGreaterThan(0);
});
```

- [ ] **Step 3: Run constants test**

Run:
```bash
pnpm vitest run tests/llm/constants.test.ts
```

Expected: all tests pass.

- [ ] **Step 4: Run tool_specs test (no source change yet; should still pass via re-export)**

Run:
```bash
pnpm vitest run tests/llm/tool_specs.test.ts
```

Expected: all tests pass. The existing `enum equals KYALOON_CATEGORIES` check still works because the re-export resolves to the same array reference.

- [ ] **Step 5: Commit**

```bash
git add src/llm/constants.ts tests/llm/constants.test.ts
git commit -m "refactor(llm): re-export KYALOON_CATEGORIES from categories.gen.ts"
```

---

## Task 7: Wire `system_prompt.ts` to interpolate generated display lists

**Files:**
- Modify: `src/llm/system_prompt.ts` (add import, replace line 141 category sentence)

- [ ] **Step 1: Add import + replace the hardcoded sentence**

The current file declares `export const COMPLETE_SYSTEM_PROMPT: string = \`...\`.trim();` (single template literal spanning lines 12–141). We need to:

1. Add an `import` for the generated display lists at the top.
2. Replace the literal substring `Categories you can search: Ashwagandha, Collagen, Creatine, Magnesium, Melatonin, Omega 3, Prebiotics, Probiotics, Shilajit, Vitamin B Complex, Whey Protein, Yeast Protein.` with interpolated `${CATEGORY_DISPLAY_LIST}` and append a combo sentence.

Read `src/llm/system_prompt.ts` first to confirm the current import section. There are no imports today (verified earlier).

Insert at line 11 (just before `export const COMPLETE_SYSTEM_PROMPT`):

```ts
import { CATEGORY_DISPLAY_LIST, CATEGORY_COMBO_LIST } from './categories.gen';
```

Replace, in the template body (line 141), this exact substring:

```
Categories you can search: Ashwagandha, Collagen, Creatine, Magnesium, Melatonin, Omega 3, Prebiotics, Probiotics, Shilajit, Vitamin B Complex, Whey Protein, Yeast Protein.
```

With:

```
Categories you can search: ${CATEGORY_DISPLAY_LIST}. Combos (when a user wants two together): ${CATEGORY_COMBO_LIST}.
```

Use the Edit tool with `old_string` set to the full sentence including the period, and `new_string` containing both interpolations.

- [ ] **Step 2: Typecheck**

Run:
```bash
pnpm typecheck
```

Expected: no errors.

- [ ] **Step 3: Quick sanity — system_prompt test still passes**

Run:
```bash
pnpm vitest run tests/llm/system_prompt.test.ts
```

Expected: all existing assertions still pass. (None of them inspect the categories sentence.)

- [ ] **Step 4: Commit**

```bash
git add src/llm/system_prompt.ts
git commit -m "refactor(llm): interpolate categories into system prompt from gen file"
```

---

## Task 8: Trim redundant hardcoded list from `tests/llm/tool_specs.test.ts`

**Files:**
- Modify: `tests/llm/tool_specs.test.ts` (remove redundant assertion at lines 117-135)

**Context:** The block "category and sort enums match the RealDose proxy tool contract" re-asserts the exact same hardcoded category list as `constants.test.ts` did. Once `KYALOON_CATEGORIES` comes from `.gen.ts`, this assertion is also circular. The PRECEDING test (lines 111-115, "search_products.category enum matches KYALOON_CATEGORIES") is the actual regression guard we want and STAYS.

- [ ] **Step 1: Read the file to confirm the block to remove**

Read lines 110-140 of `tests/llm/tool_specs.test.ts` to see the exact context.

- [ ] **Step 2: Remove the redundant block**

Use Edit. Replace the full `it('category and sort enums match the RealDose proxy tool contract', async () => { ... });` block with a tighter version that keeps the sort-key check (still useful as `PRODUCT_SORT_KEYS` is hand-edited) and drops the categories list:

```ts
it('PRODUCT_SORT_KEYS matches the RealDose proxy contract', async () => {
    const { PRODUCT_SORT_KEYS } = await import('../../src/llm/constants');
    expect([...PRODUCT_SORT_KEYS]).toEqual(['score', 'value', 'price_asc', 'price_desc']);
});
```

(The preceding test at lines 111-115 stays unchanged.)

- [ ] **Step 3: Run**

Run:
```bash
pnpm vitest run tests/llm/tool_specs.test.ts
```

Expected: all tests pass.

- [ ] **Step 4: Commit**

```bash
git add tests/llm/tool_specs.test.ts
git commit -m "test(llm): drop redundant hardcoded category list from tool_specs.test"
```

---

## Task 9: Add new tests — `categories-gen.test.ts` and `system-prompt-categories.test.ts`

**Files:**
- Create: `tests/llm/categories-gen.test.ts`
- Create: `tests/llm/system-prompt-categories.test.ts`

- [ ] **Step 1: Create `tests/llm/categories-gen.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import {
    CATEGORIES,
    CATEGORY_SLUGS,
    CATEGORY_DISPLAY_LIST,
    CATEGORY_COMBO_LIST,
} from '../../src/llm/categories.gen';

describe('categories.gen.ts (committed artifact)', () => {
    it('is non-empty', () => {
        expect(CATEGORIES.length).toBeGreaterThan(0);
    });

    it('every slug is unique', () => {
        const slugs = CATEGORIES.map((c) => c.slug);
        expect(new Set(slugs).size).toBe(slugs.length);
    });

    it('every slug matches the expected format', () => {
        for (const c of CATEGORIES) {
            expect(c.slug).toMatch(/^[a-z0-9+\-]+$/);
        }
    });

    it('every combo has >= 2 parent_slugs', () => {
        for (const c of CATEGORIES) {
            if (c.is_combo) expect(c.parent_slugs.length).toBeGreaterThanOrEqual(2);
        }
    });

    it('every combo parent resolves to another entry in CATEGORIES', () => {
        const slugs = new Set(CATEGORIES.map((c) => c.slug));
        for (const c of CATEGORIES) {
            if (!c.is_combo) continue;
            for (const parent of c.parent_slugs) {
                expect(slugs.has(parent)).toBe(true);
            }
        }
    });

    it('every single has empty parent_slugs', () => {
        for (const c of CATEGORIES) {
            if (!c.is_combo) expect(c.parent_slugs).toEqual([]);
        }
    });

    it('CATEGORY_SLUGS length matches CATEGORIES length', () => {
        expect(CATEGORY_SLUGS.length).toBe(CATEGORIES.length);
    });

    it('CATEGORY_DISPLAY_LIST contains every single display_name', () => {
        for (const c of CATEGORIES) {
            if (!c.is_combo) expect(CATEGORY_DISPLAY_LIST).toContain(c.display_name);
        }
    });

    it('CATEGORY_COMBO_LIST contains every combo display_name', () => {
        for (const c of CATEGORIES) {
            if (c.is_combo) expect(CATEGORY_COMBO_LIST).toContain(c.display_name);
        }
    });
});
```

- [ ] **Step 2: Create `tests/llm/system-prompt-categories.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { COMPLETE_SYSTEM_PROMPT } from '../../src/llm/system_prompt';
import { CATEGORIES } from '../../src/llm/categories.gen';

describe('system prompt × categories', () => {
    it('contains every singles display_name', () => {
        for (const c of CATEGORIES) {
            if (!c.is_combo) expect(COMPLETE_SYSTEM_PROMPT).toContain(c.display_name);
        }
    });

    it('contains every combos display_name', () => {
        for (const c of CATEGORIES) {
            if (c.is_combo) expect(COMPLETE_SYSTEM_PROMPT).toContain(c.display_name);
        }
    });
});
```

- [ ] **Step 3: Run both new tests**

Run:
```bash
pnpm vitest run tests/llm/categories-gen.test.ts tests/llm/system-prompt-categories.test.ts
```

Expected: all tests pass.

- [ ] **Step 4: Commit**

```bash
git add tests/llm/categories-gen.test.ts tests/llm/system-prompt-categories.test.ts
git commit -m "test(llm): add categories.gen + system prompt category content tests"
```

---

## Task 10: Add `package.json` scripts + `.env.example`

**Files:**
- Modify: `package.json` (add `gen:categories`, `gen:categories:check`, `predeploy`)
- Create: `.env.example`

- [ ] **Step 1: Edit `package.json`**

In the `"scripts"` block, add three entries (alphabetical placement is fine):

```jsonc
{
    "scripts": {
        "dev": "wrangler dev --local",
        "deploy": "wrangler deploy",
        "predeploy": "pnpm gen:categories",
        "gen:categories": "tsx scripts/gen-categories.ts",
        "gen:categories:check": "tsx scripts/gen-categories.ts --check",
        "types": "wrangler types",
        "test": "vitest run",
        "test:watch": "vitest",
        "test:integration": "VITEST_PROJECT=integration vitest run",
        "capture-fixtures": "tsx scripts/capture-kimi-fixtures.ts",
        "typecheck": "tsc --noEmit",
        "db:generate": "drizzle-kit generate"
    }
}
```

(Order can be whatever — the keys above are just the existing set with three new ones interleaved.)

- [ ] **Step 2: Create `.env.example`**

```bash
# Supabase — used only by scripts/gen-categories.ts at build time.
# Recommended: a dedicated read-only Postgres role with SELECT on `categories` only.
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
```

- [ ] **Step 3: Verify scripts exist**

Run:
```bash
pnpm run | grep gen:categories
```

Expected: `gen:categories` and `gen:categories:check` listed.

- [ ] **Step 4: Commit**

```bash
git add package.json .env.example
git commit -m "chore: add gen:categories scripts and .env.example"
```

---

## Task 11: Add the CI drift-check workflow

**Files:**
- Create: `.github/workflows/categories-sync.yml`

- [ ] **Step 1: Create workflow file**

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
              with:
                  version: 10

            - uses: actions/setup-node@v4
              with:
                  node-version: 20
                  cache: pnpm

            - run: pnpm install --frozen-lockfile

            - name: Categories drift check
              env:
                  SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
                  SUPABASE_SERVICE_ROLE_KEY: ${{ secrets.SUPABASE_CATEGORIES_RO_KEY }}
              run: pnpm gen:categories:check
```

**Note for the implementer / repo admin:** the workflow needs two GitHub Actions secrets to be provisioned (one-time, outside the PR):
- `SUPABASE_URL` — Supabase project URL.
- `SUPABASE_CATEGORIES_RO_KEY` — service-role-style JWT bound to a Postgres role with `SELECT` on `categories` only.

Until those secrets exist, this workflow will fail every PR with "SUPABASE_URL is required". That's acceptable as long as it's done before the PR for this branch is merged.

- [ ] **Step 2: Commit**

```bash
git add .github/workflows/categories-sync.yml
git commit -m "ci: add categories-sync workflow (drift check)"
```

---

## Task 12: Final verification + PR-prep notes

**Files:** none (verification only)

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

Expected: all tests pass. Pay attention to:
- `tests/codegen/gen-categories.test.ts` — 11 passing
- `tests/llm/categories-gen.test.ts` — 9 passing
- `tests/llm/system-prompt-categories.test.ts` — 2 passing
- `tests/llm/constants.test.ts` — all passing (rewritten one assertion)
- `tests/llm/tool_specs.test.ts` — all passing (replaced one block)
- `tests/llm/system_prompt.test.ts` — all passing (no changes)

- [ ] **Step 3: Verify the codegen runs locally (optional — requires user creds)**

If the user provides Supabase env, run:
```bash
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... pnpm gen:categories
```

Expected output: `wrote N categories (M singles, K combos)`. If `src/llm/categories.gen.ts` changed vs. the hand-written initial, commit the diff with message `chore(llm): reconcile categories.gen.ts with Supabase`. Run the full test suite again.

Then verify the check mode:
```bash
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... pnpm gen:categories:check
```

Expected: `ok: N categories match committed file`.

If user can't / won't run the codegen locally, skip this step — the CI workflow will catch drift once secrets are configured.

- [ ] **Step 4: Push branch**

```bash
git push -u origin rohan/category-sync-codegen
```

- [ ] **Step 5: Open PR**

```bash
gh pr create --title "Category sync codegen + CI drift check" --body "$(cat <<'EOF'
## Summary
- Replaces hand-edited `KYALOON_CATEGORIES` (in `src/llm/constants.ts`) and the static category sentence in `src/llm/system_prompt.ts` with a single generated file: `src/llm/categories.gen.ts`.
- New `scripts/gen-categories.ts` SELECTs from Supabase `categories` table, transforms rows (resolving combo parent UUIDs → slugs), and writes the artifact. `--check` mode used by CI for drift detection.
- New workflow `.github/workflows/categories-sync.yml` runs `pnpm gen:categories:check` on every PR.
- Supersedes KYA-68.

## Net category changes vs prior hand-edited list
- Adds the `prebiotics+probiotics` combo to the system prompt (it was already in the TS constant but never propagated to the prompt — drift fix).
- All other entries unchanged in the initial committed `.gen.ts`. A follow-up regen against live Supabase will reconcile any further drift.

## Ops prerequisite (must happen before merge)
- Provision a Supabase Postgres role with `SELECT` on `categories` only.
- Add GitHub Actions secrets: `SUPABASE_URL`, `SUPABASE_CATEGORIES_RO_KEY`.

## Test plan
- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] (After secrets are set) PR's `categories-sync` workflow turns green
- [ ] Manual: run `pnpm gen:categories` locally with creds; confirm the file is byte-stable

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

Then run:
```bash
gh pr list --state open
```

Per global CLAUDE.md, report the open PR count back to the user.

---

## Out of scope (do NOT do in this plan)

- Modifying the Python Lambda (`supplement-chat-lambda/utils/constants.py` or `system_prompt.py`). Plan 5 decommissions it.
- Brand / tags / keywords search redesign — separate spec next.
- Runtime category-list refresh from RealDose API. Explicitly rejected during brainstorming.
- Adding synonyms/ailments/descriptions to per-category metadata. Out of scope per design Decision #2.

## Notes for the implementer

1. **`tsx` in scripts.** `tsx` is already used by `capture-fixtures`; promoting it to an explicit devDep (Task 1) just makes it reproducible. If `pnpm gen:categories` is somehow erroring with "command not found: tsx," confirm Task 1 ran and `node_modules/.bin/tsx` exists.

2. **Prettier is in `.prettierrc` but NOT in `package.json` and NOT enforced in CI.** The renderer's output won't be auto-formatted by anything. The byte-exact test in Task 3 is the contract.

3. **The system_prompt is a single backtick-template-literal**. When inserting `${CATEGORY_DISPLAY_LIST}`, you're inserting INTO an existing template literal — that's fine, the file ends with `\`.trim();`. Verify the closing backtick + `.trim()` remains intact after your Edit call.

4. **If Task 5's hand-written initial file doesn't byte-match what the renderer would produce**, Task 12 Step 3 will reveal it (the `--check` step). Fix by re-running gen:categories and committing the corrected file. Don't manually massage either the renderer or the initial file to match — the renderer's output IS the contract.

5. **Order matters between Tasks 6 and 7**: 6 wires constants, 7 wires the prompt. Both depend on Task 5 (the gen file existing). Do them in order.
