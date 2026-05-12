#!/usr/bin/env tsx
/**
 * Phase 0 — Wikipedia narrow-section snapshots.
 *
 * For each supplement, fetches its Wikipedia article via the public REST API
 * and writes a markdown snapshot containing ONLY allowlisted sections
 * (Pharmacology / Medical uses / Adverse effects / Drug interactions /
 * Mechanism of action). Saved to data/wikipedia/<slug>.md and committed.
 *
 * Title resolution: uses a per-supplement override map for known disambiguation
 * needs (e.g., "Magnesium" the element vs "Magnesium (medical use)"). Falls
 * back to the slug capitalized if no override.
 *
 * Idempotency: re-running OVERWRITES the existing snapshot. The committed
 * snapshot is the source of truth; refresh cadence is annual or on rubric
 * update. CI warns when any snapshot is >180 days old.
 *
 * Usage:
 *   pnpm tsx scripts/rag-authoring/scrape-wikipedia.ts
 *   pnpm tsx scripts/rag-authoring/scrape-wikipedia.ts --supplements=magnesium,melatonin
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discoverSupplementIds, PATHS, todayISO } from "./lib.js";

const ALLOWED_SECTIONS = [
  "Pharmacology",
  "Medical uses",
  "Adverse effects",
  "Side effects",
  "Drug interactions",
  "Interactions",
  "Mechanism of action",
  "Mechanism",
  "Pharmacokinetics",
  "Toxicity",
];

// Maps supplement slug → preferred Wikipedia article title. Edit when a
// new supplement is added if the default capitalization doesn't resolve.
const TITLE_OVERRIDES: Record<string, string> = {
  magnesium: "Magnesium",
  ashwagandha: "Withania somnifera",
  melatonin: "Melatonin",
  collagen: "Collagen",
  creatine: "Creatine",
  "omega-3": "Omega-3 fatty acid",
  prebiotics: "Prebiotic (nutrition)",
  probiotics: "Probiotic",
  shilajit: "Shilajit",
  "vitamin-b-complex": "B vitamins",
  "whey-protein": "Whey protein",
  "yeast-protein": "Single-cell protein",
};

const REST_ENDPOINT =
  "https://en.wikipedia.org/api/rest_v1/page/html";

interface FetchResult {
  ok: boolean;
  status: number;
  title: string;
  body?: string;
  error?: string;
}

async function fetchWikipediaHtml(title: string): Promise<FetchResult> {
  const url = `${REST_ENDPOINT}/${encodeURIComponent(title)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "kyaloonAI-rag-authoring/1.0 (contact: rohan@kyaloon.com)",
      Accept: "text/html",
    },
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      title,
      error: `HTTP ${res.status}`,
    };
  }
  const body = await res.text();
  return { ok: true, status: res.status, title, body };
}

/**
 * Extract revision id from Wikipedia REST HTML. Wikipedia returns a
 * `<base>` tag and metadata referencing the revision; if we can't find it,
 * we fall back to "unknown".
 */
function extractRevisionId(html: string): string {
  const m = html.match(/data-mw-revision-id="(\d+)"/);
  if (m) return m[1]!;
  const m2 = html.match(/wgRevisionId["']?\s*[:=]\s*["']?(\d+)/);
  if (m2) return m2[1]!;
  return "unknown";
}

/**
 * Walk the Wikipedia article HTML and return ONLY sections whose H2 (or
 * exact-match H3 fallback) heading is in ALLOWED_SECTIONS.
 *
 * Approach: regex-driven, not a real HTML parser — keeps deps zero. The
 * Wikipedia REST HTML format is stable enough for this to work. Each top-
 * level section is wrapped in `<section data-mw-section-id="...">`.
 *
 * Returns markdown chunks (one per included section) joined by `\n\n`.
 */
function extractSections(html: string): {
  markdown: string;
  included: string[];
} {
  const included: string[] = [];
  const chunks: string[] = [];

  // Wikipedia REST output uses <section> wrappers per heading. Match those.
  const sectionRegex =
    /<section[^>]*>([\s\S]*?)(?=<section[^>]*>|<\/body>|$)/g;
  let m: RegExpExecArray | null;
  while ((m = sectionRegex.exec(html)) !== null) {
    const sectionHtml = m[1]!;
    const headingMatch = sectionHtml.match(
      /<h([23])[^>]*?(?:id="([^"]+)")?[^>]*>([\s\S]*?)<\/h\1>/,
    );
    if (!headingMatch) continue;
    const level = headingMatch[1]!;
    const headingText = headingMatch[3]!
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&nbsp;/g, " ")
      .trim();

    if (!ALLOWED_SECTIONS.some((s) => s.toLowerCase() === headingText.toLowerCase())) {
      continue;
    }

    included.push(headingText);
    chunks.push(`## ${headingText}\n\n${htmlToPlainMarkdown(sectionHtml)}`);
  }

  return { markdown: chunks.join("\n\n"), included };
}

/**
 * Cheap HTML → markdown converter. Not a full implementation — strips tags,
 * preserves paragraphs, lists, and basic emphasis. Citations get stripped
 * entirely (no inline footnotes — we'd rather have clean prose than
 * "[24]" all over).
 */
function htmlToPlainMarkdown(html: string): string {
  return (
    html
      // Remove the section's own heading (we re-add a clean ## above)
      .replace(/<h[1-6][^>]*>[\s\S]*?<\/h[1-6]>/, "")
      // Remove footnote/reference markers ([1], [edit])
      .replace(/<sup[^>]*class="[^"]*reference[^"]*"[^>]*>[\s\S]*?<\/sup>/g, "")
      .replace(/<span[^>]*class="[^"]*mw-editsection[^"]*"[^>]*>[\s\S]*?<\/span>/g, "")
      // Lists
      .replace(/<li[^>]*>([\s\S]*?)<\/li>/g, "- $1\n")
      .replace(/<\/?[ou]l[^>]*>/g, "")
      // Paragraphs
      .replace(/<p[^>]*>([\s\S]*?)<\/p>/g, "$1\n\n")
      // Bold / italic
      .replace(/<b[^>]*>([\s\S]*?)<\/b>/g, "**$1**")
      .replace(/<strong[^>]*>([\s\S]*?)<\/strong>/g, "**$1**")
      .replace(/<i[^>]*>([\s\S]*?)<\/i>/g, "*$1*")
      .replace(/<em[^>]*>([\s\S]*?)<\/em>/g, "*$1*")
      // Links → keep the text only
      .replace(/<a[^>]*>([\s\S]*?)<\/a>/g, "$1")
      // Strip remaining tags
      .replace(/<[^>]+>/g, "")
      // HTML entities
      .replace(/&amp;/g, "&")
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      // Collapse runaway whitespace
      .replace(/[ \t]+/g, " ")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

function renderFile(args: {
  slug: string;
  title: string;
  revisionId: string;
  sectionsIncluded: string[];
  body: string;
}): string {
  const sectionsYaml = args.sectionsIncluded.map((s) => `  - ${s}`).join("\n");
  return `---
supplement_id: ${args.slug}
wikipedia_article: "${args.title}"
snapshot_date: ${todayISO()}
wiki_revision_id: ${args.revisionId}
sections_included:
${sectionsYaml}
generated_by: phase_0_scrape_wikipedia
---

${args.body}
`;
}

function parseArgs(): { supplements: string[] | null } {
  const args = process.argv.slice(2);
  for (const arg of args) {
    if (arg.startsWith("--supplements=")) {
      const ids = arg.slice("--supplements=".length).split(",").map((s) => s.trim()).filter(Boolean);
      return { supplements: ids };
    }
  }
  return { supplements: null };
}

async function main(): Promise<void> {
  const { supplements: filter } = parseArgs();
  const supplements = filter ?? discoverSupplementIds();

  if (!existsSync(PATHS.wikipediaDir)) {
    mkdirSync(PATHS.wikipediaDir, { recursive: true });
  }

  let written = 0;
  let failed = 0;
  for (const slug of supplements) {
    const title = TITLE_OVERRIDES[slug];
    if (!title) {
      console.log(`  SKIP   ${slug} — no Wikipedia title override configured`);
      continue;
    }

    process.stdout.write(`  FETCH  ${slug} (${title}) ... `);
    const result = await fetchWikipediaHtml(title);
    if (!result.ok || !result.body) {
      console.log(`FAILED (${result.error ?? "unknown"})`);
      failed++;
      continue;
    }

    const { markdown, included } = extractSections(result.body);
    if (included.length === 0) {
      console.log(`NO ALLOWED SECTIONS FOUND`);
      failed++;
      continue;
    }

    const revisionId = extractRevisionId(result.body);
    const outPath = join(PATHS.wikipediaDir, `${slug}.md`);
    writeFileSync(
      outPath,
      renderFile({ slug, title, revisionId, sectionsIncluded: included, body: markdown }),
    );
    console.log(`OK (rev ${revisionId}, ${included.length} sections, ${markdown.length} chars)`);
    written++;
  }

  console.log(`\nDone. ${written} written, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
