// Spec 1 sections 5 and 10: admission for GET /v1/chat/ws, in the order of section 10.
import type { ChatAccessResult, CloneIntoResult } from '../durable-objects/chat';
import { buildDirectInternalRequest, type DirectAnnounce } from '../durable-objects/chat-direct';
import { supabaseTokenVerifier, type TokenVerifier } from './auth';
import { readDirectConfig, type DirectEnv } from './config';
import { directErrorResponse } from './http';
import { parseDirectUpgrade } from './request';

export interface DirectRouteEnv extends DirectEnv {
  CHAT_DO: Env['CHAT_DO'];
  DIRECT_IP_LIMITER: RateLimit;
  DIRECT_USER_LIMITER: RateLimit;
}

export interface DirectRouteDeps {
  verify?: TokenVerifier;
}

// Same RPC view of ChatDO as src/index.ts uses.
interface ChatAccessReader {
  getAccess(viewer_user_id: string): Promise<ChatAccessResult>;
  cloneInto(viewer_user_id: string): Promise<CloneIntoResult>;
}

export async function handleDirectChatWs(
  request: Request,
  env: DirectRouteEnv,
  deps: DirectRouteDeps = {},
): Promise<Response> {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const config = readDirectConfig(env);
  let chatId: string | null = null;
  let userId: string | null = null;

  // Spec 1 section 16: structured events only. No token, header or body.
  const finish = (response: Response, code: string): Response => {
    console.log(JSON.stringify({
      event: 'direct_ws_admission',
      request_id: requestId,
      status: response.status,
      code,
      chat_id: chatId,
      user_id: userId,
      duration_ms: Date.now() - started,
    }));
    return response;
  };
  const refuse = (status: number, code: string, message: string, retryable: boolean, headers: Record<string, string> = {}) =>
    finish(directErrorResponse(status, code, message, retryable, headers, requestId), code);

  // 1. Cheap checks.
  const shape = parseDirectUpgrade(request, config);
  if (!shape.ok) return refuse(shape.status, shape.code, shape.message, false);
  chatId = shape.chatId;

  // 2. The IP abuse limit, before any Supabase call. The key comes from Cloudflare, never from X-Forwarded-For.
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (!(await env.DIRECT_IP_LIMITER.limit({ key: `ip:${ip}` })).success) {
    return refuse(429, 'rate_limited', 'too many connection attempts', true, { 'Retry-After': '60' });
  }

  // 3. The rollout gate.
  if (!config.enabled) return refuse(503, 'direct_disabled', 'direct chat is off', true);
  if (!config.supabase.ok) {
    console.error(JSON.stringify({ event: 'direct_ws_config_error', reason: config.supabase.reason }));
    return refuse(503, 'config_error', 'direct chat is not set up', true);
  }

  // 4. The token and the auth server.
  const verify = deps.verify ?? supabaseTokenVerifier(config.supabase.value);
  const verified = await verify(shape.token);
  if (!verified.ok) {
    if (verified.kind === 'unavailable') return refuse(503, 'auth_unavailable', 'the auth server is not available', true);
    if (verified.kind === 'expired') return refuse(401, 'auth_expired', 'refresh the session', true);
    return refuse(401, 'auth_invalid', 'sign in again', false);
  }
  const principal = verified.principal;
  userId = principal.user_id;

  // 5. The user limit, keyed by the verified user. It is not the turn quota.
  if (!(await env.DIRECT_USER_LIMITER.limit({ key: `user:${principal.user_id}` })).success) {
    return refuse(429, 'rate_limited', 'too many connection attempts', true, { 'Retry-After': '60' });
  }

  // 6. Chat access. A private chat of another user and an unknown chat give the same 404.
  const source = env.CHAT_DO.get(env.CHAT_DO.idFromName(shape.chatId)) as unknown as ChatAccessReader;
  const access = await source.getAccess(principal.user_id);
  if (access.kind === 'private') return refuse(404, 'chat_not_found', 'chat not found', false);
  let targetChatId = shape.chatId;
  let announce: DirectAnnounce | null = null;
  if (access.kind === 'shared_temp') {
    // The verified user owns the fork. The old proxy fork-and-swap does not come back.
    const cloned = await source.cloneInto(principal.user_id);
    if (!cloned.ok) return refuse(404, 'chat_not_found', 'chat not found', false);
    targetChatId = cloned.chat_id;
    announce = { title: cloned.title };
  }
  chatId = targetChatId;
  const target = env.CHAT_DO.get(env.CHAT_DO.idFromName(targetChatId));
  const response = await target.fetch(buildDirectInternalRequest(targetChatId, principal, announce, request));
  return finish(response, response.status === 101 ? 'accepted' : 'refused_by_chat');
}
