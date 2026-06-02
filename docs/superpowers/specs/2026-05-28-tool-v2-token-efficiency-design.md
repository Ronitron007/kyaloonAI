# Tool V2 Token Efficiency Design

## Goal

Reduce model-visible tool schema and tool-result token cost without weakening product quality or UI fidelity.

## Principles

- Keep v1 tool names working until the Worker and RealDose clients are deployed together.
- Prefer compact IDs, short verdicts, and match reasons over full product rows.
- Separate data tools from render tools: data tools return evidence to the model; render tools should mostly pass stable IDs and tiny UI copy.
- Do not put unavailable tools in the system prompt. Prompt capability text must be generated from the same registry snapshot as `tools`.

## Proposed V2 Tools

### `ask_choices`

Replacement target for `show_multiple_choice_questions`.

Input:

```ts
{
  title?: string;
  questions: Array<{
    text: string;
    options: string[];
    multi?: boolean;
  }>;
}
```

Notes:
- Alias to the existing frontend MCQ renderer during migration.
- Shorter names save prompt/schema/result tokens.
- Tool description must say: "Use instead of asking choices in prose. The tool call is the question UI."

### `find_products`

Replacement target for `search_products`.

Input:

```ts
{
  q?: string;
  cats?: string[];
  brands?: string[];
  exclude_brands?: string[];
  tags_any?: string[];
  tags_all?: string[];
  keywords_any?: string[];
  max_price?: number;
  min_price?: number;
  min_score?: number;
  third_party_tested?: boolean;
  form?: string;
  sort?: 'score' | 'value' | 'price_asc' | 'price_desc';
  limit?: number;
}
```

Output:

```ts
{
  products: Array<{
    id: string;
    name: string;
    brand: string;
    cat: string;
    price?: number;
    score?: number;
    unit_price?: number;
    safety?: string;
    reasons?: string[];
  }>;
  total: number;
}
```

Notes:
- V1 `search_products` now supports most of this behavior under longer field names.
- V2 should use compact output aliases after the frontend/render tools no longer depend on full v1 row names.

### `inspect_products`

Replacement target for `get_product_detail` and `compare_products`.

Input:

```ts
{
  ids: string[];
  focus?: 'safety' | 'value' | 'quality' | 'ingredients' | 'overall';
}
```

Output:

```ts
{
  products: Array<{
    id: string;
    evidence: string[];
    concerns: string[];
    score?: number;
    safety?: string;
  }>;
}
```

Notes:
- One tool handles single-product detail and comparison.
- The executor should select only fields needed for the requested focus.

### `render_products`

Replacement target for `show_product_recommendations`, `show_product_detail`, and `show_product_comparison`.

Input:

```ts
{
  mode: 'recommend' | 'detail' | 'compare';
  title?: string;
  products: Array<{
    id: string;
    verdict?: string;
  }>;
}
```

Notes:
- Frontend fetches rich card data by ID.
- The model should not repeat product rows in prose.

## Migration Order

1. Add compatibility aliases in the Worker registry while preserving v1 names.
2. Teach RealDose proxy to map v2 aliases to existing frontend/data executors.
3. Add eval fixtures comparing v1/v2 token counts and tool choice quality.
4. Flip the prompt to prefer v2 aliases.
5. Remove v1 prompt exposure after deployed clients support v2.
