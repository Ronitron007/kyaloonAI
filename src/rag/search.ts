export interface RagSearchInstance {
  search(params: AiSearchSearchRequest): Promise<AiSearchSearchResponse>;
}

export type RagRetrievalType = 'vector' | 'keyword' | 'hybrid';
export type RagCacheThreshold =
  | 'super_strict_match'
  | 'close_enough'
  | 'flexible_friend'
  | 'anything_goes';

export type RagMetadataFilters = NonNullable<NonNullable<AiSearchOptions['retrieval']>['filters']>;

export interface RagCacheOptions {
  enabled: boolean;
  threshold?: RagCacheThreshold;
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
  retrievalType?: RagRetrievalType;
  cache?: RagCacheOptions;
  filters?: RagMetadataFilters;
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

const FACT_SOURCE_KINDS = [
  'ailment_brief',
  'category_research',
  'v2_rubric_evidence_brief',
] as const;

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

function slugForMetadata(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : undefined;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function buildFactMetadataFilters(input: FactSearchInput): RagMetadataFilters {
  const sourceFileNames: string[] = [];
  const supplementSlug = slugForMetadata(input.supplement);
  if (supplementSlug !== undefined) {
    sourceFileNames.push(
      `${supplementSlug}-research.md`,
      `${supplementSlug}-evaluation-rubric-v2.md`,
    );
  }
  const ailmentSlug = slugForMetadata(input.ailment);
  if (ailmentSlug !== undefined) sourceFileNames.push(`${ailmentSlug}.md`);

  const filters: RagMetadataFilters = {
    folder: { $gte: 'facts/', $lt: 'facts0' },
    source_kind: { $in: [...FACT_SOURCE_KINDS] },
  };
  const names = unique(sourceFileNames);
  if (names.length > 0) filters.source_file_name = { $in: names };
  return filters;
}

export function buildSafetyMetadataFilters(input: { supplement?: string }): RagMetadataFilters {
  const filters: RagMetadataFilters = {
    folder: 'safety/',
    source_kind: 'safety_doc',
  };
  const supplementSlug = slugForMetadata(input.supplement);
  if (supplementSlug !== undefined) filters.source_file_name = `${supplementSlug}.md`;
  return filters;
}

function buildRetrievalOptions(options: SearchKBOptions): NonNullable<AiSearchOptions['retrieval']> {
  const retrievalType = options.retrievalType ?? 'hybrid';
  const retrieval: NonNullable<AiSearchOptions['retrieval']> = {
    retrieval_type: retrievalType,
    match_threshold: options.matchThreshold,
    max_num_results: options.maxNumResults,
    context_expansion: options.contextExpansion,
    return_on_failure: true,
  };
  if (retrievalType === 'hybrid') {
    retrieval.fusion_method = 'rrf';
    retrieval.keyword_match_mode = 'or';
  } else if (retrievalType === 'keyword') {
    retrieval.keyword_match_mode = 'or';
  }
  if (options.filters !== undefined) retrieval.filters = options.filters;
  return retrieval;
}

function buildCacheOptions(cache: RagCacheOptions): NonNullable<AiSearchOptions['cache']> {
  const out: NonNullable<AiSearchOptions['cache']> = { enabled: cache.enabled };
  if (cache.threshold !== undefined) out.cache_threshold = cache.threshold;
  return out;
}

export async function searchKB(
  instance: RagSearchInstance,
  options: SearchKBOptions,
): Promise<RagSearchResult> {
  const aiSearchOptions: AiSearchOptions = {
    retrieval: buildRetrievalOptions(options),
    query_rewrite: { enabled: false },
    reranking: { enabled: false, match_threshold: options.matchThreshold },
  };
  if (options.cache !== undefined) aiSearchOptions.cache = buildCacheOptions(options.cache);

  const response = await instance.search({
    query: options.query,
    ai_search_options: aiSearchOptions,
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
    maxNumResults: 3,
    contextExpansion: 1,
    filters: buildFactMetadataFilters(input),
  });
}

export function searchSafety(
  instance: RagSearchInstance,
  input: SafetySearchInput,
): Promise<RagSearchResult> {
  return searchKB(instance, {
    query: buildSafetySearchQuery(input),
    matchThreshold: 0.20,
    maxNumResults: 5,
    contextExpansion: 1,
    filters: buildSafetyMetadataFilters({ supplement: input.supplement }),
  });
}
