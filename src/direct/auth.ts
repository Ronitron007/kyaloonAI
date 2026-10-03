// Spec 1 section 4.2. The direct route checks the Supabase access token here.
// Public keys verify a token. They cannot make one, so this Worker holds no signing secret.
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { SupabaseAuthConfig } from './config';
import { isUuid } from './request';

export interface DirectPrincipal {
  user_id: string;
  session_id: string;
  /** Unix seconds, from the verified token. */
  expires_at: number;
}

export type UserLookup = { kind: 'user'; id: string } | { kind: 'invalid' } | { kind: 'unavailable' };

export type VerifyResult =
  | { ok: true; principal: DirectPrincipal }
  | { ok: false; kind: 'invalid' | 'expired' | 'unavailable'; reason: string };

export type TokenVerifier = (token: string) => Promise<VerifyResult>;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TokenVerifierDeps {
  getKey: JWTVerifyGetKey;
  lookupUser: (token: string) => Promise<UserLookup>;
  issuer: string;
  audience: string;
  algorithms: string[];
  now?: () => number;
}

const AUTH_TIMEOUT_MS = 5_000;
const JWKS_CACHE_MS = 600_000;
const JWKS_COOLDOWN_MS = 30_000;

function invalid(reason: string): VerifyResult {
  return { ok: false, kind: 'invalid', reason };
}

function unavailable(reason: string): VerifyResult {
  return { ok: false, kind: 'unavailable', reason };
}

function fromJoseError(error: unknown): VerifyResult {
  if (error instanceof errors.JWTExpired) return { ok: false, kind: 'expired', reason: error.code };
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) return unavailable(error.code);
  if (error instanceof errors.JOSEError) {
    // A plain JOSEError comes from the key set fetch (for example a reply that is not 200), not from the token.
    return error.code === 'ERR_JOSE_GENERIC' ? unavailable(error.code) : invalid(error.code);
  }
  // A network error from the key set fetch. An outage never counts as a bad token.
  return unavailable('jwks fetch failed');
}

export function createTokenVerifier(deps: TokenVerifierDeps): TokenVerifier {
  const now = deps.now ?? Date.now;
  return async (token) => {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, deps.getKey, {
        algorithms: deps.algorithms,
        issuer: deps.issuer,
        audience: deps.audience,
        requiredClaims: ['exp', 'sub', 'session_id', 'role'],
        clockTolerance: 0,
        currentDate: new Date(now()),
      }));
    } catch (error) {
      return fromJoseError(error);
    }
    const { sub, exp, iat } = payload;
    const sessionId = payload['session_id'];
    if (typeof sub !== 'string' || !isUuid(sub)) return invalid('sub is not a uuid');
    if (typeof sessionId !== 'string' || !isUuid(sessionId)) return invalid('session_id is not a uuid');
    if (payload['role'] !== 'authenticated') return invalid('role is not authenticated');
    if (payload['is_anonymous'] === true) return invalid('anonymous users cannot use this route');
    if (typeof exp !== 'number' || !Number.isInteger(exp)) return invalid('exp is not an integer');
    if (iat !== undefined && iat * 1000 > now()) return invalid('iat is in the future');
    const user = await deps.lookupUser(token);
    if (user.kind === 'unavailable') return unavailable('auth server unavailable');
    if (user.kind === 'invalid' || user.id !== sub) return invalid('auth server did not confirm the user');
    // The lookup awaited. Check the expiry again before the caller accepts a socket.
    if (exp * 1000 <= now()) return { ok: false, kind: 'expired', reason: 'token expired' };
    return { ok: true, principal: { user_id: sub, session_id: sessionId, expires_at: exp } };
  };
}

/** Supabase getUser over plain fetch: the stateless server check of spec 1 section 4.2, step 5. */
export async function lookupSupabaseUser(
  config: SupabaseAuthConfig,
  token: string,
  fetcher: FetchLike = (input, init) => fetch(input, init),
): Promise<UserLookup> {
  let response: Response;
  try {
    response = await fetcher(`${config.url}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: config.publishableKey },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
  } catch {
    return { kind: 'unavailable' };
  }
  if (response.status === 429 || response.status >= 500) return { kind: 'unavailable' };
  if (!response.ok) return { kind: 'invalid' };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: 'unavailable' };
  }
  if (typeof body === 'object' && body !== null && 'id' in body && typeof body.id === 'string') {
    return { kind: 'user', id: body.id };
  }
  return { kind: 'unavailable' };
}

// One key set for each JWKS URL in this isolate. jose caches the keys inside it.
// This is the Worker isolate, not a Durable Object, so the DO no-cache rule does not apply.
const remoteKeySets = new Map<string, JWTVerifyGetKey>();

function remoteKeySet(jwksUrl: string): JWTVerifyGetKey {
  let getKey = remoteKeySets.get(jwksUrl);
  if (getKey === undefined) {
    getKey = createRemoteJWKSet(new URL(jwksUrl), {
      cacheMaxAge: JWKS_CACHE_MS,
      cooldownDuration: JWKS_COOLDOWN_MS,
      timeoutDuration: AUTH_TIMEOUT_MS,
    });
    remoteKeySets.set(jwksUrl, getKey);
  }
  return getKey;
}

export function supabaseTokenVerifier(config: SupabaseAuthConfig): TokenVerifier {
  return createTokenVerifier({
    getKey: remoteKeySet(config.jwksUrl),
    lookupUser: (token) => lookupSupabaseUser(config, token),
    issuer: config.issuer,
    audience: config.audience,
    algorithms: config.algorithms,
  });
}
