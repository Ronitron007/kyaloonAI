---
date: 2026-05-20
phase: subagent-driven-development
target: Task 1 — Install dependencies
subagent_type: general-purpose
model: opus
plan: docs/superpowers/plans/2026-05-20-category-sync.md
branch: rohan/category-sync-codegen
---

## Prompt

You are implementing Task 1: Install dependencies

## Task Description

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
- `tsx` — already used by `capture-fixtures` script via PATH; promoting to explicit devDep makes it reproducible.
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

## Context

You are working on branch `rohan/category-sync-codegen` in `/Users/rohanmalik/kyaloonAI`. This is the first task in a 12-task plan to replace hand-edited supplement-category constants with a Supabase-sourced build-time codegen. This task only installs deps — no code yet.

Existing `package.json` already references `tsx` in two scripts (`capture-fixtures`, etc.) but doesn't declare it as a devDependency. Promoting it here makes the install explicit and reproducible.

Per project CLAUDE.md: NEVER use `--legacy-peer-deps`. Resolve any peer-dep conflicts directly. If install fails, escalate rather than work around.

Per global CLAUDE.md: don't commit unless asked. This plan explicitly asks for a commit at Step 3 — proceed with it.

Work from: `/Users/rohanmalik/kyaloonAI`
