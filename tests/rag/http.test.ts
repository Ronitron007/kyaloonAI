import { describe, expect, it, vi } from 'vitest';
import { handleRagQuery, handleRagUpload } from '../../src/rag/http';

function fakeSearchEnv() {
  const factsSearch = vi.fn(async (_request: AiSearchSearchRequest) => ({
    search_query: 'melatonin',
    chunks: [
      {
        id: 'c1',
        type: 'text',
        score: 0.7,
        text: 'Melatonin evidence chunk.',
        item: { key: 'facts/category-research/melatonin-research.md' },
      },
    ],
  }));
  const upload = vi.fn(async () => ({
    id: 'item-1',
    key: 'facts/ailments/sleep.md',
    status: 'queued',
  }));

  return {
    env: {
      AI_SEARCH_FACTS_BINDING: {
        search: factsSearch,
        items: { upload },
      },
      AI_SEARCH_SAFETY_BINDING: {
        search: vi.fn(async () => ({ search_query: 'x', chunks: [] })),
        items: { upload: vi.fn() },
      },
    } as unknown as Env,
    factsSearch,
    upload,
  };
}

describe('handleRagQuery', () => {
  it('queries the selected AI Search index and returns normalized chunks', async () => {
    const { env, factsSearch } = fakeSearchEnv();

    const res = await handleRagQuery(
      new Request('http://x/rag/query?index=facts&q=melatonin&topK=3'),
      env,
    );

    expect(res.status).toBe(200);
    expect(factsSearch).toHaveBeenCalledTimes(1);
    const searchRequest = factsSearch.mock.calls[0]![0];
    expect(searchRequest.ai_search_options?.retrieval?.max_num_results).toBe(3);
    await expect(res.json()).resolves.toMatchObject({
      search_query: 'melatonin',
      chunks: [
        {
          id: 'c1',
          text: 'Melatonin evidence chunk.',
          source: { key: 'facts/category-research/melatonin-research.md' },
        },
      ],
    });
  });

  it('rejects missing q', async () => {
    const { env } = fakeSearchEnv();

    const res = await handleRagQuery(new Request('http://x/rag/query?index=facts'), env);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'missing_q' });
  });
});

describe('handleRagUpload', () => {
  it('uploads JSON artifacts with source metadata', async () => {
    const { env, upload } = fakeSearchEnv();

    const res = await handleRagUpload(
      new Request('http://x/rag/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          index: 'facts',
          key: 'facts/ailments/sleep.md',
          content: '# Sleep',
          source_kind: 'ailment_brief',
          source_file_name: 'sleep.md',
        }),
      }),
      env,
    );

    expect(res.status).toBe(202);
    expect(upload).toHaveBeenCalledWith(
      'facts/ailments/sleep.md',
      '# Sleep',
      {
        metadata: {
          source_kind: 'ailment_brief',
          source_file_name: 'sleep.md',
        },
      },
    );
    await expect(res.json()).resolves.toMatchObject({
      key: 'facts/ailments/sleep.md',
      status: 'queued',
    });
  });
});
