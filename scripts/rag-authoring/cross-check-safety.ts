#!/usr/bin/env tsx
/**
 * Phase 7c — Deterministic safety cross-check.
 *
 * For each (supplement, condition) cell in the safety-condition-vocabulary:
 *   - Scan the supplement's two RealDose source files for the condition's
 *     regex pattern.
 *   - Check the supplement's safety doc body for the corresponding
 *     `## Safety: <condition_id>` section.
 *   - If source has a regex match AND the body of that safety section is
 *     empty → record a gap for Phase 7d human review.
 *
 * Output: data/_internal/safety-cross-check-report.json
 *
 * Usage:
 *   pnpm tsx scripts/rag-authoring/cross-check-safety.ts
 *   pnpm tsx scripts/rag-authoring/cross-check-safety.ts --supplements=magnesium,melatonin
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = join(dirname(__filename), "..", "..");
const REALDOSE_ROOT =
  process.env.REALDOSE_ROOT ?? join(REPO_ROOT, "..", "RealDose");

interface ConditionEntry {
  id: string;
  display_name: string;
  regex: string;
  severity_default: "high" | "moderate" | "low";
}

interface SafetyVocabFile {
  version: string;
  generated_at: string;
  conditions: ConditionEntry[];
}

interface Supplement {
  supplement_id: string;
  display_name: string;
  is_combo?: boolean;
}

interface CanonicalSupplementsFile {
  version: string;
  generated_at: string;
  supplements: Supplement[];
}

interface SnippetHit {
  file: string;
  line: number;
  snippet: string;
}

interface Gap {
  supplement: string;
  condition: string;
  display_name: string;
  severity_default: "high" | "moderate" | "low";
  snippet_count: number;
  top_snippets: SnippetHit[];
}

interface SafetyReport {
  generated_at: string;
  cells_checked: number;
  cells_with_source_mention: number;
  cells_filled: number;
  gaps: Gap[];
  summary_by_severity: Record<"high" | "moderate" | "low", number>;
  summary_by_supplement: Record<string, number>;
}

function parseArgs(argv: string[]): { supplements: string[] | null } {
  let supplements: string[] | null = null;
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--supplements=")) {
      supplements = arg
        .slice("--supplements=".length)
        .split(",")
        .map((s) => s.trim());
    }
  }
  return { supplements };
}

function loadVocab(): ConditionEntry[] {
  const path = join(
    REALDOSE_ROOT,
    "data/_authoring/safety-condition-vocabulary.json"
  );
  const raw: SafetyVocabFile = JSON.parse(readFileSync(path, "utf-8"));
  return raw.conditions;
}

function loadSupplements(): Supplement[] {
  const path = join(
    REALDOSE_ROOT,
    "data/_authoring/canonical-supplements.json"
  );
  const raw: CanonicalSupplementsFile = JSON.parse(
    readFileSync(path, "utf-8")
  );
  return raw.supplements;
}

function scanFileForRegex(
  filePath: string,
  regex: RegExp,
  maxSnippets: number = 3
): { count: number; snippets: SnippetHit[] } {
  if (!existsSync(filePath)) {
    return { count: 0, snippets: [] };
  }
  const content = readFileSync(filePath, "utf-8");
  const lines = content.split("\n");
  let count = 0;
  const snippets: SnippetHit[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (regex.test(line)) {
      count++;
      if (snippets.length < maxSnippets) {
        const start = Math.max(0, line.toLowerCase().search(regex) - 40);
        const snippet = line.substring(start, start + 160).trim();
        snippets.push({
          file: filePath.replace(REALDOSE_ROOT + "/", ""),
          line: i + 1,
          snippet,
        });
      }
    }
  }
  return { count, snippets };
}

/**
 * Check if a `## Safety: <condition_id>` section in the safety doc has an
 * empty body (just heading + comment, or whitespace).
 */
function isSafetySectionEmpty(safetyDocPath: string, conditionId: string): {
  exists: boolean;
  empty: boolean;
} {
  if (!existsSync(safetyDocPath)) return { exists: false, empty: true };
  const content = readFileSync(safetyDocPath, "utf-8");
  // Match the heading + everything up to the next ## or EOF
  const pattern = new RegExp(
    `^## Safety: ${conditionId}\\s*$([\\s\\S]*?)(?=^## Safety:|\\z)`,
    "m"
  );
  const match = content.match(pattern);
  if (!match) return { exists: false, empty: true };
  const body = (match[1] ?? "").trim();
  // Empty = either truly empty OR only contains an HTML comment placeholder
  const stripped = body.replace(/<!--[\s\S]*?-->/g, "").trim();
  return { exists: true, empty: stripped.length === 0 };
}

function main(): void {
  const { supplements: filterSlugs } = parseArgs(process.argv);

  const allSupplements = loadSupplements();
  const vocab = loadVocab();

  const targets = filterSlugs
    ? allSupplements.filter((s) => filterSlugs.includes(s.supplement_id))
    : allSupplements;

  const gaps: Gap[] = [];
  let cellsChecked = 0;
  let cellsWithSourceMention = 0;
  let cellsFilled = 0;

  for (const supplement of targets) {
    const slug = supplement.supplement_id;
    const sources = [
      join(REALDOSE_ROOT, `data/category-research/${slug}-research.md`),
      join(REALDOSE_ROOT, `data/rubrics/${slug}-evaluation-rubric-v2.md`),
    ];
    const safetyDoc = join(REALDOSE_ROOT, `data/safety/${slug}.md`);

    for (const condition of vocab) {
      cellsChecked++;
      const regex = new RegExp(condition.regex, "i");

      // Aggregate scan across both source files
      let totalCount = 0;
      const allSnippets: SnippetHit[] = [];
      for (const src of sources) {
        const { count, snippets } = scanFileForRegex(src, regex, 2);
        totalCount += count;
        allSnippets.push(...snippets);
      }

      if (totalCount === 0) {
        // Source silent — no gap possible
        continue;
      }
      cellsWithSourceMention++;

      const { exists, empty } = isSafetySectionEmpty(safetyDoc, condition.id);

      if (!exists) {
        // Template missing the heading entirely — flag
        gaps.push({
          supplement: slug,
          condition: condition.id,
          display_name: condition.display_name,
          severity_default: condition.severity_default,
          snippet_count: totalCount,
          top_snippets: allSnippets.slice(0, 3),
        });
        continue;
      }

      if (!empty) {
        cellsFilled++;
        continue;
      }

      // Source has match + section body empty → gap
      gaps.push({
        supplement: slug,
        condition: condition.id,
        display_name: condition.display_name,
        severity_default: condition.severity_default,
        snippet_count: totalCount,
        top_snippets: allSnippets.slice(0, 3),
      });
    }
  }

  const summaryBySeverity: Record<"high" | "moderate" | "low", number> = {
    high: 0,
    moderate: 0,
    low: 0,
  };
  const summaryBySupplement: Record<string, number> = {};
  for (const gap of gaps) {
    summaryBySeverity[gap.severity_default]++;
    summaryBySupplement[gap.supplement] =
      (summaryBySupplement[gap.supplement] ?? 0) + 1;
  }

  const report: SafetyReport = {
    generated_at: new Date().toISOString(),
    cells_checked: cellsChecked,
    cells_with_source_mention: cellsWithSourceMention,
    cells_filled: cellsFilled,
    gaps,
    summary_by_severity: summaryBySeverity,
    summary_by_supplement: summaryBySupplement,
  };

  const outPath = join(REALDOSE_ROOT, "data/_internal/safety-cross-check-report.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log(`\nSafety cross-check report: ${outPath}`);
  console.log(`  Cells checked:           ${cellsChecked}`);
  console.log(`  Cells with source hit:   ${cellsWithSourceMention}`);
  console.log(`  Cells filled:            ${cellsFilled}`);
  console.log(`  Gaps recorded:           ${gaps.length}`);
  console.log(
    `  By severity:             high=${summaryBySeverity.high}, mod=${summaryBySeverity.moderate}, low=${summaryBySeverity.low}`
  );
  console.log(`\nGap summary by supplement:`);
  for (const [slug, count] of Object.entries(summaryBySupplement).sort(
    (a, b) => b[1] - a[1]
  )) {
    console.log(`  ${slug.padEnd(28)} ${count}`);
  }
}

main();
