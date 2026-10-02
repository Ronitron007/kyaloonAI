// TS port of all 15 tool specs.
// Sources: utils/{chat_state,user_profile}.py + stages/orchestration/{frontend_tools,knowledge_tools}.py.
// Keep schemas verbatim from Python; only structural shape changed for TS.

import {
  KYALOON_CATEGORIES, PRODUCT_SORT_KEYS,
  ACTIVITY_LEVELS, GENDERS, DIETARY_PREFERENCES,
} from './constants';

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

export type CapabilityKind =
  | 'context_read'
  | 'memory_write'
  | 'data_query'
  | 'display_effect'
  | 'human_input';

export type CapabilityExecutor =
  | 'worker'
  | 'user_do'
  | 'ai_search'
  | 'proxy'
  | 'frontend';

export type CapabilityIdempotency =
  | 'read_only'
  | 'idempotent_write'
  | 'non_idempotent';

export type CapabilityParallelism =
  | 'parallel_ok'
  | 'serialize_by_tool'
  | 'serialize_by_run';

export interface CapabilityDefinition extends ToolSpec {
  kind: CapabilityKind;
  executor: CapabilityExecutor;
  progressVisible?: boolean;
  idempotency: CapabilityIdempotency;
  parallelism: CapabilityParallelism;
}

export interface CapabilitySnapshot {
  definitions: CapabilityDefinition[];
  tools: ToolSpec[];
  toolNames: ReadonlySet<string>;
  capabilitySetHash: string;
  disabledToolNames: ReadonlySet<string>;
}

export interface CapabilitySnapshotOptions {
  disabledTools?: Iterable<string>;
}

// --- chat_state tools ---

const CHAT_STATE_SPECS: CapabilityDefinition[] = [
  {
    name: 'get_chat_state',
    kind: 'context_read',
    executor: 'worker',
    idempotency: 'read_only',
    parallelism: 'parallel_ok',
    description: 'Read the current chat-scoped state (slots, asked questions, shown products).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_chat_state',
    kind: 'memory_write',
    executor: 'worker',
    idempotency: 'idempotent_write',
    parallelism: 'serialize_by_run',
    description: 'Partial-merge updates into chat state. List fields dedup and cap at 20.',
    inputSchema: {
      type: 'object',
      properties: {
        updates: {
          type: 'object',
          description: 'Fields to merge. Lists dedup-append-cap; dicts shallow-merge.',
          additionalProperties: true,
        },
      },
      required: ['updates'],
    },
  },
];

// --- user_profile tools ---

const USER_PROFILE_SPECS: CapabilityDefinition[] = [
  {
    name: 'get_user_profile',
    kind: 'context_read',
    executor: 'user_do',
    idempotency: 'read_only',
    parallelism: 'parallel_ok',
    description: 'Read the durable user profile (demographics, dietary, health, supplement history).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_user_profile',
    kind: 'memory_write',
    executor: 'user_do',
    idempotency: 'idempotent_write',
    parallelism: 'serialize_by_run',
    description:
      "Update the durable user profile. " +
      "source='user' commits immediately. " +
      "source='agent_inferred' stages the update as pending — you MUST also call " +
      "show_multiple_choice_questions in the same turn to confirm with the user.",
    inputSchema: {
      type: 'object',
      properties: {
        updates: {
          type: 'object',
          description:
            'Profile fields to merge. Listed properties below are constrained; ' +
            'other valid fields (age, height_cm, weight_kg, allergies, ' +
            'health_conditions, medications, currently_taking, etc.) pass through unconstrained.',
          properties: {
            activity_level: { type: 'string', enum: [...ACTIVITY_LEVELS] },
            gender: { type: 'string', enum: [...GENDERS] },
            dietary_preferences: {
              type: 'array',
              items: { type: 'string', enum: [...DIETARY_PREFERENCES] },
              description: 'List of dietary preferences. Each item must be one of the canonical labels.',
            },
          },
          additionalProperties: true,
        },
        source: { type: 'string', enum: ['user', 'agent_inferred'] },
      },
      required: ['updates', 'source'],
    },
  },
];

// --- knowledge tools (RAG + recommend) ---

const KNOWLEDGE_SPECS: CapabilityDefinition[] = [
  {
    name: 'lookup_supplement_facts',
    kind: 'data_query',
    executor: 'ai_search',
    idempotency: 'read_only',
    parallelism: 'parallel_ok',
    description:
      "RAG over the supplement knowledge base. Use for 'why' / 'is X good for Y' / " +
      'category-internal trade-off questions. Returns a paragraph with citations.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        supplement: { type: 'string' },
        ailment: { type: 'string' },
      },
      required: ['query'],
    },
  },
  {
    name: 'lookup_safety',
    kind: 'data_query',
    executor: 'ai_search',
    idempotency: 'read_only',
    parallelism: 'parallel_ok',
    description:
      'RAG for safety, contraindications, and drug interactions of a specific supplement ' +
      'given the user\'s health context. Use BEFORE recommending if profile.health_conditions ' +
      'or profile.medications is non-empty.',
    inputSchema: {
      type: 'object',
      properties: {
        supplement: { type: 'string' },
        user_context: { type: 'string' },
      },
      required: ['supplement', 'user_context'],
    },
  },
];

// --- frontend search tools ---

const FRONTEND_SEARCH_SPECS: CapabilityDefinition[] = [
  {
    name: 'recommend_stack',
    kind: 'data_query',
    executor: 'proxy',
    progressVisible: true,
    idempotency: 'read_only',
    parallelism: 'serialize_by_run',
    description:
      'Build a personalized, evidence-ranked supplement stack for ONE health goal, ' +
      'returning the specific products to buy. Executed by the RealDose proxy — it is ' +
      'the SAME engine behind the /goal/[id] page, so your stack matches the site exactly. ' +
      'REQUIRED whenever the user asks what to take for a goal ("what should I take for ' +
      'sleep?", "build me a stack for stress", "supplements for gut health"). ' +
      'Do NOT use search_products for those: it has no evidence ranking and NO interaction ' +
      'check against the user\'s medications. ' +
      'Pass health_flags whenever a medication or condition is known from <context> or the ' +
      'conversation — they demote or remove categories (ashwagandha is removed outright for ' +
      'anyone on thyroid medication). ' +
      'You MUST report every entry of the returned `blocked` array with its reason: a strong ' +
      'pick removed for safety is the most important thing in the answer. Never present a ' +
      'stack as complete while silently omitting a blocked category. ' +
      'Rows carry a product each — use render_products to display them, never list in prose. ' +
      'The picks carry no prices. Call get_prices with the pick IDs for prices.',
    inputSchema: {
      type: 'object',
      properties: {
        goal_id: {
          type: 'string',
          enum: ['sleep', 'stress_anxiety', 'energy', 'focus_cognition', 'recovery_muscle', 'gut_digestion'],
          description: 'The goal to build a stack for. Only these six have an efficacy matrix.',
        },
        diet: {
          type: 'string',
          enum: ['vegetarian', 'vegan', 'non-veg'],
          description: 'Dietary restriction. Filters products to those that assert it.',
        },
        health_flags: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['pregnant', 'thyroid_med', 'blood_thinners', 'sedatives', 'bp_med',
              'diabetes_med', 'autoimmune', 'liver_disease', 'kidney_disease', 'antibiotics'],
          },
          description: 'Medications/conditions the user has disclosed. Drives the interaction check.',
        },
        avoid: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ingredients to avoid, e.g. ["sugar","soy","gluten"]. Soft preference, never a hard filter.',
        },
        budget_inr: {
          type: 'number',
          minimum: 1,
          description: 'Total rupees for the whole stack (a one-time buy cost, NOT per month). Omit for no limit.',
        },
      },
      required: ['goal_id'],
    },
  },
  {
    name: 'qc_deliverable_products',
    kind: 'data_query',
    executor: 'proxy',
    progressVisible: true,
    idempotency: 'read_only',
    parallelism: 'serialize_by_run',
    description:
      'Find top-rated products available for quick-commerce delivery (Blinkit). ' +
      'Use when the user asks for products they can get delivered fast / via quick-commerce / Blinkit. ' +
      'Executed by the RealDose proxy: rated catalog joined with the QC listing map; rows carry qc.buyUrl. ' +
      'When lat/lon are provided, top results include live price/stock at that location. ' +
      'Rows are search_products-shaped — use show/render product tools after this, never list in prose.',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description: 'Kyaloon category slug, e.g. whey-protein, creatine, omega-3. Omit for top deliverables across all categories.',
        },
        limit: { type: 'number', minimum: 1, maximum: 10 },
        lat: { type: 'number', description: 'User latitude — only when their location is known this turn.' },
        lon: { type: 'number', description: 'User longitude.' },
      },
      required: [],
    },
  },
  {
    name: 'search_products',
    kind: 'data_query',
    executor: 'proxy',
    progressVisible: true,
    idempotency: 'read_only',
    parallelism: 'serialize_by_run',
    description:
      'Search for products by category, price range, score, and other filters. ' +
      'Results are executed by the RealDose proxy against the llm_products view. ' +
      'Use show_product_recommendations after this. ' +
      'Results carry no prices. Call get_prices with the product IDs for prices.',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: [...KYALOON_CATEGORIES],
          description: 'Category slug. Must be one of the supported Kyaloon categories.',
        },
        stated_use: { type: 'string' },
        max_price: { type: 'number', minimum: 0, description: 'Filter on the last known price in INR. Results carry no prices.' },
        min_price: { type: 'number', minimum: 0, description: 'Filter on the last known price in INR. Results carry no prices.' },
        min_score: { type: 'number', minimum: 1, maximum: 5 },
        third_party_tested: { type: 'boolean' },
        origin_country: { type: 'string' },
        form: {
          type: 'string',
          description: 'Fuzzy physical form filter. Examples: powder, capsule, tablet, gummy, softgel.',
        },
        sort: {
          type: 'string',
          enum: [...PRODUCT_SORT_KEYS],
          description:
            'Sort order for results. price_asc and value apply a default quality floor ' +
            '(final_score >= 3, reported back as score_floor) so cheap-but-bad products ' +
            'never lead a price answer; pass min_score explicitly to override it.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
    },
  },
  {
    name: 'get_product_detail',
    kind: 'data_query',
    executor: 'proxy',
    progressVisible: true,
    idempotency: 'read_only',
    parallelism: 'serialize_by_run',
    description:
      'Get full details and evaluation data for a specific product ID. ' +
      'It carries no prices. Call get_prices for prices.',
    inputSchema: {
      type: 'object',
      properties: { product_id: { type: 'string', minLength: 1 } },
      required: ['product_id'],
    },
  },
  {
    name: 'compare_products',
    kind: 'data_query',
    executor: 'proxy',
    progressVisible: true,
    idempotency: 'read_only',
    parallelism: 'serialize_by_run',
    description:
      'Retrieve data to compare multiple products by their IDs. Multi product comparison should ' +
      'use the comparison tool instead of get_product_detail. Use show_product_comparison to display the results. ' +
      'It carries no prices. Call get_prices for prices.',
    inputSchema: {
      type: 'object',
      properties: {
        product_ids: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 2,
          maxItems: 5,
          description: 'Array of 2-5 product IDs to compare.',
        },
      },
      required: ['product_ids'],
    },
  },
  {
    name: 'get_prices',
    kind: 'data_query',
    executor: 'proxy',
    progressVisible: true,
    idempotency: 'read_only',
    parallelism: 'serialize_by_run',
    description:
      'Get the current store prices of 1 to 20 products, per pack and per store listing. ' +
      'The RealDose proxy executes this tool. ' +
      'A price stays fresh for 12 hours. The proxy fetches an older price again during the call. ' +
      'The tools search_products, get_product_detail, compare_products, and recommend_stack return no prices. ' +
      'Call get_prices before you state a price, a cheapest store, or a pack to buy. ' +
      'Each offer has a `status` and a `freshness`. ' +
      'A `status` of `ok` means that the store has a price now. ' +
      'A `status` of `no_data` means that the store has no price now, and `priceInr` is the last known price or null. ' +
      'A `status` of `not_tracked` means that we have no price source for that store. ' +
      'A `status` of `no_identity` means that we cannot identify that listing. ' +
      'A `freshness` of `fresh` means that the price comes from the cache and is less than 12 hours old. ' +
      'A `freshness` of `refreshed` means that the proxy fetched the price in this call. ' +
      'A `freshness` of `stale` means that the fetch failed, so the price is older than 12 hours. ' +
      'A `freshness` of `none` means that we never had a price for that listing. ' +
      'State a price as current only when `status` is `ok` and `freshness` is `fresh` or `refreshed`. ' +
      'For an `ok` offer with `freshness` `stale`, give the price with its age. ' +
      'The `pricedAt` of an offer is the time of its price. ' +
      'For an `ok` offer with `inStock` null, say that the store does not report stock. ' +
      'The `lowestPriceInr` of a pack is its lowest current price, among the offers that the stores ' +
      'do not report as out of stock.',
    inputSchema: {
      type: 'object',
      properties: {
        product_ids: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          maxItems: 20,
          description:
            'Product IDs from a prior search_products, get_product_detail, compare_products, ' +
            'recommend_stack, or qc_deliverable_products result.',
        },
        pack_id: {
          type: 'string',
          minLength: 1,
          description: 'Optional pack ID from a prior get_prices result. When set, only the offers of that pack return.',
        },
      },
      required: ['product_ids'],
    },
  },
];

// --- frontend display tools ---

const FRONTEND_DISPLAY_SPECS: CapabilityDefinition[] = [
  {
    name: 'render_products',
    kind: 'display_effect',
    executor: 'frontend',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description:
      'Show one or more products as cards. Emit product IDs (from a prior search_products ' +
      'or get_product_detail result) plus a one-line `verdict` each; the frontend fetches the ' +
      'card data — never inline product objects. Use `layout` only to force a view (default ' +
      'auto: 1 product = detail, 2-3 = side-by-side). Use `highlights` only for a single-product ' +
      'detail card. The tool call IS the product UI — never list products in prose.',
    inputSchema: {
      type: 'object',
      properties: {
        heading: { type: 'string', description: 'Short headline shown above the cards.' },
        products: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1, description: 'Product UUID from a prior search/detail result.' },
              verdict: { type: 'string', description: 'One-line advisor note for this product.' },
              highlights: {
                type: 'array',
                minItems: 1,
                maxItems: 4,
                description: 'Detail-card emphasis (single-product detail only).',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    note: { type: 'string' },
                    score: { type: 'number' },
                    max: { type: 'number' },
                    value: { type: 'string' },
                  },
                  required: ['label', 'note'],
                },
              },
            },
            required: ['id'],
          },
        },
        layout: {
          type: 'string',
          enum: ['auto', 'stack', 'detail', 'compare'],
          description: 'Layout hint; default auto.',
        },
        note: { type: 'string', description: 'Optional closing line.' },
      },
      required: ['products'],
    },
  },
  {
    name: 'show_product_recommendations',
    kind: 'display_effect',
    executor: 'frontend',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description:
      'Display product recommendations as cards with buy CTAs. Emit only product IDs from a prior search_products result plus one-line verdicts; the RealDose frontend fetches card data.',
    inputSchema: {
      type: 'object',
      properties: {
        heading: { type: 'string' },
        products: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, verdict: { type: 'string' } },
            required: ['id', 'verdict'],
          },
          minItems: 1,
          maxItems: 3,
        },
        reasoning: { type: 'string' },
      },
      required: ['heading', 'products', 'reasoning'],
    },
  },
  {
    name: 'show_product_detail',
    kind: 'display_effect',
    executor: 'frontend',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description:
      'Render an inline evaluation card with score bars for a specific product. Emit only the product ID plus curated highlights; the RealDose frontend fetches the full product.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Product UUID from a prior search_products or get_product_detail result.' },
        highlights: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              score: { type: 'number' },
              max: { type: 'number' },
              value: { type: 'string' },
              note: { type: 'string' },
            },
            required: ['label', 'note'],
          },
          minItems: 1,
          maxItems: 4,
        },
        answer_context: { type: 'string' },
      },
      required: ['id', 'highlights'],
    },
  },
  {
    name: 'show_product_comparison',
    kind: 'display_effect',
    executor: 'frontend',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description: 'Display a side-by-side comparison of multiple products. Should be used instead of making a table.',
    inputSchema: {
      type: 'object',
      properties: {
        products: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              rubric_version: {
                type: 'string',
                description: "Scale of final_score: 'v3' is out of 10, anything else is out of 5. Copy it from the compare_products row; never convert the number.",
              },
            },
            // Required, not merely declared: the model drops optional fields it judges
            // uninteresting, and a dropped rubric_version draws a v3 8.6 as 8.6 out of 5
            // in ChatProductComparison.tsx. Mirrors RealDose api PR #349.
            required: ['rubric_version'],
          },
          description: 'Array of product data objects to compare',
        },
        verdict: { type: 'string' },
      },
      required: ['products', 'verdict'],
    },
  },
  {
    name: 'show_supplement_suggestions',
    kind: 'display_effect',
    executor: 'frontend',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description: 'Display category-level fallback supplement suggestions.',
    inputSchema: {
      type: 'object',
      properties: {
        supplements: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Key-value pairs of supplement slugs to explanations',
        },
      },
      required: ['supplements'],
    },
  },
  {
    name: 'show_multiple_choice_questions',
    kind: 'human_input',
    executor: 'frontend',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description:
      'Ask the user focused questions when their answer would sharpen, narrow, or ' +
      'safety-gate your response — clarifying a broad ask, narrowing a crowded ' +
      'category, gating a safety-relevant recommendation, planning a budget stack, ' +
      'or confirming an inferred profile fact. The tool call IS the question UI: ' +
      'never also ask in prose. Pauses the turn until the user answers. ' +
      'Set `multi_select: true` to allow more than one choice. ' +
      'Result: `{ answers: [{ question_text: string, selected: string[] }] }`.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short headline shown above the question card.' },
        questions: {
          type: 'array',
          description: 'A list of multiple-choice questions to display.',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              question_text: { type: 'string', description: 'The text of the question being asked.' },
              options: {
                type: 'array',
                description: 'The available choices for the question.',
                items: { type: 'string' },
              },
              multi_select: {
                type: 'boolean',
                description: 'If true, user can select multiple options. Defaults to false (single-select).',
              },
            },
            required: ['question_text', 'options'],
          },
        },
      },
      required: ['title', 'questions'],
    },
  },
];

export const CAPABILITY_DEFINITIONS: CapabilityDefinition[] = [
  ...CHAT_STATE_SPECS,
  ...USER_PROFILE_SPECS,
  ...KNOWLEDGE_SPECS,
  ...FRONTEND_SEARCH_SPECS,
  ...FRONTEND_DISPLAY_SPECS,
];

function stripCapabilityMetadata(definition: CapabilityDefinition): ToolSpec {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
  };
}

function isModelVisibleTool(definition: CapabilityDefinition): boolean {
  return definition.kind !== 'context_read';
}

export const TOOL_SPECS: ToolSpec[] = CAPABILITY_DEFINITIONS
  .filter(isModelVisibleTool)
  .map(stripCapabilityMetadata);

export const INTERNAL_TOOL_NAMES: ReadonlySet<string> = new Set(
  CAPABILITY_DEFINITIONS
    .filter((definition) => definition.executor !== 'proxy' && definition.executor !== 'frontend')
    .map((definition) => definition.name),
);

export const PROXY_DATA_TOOL_NAMES: ReadonlySet<string> = new Set(
  CAPABILITY_DEFINITIONS
    .filter((definition) => definition.kind === 'data_query' && definition.executor === 'proxy')
    .map((definition) => definition.name),
);

export const DISPLAY_EFFECT_TOOL_NAMES: ReadonlySet<string> = new Set(
  CAPABILITY_DEFINITIONS
    .filter((definition) => definition.kind === 'display_effect')
    .map((definition) => definition.name),
);

export const HUMAN_INPUT_TOOL_NAMES: ReadonlySet<string> = new Set(
  CAPABILITY_DEFINITIONS
    .filter((definition) => definition.kind === 'human_input')
    .map((definition) => definition.name),
);

export const FRONTEND_TOOL_NAMES: ReadonlySet<string> = new Set(
  CAPABILITY_DEFINITIONS
    .filter((definition) => definition.executor === 'proxy' || definition.executor === 'frontend')
    .map((definition) => definition.name),
);

const CAPABILITY_BY_NAME: ReadonlyMap<string, CapabilityDefinition> = new Map(
  CAPABILITY_DEFINITIONS.map((definition) => [definition.name, definition]),
);

export function isInternalTool(name: string): boolean {
  return INTERNAL_TOOL_NAMES.has(name);
}

export function getCapabilityDefinition(name: string): CapabilityDefinition | undefined {
  return CAPABILITY_BY_NAME.get(name);
}

export function isProxyDataTool(name: string): boolean {
  return PROXY_DATA_TOOL_NAMES.has(name);
}

export function isDisplayEffectTool(name: string): boolean {
  return DISPLAY_EFFECT_TOOL_NAMES.has(name);
}

export function isHumanInputTool(name: string): boolean {
  return HUMAN_INPUT_TOOL_NAMES.has(name);
}

export function snapshotCapabilities(
  options: CapabilitySnapshotOptions = {},
): CapabilitySnapshot {
  const disabled = new Set(options.disabledTools ?? []);
  const definitions = CAPABILITY_DEFINITIONS.filter((definition) => !disabled.has(definition.name));
  const names = definitions.map((definition) => definition.name);

  return {
    definitions,
    tools: definitions.map(stripCapabilityMetadata),
    toolNames: new Set(names),
    capabilitySetHash: names.join('|'),
    disabledToolNames: disabled,
  };
}
