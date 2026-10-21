// Dispatch for the data tools (spec 2026-10-03 §3.2). Catalog tools read
// Supabase through Hyperdrive in the Worker. External tools, and catalog tools
// that tool_routes sends to `http`, call the RealDose API. Every failure
// becomes one ToolCallError with friendly text for the model.

import { BuyTargets } from '../agent-contracts';
import { CatalogQueryError, type CatalogDb } from '../catalog/db';
import { compareProducts } from '../catalog/compare_products';
import { getProductDetail } from '../catalog/get_product_detail';
import { searchProducts } from '../catalog/search_products';
import type { ShapeOptions } from '../catalog/shaping';
import type { CatalogToolDeps } from '../catalog/tool_deps';
import {
  ToolCallError,
  callRealDoseTool,
  friendlyToolError,
  type RealDoseClientConfig,
} from '../realdose_api/client';
import { isLocationTool } from './location';
import type { ToolRoutes } from './tool_routes';
import type { ContentBlock, ToolUseBlock } from './translator';

export interface ServerToolDeps {
  routes: ToolRoutes;
  openCatalogDb: () => CatalogDb;
  realdose: RealDoseClientConfig;
  shape: ShapeOptions;
}

export interface ServerToolCallCtx {
  user_id: string;
  chat_id: string;
  turn_id: string;
}

export type ServerToolExecutor = 'catalog_db' | 'realdose_api';

export interface ServerToolResult {
  result: object | string;
  executor: ServerToolExecutor;
  httpStatus?: number;
}

type CatalogTool = (input: Record<string, unknown>, deps: CatalogToolDeps) => Promise<object>;

const CATALOG_TOOLS: Readonly<Record<string, CatalogTool>> = {
  search_products: searchProducts,
  get_product_detail: getProductDetail,
  compare_products: compareProducts,
};

export function serverToolExecutor(name: string, routes: ToolRoutes): ServerToolExecutor {
  return CATALOG_TOOLS[name] !== undefined && routes[name] !== 'http' ? 'catalog_db' : 'realdose_api';
}

/** Opens one catalog connection for one tool call and closes it. A failure becomes one ToolCallError with friendly text. */
export async function withCatalogDb<T>(tool: string, deps: Pick<ServerToolDeps, 'openCatalogDb'>, work: (db: CatalogDb) => Promise<T>): Promise<T> {
  const friendly = friendlyToolError(tool);
  const db = deps.openCatalogDb();
  try {
    return await work(db);
  } catch (err) {
    if (err instanceof CatalogQueryError) throw new ToolCallError(err.kind, friendly, err.message);
    throw new ToolCallError('internal_error', friendly, err instanceof Error ? err.message : String(err));
  } finally {
    await db.close();
  }
}

function runCatalogTool(tool: CatalogTool, block: ToolUseBlock, deps: ServerToolDeps): Promise<object> {
  return withCatalogDb(block.name, deps, (db) => tool(block.input as Record<string, unknown>, { db, shape: deps.shape }));
}

export async function dispatchServerTool(
  block: ToolUseBlock,
  ctx: ServerToolCallCtx,
  deps: ServerToolDeps,
): Promise<ServerToolResult> {
  if (deps.routes[block.name] === 'disabled') {
    throw new ToolCallError('disabled', friendlyToolError(block.name), `${block.name} is disabled by tool_routes`);
  }

  const catalogTool = CATALOG_TOOLS[block.name];
  if (catalogTool !== undefined && serverToolExecutor(block.name, deps.routes) === 'catalog_db') {
    return { result: await runCatalogTool(catalogTool, block, deps), executor: 'catalog_db' };
  }

  const { result, httpStatus } = await callRealDoseTool(
    block.name,
    block.input,
    { ...ctx, tool_use_id: block.id },
    deps.realdose,
  );
  return {
    result: block.name === 'get_buy_targets' ? checkedBuyTargets(result) : typeof result === 'string' ? result : (result as object),
    executor: 'realdose_api',
    httpStatus,
  };
}

const INVALID_BUY_TARGETS = 'The store lookup gave a result that the agent cannot use. Do not start a purchase. Tell the user that the agent cannot buy this product now.';

function checkedBuyTargets(result: unknown): BuyTargets {
  const parsed = BuyTargets.safeParse(result);
  if (!parsed.success) throw new ToolCallError('bad_response', INVALID_BUY_TARGETS, 'get_buy_targets result failed BuyTargets', 200);
  return parsed.data;
}

// The stored transcript gets lat/lon = null. Dispatch keeps the in-memory original.
export function redactPersistedToolInputs(blocks: ContentBlock[]): ContentBlock[] {
  return blocks.map((block) => {
    if (block.type !== 'tool_use' || !isLocationTool(block.name)) return block;
    if (block.input === null || typeof block.input !== 'object') return block;
    const input = block.input as Record<string, unknown>;
    if (!('lat' in input) && !('lon' in input)) return block;
    return {
      ...block,
      input: {
        ...input,
        ...('lat' in input ? { lat: null } : {}),
        ...('lon' in input ? { lon: null } : {}),
      },
    };
  });
}
