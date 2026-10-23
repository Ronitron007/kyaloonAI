import { describe, it, expect } from 'vitest';
import { checkContract, contractQueries } from '../../scripts/check-catalog-contract';
import { CATALOG_CONTRACT } from '../../src/catalog/contract';

describe('check-catalog-contract', () => {
  it('selects every contract column from each view with LIMIT 0', () => {
    const queries = contractQueries();
    expect(queries.map((q) => q.view)).toEqual([
      'llm_products', 'llm_evaluations', 'products', 'brands', 'category_nodes', 'active_families', 'active_sets', 'criterion_scores',
      'node_attributes', 'attributes', 'product_evals', 'current_prices', 'buy_links', 'packs', 'evidence',
    ]);
    for (const q of queries) {
      const columns = CATALOG_CONTRACT[q.view].map((c) => `"${c}"`).join(', ');
      expect(q.text).toBe(`SELECT ${columns} FROM public.${q.view} LIMIT 0`);
    }
  });

  it('reports each view whose query fails, with the database message', async () => {
    const failures = await checkContract(async (text) => {
      if (text.includes('public.llm_evaluations')) throw new Error('column "combo_context" does not exist');
    });
    expect(failures).toEqual(['llm_evaluations: column "combo_context" does not exist']);
  });

  it('reports nothing when every query runs', async () => {
    expect(await checkContract(async () => undefined)).toEqual([]);
  });
});
