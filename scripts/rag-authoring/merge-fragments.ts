#!/usr/bin/env tsx
/**
 * Phase 4 — Deterministic merge of supplement fragments into ailment briefs.
 *
 * For each ailment:
 *   1. Glob data/ailments/_fragments/<ailment>/*.md
 *   2. Parse front-matter + body of each fragment.
 *   3. Sort by evidence_tier (strong → moderate → weak).
 *   4. Splice into the ailment brief at section boundaries:
 *      - Pivot overview ← all fragments' Pivot entry bodies
 *      - Comparison logic ← appended "Per-supplement specifics" block
 *      - Demographic considerations ← appended "Per-supplement specifics" block
 *
 * Idempotency: merged content is fenced with HTML comment markers
 * (`<!-- BEGIN merged -->` / `<!-- END merged -->`). Re-running replaces
 * everything between markers.
 *
 * Usage:
 *   pnpm tsx scripts/rag-authoring/merge-fragments.ts
 *   pnpm tsx scripts/rag-authoring/merge-fragments.ts --ailments=sleep
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AILMENT_IDS, type AilmentId } from "../../data/_authoring/ailment-vocab.js";
import { PATHS } from "./lib.js";

interface FragmentFrontmatter {
  supplement_id: string;
  ailment_id: string;
  evidence_tier: "strong" | "moderate" | "weak";
  key_citation: string;
  has_comparison_enrichment: boolean;
  has_demographic_enrichment: boolean;
}

interface Fragment {
  frontmatter: FragmentFrontmatter;
  pivotEntry: string;
  comparisonEnrichment: string | null;
  demographicEnrichment: string | null;
  path: string;
}

const EVIDENCE_RANK: Record<FragmentFrontmatter["evidence_tier"], number> = {
  strong: 0,
  moderate: 1,
  weak: 2,
};

const BEGIN = "<!-- BEGIN merged -->";
const END = "<!-- END merged -->";

function parseFrontmatter(content: string): {
  fm: Record<string, unknown>;
  body: string;
} {
  const fmMatch = content.match(/^---\n([\s\S]+?)\n---\n([\s\S]*)$/);
  if (!fmMatch) {
    throw new Error("missing frontmatter");
  }
  const fmRaw = fmMatch[1]!;
  const body = fmMatch[2]!;
  const fm: Record<string, unknown> = {};
  for (const line of fmRaw.split("\n")) {
    const m = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!;
    let value: unknown = m[2]!.trim();
    if (value === "true") value = true;
    else if (value === "false") value = false;
    else if (typeof value === "string" && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    fm[key] = value;
  }
  return { fm, body };
}

function extractSection(body: string, heading: string): string | null {
  const re = new RegExp(
    `##\\s+${heading.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)`,
    "i",
  );
  const m = body.match(re);
  if (!m) return null;
  return m[1]!.trim();
}

function loadFragment(filePath: string): Fragment {
  const content = readFileSync(filePath, "utf8");
  const { fm, body } = parseFrontmatter(content);
  return {
    frontmatter: fm as unknown as FragmentFrontmatter,
    pivotEntry: extractSection(body, "Pivot entry") ?? "",
    comparisonEnrichment: extractSection(body, "Comparison logic enrichment"),
    demographicEnrichment: extractSection(body, "Demographic enrichment"),
    path: filePath,
  };
}

function loadAilmentFragments(ailmentId: AilmentId): Fragment[] {
  const dir = join(PATHS.fragmentsDir, ailmentId);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
  return files
    .map((f) => loadFragment(join(dir, f)))
    .sort((a, b) => {
      const tierDelta =
        EVIDENCE_RANK[a.frontmatter.evidence_tier] -
        EVIDENCE_RANK[b.frontmatter.evidence_tier];
      if (tierDelta !== 0) return tierDelta;
      return a.frontmatter.supplement_id.localeCompare(b.frontmatter.supplement_id);
    });
}

function replaceSection(
  brief: string,
  heading: string,
  newMergedBlock: string,
): string {
  const escaped = heading.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&");
  // Match the section heading, capture everything until the next ## or EOF,
  // and replace the body, preserving any existing content OUTSIDE the
  // BEGIN/END merged markers.
  const re = new RegExp(
    `(##\\s+${escaped}\\s*\\n)([\\s\\S]*?)(?=\\n##\\s|$)`,
    "i",
  );
  const m = brief.match(re);
  if (!m) {
    // Section heading missing — append it.
    return `${brief.trimEnd()}\n\n## ${heading}\n\n${newMergedBlock}\n`;
  }
  const headingLine = m[1]!;
  const existingBody = m[2]!;

  // Strip any existing merged block; keep non-merged content.
  const stripped = existingBody.replace(
    new RegExp(`${BEGIN}[\\s\\S]*?${END}\\n?`, "g"),
    "",
  );
  const preserved = stripped.trim();
  const newBody = preserved
    ? `${preserved}\n\n${newMergedBlock}\n`
    : `\n${newMergedBlock}\n`;

  return brief.replace(re, headingLine + newBody);
}

function buildPivotMerged(fragments: Fragment[]): string {
  if (fragments.length === 0) {
    return `${BEGIN}\n<!-- No supplements with evidence — Phase 3 produced no fragments. -->\n${END}`;
  }
  const entries = fragments.map((f) => f.pivotEntry).filter(Boolean).join("\n\n");
  return `${BEGIN}\n${entries}\n${END}`;
}

function buildEnrichmentMerged(
  fragments: Fragment[],
  field: "comparisonEnrichment" | "demographicEnrichment",
): string | null {
  const withContent = fragments.filter((f) => f[field] !== null && f[field] !== "");
  if (withContent.length === 0) return null;
  const blocks = withContent
    .map((f) => {
      const supplement = f.frontmatter.supplement_id;
      return `**${supplement}:**\n${f[field]}`;
    })
    .join("\n\n");
  return `${BEGIN}\n### Per-supplement specifics\n\n${blocks}\n${END}`;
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
  const { ailments } = parseArgs();
  let merged = 0;
  let skippedEmpty = 0;

  for (const ailmentId of ailments) {
    const briefPath = join(PATHS.ailmentsDir, `${ailmentId}.md`);
    if (!existsSync(briefPath)) {
      console.log(`  SKIP   ${ailmentId} — brief file missing`);
      continue;
    }
    const fragments = loadAilmentFragments(ailmentId);
    if (fragments.length === 0) {
      console.log(`  EMPTY  ${ailmentId} — no fragments to merge`);
      skippedEmpty++;
      continue;
    }

    let brief = readFileSync(briefPath, "utf8");
    brief = replaceSection(brief, "Pivot overview", buildPivotMerged(fragments));

    const comparisonBlock = buildEnrichmentMerged(fragments, "comparisonEnrichment");
    if (comparisonBlock) {
      brief = replaceSection(brief, "Comparison logic", comparisonBlock);
    }

    const demographicBlock = buildEnrichmentMerged(fragments, "demographicEnrichment");
    if (demographicBlock) {
      brief = replaceSection(brief, "Demographic considerations", demographicBlock);
    }

    writeFileSync(briefPath, brief);
    console.log(
      `  MERGE  ${ailmentId} — ${fragments.length} fragments (${fragments.map((f) => `${f.frontmatter.supplement_id}/${f.frontmatter.evidence_tier}`).join(", ")})`,
    );
    merged++;
  }

  console.log(`\nDone. ${merged} ailments merged, ${skippedEmpty} skipped (no fragments).`);
}

main();
