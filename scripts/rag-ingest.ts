/**
 * Build and optionally upload the V1 RAG corpus artifacts.
 *
 * Defaults to dry-run mode. To upload, set RAG_UPLOAD_URL to the Worker
 * /rag/upload endpoint, set RAG_ADMIN_TOKEN to the Worker's RAG_ADMIN_TOKEN
 * secret, and pass --upload.
 *
 *   pnpm tsx scripts/rag-ingest.ts --dry-run
 *   RAG_UPLOAD_URL=https://.../rag/upload RAG_ADMIN_TOKEN=... pnpm tsx scripts/rag-ingest.ts --upload
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRagUploadArtifacts, type RagSourceFile } from "../src/rag/ingest_artifacts";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), "..");
const REALDOSE_ROOT = process.env.REALDOSE_ROOT ?? resolve(REPO_ROOT, "..", "RealDose");

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

function getFlagValue(name: string): string | undefined {
  const prefix = `${name}=`;
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return undefined;
}

function readMarkdownDir(dir: string): RagSourceFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((fileName) => fileName.endsWith(".md"))
    .sort()
    .map((fileName) => ({
      fileName,
      content: readFileSync(join(dir, fileName), "utf8"),
    }));
}

async function uploadArtifact(
  url: string,
  adminToken: string,
  artifact: ReturnType<typeof buildRagUploadArtifacts>[number],
): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      index: artifact.index,
      key: artifact.key,
      content: artifact.content,
      source_kind: artifact.sourceKind,
      source_file_name: artifact.sourceFileName,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`upload failed for ${artifact.key}: ${res.status} ${body}`);
  }
}

async function main(): Promise<void> {
  const artifacts = buildRagUploadArtifacts({
    ailments: readMarkdownDir(join(REALDOSE_ROOT, "data", "ailments")),
    categoryResearch: readMarkdownDir(join(REALDOSE_ROOT, "data", "category-research")),
    rubrics: readMarkdownDir(join(REALDOSE_ROOT, "data", "rubrics")),
    safety: readMarkdownDir(join(REALDOSE_ROOT, "data", "safety")),
  });

  const upload = hasFlag("--upload");
  const uploadUrl = process.env.RAG_UPLOAD_URL;
  const adminToken = process.env.RAG_ADMIN_TOKEN;
  const onlyCsv = getFlagValue("--only");
  const onlyTokens = onlyCsv ? onlyCsv.split(",").map((s) => s.trim()).filter((s) => s.length > 0) : null;

  const filtered = onlyTokens
    ? artifacts.filter((a) => onlyTokens.some((t) => a.key.includes(t)))
    : artifacts;

  console.log(`built ${artifacts.length} artifacts; uploading ${filtered.length}${onlyTokens ? ` (filter: ${onlyTokens.join(",")})` : ""}`);
  for (const artifact of filtered) {
    console.log(`${artifact.index}\t${artifact.key}\t${artifact.content.length} bytes`);
  }

  if (!upload) return;
  if (uploadUrl === undefined || uploadUrl.length === 0) {
    throw new Error("RAG_UPLOAD_URL is required with --upload");
  }
  if (adminToken === undefined || adminToken.length === 0) {
    throw new Error("RAG_ADMIN_TOKEN is required with --upload");
  }

  for (const artifact of filtered) {
    await uploadArtifact(uploadUrl, adminToken, artifact);
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
