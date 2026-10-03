import { describe, it, expect } from 'vitest';
import { activityLabel, buildAgentActivityBlock } from '../../src/llm/agent_activity';

// T-K6: server-side tools reach the app as agent_activity with allowlisted
// fields only, and with the labels the app showed before (spec §9.4).
const LABELS: Record<string, string> = {
  search_products: 'Searching products',
  get_product_detail: 'Opening product details',
  compare_products: 'Comparing products',
  recommend_stack: 'Building your stack',
  qc_deliverable_products: 'Checking quick-delivery options',
  get_prices: 'Checking current prices',
};

describe('agent_activity for data tools', () => {
  for (const [name, label] of Object.entries(LABELS)) {
    it(`${name} → "${label}", allowlisted fields only`, () => {
      const block = buildAgentActivityBlock(
        { type: 'tool_use', id: `functions.${name}:0`, name, input: { lat: 12.97, lon: 77.59, query: 'secret' } },
        'running',
      );
      expect(Object.keys(block).sort()).toEqual(['label', 'name', 'status', 'tool_use_id', 'type']);
      expect(block).toEqual({ type: 'agent_activity', tool_use_id: `functions.${name}:0`, name, label, status: 'running' });
      expect(activityLabel(name)).toBe(label);
    });
  }

  it('keeps the fallback label for an unknown tool', () => {
    expect(activityLabel('mystery')).toBe('Working with context');
  });
});
