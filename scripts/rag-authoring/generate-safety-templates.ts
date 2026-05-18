#!/usr/bin/env tsx
/**
 * Phase 7a — generate empty safety doc templates per supplement
 *
 * Reads canonical-supplements.json + safety-condition-vocabulary.json
 * and writes `data/safety/<supplement_id>.md` × 14 with:
 *   - Front-matter (supplement_id, version, last_updated, parallel_used:false)
 *   - 18 `## Safety: <condition_id>` H2 headings with empty bodies
 *
 * Phase 7b agents (per Prompt C) then fill the bodies where source warrants.
 *
 * Idempotent: skips existing non-empty docs unless --force is passed.
 *
 * Usage:
 *   pnpm tsx scripts/rag-authoring/generate-safety-templates.ts
 *   pnpm tsx scripts/rag-authoring/generate-safety-templates.ts --force
 *   pnpm tsx scripts/rag-authoring/generate-safety-templates.ts --supplements=magnesium,melatonin
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = join(dirname(__filename), '..', '..');
const REALDOSE_ROOT =
  process.env.REALDOSE_ROOT ?? join(REPO_ROOT, '..', 'RealDose');

interface Supplement {
  supplement_id: string;
  display_name: string;
  is_combo?: boolean;
}

interface Condition {
  id: string;
  display_name: string;
  regex: string;
  severity_default: 'high' | 'moderate' | 'low';
}

interface CanonicalSupplements {
  version: string;
  generated_at: string;
  supplements: Supplement[];
}

interface SafetyVocabulary {
  version: string;
  generated_at: string;
  conditions: Condition[];
}

function parseArgs(argv: string[]): { force: boolean; supplements: string[] | null } {
  let force = false;
  let supplements: string[] | null = null;
  for (const arg of argv.slice(2)) {
    if (arg === '--force') force = true;
    else if (arg.startsWith('--supplements=')) {
      supplements = arg.slice('--supplements='.length).split(',').map((s) => s.trim());
    }
  }
  return { force, supplements };
}

function loadCanonicalSupplements(): Supplement[] {
  const path = join(REALDOSE_ROOT, 'data/_authoring/canonical-supplements.json');
  const raw: CanonicalSupplements = JSON.parse(readFileSync(path, 'utf-8'));
  return raw.supplements;
}

function loadSafetyVocabulary(): Condition[] {
  const path = join(REALDOSE_ROOT, 'data/_authoring/safety-condition-vocabulary.json');
  const raw: SafetyVocabulary = JSON.parse(readFileSync(path, 'utf-8'));
  return raw.conditions;
}

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function buildTemplate(supplement: Supplement, conditions: Condition[]): string {
  const frontMatter = [
    '---',
    `supplement_id: ${supplement.supplement_id}`,
    `display_name: ${supplement.display_name}`,
    supplement.is_combo ? 'is_combo: true' : null,
    'version: 1.0.0',
    `last_updated: ${todayIso()}`,
    'phase_7b_complete: false',
    'generated_by: phase_7a_safety_template_generator',
    '---',
    '',
  ].filter(Boolean).join('\n');

  const sections = conditions
    .map((c) => `## Safety: ${c.id}\n\n<!-- Phase 7b agent: fill body if source warrants. Otherwise leave empty. -->\n`)
    .join('\n');

  return `${frontMatter}\n${sections}`;
}

function isExistingTemplateEmpty(path: string): boolean {
  // If file doesn't exist, treat as empty (we'll create it).
  if (!existsSync(path)) return true;
  const content = readFileSync(path, 'utf-8');
  // "Empty" means phase_7b_complete: false in front-matter.
  // If phase_7b_complete: true or any body content beyond placeholder, it's been filled.
  return /^phase_7b_complete:\s*false\b/m.test(content);
}

function main(): void {
  const { force, supplements: filterSlugs } = parseArgs(process.argv);

  const allSupplements = loadCanonicalSupplements();
  const conditions = loadSafetyVocabulary();

  const targets = filterSlugs
    ? allSupplements.filter((s) => filterSlugs.includes(s.supplement_id))
    : allSupplements;

  if (targets.length === 0) {
    console.error('No supplements matched the filter. Check --supplements=<csv>.');
    process.exit(1);
  }

  const safetyDir = join(REALDOSE_ROOT, 'data/safety');
  if (!existsSync(safetyDir)) mkdirSync(safetyDir, { recursive: true });

  let created = 0;
  let overwritten = 0;
  let skipped = 0;

  for (const supplement of targets) {
    const outPath = join(safetyDir, `${supplement.supplement_id}.md`);
    const existsAlready = existsSync(outPath);
    const isEmpty = isExistingTemplateEmpty(outPath);

    if (existsAlready && !isEmpty && !force) {
      console.log(`  SKIP    ${supplement.supplement_id} (already authored; pass --force to overwrite)`);
      skipped++;
      continue;
    }

    const content = buildTemplate(supplement, conditions);
    writeFileSync(outPath, content);

    if (existsAlready) {
      console.log(`  REGEN   ${supplement.supplement_id}`);
      overwritten++;
    } else {
      console.log(`  CREATE  ${supplement.supplement_id}`);
      created++;
    }
  }

  console.log(`\nDone. ${created} created, ${overwritten} overwritten, ${skipped} skipped.`);
}

main();
