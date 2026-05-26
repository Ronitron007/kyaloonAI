import { describe, expect, it, vi } from 'vitest';
import {
  buildSafetySearchQuery,
  searchFacts,
  searchSafety,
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
        maxNumResults: 3,
        contextExpansion: 1,
        retrievalType: 'vector',
        cache: { enabled: true, threshold: 'super_strict_match' },
        filters: { source_kind: { $in: ['category_research', 'v2_rubric_evidence_brief'] } },
      },
    );

    expect(search).toHaveBeenCalledWith({
      query: 'melatonin sleep onset',
      ai_search_options: {
        retrieval: {
          retrieval_type: 'vector',
          match_threshold: 0.35,
          max_num_results: 3,
          context_expansion: 1,
          filters: { source_kind: { $in: ['category_research', 'v2_rubric_evidence_brief'] } },
          return_on_failure: true,
        },
        query_rewrite: { enabled: false },
        reranking: { enabled: false, match_threshold: 0.35 },
        cache: { enabled: true, cache_threshold: 'super_strict_match' },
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
  it('limits hot-path chunks to the snippets used by the LLM and filters facts metadata', async () => {
    const search = vi.fn(async (_request: AiSearchSearchRequest) => ({ search_query: 'x', chunks: [] }));

    await searchFacts(
      { search },
      {
        query: 'what works?',
        supplement: 'melatonin',
        ailment: 'sleep',
      },
    );

    const request = search.mock.calls[0]?.[0];
    expect(request?.query).toBe('Supplement: melatonin\nAilment: sleep\nwhat works?');
    expect(request?.ai_search_options?.retrieval).toMatchObject({
      max_num_results: 3,
      filters: {
        folder: { $gte: 'facts/', $lt: 'facts0' },
        source_kind: {
          $in: ['ailment_brief', 'category_research', 'v2_rubric_evidence_brief'],
        },
        source_file_name: {
          $in: ['melatonin-research.md', 'melatonin-evaluation-rubric-v2.md', 'sleep.md'],
        },
      },
    });
  });
});

describe('searchSafety', () => {
  it('limits hot-path chunks to the safety snippets used by the LLM and filters to the supplement safety doc', async () => {
    const search = vi.fn(async (_request: AiSearchSearchRequest) => ({ search_query: 'x', chunks: [] }));

    await searchSafety(
      { search },
      {
        supplement: 'magnesium glycinate',
        userContext: 'I have kidney disease.',
      },
    );

    const request = search.mock.calls[0]?.[0];
    expect(request?.ai_search_options?.retrieval).toMatchObject({
      max_num_results: 5,
      filters: {
        folder: 'safety/',
        source_kind: 'safety_doc',
        source_file_name: 'magnesium-glycinate.md',
      },
    });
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
