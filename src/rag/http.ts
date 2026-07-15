import {
  buildFactMetadataFilters,
  buildSafetyMetadataFilters,
  searchKB,
  type RagCacheOptions,
  type RagCacheThreshold,
  type RagMetadataFilters,
  type RagRetrievalType,
  type RagSearchInstance,
} from './search';

type RagIndex = 'facts' | 'safety';

interface UploadableAiSearchInstance extends RagSearchInstance {
  items: {
    upload(
      name: string,
      content: string,
      options?: {
        metadata?: Record<string, unknown>;
      },
    ): Promise<{
      id: string;
      key: string;
      status: string;
      [key: string]: unknown;
    }>;
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseIndex(value: string | null): RagIndex | undefined {
  if (value === null || value === 'facts') return 'facts';
  if (value === 'safety') return 'safety';
  return undefined;
}

function ragBinding(env: Env): UploadableAiSearchInstance {
  return env.AI_SEARCH_BINDING;
}

function parseTopK(value: string | null, fallback: number): number {
  if (value === null || value.length === 0) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(50, Math.max(1, parsed));
}

function parseContextExpansion(value: string | null): 0 | 1 | 2 | 3 {
  if (value === null || value.length === 0) return 1;
  const parsed = Number(value);
  if (parsed === 0 || parsed === 1 || parsed === 2 || parsed === 3) return parsed;
  return 1;
}

function parseRetrievalType(value: string | null): RagRetrievalType | undefined | 'invalid' {
  if (value === null || value.length === 0) return undefined;
  if (value === 'vector' || value === 'keyword' || value === 'hybrid') return value;
  return 'invalid';
}

function parseCache(value: string | null): RagCacheOptions | undefined | 'invalid' {
  if (value === null || value === 'off' || value === 'false' || value.length === 0) return undefined;
  if (value === 'on' || value === 'true') return { enabled: true };
  if (
    value === 'super_strict_match'
    || value === 'close_enough'
    || value === 'flexible_friend'
    || value === 'anything_goes'
  ) {
    return { enabled: true, threshold: value };
  }
  return 'invalid';
}

function defaultTopK(index: RagIndex): number {
  return index === 'safety' ? 5 : 3;
}

function filtersForIndex(
  index: RagIndex,
  supplement: string | undefined,
  ailment: string | undefined,
): RagMetadataFilters {
  if (index === 'safety') {
    return buildSafetyMetadataFilters({
      ...(supplement === undefined ? {} : { supplement }),
    });
  }
  return buildFactMetadataFilters({
    query: '',
    ...(supplement === undefined ? {} : { supplement }),
    ...(ailment === undefined ? {} : { ailment }),
  });
}

function logRagQuery(payload: {
  index: RagIndex;
  durationMs: number;
  chunkCount: number;
  retrievalType: RagRetrievalType;
  maxNumResults: number;
  contextExpansion: 0 | 1 | 2 | 3;
  filtersEnabled: boolean;
  cacheThreshold?: RagCacheThreshold;
  sourceKeys: string[];
}): void {
  const event: Record<string, unknown> = {
    event: 'rag_query',
    index: payload.index,
    duration_ms: payload.durationMs,
    chunk_count: payload.chunkCount,
    retrieval_type: payload.retrievalType,
    max_num_results: payload.maxNumResults,
    context_expansion: payload.contextExpansion,
    filters_enabled: payload.filtersEnabled,
    source_keys: payload.sourceKeys,
  };
  if (payload.cacheThreshold !== undefined) event.cache_threshold = payload.cacheThreshold;
  console.info(JSON.stringify(event));
}

export async function handleRagQuery(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const index = parseIndex(url.searchParams.get('index'));
  if (index === undefined) return json({ error: 'invalid_index' }, 400);

  const query = nonEmptyString(url.searchParams.get('q'));
  if (query === undefined) return json({ error: 'missing_q' }, 400);

  const retrievalType = parseRetrievalType(url.searchParams.get('retrieval'));
  if (retrievalType === 'invalid') return json({ error: 'invalid_retrieval' }, 400);

  const cache = parseCache(url.searchParams.get('cache'));
  if (cache === 'invalid') return json({ error: 'invalid_cache' }, 400);

  const topK = parseTopK(url.searchParams.get('topK'), defaultTopK(index));
  const contextExpansion = parseContextExpansion(url.searchParams.get('contextExpansion'));
  const filtersEnabled = url.searchParams.get('filters') !== 'off';
  const supplement = nonEmptyString(url.searchParams.get('supplement'));
  const ailment = nonEmptyString(url.searchParams.get('ailment'));
  const filters = filtersEnabled ? filtersForIndex(index, supplement, ailment) : undefined;

  const searchOptions = {
    query,
    matchThreshold: index === 'safety' ? 0.20 : 0.35,
    maxNumResults: topK,
    contextExpansion,
  };
  const startedAt = Date.now();
  const result = await searchKB(
    ragBinding(env),
    {
      ...searchOptions,
      ...(retrievalType === undefined ? {} : { retrievalType }),
      ...(cache === undefined ? {} : { cache }),
      ...(filters === undefined ? {} : { filters }),
    },
  );
  const durationMs = Date.now() - startedAt;
  const effectiveRetrievalType = retrievalType ?? 'hybrid';
  const cacheThreshold = cache?.threshold;

  logRagQuery({
    index,
    durationMs,
    chunkCount: result.chunks.length,
    retrievalType: effectiveRetrievalType,
    maxNumResults: topK,
    contextExpansion,
    filtersEnabled: filters !== undefined,
    ...(cacheThreshold === undefined ? {} : { cacheThreshold }),
    sourceKeys: result.chunks.map((chunk) => chunk.source.key),
  });

  return json({
    ...result,
    metrics: {
      duration_ms: durationMs,
      chunk_count: result.chunks.length,
      retrieval_type: effectiveRetrievalType,
      max_num_results: topK,
      context_expansion: contextExpansion,
      filters_enabled: filters !== undefined,
      ...(cacheThreshold === undefined ? {} : { cache_threshold: cacheThreshold }),
    },
  });
}

export async function handleRagUpload(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  if (!isRecord(body)) return json({ error: 'invalid_json' }, 400);

  const index = parseIndex(nonEmptyString(body.index) ?? null);
  if (index === undefined) return json({ error: 'invalid_index' }, 400);

  const key = nonEmptyString(body.key);
  const content = nonEmptyString(body.content);
  if (key === undefined) return json({ error: 'missing_key' }, 400);
  if (content === undefined) return json({ error: 'missing_content' }, 400);

  const metadata: Record<string, unknown> = {};
  const sourceKind = nonEmptyString(body.source_kind);
  const sourceFileName = nonEmptyString(body.source_file_name);
  if (sourceKind !== undefined) metadata.source_kind = sourceKind;
  if (sourceFileName !== undefined) metadata.source_file_name = sourceFileName;

  const info = await ragBinding(env).items.upload(
    key,
    content,
    { metadata },
  );

  return json(info, 202);
}
