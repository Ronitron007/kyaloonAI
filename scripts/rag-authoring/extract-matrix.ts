#!/usr/bin/env tsx
/**
 * Phase 0.5 — Supplement-to-ailment matrix builder.
 *
 * For every (supplement, ailment) pair, scans the supplement's source
 * documents (category-research, v2 rubric, optional Wikipedia snapshot)
 * for ailment-keyword regex matches. Records snippets with file + line
 * numbers for downstream agents.
 *
 * Output: data/_internal/ailment-supplement-matrix.json
 *
 * Usage:
 *   pnpm tsx scripts/rag-authoring/extract-matrix.ts
 *
 * Optional env:
 *   REALDOSE_ROOT — override path to RealDose checkout (default: ../RealDose)
 *   SUPPLEMENTS   — comma-list to restrict scan (default: all discovered)
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { AILMENT_IDS, AILMENT_KEYWORDS } from "../../data/_authoring/ailment-vocab.js";
import {
  PATHS,
  discoverSupplementIds,
  supplementSourcePaths,
} from "./lib.js";

const MAX_SNIPPETS_PER_PAIR = 5;
const SNIPPET_WINDOW = 80;

interface Snippet {
  file: string;
  line: number;
  text: string;
}

interface PerSupplement {
  files: string[];
  snippet_count: number;
  top_snippets: string[];
}

interface AilmentEntry {
  evidenced_supplements: string[];
  per_supplement: Record<string, PerSupplement>;
}

interface MatrixOutput {
  generated_at: string;
  ailments: Record<string, AilmentEntry>;
}

function lineNumber(src: string, idx: number): number {
  let line = 1;
  for (let i = 0; i < idx && i < src.length; i++) {
    if (src[i] === "\n") line++;
  }
  return line;
}

function snippetAround(src: string, idx: number, window: number): string {
  const start = Math.max(0, idx - window);
  const end = Math.min(src.length, idx + window);
  return src
    .slice(start, end)
    .replace(/\s+/g, " ")
    .trim();
}

function scanFile(filePath: string, regex: RegExp): Snippet[] {
  if (!existsSync(filePath)) return [];
  const content = readFileSync(filePath, "utf8");
  const snippets: Snippet[] = [];
  const flags = regex.flags.includes("g") ? regex.flags : regex.flags + "g";
  const reg = new RegExp(regex.source, flags);
  let m: RegExpExecArray | null;
  while ((m = reg.exec(content)) !== null) {
    snippets.push({
      file: filePath,
      line: lineNumber(content, m.index),
      text: snippetAround(content, m.index, SNIPPET_WINDOW),
    });
    if (snippets.length >= 50) break; // bound per file
  }
  return snippets;
}

function main(): void {
  const requested = process.env.SUPPLEMENTS;
  const supplements = requested
    ? requested.split(",").map((s) => s.trim()).filter(Boolean)
    : discoverSupplementIds();

  console.log(
    `Scanning ${supplements.length} supplements × ${AILMENT_IDS.length} ailments`,
  );

  const out: MatrixOutput = {
    generated_at: new Date().toISOString(),
    ailments: {},
  };

  for (const ailment of AILMENT_IDS) {
    const entry: AilmentEntry = {
      evidenced_supplements: [],
      per_supplement: {},
    };
    const regex = AILMENT_KEYWORDS[ailment];

    for (const slug of supplements) {
      const paths = supplementSourcePaths(slug);
      const allSnippets: Snippet[] = [
        ...scanFile(paths.categoryResearch, regex),
        ...scanFile(paths.rubricV2, regex),
        ...scanFile(paths.wikipedia, regex),
      ];

      if (allSnippets.length === 0) continue;

      const files = [
        ...new Set(allSnippets.map((s) => s.file)),
      ];
      const topSnippets = allSnippets
        .slice(0, MAX_SNIPPETS_PER_PAIR)
        .map((s) => `${s.file.split("/").slice(-2).join("/")}:L${s.line} — ${s.text}`);

      entry.evidenced_supplements.push(slug);
      entry.per_supplement[slug] = {
        files: files.map((f) => f.replace(PATHS.realdoseRoot + "/", "").replace(PATHS.repoRoot + "/", "")),
        snippet_count: allSnippets.length,
        top_snippets: topSnippets,
      };
    }

    out.ailments[ailment] = entry;
  }

  if (!existsSync(PATHS.internalDir)) {
    mkdirSync(PATHS.internalDir, { recursive: true });
  }
  writeFileSync(PATHS.matrixFile, JSON.stringify(out, null, 2));

  const totalCells = Object.values(out.ailments).reduce(
    (acc, a) => acc + a.evidenced_supplements.length,
    0,
  );
  console.log(`Matrix written to ${PATHS.matrixFile}`);
  console.log(`Total (supplement, ailment) cells with evidence: ${totalCells}`);

  for (const a of AILMENT_IDS) {
    const ent = out.ailments[a]!;
    console.log(`  ${a}: ${ent.evidenced_supplements.length} supplements`);
  }
}

main();
