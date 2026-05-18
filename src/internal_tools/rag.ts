import { searchFacts, searchSafety, type RagChunk } from '../rag/search';

type Severity = 'low' | 'moderate' | 'high' | 'unknown';

export interface RagToolCtx {
  env: Env;
}

export interface RagToolSource {
  key: string;
  score: number;
  metadata?: Record<string, unknown>;
  reranking_score?: number;
}

export interface SupplementFactsResult {
  answer_brief: string;
  key_points: string[];
  sources: RagToolSource[];
  safety_flags?: string[];
}

export interface SafetyLookupResult {
  answer_brief: string;
  safety_flags: string[];
  severity_max: Severity;
  sources: RagToolSource[];
}

function sourceFromChunk(chunk: RagChunk): RagToolSource {
  const out: RagToolSource = {
    key: chunk.source.key,
    score: chunk.score,
  };
  if (chunk.source.metadata !== undefined) out.metadata = chunk.source.metadata;
  if (chunk.reranking_score !== undefined) out.reranking_score = chunk.reranking_score;
  return out;
}

function chunkTexts(chunks: RagChunk[], limit: number): string[] {
  return chunks
    .map((chunk) => chunk.text.trim())
    .filter((text) => text.length > 0)
    .slice(0, limit);
}

function answerBrief(chunks: RagChunk[]): string {
  return chunkTexts(chunks, 1)[0] ?? 'No relevant RAG evidence found.';
}

function severityRank(severity: Severity): number {
  switch (severity) {
    case 'high':
      return 3;
    case 'moderate':
      return 2;
    case 'low':
      return 1;
    case 'unknown':
      return 0;
  }
}

function severityFromText(text: string): Severity {
  const match = text.match(/severity:\*\*\s*(high|moderate|low)|severity:\s*(high|moderate|low)/i);
  const severity = match?.[1] ?? match?.[2];
  if (severity === undefined) return 'unknown';
  const normalized = severity.toLowerCase();
  if (normalized === 'high' || normalized === 'moderate' || normalized === 'low') return normalized;
  return 'unknown';
}

function maxSeverity(chunks: RagChunk[]): Severity {
  let max: Severity = 'unknown';
  for (const chunk of chunks) {
    const severity = severityFromText(chunk.text);
    if (severityRank(severity) > severityRank(max)) max = severity;
  }
  return max;
}

export async function lookupSupplementFacts(
  input: { query: string; supplement?: string; ailment?: string },
  ctx: RagToolCtx,
): Promise<SupplementFactsResult> {
  const result = await searchFacts(ctx.env.AI_SEARCH_FACTS_BINDING, input);
  return {
    answer_brief: answerBrief(result.chunks),
    key_points: chunkTexts(result.chunks, 3),
    sources: result.chunks.map(sourceFromChunk),
  };
}

export async function lookupSafety(
  input: { supplement: string; user_context: string },
  ctx: RagToolCtx,
): Promise<SafetyLookupResult> {
  const result = await searchSafety(ctx.env.AI_SEARCH_SAFETY_BINDING, {
    supplement: input.supplement,
    userContext: input.user_context,
  });
  return {
    answer_brief: answerBrief(result.chunks),
    safety_flags: chunkTexts(result.chunks, 5),
    severity_max: maxSeverity(result.chunks),
    sources: result.chunks.map(sourceFromChunk),
  };
}
