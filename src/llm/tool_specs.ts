// TS port of all 15 tool specs.
// Sources: utils/{chat_state,user_profile}.py + stages/orchestration/{frontend_tools,knowledge_tools}.py.
// Keep schemas verbatim from Python; only structural shape changed for TS.

import {
  KYALOON_CATEGORIES, SUPPLEMENT_FORMS, PRODUCT_SORT_KEYS,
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

// --- chat_state tools ---

const CHAT_STATE_SPECS: ToolSpec[] = [
  {
    name: 'get_chat_state',
    description: 'Read the current chat-scoped state (slots, asked questions, shown products).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_chat_state',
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

const USER_PROFILE_SPECS: ToolSpec[] = [
  {
    name: 'get_user_profile',
    description: 'Read the durable user profile (demographics, dietary, health, supplement history).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_user_profile',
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

const KNOWLEDGE_SPECS: ToolSpec[] = [
  {
    name: 'lookup_supplement_facts',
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
  {
    name: 'recommend_categories_from_goals',
    description:
      'Run the heavy ailment-classifier + matrix-scorer + per-supplement-RAG pipeline. ' +
      'Use for zero-knowledge users where you have a paragraph of goals/issues and need to ' +
      'surface 3 candidate supplement categories with justifications. Slow (~10s).',
    inputSchema: {
      type: 'object',
      properties: { goals_paragraph: { type: 'string' } },
      required: ['goals_paragraph'],
    },
  },
];

// --- frontend search tools ---

const FRONTEND_SEARCH_SPECS: ToolSpec[] = [
  {
    name: 'search_products',
    description:
      'Search for products by category, price range, score, and other filters. ' +
      'Use show_product_recommendations after this.',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: [...KYALOON_CATEGORIES],
          description: 'Category slug. Must be one of the supported Kyaloon categories.',
        },
        stated_use: { type: 'string' },
        max_price: { type: 'number', minimum: 0 },
        min_price: { type: 'number', minimum: 0 },
        min_score: { type: 'number', minimum: 0, maximum: 10 },
        third_party_tested: { type: 'boolean' },
        origin_country: { type: 'string' },
        form: {
          type: 'string',
          enum: [...SUPPLEMENT_FORMS],
          description: 'Physical form of the supplement.',
        },
        sort: {
          type: 'string',
          enum: [...PRODUCT_SORT_KEYS],
          description: 'Sort order for results.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
    },
  },
  {
    name: 'get_product_detail',
    description: 'Get full details and evaluation data for a specific product ID.',
    inputSchema: {
      type: 'object',
      properties: { product_id: { type: 'string', minLength: 1 } },
      required: ['product_id'],
    },
  },
  {
    name: 'compare_products',
    description:
      'Retrieve data to compare multiple products by their IDs. Multi product comparison should ' +
      'use the comparison tool instead of get_product_detail. Use show_product_comparison to display the results.',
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
];

// --- frontend display tools ---

const FRONTEND_DISPLAY_SPECS: ToolSpec[] = [
  {
    name: 'show_product_recommendations',
    description: 'Display product recommendations as cards with buy CTAs. Generally should be used after searching.',
    inputSchema: {
      type: 'object',
      properties: {
        heading: { type: 'string' },
        products: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, verdict: { type: 'string' } },
            required: ['id'],
          },
        },
        reasoning: { type: 'string' },
      },
      required: ['products'],
    },
  },
  {
    name: 'show_product_detail',
    description: 'Render an inline evaluation card with score bars for a specific product.',
    inputSchema: {
      type: 'object',
      properties: {
        product: { type: 'object', description: 'The product data object' },
        highlights: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              score: { type: 'number' },
              note: { type: 'string' },
            },
            required: ['label', 'score'],
          },
        },
        answer_context: { type: 'string' },
      },
      required: ['product', 'highlights'],
    },
  },
  {
    name: 'show_product_comparison',
    description: 'Display a side-by-side comparison of multiple products. Should be used instead of making a table.',
    inputSchema: {
      type: 'object',
      properties: {
        products: {
          type: 'array',
          items: { type: 'object' },
          description: 'Array of product data objects to compare',
        },
        verdict: { type: 'string' },
      },
      required: ['products'],
    },
  },
  {
    name: 'show_supplement_suggestions',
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
    description:
      'Render one or more multiple-choice questions in the UI. ' +
      'Set `multi_select: true` on a question to allow the user to choose more than one option (defaults to false / single-select). ' +
      'User submission returns as a tool_result with shape `{ answers: [{ question_text: string, selected: string[] }] }` — ' +
      '`selected` is always a list, length 1 for single-select questions, length 0..N for multi-select.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional title for the questionnaire section.' },
        questions: {
          type: 'array',
          description: 'A list of multiple-choice questions to display.',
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
      required: ['questions'],
    },
  },
];

export const TOOL_SPECS: ToolSpec[] = [
  ...CHAT_STATE_SPECS,
  ...USER_PROFILE_SPECS,
  ...KNOWLEDGE_SPECS,
  ...FRONTEND_SEARCH_SPECS,
  ...FRONTEND_DISPLAY_SPECS,
];

export const INTERNAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'get_chat_state', 'update_chat_state',
  'get_user_profile', 'update_user_profile',
  'lookup_supplement_facts', 'lookup_safety', 'recommend_categories_from_goals',
]);

export const FRONTEND_TOOL_NAMES: ReadonlySet<string> = new Set([
  'search_products', 'get_product_detail', 'compare_products',
  'show_product_recommendations', 'show_product_detail', 'show_product_comparison',
  'show_supplement_suggestions', 'show_multiple_choice_questions',
]);

export function isInternalTool(name: string): boolean {
  return INTERNAL_TOOL_NAMES.has(name);
}
