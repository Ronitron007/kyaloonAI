import { logEvent } from './log';
// Per-tool routing switch (spec 2026-10-03 §14.2). KV_CONFIG key
// `tool_routes` holds JSON, read once per runTurn:
//   worker   — the tool runs in the Worker (catalog and answer-engine tools only)
//   http     — the tool runs on RealDose /internal/chat-tools/<tool>
//   disabled — the tool leaves the model's tool list for the turn
//              (get_buy_targets: every buying tool and the buying section)
// A missing key, or a bad entry, falls back to the defaults below.
// When get_category_context, find_products and publish_answer are all worker, the answer engine is
// on: the old product path leaves the tool list, and the prompt gets its product search section.

export type ToolRoute = 'worker' | 'http' | 'disabled';
export type ToolRoutes = Readonly<Record<string, ToolRoute>>;

export const TOOL_ROUTES_KEY = 'tool_routes';

const CATALOG_ROUTABLE = ['search_products', 'get_product_detail', 'compare_products'] as const;
const EXTERNAL_ROUTABLE = ['recommend_stack', 'qc_deliverable_products', 'get_prices', 'get_buy_targets'] as const;
// RealDose design 2026-10-21-find-products-mvp, `mvp.wiring` (the switch): one group, off by default.
// The three tools are on only when each of the three routes is worker. With no KV entry, a bad entry,
// a group that is partly on or a failed read, all three stay off.
export const ANSWER_ROUTABLE = ['get_category_context', 'find_products', 'publish_answer'] as const;

const ALLOWED: Readonly<Record<string, readonly ToolRoute[]>> = {
  ...Object.fromEntries(CATALOG_ROUTABLE.map((tool) => [tool, ['worker', 'http', 'disabled'] as const])),
  ...Object.fromEntries(EXTERNAL_ROUTABLE.map((tool) => [tool, ['http', 'disabled'] as const])),
  ...Object.fromEntries(ANSWER_ROUTABLE.map((tool) => [tool, ['worker', 'disabled'] as const])),
};

export const DEFAULT_TOOL_ROUTES: ToolRoutes = {
  ...Object.fromEntries(CATALOG_ROUTABLE.map((tool) => [tool, 'worker' as const])),
  ...Object.fromEntries(EXTERNAL_ROUTABLE.map((tool) => [tool, 'http' as const])),
  ...Object.fromEntries(ANSWER_ROUTABLE.map((tool) => [tool, 'disabled' as const])),
};

export function parseToolRoutes(raw: string | null): { routes: ToolRoutes; problems: string[] } {
  if (raw === null) return { routes: DEFAULT_TOOL_ROUTES, problems: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { routes: DEFAULT_TOOL_ROUTES, problems: ['tool_routes is not valid JSON'] };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { routes: DEFAULT_TOOL_ROUTES, problems: ['tool_routes is not a JSON object'] };
  }

  const routes: Record<string, ToolRoute> = { ...DEFAULT_TOOL_ROUTES };
  const problems: string[] = [];
  for (const [tool, value] of Object.entries(parsed)) {
    const allowed = ALLOWED[tool];
    if (allowed === undefined) continue;
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) {
      routes[tool] = value as ToolRoute;
    } else {
      problems.push(`${tool}: ${JSON.stringify(value)} is not one of ${allowed.join(', ')}`);
    }
  }
  const on = ANSWER_ROUTABLE.filter((tool) => routes[tool] === 'worker').length;
  if (on > 0 && on < ANSWER_ROUTABLE.length) problems.push(`${on} of the ${ANSWER_ROUTABLE.length} answer-engine routes are worker. The group needs all of them.`);
  return { routes, problems };
}

export async function loadToolRoutes(kv: KVNamespace): Promise<ToolRoutes> {
  let raw: string | null;
  try {
    raw = await kv.get(TOOL_ROUTES_KEY);
  } catch {
    logEvent('tool_routes_read_failed', { code: 'kv_read_failed' });
    return DEFAULT_TOOL_ROUTES;
  }

  const { routes, problems } = parseToolRoutes(raw);
  if (problems.length > 0) {
    logEvent('tool_routes_invalid', { count: problems.length });
  }
  return routes;
}

/**
 * RealDose design 2026-10-21-find-products-mvp, `mvp.wiring` (the old product path): these tools leave the
 * tool list of a turn when answerToolsOn is true. The design names the first three. The two other product
 * display tools leave too, so that publish_answer is the only product card of such a turn
 * (review_wiring.detail_compare_path).
 */
export const OLD_PRODUCT_PATH = ['search_products', 'render_products', 'show_product_recommendations', 'show_product_detail', 'show_product_comparison'] as const;

/** `get_buy_targets: disabled` switches off the whole buying surface: every buying tool and the buying section. */
export function buyingSwitchedOff(routes: ToolRoutes): boolean {
  return routes['get_buy_targets'] === 'disabled';
}

/** The answer-engine tools switch as one group: on only when each of their routes is worker. */
export function answerToolsOn(routes: ToolRoutes): boolean {
  return ANSWER_ROUTABLE.every((tool) => routes[tool] === 'worker');
}

const isAnswerRoute = (tool: string) => (ANSWER_ROUTABLE as readonly string[]).includes(tool);

export function disabledTools(routes: ToolRoutes): string[] {
  const off = Object.entries(routes)
    .filter(([tool, route]) => route === 'disabled' && !isAnswerRoute(tool))
    .map(([tool]) => tool);
  return answerToolsOn(routes) ? off : [...off, ...ANSWER_ROUTABLE];
}
