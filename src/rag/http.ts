import { searchKB, type RagSearchInstance } from './search';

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

function bindingForIndex(env: Env, index: RagIndex): UploadableAiSearchInstance {
  return index === 'facts' ? env.AI_SEARCH_FACTS_BINDING : env.AI_SEARCH_SAFETY_BINDING;
}

function parseTopK(value: string | null): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return 5;
  return Math.min(50, Math.max(1, parsed));
}

export async function handleRagQuery(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const index = parseIndex(url.searchParams.get('index'));
  if (index === undefined) return json({ error: 'invalid_index' }, 400);

  const query = nonEmptyString(url.searchParams.get('q'));
  if (query === undefined) return json({ error: 'missing_q' }, 400);

  const result = await searchKB(bindingForIndex(env, index), {
    query,
    matchThreshold: index === 'safety' ? 0.20 : 0.35,
    maxNumResults: parseTopK(url.searchParams.get('topK')),
    contextExpansion: 1,
  });

  return json(result);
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

  const info = await bindingForIndex(env, index).items.upload(
    key,
    content,
    { metadata },
  );

  return json(info, 202);
}
