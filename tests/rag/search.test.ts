import { describe, expect, it, vi } from 'vitest';
import {
  buildSafetySearchQuery,
  searchFacts,
  searchKB,
} from '../../src/rag/search';

describe('searchKB', () => {
  it('uses Cloudflare-native hybrid retrieval without LLM-backed rewrite or reranking by default', async () => {
    const search = vi.fn(async (_request: AiSearchSearchRequest) => ({
      search_query: 'melatonin sleep onset',
      chunks: [
        {
          id: 'chunk-1',
          type: 'text',
          score: 0.82,
          text: 'Melatonin reduces sleep onset latency modestly.',
          item: {
            key: 'facts/category-research/melatonin-research.md',
            metadata: { source_kind: 'category_research' },
          },
          scoring_details: { reranking_score: 0.91 },
        },
      ],
    }));

    const result = await searchKB(
      { search },
      {
        query: 'melatonin sleep onset',
        matchThreshold: 0.35,
        maxNumResults: 6,
        contextExpansion: 1,
      },
    );

    expect(search).toHaveBeenCalledWith({
      query: 'melatonin sleep onset',
      ai_search_options: {
        retrieval: {
          retrieval_type: 'hybrid',
          fusion_method: 'rrf',
          keyword_match_mode: 'or',
          match_threshold: 0.35,
          max_num_results: 6,
          context_expansion: 1,
          return_on_failure: true,
        },
        query_rewrite: { enabled: false },
        reranking: { enabled: false, match_threshold: 0.35 },
      },
    });
    expect(result.chunks).toEqual([
      {
        id: 'chunk-1',
        text: 'Melatonin reduces sleep onset latency modestly.',
        score: 0.82,
        source: {
          key: 'facts/category-research/melatonin-research.md',
          metadata: { source_kind: 'category_research' },
        },
        reranking_score: 0.91,
      },
    ]);
  });
});

describe('searchFacts', () => {
  it('adds supplement and ailment hints to the query without requiring metadata filters', async () => {
    const search = vi.fn(async (_request: AiSearchSearchRequest) => ({ search_query: 'x', chunks: [] }));

    await searchFacts(
      { search },
      {
        query: 'what works?',
        supplement: 'melatonin',
        ailment: 'sleep',
      },
    );

    expect(search.mock.calls[0]?.[0].query).toBe('Supplement: melatonin\nAilment: sleep\nwhat works?');
  });
});

describe('buildSafetySearchQuery', () => {
  it('adds deterministic condition hints from user context', () => {
    expect(buildSafetySearchQuery({
      supplement: 'melatonin',
      userContext: 'I take fluvoxamine and an SSRI.',
    })).toBe('Supplement: melatonin\nCondition hints: mental_health_medication\nI take fluvoxamine and an SSRI.');
  });
});
