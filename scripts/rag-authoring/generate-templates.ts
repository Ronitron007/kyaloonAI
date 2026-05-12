#!/usr/bin/env tsx
/**
 * Phase 1 — Empty ailment-brief template generator.
 *
 * For each ailment in canonical-ailments.json, writes data/ailments/<id>.md
 * with the 8 required section headings and an empty body. Phase 2 (Prompt A)
 * fills 7 sections; Phase 3 + 4 fill the 8th (Pivot overview).
 *
 * Idempotency: refuses to overwrite a brief whose front-matter has
 * `parallel_used: true` (i.e., already been authored by Phase 2). Pass
 * --force to override this check (CAUTION: blows away Phase 2 work).
 *
 * Usage:
 *   pnpm tsx scripts/rag-authoring/generate-templates.ts
 *   pnpm tsx scripts/rag-authoring/generate-templates.ts --ailments=sleep
 *   pnpm tsx scripts/rag-authoring/generate-templates.ts --force
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadCanonicalAilments, PATHS, todayISO, type Ailment } from "./lib.js";

function renderTemplate(ailment: Ailment): string {
  const aliasYaml = ailment.aliases.map((a) => `  - ${a}`).join("\n");
  return `---
ailment_id: ${ailment.ailment_id}
display_name: ${ailment.display_name}
aliases:
${aliasYaml}
version: 1.0.0
last_updated: ${todayISO()}
parallel_used: false
parallel_run_ids: []
web_searches_run: 0
generated_by: phase_1_template_generator
---

## Pivot overview

## Discovery questions

## Misfit signals

## Red flags

## Comparison logic

## Cross-references

## Demographic considerations

## When NOT to supplement
`;
}

function alreadyAuthored(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  const content = readFileSync(filePath, "utf8");
  return /^parallel_used:\s*true\s*$/m.test(content);
}

function parseArgs(): { ailments: string[] | null; force: boolean } {
  const args = process.argv.slice(2);
  let ailments: string[] | null = null;
  let force = false;
  for (const arg of args) {
    if (arg === "--force") {
      force = true;
    } else if (arg.startsWith("--ailments=")) {
      ailments = arg.slice("--ailments=".length).split(",").map((s) => s.trim());
    }
  }
  return { ailments, force };
}

function main(): void {
  const { ailments: filter, force } = parseArgs();
  const canonical = loadCanonicalAilments();
  const targets = filter
    ? canonical.ailments.filter((a) => filter.includes(a.ailment_id))
    : canonical.ailments;

  if (filter && targets.length === 0) {
    console.error(`No matching ailments for filter: ${filter.join(",")}`);
    process.exit(1);
  }

  if (!existsSync(PATHS.ailmentsDir)) {
    mkdirSync(PATHS.ailmentsDir, { recursive: true });
  }

  let created = 0;
  let skipped = 0;
  let overwritten = 0;

  for (const a of targets) {
    const filePath = join(PATHS.ailmentsDir, `${a.ailment_id}.md`);
    const isAuthored = alreadyAuthored(filePath);

    if (isAuthored && !force) {
      console.log(
        `  SKIP  ${a.ailment_id} (already authored; pass --force to overwrite)`,
      );
      skipped++;
      continue;
    }

    writeFileSync(filePath, renderTemplate(a));
    if (isAuthored) {
      console.log(`  OVERWRITE  ${a.ailment_id}`);
      overwritten++;
    } else {
      console.log(`  CREATE  ${a.ailment_id}`);
      created++;
    }
  }

  console.log(
    `\nDone. ${created} created, ${overwritten} overwritten, ${skipped} skipped.`,
  );
}

main();
