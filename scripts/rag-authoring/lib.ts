/**
 * Shared helpers for the RAG corpus authoring pipeline.
 *
 * Single source of truth for paths, supplement discovery, ailment loading.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), "..", "..");

// Allow override for testing; default to local RealDose checkout.
export const REALDOSE_ROOT =
  process.env.REALDOSE_ROOT ?? resolve(REPO_ROOT, "..", "RealDose");

export const PATHS = {
  repoRoot: REPO_ROOT,
  realdoseRoot: REALDOSE_ROOT,
  rubricsDir: join(REALDOSE_ROOT, "data", "rubrics"),
  categoryResearchDir: join(REALDOSE_ROOT, "data", "category-research"),
  wikipediaDir: join(REALDOSE_ROOT, "data", "wikipedia"),
  ailmentsDir: join(REALDOSE_ROOT, "data", "ailments"),
  fragmentsDir: join(REALDOSE_ROOT, "data", "ailments", "_fragments"),
  internalDir: join(REALDOSE_ROOT, "data", "_internal"),
  canonicalAilments: join(
    REALDOSE_ROOT,
    "data",
    "_authoring",
    "canonical-ailments.json",
  ),
  matrixFile: join(
    REALDOSE_ROOT,
    "data",
    "_internal",
    "ailment-supplement-matrix.json",
  ),
  crossCheckFile: join(
    REALDOSE_ROOT,
    "data",
    "_internal",
    "cross-check-report.json",
  ),
};

export interface Ailment {
  ailment_id: string;
  display_name: string;
  aliases: string[];
}

export interface CanonicalAilments {
  version: string;
  generated_at: string;
  ailments: Ailment[];
}

export function loadCanonicalAilments(): CanonicalAilments {
  const raw = readFileSync(PATHS.canonicalAilments, "utf8");
  return JSON.parse(raw) as CanonicalAilments;
}

/**
 * Discover supplement IDs from RealDose v2 rubric filenames.
 *
 * Filenames like `magnesium-evaluation-rubric-v2.md` → slug `magnesium`.
 * Combo rubrics (filenames containing `+`) are EXCLUDED from V1 — we treat
 * those as their own categories that need separate authoring later.
 */
export function discoverSupplementIds(): string[] {
  const files = readdirSync(PATHS.rubricsDir);
  const slugs: string[] = [];
  for (const f of files) {
    const m = f.match(/^([a-z0-9-]+)-evaluation-rubric-v2\.md$/i);
    if (!m) continue;
    const slug = m[1]!;
    if (slug.includes("+")) continue; // skip combos
    slugs.push(slug);
  }
  return slugs.sort();
}

/**
 * Resolve all source-document paths for a given supplement.
 *
 * Returns paths regardless of whether files exist — call `existsSync` on each
 * if you need presence semantics. Wikipedia snapshot is OPTIONAL (Phase 0
 * may not have run yet for that supplement).
 */
export interface SupplementSourcePaths {
  categoryResearch: string;
  rubricV2: string;
  wikipedia: string;
  wikipediaExists: boolean;
}

export function supplementSourcePaths(slug: string): SupplementSourcePaths {
  const wiki = join(PATHS.wikipediaDir, `${slug}.md`);
  return {
    categoryResearch: join(PATHS.categoryResearchDir, `${slug}-research.md`),
    rubricV2: join(PATHS.rubricsDir, `${slug}-evaluation-rubric-v2.md`),
    wikipedia: wiki,
    wikipediaExists: existsSync(wiki),
  };
}

export function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}
