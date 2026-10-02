import { describe, it, expect } from 'vitest';
import {
  CAPABILITY_DEFINITIONS,
  DISPLAY_EFFECT_TOOL_NAMES,
  FRONTEND_TOOL_NAMES,
  HUMAN_INPUT_TOOL_NAMES,
  INTERNAL_TOOL_NAMES,
  PROXY_DATA_TOOL_NAMES,
  TOOL_SPECS,
  getCapabilityDefinition,
  snapshotCapabilities,
} from '../../src/llm/tool_specs';

describe('tool specs', () => {
  it('exposes only actionable tools to the model', () => {
    expect(TOOL_SPECS).toHaveLength(16);
    expect(TOOL_SPECS.map((spec) => spec.name)).not.toContain('recommend_categories_from_goals');
    expect(TOOL_SPECS.map((spec) => spec.name)).not.toContain('get_chat_state');
    expect(TOOL_SPECS.map((spec) => spec.name)).not.toContain('get_user_profile');
  });

  it('INTERNAL_TOOL_NAMES retains dispatch compatibility for context reads', () => {
    expect(INTERNAL_TOOL_NAMES).toEqual(new Set([
      'get_chat_state', 'update_chat_state',
      'get_user_profile', 'update_user_profile',
      'lookup_supplement_facts', 'lookup_safety',
    ]));
  });

  it('FRONTEND_TOOL_NAMES has 12 entries (6 search + 6 display)', () => {
    expect(FRONTEND_TOOL_NAMES).toEqual(new Set([
      'search_products', 'recommend_stack', 'get_product_detail', 'compare_products', 'qc_deliverable_products',
      'get_prices',
      'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
      'show_supplement_suggestions', 'render_products', 'show_multiple_choice_questions',
    ]));
  });

  it('INTERNAL + FRONTEND partition the full set', () => {
    const all = new Set(TOOL_SPECS.map(s => s.name));
    expect(all.size).toBe(16);
    for (const n of INTERNAL_TOOL_NAMES) {
      if (n.startsWith('get_')) continue;
      expect(all.has(n)).toBe(true);
    }
    for (const n of FRONTEND_TOOL_NAMES) expect(all.has(n)).toBe(true);
  });

  it('generates the model-visible tool specs from capability definitions', () => {
    expect(CAPABILITY_DEFINITIONS).toHaveLength(18);
    expect(TOOL_SPECS).toEqual(
      CAPABILITY_DEFINITIONS.map((definition) => ({
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
      })).filter((definition) => !['get_chat_state', 'get_user_profile'].includes(definition.name)),
    );
  });

  it('classifies proxy data, display, and human-input tools separately', () => {
    expect(PROXY_DATA_TOOL_NAMES).toEqual(new Set([
      'search_products', 'recommend_stack', 'get_product_detail', 'compare_products', 'qc_deliverable_products',
      'get_prices',
    ]));
    expect(DISPLAY_EFFECT_TOOL_NAMES).toEqual(new Set([
      'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
      'show_supplement_suggestions', 'render_products',
    ]));
    expect(HUMAN_INPUT_TOOL_NAMES).toEqual(new Set([
      'show_multiple_choice_questions',
    ]));
  });

  it('render_products is an ids-first display tool capped at 5 products', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'render_products')!;
    expect(spec).toBeDefined();
    expect(DISPLAY_EFFECT_TOOL_NAMES.has('render_products')).toBe(true);
    expect(spec.inputSchema.required).toEqual(['products']);

    const products = (spec.inputSchema.properties as any).products;
    expect(products.minItems).toBe(1);
    expect(products.maxItems).toBe(5);
    expect(products.items.required).toEqual(['id']);

    const layout = (spec.inputSchema.properties as any).layout;
    expect(layout.enum).toEqual(['auto', 'stack', 'detail', 'compare']);
  });

  it('keeps kind and executor independent in the registry', () => {
    expect(getCapabilityDefinition('lookup_safety')).toMatchObject({
      kind: 'data_query',
      executor: 'ai_search',
    });
    expect(getCapabilityDefinition('search_products')).toMatchObject({
      kind: 'data_query',
      executor: 'proxy',
      progressVisible: true,
    });
    expect(getCapabilityDefinition('show_product_recommendations')).toMatchObject({
      kind: 'display_effect',
      executor: 'frontend',
    });
  });

  it('supports dropping tools from a snapshot without mutating the registry', () => {
    const snapshot = snapshotCapabilities({
      disabledTools: ['get_chat_state', 'update_chat_state', 'search_products'],
    });

    expect(snapshot.toolNames.has('get_chat_state')).toBe(false);
    expect(snapshot.toolNames.has('update_chat_state')).toBe(false);
    expect(snapshot.toolNames.has('search_products')).toBe(false);
    expect(snapshot.toolNames.has('show_product_recommendations')).toBe(true);
    expect(snapshot.tools.map((tool) => tool.name)).not.toContain('search_products');
    expect(TOOL_SPECS.map((tool) => tool.name)).toContain('search_products');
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

  it('PRODUCT_SORT_KEYS matches the RealDose proxy contract', async () => {
    const { PRODUCT_SORT_KEYS } = await import('../../src/llm/constants');
    expect([...PRODUCT_SORT_KEYS]).toEqual(['score', 'value', 'price_asc', 'price_desc']);
  });

  it('show_product_detail emits an id-based payload for the RealDose renderer', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'show_product_detail')!;
    const properties = spec.inputSchema.properties as any;

    expect(properties.id).toMatchObject({ type: 'string' });
    expect(spec.inputSchema.required).toEqual(['id', 'highlights']);
    expect(properties.highlights.items.required).toEqual(['label', 'note']);
    expect(properties.product).toBeUndefined();
  });

  it('search_products uses RealDose fuzzy form matching and 1-5 score scale', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'search_products')!;
    const properties = spec.inputSchema.properties as any;

    expect(properties.form).toMatchObject({ type: 'string' });
    expect(properties.form.enum).toBeUndefined();
    expect(properties.min_score).toMatchObject({ type: 'number', minimum: 1, maximum: 5 });
  });

  it('show_product_recommendations requires id and verdict refs plus heading and reasoning', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'show_product_recommendations')!;
    const products = (spec.inputSchema.properties as any).products;

    expect(products.minItems).toBe(1);
    expect(products.maxItems).toBe(3);
    expect(products.items.required).toEqual(['id', 'verdict']);
    expect(spec.inputSchema.required).toEqual(['heading', 'products', 'reasoning']);
  });

  it('show_multiple_choice_questions requires title and questions for the RealDose human-input tool', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'show_multiple_choice_questions')!;

    expect(spec.inputSchema.required).toEqual(['title', 'questions']);
  });

  it('show_multiple_choice_questions tells the model it is the question UI', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'show_multiple_choice_questions')!;

    expect(spec.description).toMatch(/sharpen, narrow, or safety-gate/);
    expect(spec.description).toMatch(/The tool call IS the question UI/);
    expect(spec.description).toMatch(/never also ask in prose/);
  });

  it('show_multiple_choice_questions caps questions at 4 per turn', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'show_multiple_choice_questions')!;
    const questions = (spec.inputSchema.properties as any).questions;

    expect(questions.minItems).toBe(1);
    expect(questions.maxItems).toBe(4);
  });

  it('show_product_comparison requires products and verdict for the RealDose renderer', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'show_product_comparison')!;

    expect(spec.inputSchema.required).toEqual(['products', 'verdict']);
  });

  it('show_product_comparison requires rubric_version on every product (mirrors RealDose api PR #349)', () => {
    // ChatProductComparison.tsx reads rubric_version to pick the /10 vs /5 scale. When the
    // model omits it, a v3 score of 8.6 renders as "8.6 /5". The model that emits this tool
    // sees only this spec, so the field must be required here, not just in RealDose.
    const spec = TOOL_SPECS.find(s => s.name === 'show_product_comparison')!;
    const items = (spec.inputSchema.properties as any).products.items;

    expect(items.properties.rubric_version).toEqual({
      type: 'string',
      description: "Scale of final_score: 'v3' is out of 10, anything else is out of 5. Copy it from the compare_products row; never convert the number.",
    });
    expect(items.required).toEqual(['rubric_version']);
  });
});

describe('recommend_stack — the goal-stack engine', () => {
  it('is proxy-executed, like the other RealDose data tools', () => {
    const def = getCapabilityDefinition('recommend_stack')!;
    expect(def).toBeDefined();
    expect(def.executor).toBe('proxy');
    expect(def.kind).toBe('data_query');
    expect(PROXY_DATA_TOOL_NAMES.has('recommend_stack')).toBe(true);
  });

  it('is visible to the model', () => {
    expect(TOOL_SPECS.map(s => s.name)).toContain('recommend_stack');
  });

  it('steers goal questions away from search_products', () => {
    // search_products has no evidence ranking and no interaction check; answering a
    // goal question with it is how an unsafe pick reaches the user.
    const spec = TOOL_SPECS.find(s => s.name === 'recommend_stack')!;
    expect(spec.description).toMatch(/not search_products|NOT use search_products/i);
    expect(spec.description).toMatch(/health_flags/);
  });

  it('requires the model to report blocked categories', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'recommend_stack')!;
    expect(spec.description).toMatch(/blocked/);
    expect(spec.description).toMatch(/never present a stack as complete/i);
  });

  it('only accepts goals that have an efficacy matrix', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'recommend_stack')!;
    const props = (spec.inputSchema as any).properties;
    expect(props.goal_id.enum).toEqual(
      ['sleep', 'stress_anxiety', 'energy', 'focus_cognition', 'recovery_muscle', 'gut_digestion']);
    expect((spec.inputSchema as any).required).toEqual(['goal_id']);
  });

  it('accepts only health flags the interaction rules actually encode', () => {
    const spec = TOOL_SPECS.find(s => s.name === 'recommend_stack')!;
    const flags = (spec.inputSchema as any).properties.health_flags.items.enum;
    expect(flags).toContain('thyroid_med');
    expect(flags).toContain('pregnant');
    expect(flags).toHaveLength(10);
  });
});

describe('get_prices — current store prices per pack and listing', () => {
  it('is a read-only proxy data tool that takes 1 to 20 product IDs', () => {
    // RealDose parseGetPricesInput returns an error for an empty list or more than 20 IDs.
    const def = getCapabilityDefinition('get_prices');
    expect(def).toMatchObject({
      kind: 'data_query',
      executor: 'proxy',
      progressVisible: true,
      idempotency: 'read_only',
      parallelism: 'serialize_by_run',
    });
    expect(def?.inputSchema.properties).toMatchObject({
      product_ids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 20 },
      pack_id: { type: 'string', minLength: 1 },
    });
    expect(def?.inputSchema.required).toEqual(['product_ids']);
  });

  it('each product tool without prices points the model to get_prices', () => {
    // RealDose PR #393 removes the price fields from these results. The model reads only
    // these specs, so each one must send the model to get_prices.
    for (const name of ['search_products', 'recommend_stack', 'get_product_detail', 'compare_products']) {
      const spec = TOOL_SPECS.find(s => s.name === name);
      expect(spec?.description, name).toMatch(/get_prices/);
    }
  });
});
