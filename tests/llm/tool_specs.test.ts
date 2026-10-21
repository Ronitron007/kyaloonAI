import { describe, it, expect } from 'vitest';
import {
  CAPABILITY_DEFINITIONS,
  DISPLAY_EFFECT_TOOL_NAMES,
  FRONTEND_TOOL_NAMES,
  HUMAN_INPUT_TOOL_NAMES,
  CATALOG_TOOL_NAMES,
  EXTERNAL_TOOL_NAMES,
  INTERNAL_TOOL_NAMES,
  ANSWER_ENGINE_TOOL_EDITS,
  TOOL_SPECS,
  getCapabilityDefinition,
  snapshotCapabilities,
  withAnswerEngineText,
} from '../../src/llm/tool_specs';
import { OLD_PRODUCT_PATH } from '../../src/llm/tool_routes';
import { CategoryContextArgs, FindProductsArgs, PublishAnswerArgs } from '../../src/answer/schema';
import { toModelSchema } from '../../src/buying/tools';
import { checkCall } from '../../src/llm/validate-call';

describe('tool specs', () => {
  it('exposes only actionable tools to the model', () => {
    expect(TOOL_SPECS).toHaveLength(18);
    expect(TOOL_SPECS.map((spec) => spec.name)).not.toContain('recommend_categories_from_goals');
    expect(TOOL_SPECS.map((spec) => spec.name)).not.toContain('get_chat_state');
    expect(TOOL_SPECS.map((spec) => spec.name)).not.toContain('get_user_profile');
  });

  it('INTERNAL_TOOL_NAMES holds every server-side tool, data tools included', () => {
    expect(INTERNAL_TOOL_NAMES).toEqual(new Set([
      'get_chat_state', 'update_chat_state',
      'get_user_profile', 'update_user_profile',
      'lookup_supplement_facts', 'lookup_safety',
      'search_products', 'get_product_detail', 'compare_products',
      'recommend_stack', 'qc_deliverable_products',
      'get_category_context', 'find_products', 'publish_answer',
      'get_buy_targets', 'abort_task',
    ]));
  });

  it('FRONTEND_TOOL_NAMES holds only the tools the app draws or answers', () => {
    expect(FRONTEND_TOOL_NAMES).toEqual(new Set([
      'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
      'show_supplement_suggestions', 'render_products', 'show_multiple_choice_questions',
      'start_purchase_task',
    ]));
  });

  it('INTERNAL + FRONTEND partition the full set', () => {
    const all = new Set(TOOL_SPECS.map(s => s.name));
    const buying = new Set(['get_buy_targets', 'abort_task', 'start_purchase_task']);
    expect(all.size).toBe(18);
    for (const n of INTERNAL_TOOL_NAMES) {
      if (n.startsWith('get_') || buying.has(n)) continue;
      expect(all.has(n)).toBe(true);
    }
    for (const n of FRONTEND_TOOL_NAMES) expect(all.has(n) || buying.has(n)).toBe(true);
  });

  it('generates the model-visible tool specs from capability definitions', () => {
    expect(CAPABILITY_DEFINITIONS).toHaveLength(23);
    expect(TOOL_SPECS).toEqual(
      CAPABILITY_DEFINITIONS.map((definition) => ({
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
      })).filter((definition) => !['get_chat_state', 'get_user_profile', 'get_buy_targets', 'abort_task', 'start_purchase_task'].includes(definition.name)),
    );
  });

  it('classifies catalog, external, display, and human-input tools separately', () => {
    expect(CATALOG_TOOL_NAMES).toEqual(new Set(['search_products', 'get_product_detail', 'compare_products', 'get_category_context', 'find_products']));
    expect(EXTERNAL_TOOL_NAMES).toEqual(new Set(['recommend_stack', 'qc_deliverable_products', 'get_buy_targets']));
    expect(DISPLAY_EFFECT_TOOL_NAMES).toEqual(new Set([
      'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
      'show_supplement_suggestions', 'render_products',
    ]));
    expect(HUMAN_INPUT_TOOL_NAMES).toEqual(new Set([
      'show_multiple_choice_questions', 'start_purchase_task',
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
      executor: 'catalog_db',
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

describe('the answer-engine tools (mvp.wiring, the capability list)', () => {
  it('take their model schemas from the zod schemas of src/answer', () => {
    expect(getCapabilityDefinition('get_category_context')?.inputSchema).toEqual(toModelSchema(CategoryContextArgs));
    expect(getCapabilityDefinition('find_products')?.inputSchema).toEqual(toModelSchema(FindProductsArgs));
    expect(getCapabilityDefinition('publish_answer')?.inputSchema).toEqual(toModelSchema(PublishAnswerArgs));
  });

  it('run in the Worker: two read the catalog, and publish_answer writes the chat', () => {
    expect(['get_category_context', 'find_products', 'publish_answer'].map((name) => [name, getCapabilityDefinition(name)?.executor, getCapabilityDefinition(name)?.kind])).toEqual([
      ['get_category_context', 'catalog_db', 'data_query'],
      ['find_products', 'catalog_db', 'data_query'],
      ['publish_answer', 'worker', 'memory_write'],
    ]);
  });

  it('the call check sends each malformed call of the three tools to the parser of the tool, and still keeps the contract bound', () => {
    const offered = new Map(TOOL_SPECS.map((spec) => [spec.name, spec]));
    const check = (name: string, args: unknown) => checkCall({ tool_use_id: 'tu_4_0', tool_index: 0, name, arguments: JSON.stringify(args) }, offered);
    const item = { product_id: '1a000000-0000-4000-8000-000000000001', claims: [], verdicts: [{ condition: 'no_sweetener', verdict: 'meets', evidence: ['/criteria/4/facts/0'] }] };
    const args = { find_id: 'tu_2_0', headline: 'One pick.', items: [item], notes: [] };
    expect(['get_category_context', 'find_products', 'publish_answer'].map((name) => getCapabilityDefinition(name)?.parsesInput)).toEqual([true, true, true]);
    expect(check('publish_answer', args)).toMatchObject({ valid: true, role: 'server' });
    // review.shape_refusal_not_counted: these reach publish_answer, which refuses them and counts the refusal.
    expect(check('publish_answer', { ...args, items: [{ ...item, verdicts: undefined }] })).toMatchObject({ valid: true });
    expect(check('publish_answer', { ...args, items: [{ ...item, verdicts: [{ ...item.verdicts[0], verdict: 'likely' }] }] })).toMatchObject({ valid: true });
    expect(check('find_products', { collections: 'whey' })).toMatchObject({ valid: true });
    expect(check('publish_answer', 'not an object')).toMatchObject({ valid: false, reason: 'not_object' });
    expect(check('publish_answer', { ...args, headline: 'x'.repeat(40_000) })).toMatchObject({ valid: false, reason: 'too_large' });
    expect(check('search_products', { limit: 'five' })).toMatchObject({ valid: false, reason: 'invalid_input', paths: ['/limit'] });
  });
});

describe('recommend_stack — the goal-stack engine', () => {
  it('runs on the RealDose API as an external tool', () => {
    const def = getCapabilityDefinition('recommend_stack')!;
    expect(def).toBeDefined();
    expect(def.executor).toBe('realdose_api');
    expect(def.kind).toBe('data_query');
    expect(EXTERNAL_TOOL_NAMES.has('recommend_stack')).toBe(true);
  });

  it('no description names the RealDose proxy', () => {
    for (const spec of TOOL_SPECS) expect(spec.description).not.toMatch(/RealDose proxy/i);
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

// RealDose design 2026-10-21-find-products-mvp, `mvp.wiring`: the tool texts of a turn with the answer engine on
// (review_wiring.tool_text, review_wiring.goal_display, review_wiring.detail_compare_path).
describe('the tool texts with the answer engine on', () => {
  const spec = (name: string) => TOOL_SPECS.find((s) => s.name === name)!;
  const oldPath: readonly string[] = OLD_PRODUCT_PATH;

  it('each edit finds its sentence exactly once in the text of its tool, and changes it', () => {
    expect(Object.keys(ANSWER_ENGINE_TOOL_EDITS)).toEqual(['recommend_stack', 'qc_deliverable_products', 'compare_products']);
    for (const [tool, edits] of Object.entries(ANSWER_ENGINE_TOOL_EDITS)) {
      for (const edit of edits) {
        expect(spec(tool).description.split(edit.from).length - 1, `${tool}: ${edit.from}`).toBe(1);
        expect(edit.to).not.toBe(edit.from);
        expect(withAnswerEngineText(spec(tool)).description).toContain(edit.to);
      }
    }
  });

  it('a tool with no edit keeps its spec object, and an edited tool keeps its name and schema', () => {
    for (const s of TOOL_SPECS) {
      const on = withAnswerEngineText(s);
      if (ANSWER_ENGINE_TOOL_EDITS[s.name] === undefined) expect(on).toBe(s);
      else expect([on.name, on.inputSchema]).toEqual([s.name, s.inputSchema]);
    }
  });

  it('gives the three texts these words with the engine on', () => {
    expect(withAnswerEngineText(spec('recommend_stack')).description).toBe(
      'Build a personalized, evidence-ranked supplement stack for ONE health goal, returning the specific products to buy. '
      + 'Runs on the RealDose API — it is the SAME engine behind the /goal/[id] page, so your stack matches the site exactly. '
      + 'REQUIRED whenever the user asks what to take for a goal of goal_id and names no product type and no brand ("what should I take for sleep?", "build me a stack for stress", "supplements for gut health"). '
      + 'Do NOT use find_products for those: it does not rank categories by their evidence for a goal, and it has NO interaction check against the user\'s medications. '
      + 'Pass health_flags whenever a medication or condition is known from <context> or the conversation — they demote or remove categories '
      + '(ashwagandha is removed outright for anyone on thyroid medication). '
      + 'You MUST report every entry of the returned `blocked` array with its reason: a strong pick removed for safety is the most important thing in the answer. '
      + 'Never present a stack as complete while silently omitting a blocked category. '
      + 'Rows carry a product each. Name each product in your text, with no link, because no card shows them.',
    );
    expect(withAnswerEngineText(spec('qc_deliverable_products')).description).toBe(
      'Find top-rated products available for quick-commerce delivery (Blinkit). '
      + 'Use when the user asks for products they can get delivered fast / via quick-commerce / Blinkit. '
      + 'Rated catalog joined with the QC listing map; rows carry qc.buyUrl. '
      + 'When lat/lon are provided, top results include live price/stock at that location. '
      + 'Name each product in your text, with no link, because no card shows them.',
    );
    expect(withAnswerEngineText(spec('compare_products')).description).toBe(
      'Retrieve data to compare multiple products by their IDs. Multi product comparison should '
      + 'use the comparison tool instead of get_product_detail. To show the products, use find_products and publish_answer, as # Product search says.',
    );
  });

  it('no tool text holds the routing sentence of a product type and a goal: it is only in # Product search (wiring.goal_or_product_request)', () => {
    for (const s of TOOL_SPECS.map(withAnswerEngineText)) expect(s.description, s.name).not.toContain('names a product type and a goal');
  });

  it('no text names a tool of the old product path with the engine on, and every text keeps it with the engine off', () => {
    const names = CAPABILITY_DEFINITIONS.map((d) => d.name);
    const named = (text: string) => names.filter((name) => new RegExp(`\\b${name}\\b`).test(text));
    const offered = TOOL_SPECS.filter((s) => !oldPath.includes(s.name)).map(withAnswerEngineText);
    for (const s of offered) expect(named(JSON.stringify(s)).filter((name) => oldPath.includes(name)), s.name).toEqual([]);
    expect(spec('recommend_stack').description).toContain('use render_products to display them');
    expect(spec('recommend_stack').description).toContain('REQUIRED whenever the user asks what to take for a goal ("what should I take for sleep?"');
    expect(spec('recommend_stack').description).not.toContain('names no product type');
    expect(spec('qc_deliverable_products').description).toContain('Rows are search_products-shaped');
    expect(spec('compare_products').description).toContain('Use show_product_comparison to display the results.');
  });
});
