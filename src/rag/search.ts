export interface RagSearchInstance {
  search(params: AiSearchSearchRequest): Promise<AiSearchSearchResponse>;
}

export interface RagSource {
  key: string;
  metadata?: Record<string, unknown>;
}

export interface RagChunk {
  id: string;
  text: string;
  score: number;
  source: RagSource;
  reranking_score?: number;
}

export interface RagSearchResult {
  search_query: string;
  chunks: RagChunk[];
}

export interface SearchKBOptions {
  query: string;
  matchThreshold: number;
  maxNumResults: number;
  contextExpansion: 0 | 1 | 2 | 3;
}

export interface FactSearchInput {
  query: string;
  supplement?: string;
  ailment?: string;
}

export interface SafetySearchInput {
  supplement: string;
  userContext: string;
}

const SAFETY_HINT_PATTERNS: Array<{ id: string; regex: RegExp }> = [
  { id: 'mental_health_medication', regex: /\b(ssri|snri|maoi|fluvoxamine|prozac|zoloft|escitalopram|antidepressant|lithium)\b/i },
  { id: 'bleeding_disorder', regex: /\b(warfarin|coumadin|eliquis|xarelto|heparin|blood thinner|anticoagulant|bleeding)\b/i },
  { id: 'pregnancy', regex: /\b(pregnant|pregnancy|trying to conceive|gestational|preeclampsia)\b/i },
  { id: 'lactation', regex: /\b(lactating|breastfeeding|breast feeding|nursing)\b/i },
  { id: 'kidney_disease', regex: /\b(kidney|renal|ckd|dialysis)\b/i },
  { id: 'liver_disease', regex: /\b(liver|hepatic|cirrhosis|hepatitis|jaundice)\b/i },
  { id: 'diabetes', regex: /\b(diabetes|diabetic|insulin|metformin|blood sugar|glucose)\b/i },
  { id: 'hypertension', regex: /\b(hypertension|high blood pressure|bp medicine|nifedipine)\b/i },
  { id: 'autoimmune', regex: /\b(autoimmune|immunosuppress|transplant|tacrolimus|cyclosporin|methotrexate)\b/i },
  { id: 'thyroid', regex: /\b(thyroid|hyperthyroid|hypothyroid|levothyroxine|t3|t4|tsh)\b/i },
  { id: 'surgery', regex: /\b(surgery|operation|procedure|pre-op|post-op)\b/i },
  { id: 'cardiac', regex: /\b(heart|cardiac|arrhythmia|heart failure|myocardial|angina)\b/i },
  { id: 'seizure_disorder', regex: /\b(seizure|epilepsy|antiepileptic)\b/i },
  { id: 'pediatric', regex: /\b(child|kid|toddler|infant|baby|pediatric)\b/i },
  { id: 'elderly', regex: /\b(elderly|senior|older adult|frail|falls?)\b/i },
  { id: 'gi_sensitivity', regex: /\b(gastric|stomach|nausea|diarrhea|constipation|ibs|reflux)\b/i },
];

function sourceFromChunk(chunk: AiSearchSearchResponse['chunks'][number]): RagSource {
  if (chunk.item.metadata === undefined) {
    return { key: chunk.item.key };
  }
  return { key: chunk.item.key, metadata: chunk.item.metadata };
}

function normalizeChunk(chunk: AiSearchSearchResponse['chunks'][number]): RagChunk {
  const out: RagChunk = {
    id: chunk.id,
    text: chunk.text,
    score: chunk.score,
    source: sourceFromChunk(chunk),
  };
  const rerankingScore = chunk.scoring_details?.reranking_score;
  if (rerankingScore !== undefined) {
    out.reranking_score = rerankingScore;
  }
  return out;
}

export async function searchKB(
  instance: RagSearchInstance,
  options: SearchKBOptions,
): Promise<RagSearchResult> {
  const response = await instance.search({
    query: options.query,
    ai_search_options: {
      retrieval: {
        retrieval_type: 'hybrid',
        fusion_method: 'rrf',
        keyword_match_mode: 'or',
        match_threshold: options.matchThreshold,
        max_num_results: options.maxNumResults,
        context_expansion: options.contextExpansion,
        return_on_failure: true,
      },
      query_rewrite: { enabled: false },
      reranking: { enabled: false, match_threshold: options.matchThreshold },
    },
  });

  return {
    search_query: response.search_query,
    chunks: response.chunks.map(normalizeChunk),
  };
}

function joinQueryParts(parts: Array<string | undefined>): string {
  return parts
    .filter((part): part is string => part !== undefined && part.trim().length > 0)
    .join('\n');
}

export function buildFactSearchQuery(input: FactSearchInput): string {
  return joinQueryParts([
    input.supplement === undefined ? undefined : `Supplement: ${input.supplement}`,
    input.ailment === undefined ? undefined : `Ailment: ${input.ailment}`,
    input.query,
  ]);
}

export function safetyConditionHints(userContext: string): string[] {
  const hints: string[] = [];
  for (const pattern of SAFETY_HINT_PATTERNS) {
    if (pattern.regex.test(userContext)) hints.push(pattern.id);
  }
  return hints;
}

export function buildSafetySearchQuery(input: SafetySearchInput): string {
  const hints = safetyConditionHints(input.userContext);
  return joinQueryParts([
    `Supplement: ${input.supplement}`,
    hints.length === 0 ? undefined : `Condition hints: ${hints.join(', ')}`,
    input.userContext,
  ]);
}

export function searchFacts(
  instance: RagSearchInstance,
  input: FactSearchInput,
): Promise<RagSearchResult> {
  return searchKB(instance, {
    query: buildFactSearchQuery(input),
    matchThreshold: 0.35,
    maxNumResults: 6,
    contextExpansion: 1,
  });
}

export function searchSafety(
  instance: RagSearchInstance,
  input: SafetySearchInput,
): Promise<RagSearchResult> {
  return searchKB(instance, {
    query: buildSafetySearchQuery(input),
    matchThreshold: 0.20,
    maxNumResults: 8,
    contextExpansion: 1,
  });
}
