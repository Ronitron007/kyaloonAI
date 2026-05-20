import { describe, expect, it, vi } from 'vitest';
import { handleRagQuery, handleRagUpload } from '../../src/rag/http';

function fakeSearchEnv() {
  const search = vi.fn(async (_request: AiSearchSearchRequest) => ({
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
      AI_SEARCH_BINDING: {
        search,
        items: { upload },
      },
    } as unknown as Env,
    search,
    upload,
  };
}

describe('handleRagQuery', () => {
  it('queries the shared AI Search binding and returns normalized chunks', async () => {
    const { env, search } = fakeSearchEnv();

    const res = await handleRagQuery(
      new Request('http://x/rag/query?index=facts&q=melatonin&topK=3'),
      env,
    );

    expect(res.status).toBe(200);
    expect(search).toHaveBeenCalledTimes(1);
    const searchRequest = search.mock.calls[0]![0];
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

  it('keeps safety as a retrieval mode on the shared AI Search binding', async () => {
    const { env, search } = fakeSearchEnv();

    const res = await handleRagQuery(
      new Request('http://x/rag/query?index=safety&q=melatonin%20fluvoxamine'),
      env,
    );

    expect(res.status).toBe(200);
    expect(search).toHaveBeenCalledTimes(1);
    const searchRequest = search.mock.calls[0]![0];
    expect(searchRequest.ai_search_options?.retrieval?.match_threshold).toBe(0.20);
  });

  it('rejects missing q', async () => {
    const { env } = fakeSearchEnv();

    const res = await handleRagQuery(new Request('http://x/rag/query?index=facts'), env);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'missing_q' });
  });
});

describe('handleRagUpload', () => {
  it('uploads JSON artifacts to the shared AI Search binding with source metadata', async () => {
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

  it('accepts safety artifacts on the shared AI Search binding', async () => {
    const { env, upload } = fakeSearchEnv();

    const res = await handleRagUpload(
      new Request('http://x/rag/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          index: 'safety',
          key: 'safety/melatonin.md',
          content: '# Melatonin Safety',
        }),
      }),
      env,
    );

    expect(res.status).toBe(202);
    expect(upload).toHaveBeenCalledWith(
      'safety/melatonin.md',
      '# Melatonin Safety',
      { metadata: {} },
    );
  });
});
