import { PROXY_SECRET_HEADER } from '../auth';
import type { DirectConfig } from './config';

/** Spec 1 section 5: the native WebSocket route. */
export const DIRECT_WS_PATH = '/v1/chat/ws';

const MAX_AUTHORIZATION_BYTES = 16 * 1024 + 'Bearer '.length;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FORK_ID = /^fork_[0-9a-f]{64}$/;
const BEARER_JWT = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** A UUID, or the id of a fork of a shared chat (forkChatId in src/sharing.ts). */
export function isDirectChatId(value: string): boolean {
  return UUID.test(value) || FORK_ID.test(value);
}

export interface DirectRequestError {
  ok: false;
  status: 400 | 401 | 403 | 404 | 426;
  code: string;
  message: string;
}

export type DirectUpgrade = { ok: true; chatId: string; token: string } | DirectRequestError;

function fail(status: DirectRequestError['status'], code: string, message: string): DirectRequestError {
  return { ok: false, status, code, message };
}

/**
 * Spec 1 section 10, step 1: checks that cost nothing, before any token work.
 * Identity never comes from the request. Only the verified token gives it.
 */
export function parseDirectUpgrade(request: Request, config: DirectConfig): DirectUpgrade {
  const url = new URL(request.url);
  if (!config.hosts.has(url.hostname.toLowerCase())) return fail(404, 'not_found', 'not found');
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return fail(426, 'upgrade_required', 'this route takes a websocket upgrade only');
  }
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'chat_id') return fail(400, 'invalid_request', 'the query takes chat_id only');
  const chatId = url.searchParams.get('chat_id') ?? '';
  if (!isDirectChatId(chatId)) return fail(400, 'invalid_request', 'chat_id is not valid');
  if (request.headers.has(PROXY_SECRET_HEADER)) {
    return fail(400, 'invalid_request', 'this route does not take the proxy secret');
  }
  const origin = request.headers.get('Origin');
  if (origin !== null && !config.origins.has(origin)) return fail(403, 'origin_not_allowed', 'origin not allowed');
  const authorization = request.headers.get('Authorization') ?? '';
  if (new TextEncoder().encode(authorization).length > MAX_AUTHORIZATION_BYTES) {
    return fail(401, 'auth_invalid', 'the credential is too large');
  }
  const token = BEARER_JWT.exec(authorization)?.[1];
  if (token === undefined) return fail(401, 'auth_invalid', 'one bearer token is required');
  return { ok: true, chatId, token };
}
