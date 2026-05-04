import { describe, it, expect } from 'vitest';
import { TOOL_SPECS, INTERNAL_TOOL_NAMES, FRONTEND_TOOL_NAMES } from '../../src/llm/tool_specs';

describe('tool specs', () => {
  it('total count is 15', () => {
    expect(TOOL_SPECS).toHaveLength(15);
  });

  it('INTERNAL_TOOL_NAMES has 7 entries (chat_state×2 + user_profile×2 + knowledge×3)', () => {
    expect(INTERNAL_TOOL_NAMES).toEqual(new Set([
      'get_chat_state', 'update_chat_state',
      'get_user_profile', 'update_user_profile',
      'lookup_supplement_facts', 'lookup_safety', 'recommend_categories_from_goals',
    ]));
  });

  it('FRONTEND_TOOL_NAMES has 8 entries (3 search + 5 display)', () => {
    expect(FRONTEND_TOOL_NAMES).toEqual(new Set([
      'search_products', 'get_product_detail', 'compare_products',
      'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
      'show_supplement_suggestions', 'show_multiple_choice_questions',
    ]));
  });

  it('INTERNAL + FRONTEND partition the full set', () => {
    const all = new Set(TOOL_SPECS.map(s => s.name));
    expect(all.size).toBe(15);
    for (const n of INTERNAL_TOOL_NAMES) expect(all.has(n)).toBe(true);
    for (const n of FRONTEND_TOOL_NAMES) expect(all.has(n)).toBe(true);
  });

  it('each spec has name + description + inputSchema with type:object', () => {
    for (const s of TOOL_SPECS) {
      expect(typeof s.name).toBe('string');
      expect(s.name.length).toBeGreaterThan(0);
      expect(typeof s.description).toBe('string');
      expect(s.description.length).toBeGreaterThan(10);
      expect(s.inputSchema.type).toBe('object');
    }
  });

  it('search_products.category enum matches KYALOON_CATEGORIES', async () => {
    const { KYALOON_CATEGORIES } = await import('../../src/llm/constants');
    const sp = TOOL_SPECS.find(s => s.name === 'search_products')!;
    expect((sp.inputSchema.properties as any).category.enum).toEqual([...KYALOON_CATEGORIES]);
  });
});
