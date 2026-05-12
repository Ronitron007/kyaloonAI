#!/usr/bin/env tsx
/**
 * Phase 5 — Deterministic cross-check.
 *
 * For each (supplement, ailment) cell flagged in the Phase 0.5 matrix,
 * verify the merged ailment brief's Pivot overview mentions the supplement.
 * If the matrix says "evidenced" but the brief omits it → record a gap for
 * Phase 6 corrective re-run.
 *
 * Output: data/_internal/cross-check-report.json
 *
 * Usage:
 *   pnpm tsx scripts/rag-authoring/cross-check.ts
 *   pnpm tsx scripts/rag-authoring/cross-check.ts --ailments=sleep
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AILMENT_IDS, type AilmentId } from "../../data/_authoring/ailment-vocab.js";
import { PATHS } from "./lib.js";

interface MatrixEntry {
  evidenced_supplements: string[];
  per_supplement: Record<
    string,
    {
      files: string[];
      snippet_count: number;
      top_snippets: string[];
    }
  >;
}

interface Matrix {
  generated_at: string;
  ailments: Record<string, MatrixEntry>;
}

interface Gap {
  ailment: string;
  supplement: string;
  matrix_snippet_count: number;
  matrix_top_snippet: string;
  fragment_path: string;
  fragment_exists: boolean;
  brief_mentions_supplement: boolean;
}

function loadMatrix(): Matrix {
  if (!existsSync(PATHS.matrixFile)) {
    console.error(`Matrix not found: ${PATHS.matrixFile}`);
    console.error(`Run extract-matrix.ts first.`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(PATHS.matrixFile, "utf8")) as Matrix;
}

function briefMentionsSupplement(briefContent: string, supplement: string): boolean {
  // Look only at the Pivot overview section.
  const m = briefContent.match(/##\s+Pivot overview\s*\n([\s\S]*?)(?=\n##\s|$)/i);
  if (!m) return false;
  const section = m[1]!;
  // Permissive — matches supplement slug or display name as a substring (case-insensitive).
  const slugRe = new RegExp(`\\b${supplement.replace(/-/g, "[-\\s]?")}\\b`, "i");
  return slugRe.test(section);
}

function parseArgs(): { ailments: AilmentId[] } {
  const args = process.argv.slice(2);
  for (const arg of args) {
    if (arg.startsWith("--ailments=")) {
      const ids = arg.slice("--ailments=".length).split(",").map((s) => s.trim());
      const invalid = ids.filter((i) => !AILMENT_IDS.includes(i as AilmentId));
      if (invalid.length) {
        console.error(`Unknown ailment IDs: ${invalid.join(", ")}`);
        process.exit(1);
      }
      return { ailments: ids as AilmentId[] };
    }
  }
  return { ailments: [...AILMENT_IDS] };
}

function main(): void {
  const matrix = loadMatrix();
  const { ailments } = parseArgs();

  const gaps: Gap[] = [];
  let checked = 0;
  let cellsEvidenced = 0;

  for (const ailmentId of ailments) {
    const entry = matrix.ailments[ailmentId];
    if (!entry) continue;

    const briefPath = join(PATHS.ailmentsDir, `${ailmentId}.md`);
    if (!existsSync(briefPath)) {
      console.log(`  SKIP   ${ailmentId} — brief file missing`);
      continue;
    }
    const briefContent = readFileSync(briefPath, "utf8");

    for (const supplement of entry.evidenced_supplements) {
      cellsEvidenced++;
      const fragmentPath = join(PATHS.fragmentsDir, ailmentId, `${supplement}.md`);
      const fragmentExists = existsSync(fragmentPath);
      const mentions = briefMentionsSupplement(briefContent, supplement);
      checked++;

      if (!mentions) {
        const supplementMatrix = entry.per_supplement[supplement]!;
        gaps.push({
          ailment: ailmentId,
          supplement,
          matrix_snippet_count: supplementMatrix.snippet_count,
          matrix_top_snippet: supplementMatrix.top_snippets[0] ?? "",
          fragment_path: fragmentPath,
          fragment_exists: fragmentExists,
          brief_mentions_supplement: false,
        });
      }
    }
  }

  const report = {
    generated_at: new Date().toISOString(),
    cells_evidenced: cellsEvidenced,
    cells_checked: checked,
    gaps_found: gaps.length,
    gaps,
  };

  writeFileSync(PATHS.crossCheckFile, JSON.stringify(report, null, 2));
  console.log(`\nCross-check report: ${PATHS.crossCheckFile}`);
  console.log(`  Cells evidenced: ${cellsEvidenced}`);
  console.log(`  Cells checked:   ${checked}`);
  console.log(`  Gaps found:      ${gaps.length}`);
  if (gaps.length > 0) {
    console.log(`\nGap summary:`);
    for (const g of gaps) {
      const fragNote = g.fragment_exists ? "(fragment exists but not in brief)" : "(no fragment)";
      console.log(`  ${g.ailment} ✗ ${g.supplement} — ${g.matrix_snippet_count} snippets ${fragNote}`);
    }
  }
}

main();
