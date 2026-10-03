// Client for the RealDose internal chat-tool routes (spec 2026-10-03 §8).
// The external tools (recommend_stack, qc_deliverable_products, get_prices)
// keep their engines on Railway, and the Worker calls
// POST /internal/chat-tools/<tool> with an HMAC over the raw body. The catalog
// tools use the same routes only while tool_routes says `http` (soak rollback).
// Each tool_use_id is sent once: no retries (§8.5).

export type ToolOutcome =
  | 'ok'
  | 'bad_input'
  | 'rate_limited'
  | 'auth_failed'
  | 'unknown_tool'
  | 'api_5xx'
  | 'unexpected_status'
  | 'bad_response'
  | 'network'
  | 'timeout'
  | 'db_error'
  | 'internal_error'
  | 'disabled';

// One failed server-side tool call. `modelText` is what the model reads in its
// tool_result. `message` is for logs only.
export class ToolCallError extends Error {
  readonly outcome: ToolOutcome;
  readonly modelText: string;
  readonly httpStatus: number | undefined;

  constructor(outcome: ToolOutcome, modelText: string, message: string, httpStatus?: number) {
    super(message);
    this.name = 'ToolCallError';
    this.outcome = outcome;
    this.modelText = modelText;
    this.httpStatus = httpStatus;
  }
}

const PRODUCT_SEARCH_UNAVAILABLE = 'Product search temporarily unavailable';

export const FRIENDLY_TOOL_ERROR: Readonly<Record<string, string>> = {
  search_products: PRODUCT_SEARCH_UNAVAILABLE,
  get_product_detail: PRODUCT_SEARCH_UNAVAILABLE,
  compare_products: PRODUCT_SEARCH_UNAVAILABLE,
  recommend_stack: 'Stack builder temporarily unavailable',
  qc_deliverable_products: 'Quick-delivery check temporarily unavailable',
  get_prices: 'Price lookup temporarily unavailable',
};

const TOOL_PHRASE: Readonly<Record<string, string>> = {
  search_products: 'product search',
  get_product_detail: 'product search',
  compare_products: 'product search',
  recommend_stack: 'stack builder',
  qc_deliverable_products: 'quick-delivery check',
  get_prices: 'price lookup',
};

export const HTTP_TOOL_TIMEOUT_MS: Readonly<Record<string, number>> = {
  recommend_stack: 10_000,
  get_prices: 8_000,
  qc_deliverable_products: 20_000,
  search_products: 8_000,
  get_product_detail: 8_000,
  compare_products: 8_000,
};

const DEFAULT_TIMEOUT_MS = 8_000;

export function friendlyToolError(tool: string): string {
  return FRIENDLY_TOOL_ERROR[tool] ?? 'Tool temporarily unavailable';
}

export interface RealDoseCallContext {
  user_id: string;
  chat_id: string;
  turn_id: string;
  tool_use_id: string;
}

export interface RealDoseClientConfig {
  baseUrl: string;
  secret: string;
  fetch: typeof fetch;
  now: () => number;
  // Tests only. Production uses HTTP_TOOL_TIMEOUT_MS.
  timeoutMs?: number;
}

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

// Signing string: v1\n<ts>\nPOST\n<path>\n<hex sha256(raw body)>.
export async function signChatToolRequest(secret: string, ts: string, path: string, rawBody: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signingString = ['v1', ts, 'POST', path, await sha256Hex(rawBody)].join('\n');
  return `v1=${toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(signingString)))}`;
}

function statusOutcome(status: number): ToolOutcome {
  if (status === 400) return 'bad_input';
  if (status === 401) return 'auth_failed';
  if (status === 404) return 'unknown_tool';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'api_5xx';
  return 'unexpected_status';
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

function errorField(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object' || !('error' in body)) return undefined;
  const value = (body as { error: unknown }).error;
  return typeof value === 'string' ? value : undefined;
}

export async function callRealDoseTool(
  tool: string,
  input: object,
  context: RealDoseCallContext,
  config: RealDoseClientConfig,
): Promise<{ result: unknown; httpStatus: number }> {
  const friendly = friendlyToolError(tool);
  if (config.secret.trim() === '') {
    throw new ToolCallError('auth_failed', friendly, 'CHAT_TOOLS_HMAC_SECRET is not set');
  }

  let url: URL;
  try {
    url = new URL(`/internal/chat-tools/${tool}`, config.baseUrl);
  } catch {
    throw new ToolCallError('network', friendly, 'REALDOSE_API_URL is not a valid URL');
  }

  const body = JSON.stringify({ input, context });
  const ts = String(config.now());
  const signature = await signChatToolRequest(config.secret, ts, url.pathname, body);
  const signal = AbortSignal.timeout(config.timeoutMs ?? HTTP_TOOL_TIMEOUT_MS[tool] ?? DEFAULT_TIMEOUT_MS);

  let res: Response;
  try {
    res = await config.fetch(url.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kyaloon-ts': ts,
        'x-kyaloon-signature': signature,
        'idempotency-key': context.tool_use_id,
      },
      body,
      // A wrong URL must never forward a signed request to another host.
      redirect: 'manual',
      signal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ToolCallError(signal.aborted ? 'timeout' : 'network', friendly, message);
  }

  if (res.status === 200) {
    const parsed = await readJson(res);
    if (parsed !== null && typeof parsed === 'object' && 'result' in parsed) {
      return { result: (parsed as { result: unknown }).result, httpStatus: 200 };
    }
    throw new ToolCallError('bad_response', friendly, 'HTTP 200 without a result', 200);
  }

  const outcome = statusOutcome(res.status);
  const apiError = errorField(await readJson(res));
  if (outcome === 'bad_input') {
    // Our own API's message about the input. Safe to show the model.
    const modelText = apiError !== undefined ? `Invalid input: ${apiError}` : 'Invalid input';
    throw new ToolCallError(outcome, modelText, `HTTP 400: ${apiError ?? ''}`, 400);
  }
  if (outcome === 'rate_limited') {
    const phrase = TOOL_PHRASE[tool] ?? 'tool';
    throw new ToolCallError(outcome, `Too many ${phrase} requests right now. Try again in a minute.`, 'HTTP 429', 429);
  }
  throw new ToolCallError(outcome, friendly, `HTTP ${res.status}: ${apiError ?? ''}`, res.status);
}
